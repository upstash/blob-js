import { BlobError } from '../shared/errors.ts';
import type { BlobObject, CompletedBlob } from '../shared/types.ts';
import { cacheControl, formatBytes, overLimit, parseDuration, parseSize, type CacheOption, type Duration, type Size } from '../shared/units.ts';
import { expectEmpty, limit, peek, readAll, resolveBody, sizedBody, type PutBody } from './body.ts';
import { blocks, decodeEntities, encodeKey, escapeXml, metaHeaders, presignableKey, tag } from './keys.ts';
import { partConcurrencyFor, partCount, partSizeFor, SINGLE_PUT_MAX, wantsMultipart, type MultipartOption } from './multipart.ts';
import { backoff, errorFromBody, errorFromResponse, headFromHeaders, MAX_PRESIGN_SECONDS, R2, retryPolicy, sleep, type MultipartUpload, type RetryConfig } from './r2.ts';
import { conditionHeaders, contentRange, rangeHeader, unsatisfiedSize } from './range.ts';
import { checkContentType, expandContentTypes } from './sniff.ts';
import { decodeToken } from './token.ts';

export type { MultipartUpload, RetryConfig };

export interface BucketOptions {
  token: string;
  /**
   * The `Cache-Control` written on every object this bucket stores. A per-call `cache` overrides it.
   * @see CacheOption
   */
  cache?: CacheOption;
  /**
   * Send the SDK version, runtime and platform as headers on credential and signing requests to Upstash.
   * `UPSTASH_DISABLE_TELEMETRY` in the environment also turns it off.
   * @default true
   */
  enableTelemetry?: boolean;
  /**
   * Retries for failed requests, or `false` to send each one once.
   * @see RetryConfig
   */
  retry?: RetryConfig;
}

export interface PutOptions {
  contentType?: string;
  contentTypes?: readonly string[];
  /** Decimal: '32MB' is 32,000,000 bytes. For 32 MiB pass '32MiB' or 32 * 1024 * 1024. See Size. */
  maxSize?: Size;
  /** The `Cache-Control` this object is stored with, overriding the bucket default. @see CacheOption */
  cache?: CacheOption;
  /** Printable ASCII values; keys are stored and read back lowercased, so write them lowercase. */
  metadata?: Record<string, string>;
  /**
   * Declared length for a stream whose size is not otherwise known. Without it, `put()` buffers the
   * stream (up to `maxSize`) before uploading so it can determine the required content length.
   * It must be exact: a stream that ends short of it or runs past it is 'invalid_input' and nothing
   * is stored. The stream has to end, since `put()` reads to its end to know nothing follows.
   */
  size?: number;
  /** false: If-None-Match: * server-side, so a real 412 rather than a client-side race. */
  allowOverwrite?: boolean;
  /** An etag: If-Match, so the write fails with 'conflict' if the object changed. */
  ifUnchanged?: string;
  /**
   * The SHA-256 the body must have: 64 hex characters or the 32 raw bytes. Storage checks the bytes
   * it receives against it and refuses the write with 'checksum_mismatch' when they differ, so
   * nothing is stored and an object already at the path is left as it was. The SDK does not hash
   * the body itself. Single-PUT only: the body goes up as one PUT whatever its size, up to the ~5 GiB
   * single-PUT cap.
   */
  sha256?: string | ArrayBuffer | Uint8Array;
  /**
   * Where the multipart path starts. The default is 16 MB: under it a body goes up as one PUT, over
   * it in parts, which is the only way past R2's ~5 GiB single-PUT cap and the only way a failed
   * chunk can be retried. A size moves the line (`'100mb'`), `true` always parts, `false` never
   * does. `allowOverwrite: false`, `ifUnchanged` and `sha256` are single-PUT only, so they turn it
   * off, and `true` together with any of them is 'invalid_input'.
   */
  multipart?: MultipartOption;
}

export interface ListOptions {
  prefix?: string;
  limit?: number;
  cursor?: string;
}

export interface ListPage {
  blobs: BlobObject[];
  cursor: string | undefined;
}

export interface BlobInfo extends BlobObject {
  contentType: string;
  metadata: Record<string, string>;
}

/** What get() answers: the blob's facts and its bytes. */
export interface BlobDownload extends BlobInfo {
  /** The bytes read: the whole object, or only `range` when a range was asked for. */
  body: ReadableStream<Uint8Array>;
  /**
   * Present only when storage answered with part of the object: where `body` starts and how many
   * bytes it holds. `size` stays the size of the whole object.
   */
  range?: { offset: number; length: number };
}

/**
 * Read part of an object, or read it only if it changed. `null` means not set, so a route can pass
 * `request.headers.get(...)` straight in.
 * @see node_modules/@upstash/blob/docs/bucket/reading.mdx
 */
