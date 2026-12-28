import { multipartEtag } from './md5.ts';
import { BlobError } from '../shared/errors.ts';
import type { BlobObject, CompletedBlob } from '../shared/types.ts';
import { cacheControl, formatBytes, overLimit, parseDuration, parseSize, type CacheOption, type Duration, type Size } from '../shared/units.ts';
import { expectEmpty, limit, partBody, peek, readAll, resolveBody, sizedBody, unwrapBodyError, type PutBody } from './body.ts';
import { blocks, decodeEntities, encodeKey, escapeXml, metaHeaders, presignableKey, tag } from './keys.ts';
import { partConcurrencyFor, partCount, partSizeFor, SINGLE_PUT_MAX, wantsMultipart, type MultipartOption } from './multipart.ts';
import { backoff, discard, errorFromBody, errorFromResponse, headFromHeaders, MAX_PRESIGN_SECONDS, R2, retryPolicy, sleep, type BlobHead, type MultipartUpload, type RetryConfig } from './r2.ts';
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

/**
 * How the object is presented when it is read: written with it, sent back by storage on every read,
 * and by `serve()`, a public url and a signed read url.
 */
export interface PresentationOptions {
  /**
   * Save the object as this filename instead of displaying it inline: stored as
   * `Content-Disposition: attachment`, the same as `signedReadUrl`'s `downloadAs`.
   */
  downloadAs?: string;
  /**
   * The `Content-Encoding` the bytes are already in, such as `'gzip'` or `'br'`. The SDK does not
   * compress anything: the body has to be in this encoding already. Reads hand the bytes back as
   * stored, and a browser reading the object decodes them.
   */
  encoding?: string;
  /** The `Content-Language`, such as `'en'` or `'de-CH'`. */
  language?: string;
}

/** A digest as hex or raw bytes, for `md5`, `sha1` and `sha256`. */
export type Digest = string | ArrayBuffer | Uint8Array;

export interface PutOptions extends PresentationOptions {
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
  sha256?: Digest;
  /**
   * The MD5 the body must have: 32 hex characters or the 16 raw bytes. Checked by storage like
   * `sha256`. Storage checks one digest per write, so pass at most one of `md5`, `sha1`, `sha256`.
   */
  md5?: Digest;
  /** The SHA-1 the body must have: 40 hex characters or the 20 raw bytes. Checked like `sha256`. */
  sha1?: Digest;
  /**
   * Where the multipart path starts. The default is 16 MB: under it a body goes up as one PUT, over
   * it in parts, which is the only way past R2's ~5 GiB single-PUT cap and the only way a failed
   * chunk can be retried. A size moves the line (`'100mb'`), `true` always parts, `false` never
   * does. `allowOverwrite: false`, `ifUnchanged`, `md5`, `sha1` and `sha256` are single-PUT only,
   * so they turn it off, and `true` together with any of them is 'invalid_input'.
   */
  multipart?: MultipartOption;
}

export interface ListOptions {
  prefix?: string;
  limit?: number;
  cursor?: string;
  /**
   * Group keys by this separator, usually `'/'`: a key with the delimiter after the prefix is not
   * listed, and the part of it up to and including the delimiter comes back once in `folders`.
   */
  delimiter?: string;
}

export interface ListPage {
  blobs: BlobObject[];
  /**
   * With a `delimiter`, the prefixes one level down, each ending in the delimiter
   * (`'photos/2026/'`). Empty without one. They count toward `limit`.
   */
  folders: string[];
  cursor: string | undefined;
}

export interface BlobInfo extends BlobObject {
  contentType: string;
  metadata: Record<string, string>;
  /** The filename it downloads as, when it was stored with `downloadAs`. */
  downloadAs?: string;
  /** The `Content-Encoding` it was stored with, when it has one. */
  encoding?: string;
  /** The `Content-Language` it was stored with, when it has one. */
  language?: string;
  /** Hex, when it was written with `sha256`: the digest storage checked. */
  sha256?: string;
  /** Hex, when it was written with `sha1`. */
  sha1?: string;
}