export interface GetOptions {
  /**
   * `{ offset, length }`, `{ offset }` to the end, `{ suffix }` for the last bytes, or a `Range`
   * header value. A header value that is not one byte range (several ranges, another unit,
   * malformed) is ignored and the whole object comes back. A range that starts at or past the end
   * throws `range_not_satisfiable`; one that runs past the end is cut short.
   */
  range?: { offset: number; length?: number } | { suffix: number } | string | null;
  /** An etag, a list of them or `*`, weak or strong: throws `not_modified` when one matches. */
  ifNoneMatch?: string | null;
  /** Throws `not_modified` when the object has not changed since. Ignored when `ifNoneMatch` is set. */
  ifModifiedSince?: Date | null;
  /** An etag, a list of them or `*`, compared strongly: throws `conflict` when none matches. */
  ifMatch?: string | null;
  /** Throws `conflict` when the object changed since. */
  ifUnmodifiedSince?: Date | null;
}

export interface SignedReadUrlOptions {
  /**
   * How long the link should live, at most 10 minutes: a longer ask gets 10. `expiresAt` says when
   * the returned link actually expires.
   * @default '5m'
   */
  expiresIn?: Duration;
  /** Save the response as this filename instead of displaying it inline. */
  downloadAs?: string;
  /** What storage answers with as `Content-Type`, overriding what the object was stored as. */
  contentType?: string;
}

export interface SignedReadUrl {
  url: string;
  /** When the link stops working. */
  expiresAt: Date;
}

export interface SignedUploadUrlOptions {
  /**
   * How long the link should live, at most 10 minutes: a longer ask gets 10. `expiresAt` says when
   * the returned link actually expires.
   * @default '10m'
   */
  expiresIn?: Duration;
  /** The `Content-Type` the upload must send, and what the object is stored as. */
  contentType?: string;
  /** The `Cache-Control` the object is stored with. @see CacheOption */
  cache?: CacheOption;
  /** Printable ASCII values; keys are stored and read back lowercased, so write them lowercase. */
  metadata?: Record<string, string>;
  /** Pin the body's exact length, so a url handed out for one file cannot upload another size. */
  size?: Size;
  /** `false` refuses the upload if something is already at the path. */
  allowOverwrite?: boolean;
}

export interface SignedUploadUrl {
  url: string;
  /**
   * Sent verbatim with the PUT. They are part of the signature, so anything the caller changes,
   * drops or adds to them is a 403 rather than a header the client got to choose.
   */
  headers: Record<string, string>;
  /** When the link stops working. */
  expiresAt: Date;
}

export interface ListMultipartOptions {
  prefix?: string;
}

export interface AbortStaleMultipartOptions extends ListMultipartOptions {
  /** Only abort uploads started longer ago than this. */
  olderThan: Duration;
}

export interface S3Config {
  endpoint: () => Promise<{ url: URL }>;
  region: string;
  bucket: string;
  credentials: () => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken: string; expiration: Date }>;
}

export type DeleteTarget = string | string[] | { prefix: string; all?: boolean };

/**
 * Without options the destination carries the source's content type, cache-control and metadata.
 * Storage rewrites the three together or not at all, so when any one is given the other two are
 * read off the source first and sent back unchanged.
 */
export interface CopyOptions {
  /** What the destination is stored as. Default: the source's. */
  contentType?: string;
  /** The `Cache-Control` the destination is stored with. Default: the source's. @see CacheOption */
  cache?: CacheOption;
  /** Replaces the source's metadata outright rather than merging into it; lowercase keys. Default: the source's. */
  metadata?: Record<string, string>;
}

export interface UpdateJsonOptions {
  /** The `Cache-Control` the rewritten object is stored with. @see CacheOption */
  cache?: CacheOption;
  /** Printable ASCII values; keys are stored and read back lowercased, so write them lowercase. */
  metadata?: Record<string, string>;
  /** How many times to read, transform and write before giving up with 'conflict'. Default 6. */
  maxAttempts?: number;
}

/**
 * The name reaches storage as a query parameter and comes back as a header value, so a quote, a
 * semicolon or a CRLF in it must not be able to add a parameter or a second header. RFC 6266 4.1
 * carries the real name in `filename*` as an RFC 8187 ext-value, where percent-encoding leaves a
 * parser nothing to read as syntax; the `filename` fallback is cut back to characters that cannot
 * end the quoted string. encodeURIComponent leaves `!'()*` alone and only `!` of those is an
 * attr-char, so the other four are escaped by hand.
 */
function attachmentDisposition(name: string): string {
  const raw = name || 'download';
  const ascii = raw.replace(/[^\w.\- ]+/g, '_') || 'download';
  const encoded = encodeURIComponent(raw).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Same reasoning: this becomes the Content-Type header storage answers with. */
function safeContentType(type: string): string {
  if (!/^[\w.+-]+\/[\w.+-]+(?:\s*;\s*[\w.+-]+=(?:[\w.+-]+|"[^";\\]*"))*$/.test(type)) {
    throw new BlobError('invalid_input', { message: `contentType: "${type}" is not a media type` });
  }
  return type;
}

/** The digest as storage checks it on a PUT: the 32 bytes, base64. */
function checksumHeader(sha256: unknown): string {
  let bytes: Uint8Array | undefined;
  if (typeof sha256 === 'string') {
    if (/^[0-9a-f]{64}$/i.test(sha256)) bytes = Uint8Array.from(sha256.match(/../g)!, (h) => parseInt(h, 16));
  } else {
    // By tag rather than instanceof, so a digest made in another realm (a vm sandbox, a test
    // environment) is still recognised.
    const kind = Object.prototype.toString.call(sha256);
    if (kind === '[object ArrayBuffer]') bytes = new Uint8Array(sha256 as ArrayBuffer);
    else if (kind === '[object Uint8Array]') bytes = sha256 as Uint8Array;
  }
  if (bytes?.byteLength !== 32) throw new BlobError('invalid_input', { message: 'sha256: expected 64 hex characters or 32 bytes' });
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

// What a read link is signed for when the caller does not say.
const DEFAULT_READ_SECONDS = 300;

/** The variable `Bucket.fromEnv()` and an `uploadHandler` with no bucket read. */
export const TOKEN_ENV = 'UPSTASH_BLOB_TOKEN';

/** What `Bucket.fromEnv` accepts: the constructor options, minus the token it reads itself. */
export type FromEnvOptions = Omit<BucketOptions, 'token'>;

/** The token in the environment, or undefined -- including on Workers, where there is no process. */
export function tokenFromEnv(name: string = TOKEN_ENV): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.[name] || undefined;
}

const INTERNALS = new WeakMap<Bucket, R2>();

/** Not exported from the package: the upload handler's access to the signing core. */
export function r2Of(bucket: Bucket): R2 {
  const r2 = INTERNALS.get(bucket);
  if (!r2) throw new TypeError('expected a Bucket');
  return r2;
}

/** @see node_modules/@upstash/blob/docs/bucket/connecting.mdx */
export class Bucket {
  private readonly r2: R2;
  private readonly defaultCache: CacheOption | undefined;

  /** @see node_modules/@upstash/blob/docs/bucket/connecting.mdx */
  constructor(options: BucketOptions) {
    if (typeof options?.token !== 'string' || !options.token) throw new TypeError('new Bucket({ token }): token is required');
    const decoded = decodeToken(options.token);
    this.defaultCache = options.cache;
    this.r2 = new R2(decoded.bucketId, options.token, decoded.hashForDomain, decoded.password, options.cache, options.enableTelemetry ?? true, retryPolicy(options.retry));
    INTERNALS.set(this, this.r2);
  }

  /**
   * Reads `UPSTASH_BLOB_TOKEN`; the options are the constructor's, minus the token.
   * @see node_modules/@upstash/blob/docs/bucket/connecting.mdx
   */
  static fromEnv(options?: FromEnvOptions): Bucket;
  /**
   * Reads the token from `name` instead of `UPSTASH_BLOB_TOKEN`.
   * @see node_modules/@upstash/blob/docs/bucket/connecting.mdx
   */
  static fromEnv(name: string | undefined, options?: FromEnvOptions): Bucket;
  static fromEnv(nameOrOptions: string | FromEnvOptions = TOKEN_ENV, options: FromEnvOptions = {}): Bucket {
    const name = typeof nameOrOptions === 'string' ? nameOrOptions : TOKEN_ENV;
    const opts = typeof nameOrOptions === 'string' ? options : nameOrOptions;
    const token = tokenFromEnv(name);
    if (!token) throw new TypeError(`Bucket.fromEnv: ${name} is not set (on Workers, pass it explicitly: new Bucket({ token: env.${name} }))`);
    return new Bucket({ ...opts, token });
  }

  /**
   * The public object URL. Undefined on a private bucket: nothing serves its objects over the public
   * host, so use `signedReadUrl()` there. Whether the bucket is private comes from the backend, not
   * the token, so the first call on a fresh bucket fetches credentials; after that it is local.
   * @see node_modules/@upstash/blob/docs/bucket/reading.mdx
   */
  async publicUrl(path: string): Promise<string | undefined> {
    encodeKey(path);
    await this.r2.credentials();
    return this.r2.publicUrl(path);
  }

  /* ------------------------------------------------------------------ put */

  /** @see node_modules/@upstash/blob/docs/bucket/writing.mdx */
  async put(path: string, body: PutBody, options: PutOptions = {}): Promise<CompletedBlob> {
    encodeKey(path);
    const allowed = options.contentTypes === undefined ? undefined : expandContentTypes(options.contentTypes);
    const maxSize = options.maxSize === undefined ? undefined : parseSize(options.maxSize, 'maxSize');
    const checksum = options.sha256 === undefined ? undefined : checksumHeader(options.sha256);
    // A precondition and a whole-object checksum hold for one PUT; parts would each need their own.
    const singlePutOnly = options.allowOverwrite === false || options.ifUnchanged !== undefined || checksum !== undefined;
    if (options.multipart === true && singlePutOnly) {
      throw new BlobError('invalid_input', { message: 'multipart: allowOverwrite: false, ifUnchanged and sha256 are single-PUT only' });
    }

    const resolved = resolveBody(body);
    let { stream, size } = resolved;
    const contentType = options.contentType ?? resolved.contentType ?? 'application/octet-stream';

    if (size === undefined && options.size !== undefined) size = parseSize(options.size, 'size');
    if (maxSize !== undefined && size !== undefined && size > maxSize) {
      throw new BlobError('too_large', { message: `the body is ${overLimit(size, maxSize)}` });
    }
    if (size === undefined) {
      if (maxSize === undefined) throw new BlobError('length_required');
      const bytes = await readAll(stream, maxSize);
      size = bytes.byteLength;
      stream = new Blob([bytes as BlobPart]).stream() as ReadableStream<Uint8Array>;
    }

    if (singlePutOnly && size > SINGLE_PUT_MAX) {
      throw new BlobError('too_large', {
        message: `${formatBytes(size)} is over the ${formatBytes(SINGLE_PUT_MAX)} a single PUT can carry`,
        hint: 'allowOverwrite: false, ifUnchanged and sha256 are single-PUT only',
      });
    }

    if (allowed) {
      const peeked = await peek(stream);
      checkContentType(contentType, peeked.head, allowed);
      stream = peeked.stream;
    }

    if (maxSize !== undefined) stream = limit(stream, maxSize);
    // A zero-length body goes out as bytes, so the stream is read to its end here rather than left open.
    if (size === 0) await expectEmpty(stream);

    // Resolved before the header is written: visibility decides public vs private on it, and the
    // credentials that carry it are not peekable until they have been fetched once.
    await this.r2.credentials();
    const objectHeaders: Record<string, string> = {
      'content-type': contentType,
      'cache-control': cacheControl(options.cache ?? this.defaultCache, this.r2.visibility()),
      ...metaHeaders(options.metadata),
    };

    // A zero-byte multipart upload is not a thing, and its stream has already been read.
    if (size > 0 && wantsMultipart(options.multipart, size) && !singlePutOnly) {
      return this.putMultipart(path, stream, size, objectHeaders, contentType);
    }

    const headers: Record<string, string> = { ...objectHeaders, 'content-length': String(size) };
    if (options.allowOverwrite === false) headers['if-none-match'] = '*';
    if (options.ifUnchanged !== undefined) headers['if-match'] = options.ifUnchanged;
    if (checksum !== undefined) headers['x-amz-checksum-sha256'] = checksum;

    const sent = size === 0 ? undefined : sizedBody(stream, size);
    let res: Response;
    try {
      res = await this.r2.fetch({ method: 'PUT', path, headers, body: sent?.stream ?? new Uint8Array() });
    } catch (e) {
      const failure = sent?.failure();
      if (BlobError.is(failure)) throw failure;
      if (BlobError.is(e)) throw e;
      if (e && typeof e === 'object' && BlobError.is((e as { cause?: unknown }).cause)) throw (e as { cause: BlobError }).cause;
      throw e;
    }
    if (res.status === 412) {
      await res.body?.cancel();
      if (options.allowOverwrite === false) {
        const head = await this.r2.head(path);
        throw new BlobError('already_exists', { message: `${path} already exists`, etag: head?.etag, size: head?.size });
      }
      throw new BlobError('conflict');
    }
    if (!res.ok) {
      // A runtime that sent what the body held instead of what was declared gets a refusal back.
      const failure = sent?.failure();
      if (BlobError.is(failure)) {
        await res.body?.cancel();
        throw failure;
      }
      throw await errorFromResponse(res);
    }
    await res.body?.cancel();
    return { ...this.r2.blobObject(path, size, res.headers.get('etag') ?? '', new Date()), contentType };
  }

  /**
   * Up to four parts in flight, each buffered whole so it can be retried. Reading waits for a free
   * slot, so the body is never read further ahead than the parts being sent and the one filling. An
   * error cancels the parts still in flight and waits for them, then aborts the upload rather than
   * leaving parts behind that nothing can see.
   */
  private async putMultipart(path: string, stream: ReadableStream<Uint8Array>, size: number, headers: Record<string, string>, contentType: string): Promise<CompletedBlob> {
    const partSize = partSizeFor(size);
    const expected = partCount(size, partSize);
    const concurrency = partConcurrencyFor(partSize);
    // Locked before the upload exists, so a body that is already being read fails without leaving one.
    const reader = stream.getReader();
    let uploadId: string;
    try {
      uploadId = await this.r2.createMultipart(path, headers);
    } catch (e) {
      reader.releaseLock();
      throw e;
    }
    const inflight = new Set<Promise<void>>();
    const cancel = new AbortController();
    let failure: { error: unknown } | undefined;
    // The first failure is the one reported. Cancelling the parts in flight and the body wakes every
    // wait below: a part's fetch or backoff, the wait for a free slot, and a read of a slow body.
    const fail = (error: unknown): void => {
      if (failure) return;
      failure = { error };
      cancel.abort();
      void reader.cancel(error).catch(() => {});
    };
    // A function rather than inline checks: failure is set from callbacks TypeScript cannot see.
    const throwIfFailed = (): void => {
      if (failure) throw failure.error;
    };
    try {
      const etags: string[] = [];
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      let sent = 0;
      let started = 0;

      const sendPart = async (n: number, chunk: Uint8Array<ArrayBuffer>): Promise<void> => {
        const res = await this.r2.fetch({
          method: 'PUT',
          path,
          query: { partNumber: String(n), uploadId },
          headers: { 'content-length': String(chunk.byteLength) },
          body: chunk,
          signal: cancel.signal,
        });
        if (!res.ok) throw errorFromBody(res.status, await res.text());
        await res.body?.cancel();
        const etag = res.headers.get('etag');
        if (!etag) throw new BlobError('request_failed', { message: `part ${n} landed without an etag`, status: 502 });
        etags[n - 1] = etag;
      };

      const startPart = async (length: number): Promise<void> => {
        while (inflight.size >= concurrency) await Promise.race(inflight);
        throwIfFailed();
        const n = started + 1;
        if (n > expected) throw new BlobError('invalid_input', { message: `body is longer than the declared ${size} bytes` });
        const chunk = new Uint8Array(length);
        let filled = 0;
        while (filled < length) {
          const head = pending[0]!;
          const take = Math.min(head.byteLength, length - filled);
          chunk.set(head.subarray(0, take), filled);
          filled += take;
          if (take === head.byteLength) pending.shift();
          else pending[0] = head.subarray(take);
        }
        pendingBytes -= length;
        sent += length;
        started = n;
        const task: Promise<void> = sendPart(n, chunk)
          .catch(fail)
          .finally(() => inflight.delete(task));
        inflight.add(task);
      };

      for (;;) {
        const { done, value } = await reader.read();
        throwIfFailed();
        if (value && value.byteLength) {
          pending.push(value);
          pendingBytes += value.byteLength;
        }
        while (pendingBytes >= partSize) await startPart(partSize);
        if (done) break;
      }
      if (pendingBytes > 0) await startPart(pendingBytes);
      pending = [];
      await Promise.all(inflight);
      throwIfFailed();
      if (sent !== size) throw new BlobError('invalid_input', { message: `body was ${sent} bytes, ${size} were declared` });
      const parts = etags.map((etag, i) => ({ n: i + 1, etag }));

      const etag = await this.r2.completeMultipart(path, uploadId, parts);
      return { ...this.r2.blobObject(path, size, etag, new Date()), contentType };
    } catch (e) {
      // A part still in flight would land after the abort and be billed with nothing to list it.
      fail(e);
      await Promise.all(inflight);
      // Nothing lists an incomplete upload, so a failure that left one behind is invisible billing.
      await this.r2.abortMultipart(path, uploadId).catch(() => {});
      e = failure!.error;
      if (BlobError.is(e)) throw e;
      if (e && typeof e === 'object' && BlobError.is((e as { cause?: unknown }).cause)) throw (e as { cause: BlobError }).cause;
      throw e;
    }
  }

  /* ----------------------------------------------------------------- read */

  /**
   * Throws `not_modified` (304) when an `ifNoneMatch` or `ifModifiedSince` says the caller's copy is
   * current, `range_not_satisfiable` (416) when the range starts at or past the end, and `conflict`
   * when an `ifMatch` or `ifUnmodifiedSince` fails.
   * @see node_modules/@upstash/blob/docs/bucket/reading.mdx
   */
  async get(path: string, options: GetOptions = {}): Promise<BlobDownload> {
    const headers = conditionHeaders(options);
    const range = rangeHeader(options.range);
    if (range !== undefined) headers.range = range;
    const res = await this.r2.fetch({ method: 'GET', path, headers });
    if (res.status === 304) {
      await res.body?.cancel();
      throw new BlobError('not_modified', { etag: res.headers.get('etag') ?? undefined });
    }
    if (res.status === 416) {
      await res.body?.cancel();
      // Storage does not say how long the object is, and a route answers a 416 with it.
      const size = unsatisfiedSize(res.headers.get('content-range')) ?? (await this.r2.head(path).catch(() => undefined))?.size;
      throw new BlobError('range_not_satisfiable', { message: `the range ${range} starts at or past the end of ${path}`, size });
    }
    if (!res.ok) throw await errorFromResponse(res);
    try {
      const head = headFromHeaders(res.headers);
      const part = res.status === 206 ? contentRange(res.headers.get('content-range')) : undefined;
      if (part && part.length !== head.size) throw new BlobError('request_failed', { message: 'storage answered a range whose length disagrees with its Content-Range' });
      const blob = this.r2.blobObject(path, part?.size ?? head.size, head.etag, head.uploadedAt);
      const body = res.body ?? new Blob([]).stream();
      return { ...blob, contentType: head.contentType, metadata: head.metadata, body, ...(part ? { range: { offset: part.offset, length: part.length } } : {}) };
    } catch (error) {
      await res.body?.cancel().catch(() => {});
      throw error;
    }
  }

  /** @see node_modules/@upstash/blob/docs/bucket/reading.mdx */
  async info(path: string): Promise<BlobInfo> {
    const head = await this.r2.head(path);
    if (!head) throw new BlobError('not_found', { message: `${path} not found` });
    const blob = this.r2.blobObject(path, head.size, head.etag, head.uploadedAt);
    return { ...blob, contentType: head.contentType, metadata: head.metadata };
  }

  /** @see node_modules/@upstash/blob/docs/bucket/reading.mdx */
  async exists(path: string): Promise<boolean> {
    return (await this.r2.head(path)) !== undefined;
  }

  /** @see node_modules/@upstash/blob/docs/bucket/reading.mdx */
  async list(options: ListOptions = {}): Promise<ListPage> {
    const query: Record<string, string> = { 'list-type': '2' };
    if (options.prefix) query.prefix = options.prefix;
    if (options.limit !== undefined) query['max-keys'] = String(Math.min(Math.max(Math.floor(options.limit), 1), 1000));
    if (options.cursor) query['continuation-token'] = options.cursor;
    const res = await this.r2.fetch({ method: 'GET', query });
    const xml = await res.text();
    if (!res.ok) throw errorFromBody(res.status, xml);
    const blobs: BlobObject[] = [];
    for (const b of blocks(xml, 'Contents')) {
      const key = tag(b, 'Key');
      if (key === undefined) continue;
      const etag = decodeEntities(tag(b, 'ETag') ?? '');
      blobs.push(this.r2.blobObject(decodeEntities(key), Number(tag(b, 'Size') ?? 0), etag, new Date(tag(b, 'LastModified') ?? 0)));
    }
    const next = tag(xml, 'NextContinuationToken');
    return { blobs, cursor: tag(xml, 'IsTruncated') === 'true' && next ? decodeEntities(next) : undefined };
  }

  /**
   * The link and when it dies, so a caller can cache it until then rather than guess.
   * @see node_modules/@upstash/blob/docs/bucket/reading.mdx
   */
  async signedReadUrl(path: string, options: SignedReadUrlOptions = {}): Promise<SignedReadUrl> {
    const expiresIn = options.expiresIn === undefined ? DEFAULT_READ_SECONDS : Math.floor(parseDuration(options.expiresIn, 'expiresIn') / 1000);
    const query: Record<string, string> = {};
    if (options.downloadAs !== undefined) query['response-content-disposition'] = attachmentDisposition(options.downloadAs);
    if (options.contentType !== undefined) query['response-content-type'] = safeContentType(options.contentType);
    return this.r2.presign({ method: 'GET', path, query, expiresIn });
  }

  /**
   * A url someone else can PUT one object to: the counterpart of signedReadUrl, for a CLI or a
   * server-to-server job. A browser upload wants uploadRoute() instead, which also handles
   * multipart and the completion callback this cannot.
   * @see node_modules/@upstash/blob/docs/bucket/writing.mdx
   * @see node_modules/@upstash/blob/docs/reference/signing.mdx
   */
  async signedUploadUrl(path: string, options: SignedUploadUrlOptions = {}): Promise<SignedUploadUrl> {
    presignableKey(path);
    const expiresIn = options.expiresIn === undefined ? MAX_PRESIGN_SECONDS : Math.floor(parseDuration(options.expiresIn, 'expiresIn') / 1000);
    // Resolved before the header is written, exactly as put() does it: visibility decides the
    // cache-control, and the credentials that carry it are not peekable until first fetched.
    await this.r2.credentials();
    const headers: Record<string, string> = {
      'content-type': safeContentType(options.contentType ?? 'application/octet-stream'),
      'cache-control': cacheControl(options.cache ?? this.defaultCache, this.r2.visibility()),
      ...metaHeaders(options.metadata),
    };
    if (options.size !== undefined) headers['content-length'] = String(parseSize(options.size, 'size'));
    if (options.allowOverwrite === false) headers['if-none-match'] = '*';
    const { url, expiresAt } = await this.r2.presign({ method: 'PUT', path, headers, expiresIn });
    return { url, headers, expiresAt };
  }

  /* ---------------------------------------------------------------- write */

  /** @see node_modules/@upstash/blob/docs/bucket/deleting.mdx */
  async del(target: DeleteTarget): Promise<void> {
    if (typeof target === 'string') {
      const res = await this.r2.fetch({ method: 'DELETE', path: target });
      await res.body?.cancel();
      if (!res.ok && res.status !== 404) throw await errorFromResponse(res);
      return;
    }
    if (Array.isArray(target)) {
      const failed: string[] = [];
      for (let i = 0; i < target.length; i += 1000) failed.push(...(await this.deleteBatch(target.slice(i, i + 1000))));
      if (failed.length) throw new BlobError('partial_delete', { message: `${failed.length} of ${target.length} paths were not deleted`, failed });
      return;
    }
    if (typeof target?.prefix !== 'string') throw new BlobError('invalid_input', { message: 'del: expected a path, an array of paths, or { prefix }' });
    if (target.prefix === '' && target.all !== true) {
      throw new BlobError('invalid_input', {
        message: "del({ prefix: '' }) would delete every object in the bucket",
        hint: "pass { prefix: '', all: true } if that is what you mean",
      });
    }
    const failed: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.list({ prefix: target.prefix, limit: 1000, cursor });
      if (page.blobs.length) failed.push(...(await this.deleteBatch(page.blobs.map((b) => b.path))));
      cursor = page.cursor;
    } while (cursor);
    if (failed.length) throw new BlobError('partial_delete', { message: `${failed.length} paths under ${target.prefix} were not deleted`, failed });
  }

  private async deleteBatch(paths: string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    for (const p of paths) encodeKey(p);
    const body = `<Delete>${paths.map((p) => `<Object><Key>${escapeXml(p)}</Key></Object>`).join('')}</Delete>`;
    const res = await this.r2.fetch({ method: 'POST', query: { delete: '' }, headers: { 'content-type': 'application/xml' }, body });
    const xml = await res.text();
    if (!res.ok) throw errorFromBody(res.status, xml);
    const failed = blocks(xml, 'Error')
      .map((b) => tag(b, 'Key'))
      .filter((k): k is string => k !== undefined)
      .map(decodeEntities);
    // S3 answers 200 with errors inside; a survivor is the truth, so ask again rather than trust the list.
    const survivors: string[] = [];
    for (const p of failed) if (await this.exists(p)) survivors.push(p);
    return survivors;
  }

  /* ------------------------------------------------------------ multipart */

  /**
   * Multipart uploads that were started and never completed or aborted. They are billed storage that
   * list() cannot see, and a bucket cannot be deleted while one exists.
   * @see node_modules/@upstash/blob/docs/bucket/deleting.mdx
   */
  async listMultipartUploads(options: ListMultipartOptions = {}): Promise<MultipartUpload[]> {
    return this.r2.listMultipartUploads(options.prefix);
  }

  /**
   * Throws away an incomplete upload and every part that landed for it. Missing is success, which is
   * why it takes the record listMultipartUploads() returned rather than two strings: a swapped pair
   * would abort nothing and report that it worked.
   * @see node_modules/@upstash/blob/docs/bucket/deleting.mdx
   */
  async abortMultipartUpload(upload: Pick<MultipartUpload, 'path' | 'uploadId'>): Promise<void> {
    if (!upload || typeof upload !== 'object') throw new BlobError('invalid_input', { message: 'abortMultipartUpload({ path, uploadId }): an upload is required' });
    if (typeof upload.uploadId !== 'string' || !upload.uploadId) throw new BlobError('invalid_input', { message: 'abortMultipartUpload({ path, uploadId }): uploadId is required' });
    encodeKey(upload.path);
    await this.r2.abortMultipart(upload.path, upload.uploadId);
  }

  /**
   * List plus abort, for an app cron: an abandoned upload is not expired for you, and one that
   * list() cannot see is what turns "delete the bucket" into a dead end. Returns what it aborted.
   * @see node_modules/@upstash/blob/docs/bucket/deleting.mdx
   * @see node_modules/@upstash/blob/docs/uploads/abandoned-uploads.mdx
   */
  async abortStaleMultipartUploads(options: AbortStaleMultipartOptions): Promise<MultipartUpload[]> {
    const cutoff = Date.now() - parseDuration(options.olderThan, 'olderThan');
    const stale = (await this.listMultipartUploads(options)).filter((u) => u.initiatedAt.getTime() <= cutoff);
    for (const u of stale) await this.r2.abortMultipart(u.path, u.uploadId);
    return stale;
  }

  /* ---------------------------------------------------------- copy/move */

  /** @see node_modules/@upstash/blob/docs/bucket/writing.mdx */
  async copy(from: string, to: string, options: CopyOptions = {}): Promise<BlobObject> {
    const creds = await this.r2.credentials();
    const headers: Record<string, string> = { 'x-amz-copy-source': `/${creds.bucket}/${encodeKey(from)}` };
    if (options.contentType !== undefined || options.cache !== undefined || options.metadata !== undefined) {
      // REPLACE rewrites content-type, cache-control and metadata as one; storage cannot change one
      // and keep the rest, so the rest is read off the source and sent back as it was.
      const src = await this.r2.head(from);
      if (!src) throw new BlobError('not_found', { message: `${from} not found` });
      headers['x-amz-metadata-directive'] = 'REPLACE';
      headers['content-type'] = options.contentType ?? src.contentType;
      headers['cache-control'] =
        options.cache !== undefined ? cacheControl(options.cache, this.r2.visibility()) : (src.cacheControl ?? cacheControl(this.defaultCache, this.r2.visibility()));
      Object.assign(headers, metaHeaders(options.metadata ?? src.metadata));
    }
    const res = await this.r2.fetch({ method: 'PUT', path: to, headers });
    const xml = await res.text();
    if (!res.ok) throw errorFromBody(res.status, xml);
    const code = tag(xml, 'Code');
    if (code) throw errorFromBody(500, xml);
    const head = await this.r2.head(to);
    if (!head) throw new BlobError('not_found', { message: `${to} was not found after copy` });
    return this.r2.blobObject(to, head.size, head.etag, head.uploadedAt);
  }

  /**
   * A copy followed by a delete of the source: storage has no rename. Same options as `copy`.
   * Moving a path onto itself is only the copy, so the options still apply and nothing is deleted.
   * @see node_modules/@upstash/blob/docs/bucket/writing.mdx
   */
  async move(from: string, to: string, options: CopyOptions = {}): Promise<BlobObject> {
    const blob = await this.copy(from, to, options);
    // Canonically equivalent spellings of a name (NFC and NFD of "café") are one object, and so are
    // spellings that encode to the same bytes (a lone surrogate is sent as U+FFFD). Compared that way,
    // since deleting the source would delete the copy just written.
    if (encodeKey(from.normalize('NFC')) === encodeKey(to.normalize('NFC'))) return blob;
    try {
      await this.del(from);
    } catch (e) {
      throw new BlobError('move_left_a_copy', { message: `moved ${from} to ${to} but could not delete the source`, cause: e });
    }
    return blob;
  }

  /**
   * Read-modify-write over a JSON document: If-Match on the etag that was read, or If-None-Match: *
   * when nothing was there. A write that lost the race is re-read and re-run after a short jittered
   * pause, up to `maxAttempts` (default 6) times; then it throws 'conflict'. Existing metadata is
   * kept unless options.metadata is given.
   * @see node_modules/@upstash/blob/docs/bucket/writing.mdx
   */
  async updateJson<T = unknown>(path: string, fn: (prev: T | null) => T | Promise<T>, options: UpdateJsonOptions = {}): Promise<BlobObject> {
    const attempts = options.maxAttempts ?? 6;
    if (!Number.isInteger(attempts) || attempts < 1) throw new BlobError('invalid_input', { message: 'maxAttempts must be a positive integer' });
    let lastError: BlobError | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let prev: T | null = null;
      let etag: string | undefined;
      let metadata: Record<string, string> | undefined;
      try {
        const res = await this.get(path);
        const text = await new Response(res.body).text();
        // An object that exists but is empty reads as null: there is no JSON document in it either
        // way, so the callback is handed the same "nothing here yet" both times.
        prev = text.length ? (JSON.parse(text) as T) : null;
        etag = res.etag;
        metadata = res.metadata;
      } catch (e) {
        if (!BlobError.is(e) || e.code !== 'not_found') throw e;
      }
      const next = await fn(prev);
      try {
        // If-None-Match when nothing was there, If-Match on the etag when something was, so a write
        // that raced another one is retried against what actually landed rather than overwriting it.
        return await this.put(path, JSON.stringify(next), {
          contentType: 'application/json',
          cache: options.cache,
          metadata: options.metadata ?? metadata,
          ...(etag === undefined ? { allowOverwrite: false } : { ifUnchanged: etag }),
        });
      } catch (e) {
        if (!BlobError.is(e) || (e.code !== 'conflict' && e.code !== 'already_exists')) throw e;
        lastError = e;
        if (attempt < attempts) await sleep(backoff(attempt, null, 25));
      }
    }
    throw new BlobError('conflict', { message: `${path} kept changing across ${attempts} attempt${attempts === 1 ? '' : 's'}`, cause: lastError });
  }

  /* ----------------------------------------------------------- escape hatch */

  // Async because the endpoint is only known from a credentials response: the aws-sdk reads
  // `endpoint` and `bucket` while the client is constructed (measured 2026-08-24, @aws-sdk 3.1116:
  // resolveEndpointConfig spreads the config, so a lazy getter is captured as its first value).
  /** @see node_modules/@upstash/blob/docs/bucket/connecting.mdx */
  s3(): S3Config {
    const r2 = this.r2;
    return {
      // The account id in the endpoint is only known from a credentials response, so the endpoint
      // is the async provider shape the aws-sdk accepts (EndpointV2) rather than a string.
      endpoint: async () => ({ url: new URL((await r2.credentials()).endpoint) }),
      region: 'auto',
      bucket: r2.bucketId,
      credentials: async () => {
        const fresh = await r2.credentials();
        return { accessKeyId: fresh.accessKeyId, secretAccessKey: fresh.secretAccessKey, sessionToken: fresh.sessionToken, expiration: new Date(fresh.expiresAt * 1000) };
      },
    };
  }
}