/** What get() answers: the blob's facts and its bytes. */
export interface BlobDownload extends BlobInfo {
  /**
   * The bytes read: the whole object, or only `range` when a range was asked for. Always the bytes
   * as stored: an object with an `encoding` comes back still encoded, never decoded by the runtime.
   */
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

export interface SignedUploadUrlOptions extends PresentationOptions {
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
  /**
   * With `uploadId`: the url uploads this one part of a multipart upload started with
   * `multipart()`, rather than a whole object. 1 to 10000. Only `expiresIn` and `size` go with it:
   * how the object is stored was set when the upload started.
   */
  part?: number;
  /** The `uploadId` of the multipart upload `part` belongs to. */
  uploadId?: string;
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
 * Without options the destination carries the source's content type, cache-control, metadata,
 * download name, encoding and language. Storage rewrites them together or not at all, so when any
 * one is given the rest are read off the source first and sent back unchanged.
 */
export interface CopyOptions extends PresentationOptions {
  /** What the destination is stored as. Default: the source's. */
  contentType?: string;
  /** The `Cache-Control` the destination is stored with. Default: the source's. @see CacheOption */
  cache?: CacheOption;
  /** Replaces the source's metadata outright rather than merging into it; lowercase keys. Default: the source's. */
  metadata?: Record<string, string>;
}

/** What `multipart(path, options)` stores the object as, once the upload completes. */
export interface StartMultipartOptions extends PresentationOptions {
  /** @default 'application/octet-stream' */
  contentType?: string;
  /** The `Cache-Control` the object is stored with, overriding the bucket default. @see CacheOption */
  cache?: CacheOption;
  /** Printable ASCII values; keys are stored and read back lowercased, so write them lowercase. */
  metadata?: Record<string, string>;
}

/** One part that landed: what `complete()` takes back. */
export interface UploadedPart {
  partNumber: number;
  etag: string;
}

export interface UploadPartOptions {
  /** The part's exact length, for a stream whose size is not otherwise known. Required for a stream. */
  size?: number;
}

export interface CompleteMultipartOptions {
  /**
   * `false` refuses to complete if something is already at the path, with 'already_exists'. Storage
   * then discards the upload and its parts.
   */
  allowOverwrite?: boolean;
  /** An etag: refuses with 'conflict' if the object changed. Storage then discards the upload and its parts. */
  ifUnchanged?: string;
}

/**
 * A multipart upload, step by step: `uploadPart()` from as many requests as you like, then
 * `complete()` or `abort()`. Get one from `bucket.multipart(path)`, or back from
 * `bucket.multipart(path, uploadId)` in a later request.
 * @see node_modules/@upstash/blob/docs/uploads/large-files.mdx
 */
export interface MultipartHandle {
  readonly path: string;
  /** Opaque. Keep this value to resume or retry a completion, including across requests. */
  readonly uploadId: string;
  /**
   * Uploads part `partNumber` (1 to 10000). Every part but the last must be the same size, at least
   * 5 MiB, and the last no larger: storage refuses anything else at `complete()`. Sending a part
   * number again replaces it. Bodies are what `put()` takes; a stream needs `size`.
   */
  uploadPart(partNumber: number, body: PutBody, options?: UploadPartOptions): Promise<UploadedPart>;
  /** The parts that have landed so far, in order, with their sizes. Throws 'not_found' once the upload is gone. */
  parts(): Promise<Array<UploadedPart & { size: number }>>;
  /**
   * Joins the parts in part-number order. Retry with the original handle's uploadId and parts
   * after a lost response. An unrelated object with identical bytes is not a successful retry.
   */
  complete(parts: readonly UploadedPart[], options?: CompleteMultipartOptions): Promise<CompletedBlob>;
  /** Throws the upload and its parts away. An upload that is already gone is not an error. */
  abort(): Promise<void>;
}

/**
 * For `serve()`. Everything else comes from the request and from how the object was stored.
 * @see node_modules/@upstash/blob/docs/bucket/reading.mdx
 */
export interface ServeOptions {
  /** Added to every response `serve()` answers with, replacing a header of the same name. */
  headers?: HeadersInit;
  /** Answer with `Content-Disposition: attachment` and this filename, whatever the object was stored with. */
  downloadAs?: string;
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
  if (typeof name !== 'string') throw new BlobError('invalid_input', { message: 'downloadAs: expected a filename' });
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

/** The name an attachment disposition carries, preferring the RFC 8187 form attachmentDisposition writes. */
function downloadName(disposition: string | undefined): string | undefined {
  if (!disposition || !/^\s*attachment\s*(?:;|$)/i.test(disposition)) return undefined;
  const ext = /;\s*filename\*\s*=\s*([\w!#$%&+^`{}~.-]*)'[\w-]*'([^;\s]+)/i.exec(disposition);
  if (ext) {
    const [, charset = '', value = ''] = ext;
    try {
      if (charset.toLowerCase() === 'utf-8') return decodeURIComponent(value);
      return value.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    } catch {
      // A malformed ext-value: the plain filename is the fallback it was written next to.
    }
  }
  const plain = /;\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s"]+))/i.exec(disposition);
  if (!plain) return undefined;
  return plain[1] !== undefined ? plain[1].replace(/\\(.)/g, '$1') : plain[2];
}

// RFC 9110 5.6.2: a comma-separated list of tokens, which is what Content-Encoding and
// Content-Language both are.
const TOKEN_LIST = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:[ \t]*,[ \t]*[!#$%&'*+.^_`|~0-9A-Za-z-]+)*$/;

function tokenList(value: unknown, name: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!TOKEN_LIST.test(trimmed)) throw new BlobError('invalid_input', { message: `${name}: expected a value such as ${name === 'encoding' ? "'gzip'" : "'en'"}, got ${JSON.stringify(value)}` });
  return trimmed;
}

/** The headers downloadAs, encoding and language are stored as. */
function presentationHeaders(options: PresentationOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options.downloadAs !== undefined) headers['content-disposition'] = attachmentDisposition(options.downloadAs);
  if (options.encoding !== undefined) headers['content-encoding'] = tokenList(options.encoding, 'encoding');
  if (options.language !== undefined) headers['content-language'] = tokenList(options.language, 'language');
  return headers;
}

/** True when the bytes are in an encoding: then their leading bytes say nothing about the content type. */
function encoded(encoding: string | undefined): boolean {
  return encoding !== undefined && encoding.trim().toLowerCase() !== 'identity';
}

/** What a read reports back from how the object was stored, each field only when it was. */
function storedAs(head: BlobHead): Pick<BlobInfo, 'downloadAs' | 'encoding' | 'language' | 'sha256' | 'sha1'> {
  const name = downloadName(head.contentDisposition);
  return {
    ...(name !== undefined ? { downloadAs: name } : {}),
    ...(head.contentEncoding ? { encoding: head.contentEncoding } : {}),
    ...(head.contentLanguage ? { language: head.contentLanguage } : {}),
    ...(head.sha256 ? { sha256: head.sha256 } : {}),
    ...(head.sha1 ? { sha1: head.sha1 } : {}),
  };
}

// A multipart etag identifies the bytes, not the upload. Keep a per-upload marker in the
// object's metadata and in the handle id so a later request can recognise its own completion.
const MULTIPART_MARKER = 'upstash-multipart';
const MARKER_FORMAT = /^mp1-[0-9a-f]{32}$/;

function userMetadata(head: BlobHead): Record<string, string> {
  if (!/-\d+"?$/.test(head.etag) || !MARKER_FORMAT.test(head.metadata[MULTIPART_MARKER] ?? '')) return head.metadata;
  const { [MULTIPART_MARKER]: _marker, ...metadata } = head.metadata;
  return metadata;
}

function infoOf(blob: BlobObject, head: BlobHead): BlobInfo {
  return { ...blob, contentType: head.contentType, metadata: userMetadata(head), ...storedAs(head) };
}

// The digests storage checks on a PUT, each with the header it goes in and its length in bytes.
const DIGESTS = [
  { name: 'md5', header: 'content-md5', bytes: 16 },
  { name: 'sha1', header: 'x-amz-checksum-sha1', bytes: 20 },
  { name: 'sha256', header: 'x-amz-checksum-sha256', bytes: 32 },
] as const;

type DigestName = (typeof DIGESTS)[number]['name'];

/** The digest as storage checks it on a PUT: the raw bytes, base64. */
function digestBase64(value: unknown, name: string, length: number): string {
  let bytes: Uint8Array | undefined;
  if (typeof value === 'string') {
    if (value.length === length * 2 && /^[0-9a-f]+$/i.test(value)) bytes = Uint8Array.from(value.match(/../g)!, (h) => parseInt(h, 16));
  } else {
    // By tag rather than instanceof, so a digest made in another realm (a vm sandbox, a test
    // environment) is still recognised.
    const kind = Object.prototype.toString.call(value);
    if (kind === '[object ArrayBuffer]') bytes = new Uint8Array(value as ArrayBuffer);
    else if (kind === '[object Uint8Array]') bytes = value as Uint8Array;
  }
  if (bytes?.byteLength !== length) throw new BlobError('invalid_input', { message: `${name}: expected ${length * 2} hex characters or ${length} bytes` });
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * The one digest put() was given, as the header storage checks. Measured 2026-12-10: storage
 * refuses a PUT carrying two of them (400 InvalidRequest), whichever two, so more than one is
 * refused here, before any request, rather than as a request_failed.
 */
function digestHeader(options: PutOptions): { name: DigestName; header: string; value: string } | undefined {
  const given = DIGESTS.filter((d) => options[d.name] !== undefined);
  if (given.length > 1) throw new BlobError('invalid_input', { message: `${given.map((d) => d.name).join(' and ')}: storage checks one digest per write, so pass one` });
  const d = given[0];
  return d && { name: d.name, header: d.header, value: digestBase64(options[d.name], d.name, d.bytes) };
}

const MAX_PART_NUMBER = 10_000;

function partNumberOf(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_PART_NUMBER) {
    throw new BlobError('invalid_input', { message: `${name}: expected a whole number from 1 to ${MAX_PART_NUMBER}, got ${String(value)}` });
  }
  return value;
}

function uploadIdOf(value: unknown): { uploadId: string; marker?: string } {
  if (typeof value !== 'string' || !/^[\x21-\x7e]+$/.test(value)) throw new BlobError('invalid_input', { message: 'uploadId: expected the id multipart() returned' });
  // Bare storage ids (for example from listMultipartUploads) still work, but cannot prove a retry.
  const split = value.indexOf('.');
  const marker = value.slice(0, split);
  return split > 0 && MARKER_FORMAT.test(marker) && value.length > split + 1 ? { uploadId: value.slice(split + 1), marker } : { uploadId: value };
}

/** An HTTP date from a request header, or null when there is none or it does not parse. */
function requestDate(value: string | null): Date | null {
  if (!value) return null;
  // Round-trip all three HTTP-date forms. Date.parse alone accepts bare years and rolls
  // impossible dates into the next month. Obsolete formats also mean GMT, never local time.
  let date = value.trim();
  const asctime = /^(\w{3}) (\w{3}) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(date);
  if (asctime) date = `${asctime[1]}, ${asctime[3]!.replace(' ', '0')} ${asctime[2]} ${asctime[5]} ${asctime[4]} GMT`;
  const old = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(\w{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(date);
  if (old) {
    const latest = new Date().getUTCFullYear() + 50;
    const year = latest - ((latest - Number(old[4])) % 100);
    date = `${old[1]!.slice(0, 3)}, ${old[2]} ${old[3]} ${year} ${old[5]} GMT`;
  }
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toUTCString() === date ? parsed : null;
}

// Storage etags are ASCII. Strip nonmatching obs-text tags from mixed HTTP lists without
// splitting commas inside a quoted tag. Leave malformed and single values to conditionHeaders.
function requestEtags(value: string | null): string | null {
  if (!value || !value.includes(',') || !/[\x80-\xff]/.test(value)) return value;
  const tags = value.match(/(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"/g);
  if (!tags || tags.length < 2) return value;
  return tags.filter((tag) => !/[\x80-\xff]/.test(tag)).join(', ') || value;
}

// A failed client precondition is a 412; contention during a pinned internal read is not.
class ReadPreconditionFailed extends BlobError {}

// Workers otherwise compresses a body sent with a Content-Encoding header, so bytes stored already
// encoded would go out encoded twice. Other runtimes ignore the field.
const SEND_AS_IS = { encodeBody: 'manual' } as ResponseInit;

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
    const digest = digestHeader(options);
    const presentation = presentationHeaders(options);
    // A precondition and a whole-object digest hold for one PUT; parts would each need their own.
    const singlePutOnly = options.allowOverwrite === false || options.ifUnchanged !== undefined || digest !== undefined;
    if (options.multipart === true && singlePutOnly) {
      throw new BlobError('invalid_input', { message: 'multipart: allowOverwrite: false, ifUnchanged, md5, sha1 and sha256 are single-PUT only' });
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
        hint: 'allowOverwrite: false, ifUnchanged, md5, sha1 and sha256 are single-PUT only',
      });
    }

    if (allowed && encoded(presentation['content-encoding'])) {
      // Compressed bytes look like the compression format, not the content, so only the declared
      // type is checked against the list.
      checkContentType(contentType, undefined, allowed);
    } else if (allowed) {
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
      ...presentation,
    };

    // A zero-byte multipart upload is not a thing, and its stream has already been read.
    if (size > 0 && wantsMultipart(options.multipart, size) && !singlePutOnly) {
      return this.putMultipart(path, stream, size, objectHeaders, contentType);
    }

    const headers: Record<string, string> = { ...objectHeaders, 'content-length': String(size) };
    if (options.allowOverwrite === false) headers['if-none-match'] = '*';
    if (options.ifUnchanged !== undefined) headers['if-match'] = options.ifUnchanged;
    if (digest !== undefined) headers[digest.header] = digest.value;

    const sent = size === 0 ? undefined : sizedBody(stream, size);
    let res: Response;
    try {
      res = await this.r2.fetch({ method: 'PUT', path, headers, body: sent?.stream ?? new Uint8Array() });
    } catch (e) {
      throw unwrapBodyError(e, sent?.failure());
    }
    if (res.status === 412) {
      discard(res.body);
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
        discard(res.body);
        throw failure;
      }
      const error = await errorFromResponse(res);
      if (error.code === 'checksum_mismatch' && digest) throw new BlobError('checksum_mismatch', { message: `the body did not match its ${digest.name}` });
      throw error;
    }
    discard(res.body);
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
        discard(res.body);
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
    const read = await this.read(path, options);
    if (read.notModified) throw new BlobError('not_modified', { etag: read.notModified.get('etag') ?? undefined });
    return read.download;
  }

  /**
   * get() without the throw for a current copy, and with the raw head, which serve() answers from.
   * A 304's headers come back rather than an error, so serve() can repeat what storage sent with it.
   */
  private async read(path: string, options: GetOptions, method: 'GET' | 'HEAD' = 'GET'): Promise<{ download: BlobDownload; head: BlobHead; notModified?: undefined } | { notModified: Headers }> {
    const headers = conditionHeaders(options);
    // Range and If-Range apply only to GET. HEAD still evaluates the other preconditions.
    const range = method === 'GET' ? rangeHeader(options.range) : undefined;
    if (range !== undefined) headers.range = range;
    for (let attempt = 1; ; attempt++) {
      let res = await this.r2.fetch({ method, path, headers, rawBody: true });
      if (res.status === 304) {
        discard(res.body);
        return { notModified: res.headers };
      }
      if (res.status === 412) {
        discard(res.body);
        throw new ReadPreconditionFailed('conflict');
      }
      if (res.status === 416) {
        discard(res.body);
        // Storage does not say how long the object is, and a route answers a 416 with it.
        let size = unsatisfiedSize(res.headers.get('content-range'));
        if (size === undefined) {
          size = (await this.r2.head(path).catch(() => undefined))?.size;
          // If the fallback HEAD now covers the requested bytes, the object grew. Retry the
          // range rather than claiming the new size was the one that caused the 416.
          if (size && range) {
            const [start, end] = range.slice('bytes='.length).split('-');
            if (start ? Number(start) < size : Number(end) > 0) {
              if (attempt < 3) continue;
              size = undefined;
            }
          }
        }
        throw new BlobError('range_not_satisfiable', { message: `the range ${range} starts at or past the end of ${path}`, size });
      }
      if (!res.ok) throw await errorFromResponse(res);

      // Every runtime's fetch decodes a gzip, deflate or br body on its own and offers no way out on
      // Node, so bytes stored encoded would come back decoded, with a size, a range and an etag that
      // describe other bytes (measured 2026-12-10: Node and Bun both, and a range read decodes to
      // nothing). Storage can be asked to answer with another Content-Encoding, which no runtime
      // decodes, but then does not say what was stored; so the first answer says it, and a second
      // read of that same version, pinned by its etag, fetches the bytes. Only objects stored with
      // an encoding pay for it.
      // Conditions were checked on the first read. Keep its metadata even if someone rewrites
      // the same bytes (and thus the same etag) with different headers before the second read.
      const original = res.headers;
      const stored = original.get('content-encoding') ?? undefined;
      if (method === 'GET' && encoded(stored)) {
        const etag = res.headers.get('etag');
        discard(res.body);
        if (!etag) throw new BlobError('request_failed', { message: 'encoded object has no etag' });
        const pinned: Record<string, string> = { 'if-match': etag };
        if (range !== undefined) pinned.range = range;
        res = await this.r2.fetch({ method: 'GET', path, query: { 'response-content-encoding': 'identity' }, headers: pinned });
        if (res.status === 412) {
          discard(res.body);
          // Overwritten between the two reads: read the new version, from the top.
          if (attempt < 3) continue;
          throw new BlobError('conflict', { message: `${path} kept changing while it was read` });
        }
        if (!res.ok) throw await errorFromResponse(res);
      }

      try {
        const head = headFromHeaders(original);
        const part = res.status === 206 ? contentRange(res.headers.get('content-range')) : undefined;
        if (part && part.length !== head.size) throw new BlobError('request_failed', { message: 'storage answered a range whose length disagrees with its Content-Range' });
        const blob = this.r2.blobObject(path, part?.size ?? head.size, head.etag, head.uploadedAt);
        const body = res.body ?? new Blob([]).stream();
        return { head, download: { ...infoOf(blob, head), body, ...(part ? { range: { offset: part.offset, length: part.length } } : {}) } };
      } catch (error) {
        discard(res.body);
        throw error;
      }
    }
  }

  /** @see node_modules/@upstash/blob/docs/bucket/reading.mdx */
  async info(path: string): Promise<BlobInfo> {
    const head = await this.r2.head(path);
    if (!head) throw new BlobError('not_found', { message: `${path} not found` });
    return infoOf(this.r2.blobObject(path, head.size, head.etag, head.uploadedAt), head);
  }

  /**
   * Answers `request` with the file at `path`, the way a static file server would: ranges (206 and
   * 416), `If-Range`, the conditional requests (304 and 412), HEAD, and the headers the file was
   * stored with. A missing file is a 404 Response; any other storage error throws.
   * @see node_modules/@upstash/blob/docs/bucket/reading.mdx
   */
  async serve(request: Request, path: string, options: ServeOptions = {}): Promise<Response> {
    const disposition = options.downloadAs === undefined ? undefined : attachmentDisposition(options.downloadAs);
    const answer = (status: number, headers: Record<string, string>, body: ReadableStream<Uint8Array> | string | null = null): Response => {
      // Clone rather than iterate the overrides: this preserves separate Set-Cookie lines even
      // on Workers compatibility dates that predate Headers.getSetCookie().
      const h = new Headers(options.headers);
      for (const [name, value] of Object.entries(headers)) if (!h.has(name)) h.set(name, value);
      return new Response(body, { ...(h.has('content-encoding') ? SEND_AS_IS : {}), status, headers: h });
    };
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return answer(405, { allow: 'GET, HEAD' });

    // RFC 9110 13.2.2: If-Unmodified-Since only counts without If-Match, If-Modified-Since only
    // without If-None-Match.
    const req = request.headers;
    const ifMatch = requestEtags(req.get('if-match'));
    const ifNoneMatch = requestEtags(req.get('if-none-match'));
    const conditions: GetOptions = {
      ifMatch,
      ifUnmodifiedSince: ifMatch === null ? requestDate(req.get('if-unmodified-since')) : null,
      ifNoneMatch,
      ifModifiedSince: ifNoneMatch === null ? requestDate(req.get('if-modified-since')) : null,
    };
    const ifRange = req.get('if-range');
    // Two writes can share a Last-Modified second, so only a strong etag can safely resume.
    const range = ifRange === null || ifRange.startsWith('"') ? req.get('range') : null;

    let read: Awaited<ReturnType<Bucket['read']>>;
    try {
      try {
        read = await this.read(path, { ...conditions, range }, method);
      } catch (e) {
        // A range past the end is a 416 only for the version the client holds; for another one the
        // whole file is the answer, so the current version decides.
        if (!BlobError.is(e) || e.code !== 'range_not_satisfiable' || ifRange === null) throw e;
        read = await this.read(path, conditions);
        if (!read.notModified && ifRange === read.download.etag) {
          discard(read.download.body);
          // The file may have grown after the 416. Recheck the range on that version once.
          read = await this.read(path, { ...conditions, range });
        }
      }
      if (!read.notModified && read.download.range && ifRange !== null && ifRange !== read.download.etag) {
        // The client's part belongs to another version: the whole file, so two are never joined.
        discard(read.download.body);
        read = await this.read(path, conditions);
      }
    } catch (e) {
      if (!BlobError.is(e)) throw e;
      if (e.code === 'not_found') return answer(404, { 'content-type': 'text/plain; charset=utf-8' }, method === 'HEAD' ? null : 'Not found');
      if (e instanceof ReadPreconditionFailed) return answer(412, {});
      if (e.code === 'range_not_satisfiable') return answer(416, e.size === undefined ? {} : { 'content-range': `bytes */${e.size}` });
      // A request header the SDK cannot send on (a byte past ASCII in If-Match): the client's mistake.
      if (e.code === 'invalid_input') return answer(400, {});
      throw e;
    }

    if (read.notModified) {
      const headers: Record<string, string> = {};
      for (const name of ['etag', 'last-modified', 'cache-control']) {
        const value = read.notModified.get(name);
        if (value !== null) headers[name] = value;
      }
      return answer(304, headers);
    }
    const { download: file, head } = read;
    const headers: Record<string, string> = {
      'content-type': file.contentType,
      'content-length': String(file.range?.length ?? file.size),
      etag: file.etag,
      'last-modified': file.uploadedAt.toUTCString(),
      'accept-ranges': 'bytes',
      'cache-control': head.cacheControl ?? cacheControl(this.defaultCache, this.r2.visibility()),
    };
    const shownAs = disposition ?? head.contentDisposition;
    if (shownAs) headers['content-disposition'] = shownAs;
    if (head.contentEncoding) headers['content-encoding'] = head.contentEncoding;
    if (head.contentLanguage) headers['content-language'] = head.contentLanguage;
    if (file.range) headers['content-range'] = `bytes ${file.range.offset}-${file.range.offset + file.range.length - 1}/${file.size}`;
    if (method === 'HEAD') discard(file.body);
    return answer(file.range ? 206 : 200, headers, method === 'HEAD' ? null : file.body);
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
    if (options.delimiter !== undefined) {
      if (typeof options.delimiter !== 'string' || options.delimiter === '') throw new BlobError('invalid_input', { message: "delimiter: expected a separator such as '/'" });
      query.delimiter = options.delimiter;
    }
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
    const folders: string[] = [];
    for (const b of blocks(xml, 'CommonPrefixes')) {
      const prefix = tag(b, 'Prefix');
      if (prefix !== undefined) folders.push(decodeEntities(prefix));
    }
    const next = tag(xml, 'NextContinuationToken');
    return { blobs, folders, cursor: tag(xml, 'IsTruncated') === 'true' && next ? decodeEntities(next) : undefined };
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
    if (options.part !== undefined || options.uploadId !== undefined) {
      const partNumber = partNumberOf(options.part, 'part');
      const { uploadId } = uploadIdOf(options.uploadId);
      for (const name of ['contentType', 'cache', 'metadata', 'allowOverwrite', 'downloadAs', 'encoding', 'language'] as const) {
        if (options[name] !== undefined) {
          const hint = name === 'allowOverwrite' ? 'pass allowOverwrite to complete()' : `pass ${name} to multipart() when the upload starts`;
          throw new BlobError('invalid_input', { message: `${name}: not taken with part`, hint });
        }
      }
      const headers: Record<string, string> = {};
      if (options.size !== undefined) headers['content-length'] = String(parseSize(options.size, 'size'));
      const { url, expiresAt } = await this.r2.presign({ method: 'PUT', path, headers, expiresIn, part: { partNumber, uploadId } });
      return { url, headers, expiresAt };
    }
    // Resolved before the header is written, exactly as put() does it: visibility decides the
    // cache-control, and the credentials that carry it are not peekable until first fetched.
    await this.r2.credentials();
    const headers: Record<string, string> = {
      'content-type': safeContentType(options.contentType ?? 'application/octet-stream'),
      'cache-control': cacheControl(options.cache ?? this.defaultCache, this.r2.visibility()),
      ...metaHeaders(options.metadata),
      ...presentationHeaders(options),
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
      discard(res.body);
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
   * Starts a multipart upload to send step by step, from as many requests as you like: a part per
   * request, from a CLI or a browser through `signedUploadUrl(path, { uploadId, part })`, resumable
   * after a crash. `put()` already does all of this for one body in one call.
   * @see node_modules/@upstash/blob/docs/uploads/large-files.mdx
   */
  multipart(path: string, options?: StartMultipartOptions): Promise<MultipartHandle>;
  /**
   * The upload `uploadId` names, to carry on with in another request. No request is made: a wrong
   * or finished id fails at the first call that uses it, with 'not_found'.
   * @see node_modules/@upstash/blob/docs/uploads/large-files.mdx
   */
  multipart(path: string, uploadId: string): Promise<MultipartHandle>;
  async multipart(path: string, optionsOrId: StartMultipartOptions | string = {}): Promise<MultipartHandle> {
    encodeKey(path);
    if (typeof optionsOrId === 'string') return this.handle(path, optionsOrId);
    const options = optionsOrId ?? {};
    const presentation = presentationHeaders(options);
    // Resolved before the header is written, as put() does: visibility decides the cache-control.
    await this.r2.credentials();
    const headers: Record<string, string> = {
      'content-type': options.contentType ?? 'application/octet-stream',
      'cache-control': cacheControl(options.cache ?? this.defaultCache, this.r2.visibility()),
      ...metaHeaders(options.metadata),
      ...presentation,
    };
    const key = `x-amz-meta-${MULTIPART_MARKER}`;
    if (Object.hasOwn(headers, key)) throw new BlobError('invalid_input', { message: `metadata.${MULTIPART_MARKER} is reserved for multipart uploads` });
    const marker = `mp1-${crypto.randomUUID().replaceAll('-', '')}`;
    headers[key] = marker;
    const uploadId = await this.r2.createMultipart(path, headers);
    return this.handle(path, `${marker}.${uploadId}`);
  }

  private handle(path: string, id: string): MultipartHandle {
    const r2 = this.r2;
    const { uploadId, marker } = uploadIdOf(id);
    return {
      path,
      uploadId: id,
      async uploadPart(partNumber, body, options = {}) {
        const n = partNumberOf(partNumber, 'partNumber');
        const sent = await partBody(body, options.size);
        let res: Response;
        try {
          // Bytes and a Blob are retried like the parts put() sends; a stream is sent once.
          res = await r2.fetch({ method: 'PUT', path, query: { partNumber: String(n), uploadId }, headers: { 'content-length': String(sent.size) }, body: sent.body });
        } catch (e) {
          throw unwrapBodyError(e, sent.failure?.());
        }
        if (!res.ok) {
          const failure = sent.failure?.();
          if (BlobError.is(failure)) {
            discard(res.body);
            throw failure;
          }
          throw await errorFromResponse(res);
        }
        discard(res.body);
        const etag = res.headers.get('etag');
        if (!etag) throw new BlobError('request_failed', { message: `part ${n} landed without an etag`, status: 502 });
        return { partNumber: n, etag };
      },
      async parts() {
        return (await r2.listParts(path, uploadId)).map((p) => ({ partNumber: p.n, etag: p.etag, size: p.size }));
      },
      async complete(parts, options = {}) {
        if (!Array.isArray(parts) || parts.length === 0) throw new BlobError('invalid_input', { message: 'complete(parts): expected the parts uploadPart() returned' });
        const seen = new Set<number>();
        const list = Array.from(parts, (p) => {
          const n = partNumberOf(p?.partNumber, 'partNumber');
          if (seen.has(n)) throw new BlobError('invalid_input', { message: `complete(parts): part ${n} is listed twice` });
          seen.add(n);
          if (typeof p.etag !== 'string' || !p.etag) throw new BlobError('invalid_input', { message: `complete(parts): part ${n} has no etag` });
          return { n, etag: p.etag };
        });
        const headers: Record<string, string> = {};
        if (options.allowOverwrite === false) headers['if-none-match'] = '*';
        if (options.ifUnchanged !== undefined) headers['if-match'] = options.ifUnchanged;
        let etag: string;
        try {
          etag = await r2.completeMultipart(path, uploadId, list, headers, true);
        } catch (e) {
          // Measured 2026-12-10: a refused precondition ends the upload; its parts are gone too.
          if (BlobError.is(e) && e.code === 'conflict' && Object.keys(headers).length) {
            const hint = 'storage discarded the upload and its parts';
            if (options.allowOverwrite !== false) throw new BlobError('conflict', { hint });
            const head = await r2.head(path).catch(() => undefined);
            throw new BlobError('already_exists', { message: `${path} already exists`, hint, etag: head?.etag, size: head?.size });
          }
          // A gone upload could also have been aborted or refused. Check both the upload and its parts.
          if (marker && BlobError.is(e) && e.code === 'not_found') {
            const expected = multipartEtag(list);
            const head = expected === undefined ? undefined : await r2.head(path);
            if (head && head.metadata[MULTIPART_MARKER] === marker && head.etag.replace(/^"|"$/g, '') === expected) {
              return { ...r2.blobObject(path, head.size, head.etag, head.uploadedAt), contentType: head.contentType };
            }
          }
          throw e;
        }
        // Storage answers a completion with the etag alone; the size and type are the object's.
        const head = await r2.head(path);
        if (!head) throw new BlobError('not_found', { message: `${path} was not found after completing it` });
        // An overwrite can land between the completion and HEAD, even one with the same bytes.
        if (!etag || etag.replace(/^"|"$/g, '') !== head.etag.replace(/^"|"$/g, '') || (marker && head.metadata[MULTIPART_MARKER] !== marker)) {
          throw new BlobError('conflict', { message: `${path} changed after the upload completed` });
        }
        return { ...r2.blobObject(path, head.size, head.etag, head.uploadedAt), contentType: head.contentType };
      },
      async abort() {
        await r2.abortMultipart(path, uploadId);
      },
    };
  }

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
    await this.r2.abortMultipart(upload.path, uploadIdOf(upload.uploadId).uploadId);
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
    const given = presentationHeaders(options);
    if (options.contentType !== undefined || options.cache !== undefined || options.metadata !== undefined || Object.keys(given).length > 0) {
      // REPLACE rewrites content-type, cache-control, the disposition, encoding and language, and
      // metadata as one; storage cannot change one and keep the rest, so the rest is read off the
      // source and sent back as it was.
      const src = await this.r2.head(from);
      if (!src) throw new BlobError('not_found', { message: `${from} not found` });
      if (!src.etag) throw new BlobError('request_failed', { message: 'copy source has no etag' });
      headers['x-amz-copy-source-if-match'] = src.etag;
      headers['x-amz-metadata-directive'] = 'REPLACE';
      headers['content-type'] = options.contentType ?? src.contentType;
      headers['cache-control'] =
        options.cache !== undefined ? cacheControl(options.cache, this.r2.visibility()) : (src.cacheControl ?? cacheControl(this.defaultCache, this.r2.visibility()));
      const kept: Record<string, string | undefined> = { 'content-disposition': src.contentDisposition, 'content-encoding': src.contentEncoding, 'content-language': src.contentLanguage };
      for (const [name, value] of Object.entries({ ...kept, ...given })) if (value) headers[name] = value;
      Object.assign(headers, metaHeaders(options.metadata ?? userMetadata(src)));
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
   * @see node_modules/@upstash/blob/docs/bucket/writing.mdx
   */
  async move(from: string, to: string, options: CopyOptions = {}): Promise<BlobObject> {
    const blob = await this.copy(from, to, options);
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
      let kept: PresentationOptions = {};
      try {
        // Unlike get(), JSON needs the decoded document. Leave fetch's native decompression on
        // (including Brotli on runtimes without a Brotli DecompressionStream).
        const response = await this.r2.fetch({ method: 'GET', path });
        if (!response.ok) throw await errorFromResponse(response);
        const text = await response.text();
        const head = headFromHeaders(response.headers);
        const res = storedAs(head);
        // An object that exists but is empty reads as null: there is no JSON document in it either
        // way, so the callback is handed the same "nothing here yet" both times.
        prev = text.length ? (JSON.parse(text) as T) : null;
        etag = head.etag;
        metadata = userMetadata(head);
        // The document is written back uncompressed, so only the filename and language carry over.
        // A value another tool stored that put() would refuse is dropped rather than failing every attempt.
        kept = Object.fromEntries(
          Object.entries({ downloadAs: res.downloadAs, language: res.language }).filter(([k, v]) => {
            try {
              presentationHeaders({ [k]: v });
              return v !== undefined;
            } catch {
              return false;
            }
          }),
        );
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
          ...kept,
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
