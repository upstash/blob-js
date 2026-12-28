import { BlobError } from '../shared/errors.ts';
import { telemetryHeaders } from '../shared/telemetry.ts';
import type { BlobObject } from '../shared/types.ts';
import type { CacheOption } from '../shared/units.ts';
import { credentialCacheFor, waitMs, type CredentialCache, type TempCredentials } from './credentials.ts';
import { blocks, decodeEntities, encodeKey, escapeXml, presignableKey, tag } from './keys.ts';
import { signHeaders } from './sigv4.ts';
import { AGENT_URL, DOMAIN_SUFFIX } from './token.ts';

// Cancelling a tee branch waits for its sibling, which a fetch wrapper may not read until we return.
export function discard(body: ReadableStream | null): void {
  void body?.cancel().catch(() => {});
}

export interface R2RequestInit {
  method: string;
  path?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  /** Keep the stored bytes on runtimes that support disabling decompression. */
  rawBody?: boolean;
  signal?: AbortSignal;
}

export interface BlobHead {
  size: number;
  etag: string;
  contentType: string;
  /** Verbatim from storage; absent when the object was stored without one. */
  cacheControl?: string;
  /** Verbatim from storage, like cacheControl. */
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  /** Hex, when the object was written with one: storage reports the digest it checked. */
  sha256?: string;
  sha1?: string;
  metadata: Record<string, string>;
  uploadedAt: Date;
}

export interface MultipartUpload {
  path: string;
  uploadId: string;
  initiatedAt: Date;
}

export interface PresignInit {
  method: 'GET' | 'PUT';
  path: string;
  /** Seconds. Capped at MAX_PRESIGN_SECONDS, since the agent refuses anything longer. */
  expiresIn: number;
  /** PUT only: pinned into the signature, so the request must send exactly these. */
  headers?: Record<string, string>;
  /** GET only: response-content-disposition and response-content-type. */
  query?: Record<string, string>;
  /** PUT only: signs one part of a multipart upload rather than the object. */
  part?: { partNumber: number; uploadId: string };
}

export interface Presigned {
  url: string;
  expiresAt: Date;
}

/** The agent refuses a longer url: it is also how long one outlives a suspension or a password rotation. */
export const MAX_PRESIGN_SECONDS = 600;

/**
 * How the server SDK retries a failed request: a 5xx, a 429 or a dropped connection on a request
 * that is safe to send twice, a signing call, and a credential the service asked to wait for.
 * `false` sends everything once.
 * @see node_modules/@upstash/blob/docs/bucket/connecting.mdx
 */
export type RetryConfig =
  | false
  | {
      /**
       * Retries after the first attempt.
       * @default 2 for object and signing requests, 3 for a credential the service asked to wait for
       */
      retries?: number;
      /**
       * Milliseconds to wait before retry `retryCount`, counted from 0. A Retry-After from the
       * service wins over it.
       * @default full jitter, doubling from 200 ms and capped at 4 s; 2 s for a credential
       */
      backoff?: (retryCount: number) => number;
    };

/** RetryConfig with the shorthand resolved, so every retry loop reads the same two fields. */
export interface RetryPolicy {
  retries?: number;
  backoff?: (retryCount: number) => number;
}

export function retryPolicy(options: RetryConfig | undefined): RetryPolicy {
  if (options === undefined) return {};
  if (options === false) return { retries: 0 };
  if (typeof options !== 'object' || options === null) throw new TypeError('retry: expected false or { retries, backoff }');
  const { retries, backoff } = options;
  if (retries !== undefined && !(Number.isSafeInteger(retries) && retries >= 0)) throw new TypeError(`retry.retries: expected a whole number of 0 or more, got ${String(retries)}`);
  if (backoff !== undefined && typeof backoff !== 'function') throw new TypeError('retry.backoff: expected a function');
  return { retries, backoff };
}

const RETRIABLE_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);
const RETRY_ATTEMPTS = 3;
// R2 answers a temporary credential that has expired with a 403 naming it, which is indistinguishable
// from a signature error unless the body is read.
const CREDENTIAL_REJECTED = /ExpiredToken|InvalidAccessKeyId|TokenRefreshRequired/;
const PRESIGN_TIMEOUT_MS = 10_000;

export class R2 {
  private readonly creds: CredentialCache;
  private readonly hostname: string;

  constructor(
    readonly bucketId: string,
    private readonly token: string,
    /** The bucket's public DNS label, carried in the token. */
    hashForDomain: string,
    /** The bucket password: the HMAC key for completion tokens. Never leaves the server. */
    readonly signingSecret: string,
    readonly defaultCache: CacheOption | undefined,
    private readonly enableTelemetry = true,
    private readonly retry: RetryPolicy = {},
  ) {
    this.creds = credentialCacheFor(token, enableTelemetry);
    this.hostname = `${hashForDomain}.${DOMAIN_SUFFIX}`;
  }

  credentials(): Promise<TempCredentials> {
    return this.creds.get(this.retry);
  }

  /**
   * What the credentials response says, else public. The bucket is the only one who knows: the
   * token carries no visibility bit. Read after `credentials()` has resolved, which every request
   * does before it writes a header or builds a BlobObject.
   */
  visibility(): 'public' | 'private' {
    return this.creds.peek()?.visibility ?? 'public';
  }

  /** Undefined on a private bucket: nothing serves its objects over the public host. */
  publicUrl(path: string): string | undefined {
    if (this.visibility() === 'private') return undefined;
    return `https://${this.hostname}/${encodeKey(path)}`;
  }

  blobObject(path: string, size: number, etag: string, uploadedAt: Date): BlobObject {
    const url = this.publicUrl(path);
    if (url === undefined) return { path, size, etag, uploadedAt };
    return { path, url, versionedUrl: `${url}?v=${encodeURIComponent(etag)}`, size, etag, uploadedAt };
  }

  async objectUrl(path?: string, query?: Record<string, string>): Promise<string> {
    const c = await this.creds.get(this.retry);
    const url = new URL(`${c.endpoint}/${c.bucket}${path === undefined ? '' : '/' + encodeKey(path)}`);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    return url.toString();
  }

  /**
   * A 5xx, a 429 and a dropped connection are retried for the verbs that can be sent twice safely;
   * multipart complete and the batch delete are POSTs and are not among them. A streamed body is
   * never retried either: it has already been read once.
   */
  async fetch(init: R2RequestInit): Promise<Response> {
    const streaming = init.body instanceof ReadableStream;
    const attempts = !streaming && RETRIABLE_METHODS.has(init.method.toUpperCase()) ? this.attempts() : 1;
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      let signedWith: TempCredentials;
      try {
        [res, signedWith] = await this.send(init);
      } catch (e) {
        // A BlobError here came from minting a credential, which has its own retry policy and its
        // own verdict; only a dropped connection is this loop's to retry.
        if (BlobError.is(e) || attempt >= attempts || init.signal?.aborted) throw e;
        await sleep(this.wait(attempt, null), init.signal);
        if (init.signal?.aborted) throw init.signal.reason;
        continue;
      }
      if (res.status === 403 && !refreshed && !streaming) {
        // A HEAD carries no body to name the reason, so a credential that has visibly run out counts
        // as the same finding: re-mint once and ask again.
        const outlived = (this.creds.peek()?.expiresAt ?? Infinity) * 1000 <= Date.now();
        const text = res.body ? await res.text() : '';
        if (outlived || CREDENTIAL_REJECTED.test(text)) {
          refreshed = true;
          this.creds.invalidate(signedWith);
          continue;
        }
        return new Response(text, { status: res.status, statusText: res.statusText, headers: { 'content-type': res.headers.get('content-type') ?? 'application/xml' } });
      }
      if (attempt < attempts && (res.status === 429 || res.status >= 500) && !init.signal?.aborted) {
        discard(res.body);
        await sleep(this.wait(attempt, res.headers.get('retry-after')), init.signal);
        if (init.signal?.aborted) throw init.signal.reason;
        continue;
      }
      return res;
    }
  }

  private async send(init: R2RequestInit): Promise<[Response, TempCredentials]> {
    const c = await untilAborted(this.creds.get(this.retry), init.signal);
    const url = await this.objectUrl(init.path, init.query);
    const headers = await signHeaders(
      { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: c.sessionToken, region: c.region },
      { method: init.method, url, headers: init.headers },
    );
    // Fetch otherwise negotiates compression, which can omit Content-Length and weaken ETags.
    // Object reads need the stored representation for size checks and conditional writes.
    if (init.method.toUpperCase() === 'GET' || init.method.toUpperCase() === 'HEAD') headers['accept-encoding'] = 'identity';
    const body = init.body ?? undefined;
    const extra: RequestInit & { duplex?: 'half'; decompress?: boolean } = {};
    if (body instanceof ReadableStream) extra.duplex = 'half';
    // Bun's own switch, ignored elsewhere: a body stored encoded is read again as stored (see get),
    // and without it Bun logs a decompression error for the first answer it is cancelled on.
    if (init.rawBody && init.method.toUpperCase() === 'GET') extra.decompress = false;
    return [await fetch(url, { method: init.method, headers, body, signal: init.signal, ...extra }), c];
  }

  /**
   * A url for one operation on one object, signed by the agent. Never signed here: R2 derives a
   * temporary credential's secret from its session token, and a url has to carry that token, so a
   * url signed with it would hand its holder every object in the bucket until the credential expires.
   * The agent signs with a key no url reveals, and the url does the one operation it names.
   */
  async presign(init: PresignInit): Promise<Presigned> {
    presignableKey(init.path);
    const body = JSON.stringify({
      method: init.method,
      key: init.path,
      expiresIn: Math.min(MAX_PRESIGN_SECONDS, Math.max(1, Math.floor(init.expiresIn))),
      ...(init.headers && Object.keys(init.headers).length ? { headers: init.headers } : {}),
      ...(init.query && Object.keys(init.query).length ? { query: init.query } : {}),
      ...(init.part ?? {}),
    });
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${AGENT_URL}/v1/presign`, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', ...(this.enableTelemetry ? telemetryHeaders() : {}) },
          body,
          signal: AbortSignal.timeout(PRESIGN_TIMEOUT_MS),
        });
      } catch (e) {
        // A hung agent is not asked again: three timeouts would hold a serverless begin for 30 s.
        const timedOut = (e as Error)?.name === 'TimeoutError';
        if (timedOut || attempt >= this.attempts()) throw new BlobError('request_failed', { message: 'could not reach the signing service', status: 502, cause: e });
        await sleep(this.wait(attempt, null));
        continue;
      }
      // Signing has no side effect, so every 429 and 5xx is safe to ask again.
      if (attempt < this.attempts() && (res.status === 429 || res.status >= 500)) {
        discard(res.body);
        await sleep(this.wait(attempt, res.headers.get('retry-after')));
        continue;
      }
      return presignedFrom(res);
    }
  }

  private attempts(): number {
    return (this.retry.retries ?? RETRY_ATTEMPTS - 1) + 1;
  }

  private wait(attempt: number, retryAfter: string | null): number {
    if (!this.retry.backoff) return backoff(attempt, retryAfter);
    const secs = retryAfter ? Number(retryAfter) : NaN;
    return Number.isFinite(secs) && secs >= 0 ? backoff(attempt, retryAfter) : waitMs(this.retry.backoff(attempt - 1));
  }

  async head(path: string): Promise<BlobHead | undefined> {
    const res = await this.fetch({ method: 'HEAD', path });
    discard(res.body);
    if (res.status === 404) return undefined;
    if (!res.ok) throw await errorFromResponse(res);
    return headFromHeaders(res.headers);
  }

  async createMultipart(path: string, headers: Record<string, string>): Promise<string> {
    const res = await this.fetch({ method: 'POST', path, query: { uploads: '' }, headers });
    const xml = await res.text();
    if (!res.ok) throw errorFromBody(res.status, xml);
    const id = tag(xml, 'UploadId');
    if (!id) throw new BlobError('request_failed', { message: 'CreateMultipartUpload returned no upload id', status: 502 });
    return decodeEntities(id);
  }

  async listParts(path: string, uploadId: string): Promise<{ n: number; etag: string; size: number }[]> {
    const out: { n: number; etag: string; size: number }[] = [];
    let marker: string | undefined;
    for (;;) {
      const query: Record<string, string> = { uploadId, 'max-parts': '1000' };
      if (marker) query['part-number-marker'] = marker;
      const res = await this.fetch({ method: 'GET', path, query });
      const xml = await res.text();
      if (!res.ok) throw errorFromBody(res.status, xml);
      for (const b of blocks(xml, 'Part')) {
        out.push({ n: Number(tag(b, 'PartNumber')), etag: decodeEntities(tag(b, 'ETag') ?? ''), size: Number(tag(b, 'Size') ?? 0) });
      }
      if (tag(xml, 'IsTruncated') !== 'true') break;
      marker = tag(xml, 'NextPartNumberMarker');
      if (!marker) break;
    }
    return out;
  }

  /** Every multipart upload started and neither completed nor aborted. Nothing else can see them. */
  async listMultipartUploads(prefix?: string): Promise<MultipartUpload[]> {
    const out: MultipartUpload[] = [];
    let keyMarker: string | undefined;
    let idMarker: string | undefined;
    for (;;) {
      const query: Record<string, string> = { uploads: '', 'max-uploads': '1000' };
      if (prefix) query.prefix = prefix;
      if (keyMarker) query['key-marker'] = keyMarker;
      if (idMarker) query['upload-id-marker'] = idMarker;
      const res = await this.fetch({ method: 'GET', query });
      const xml = await res.text();
      if (!res.ok) throw errorFromBody(res.status, xml);
      for (const b of blocks(xml, 'Upload')) {
        const key = tag(b, 'Key');
        const id = tag(b, 'UploadId');
        if (key === undefined || id === undefined) continue;
        out.push({ path: decodeEntities(key), uploadId: decodeEntities(id), initiatedAt: new Date(tag(b, 'Initiated') ?? 0) });
      }
      if (tag(xml, 'IsTruncated') !== 'true') break;
      const nextKey = tag(xml, 'NextKeyMarker');
      const nextId = tag(xml, 'NextUploadIdMarker');
      // The markers are sent back verbatim, so a key carrying &, < or > has to be decoded first or
      // the next page repeats this one forever.
      keyMarker = nextKey === undefined ? undefined : decodeEntities(nextKey);
      idMarker = nextId === undefined ? undefined : decodeEntities(nextId);
      if (!keyMarker) break;
    }
    return out;
  }

  /**
   * `explainParts` turns storage's refusal of the parts themselves into 'invalid_input' saying which
   * rule they broke, for parts a caller cut rather than the SDK.
   */
  async completeMultipart(path: string, uploadId: string, parts: { n: number; etag: string }[], headers: Record<string, string> = {}, explainParts = false): Promise<string> {
    const body =
      '<CompleteMultipartUpload>' +
      [...parts]
        .sort((a, b) => a.n - b.n)
        .map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
        .join('') +
      '</CompleteMultipartUpload>';
    const res = await this.fetch({ method: 'POST', path, query: { uploadId }, headers: { 'content-type': 'application/xml', ...headers }, body });
    const xml = await res.text();
    if (!res.ok) throw (explainParts && partsRefused(xml)) || errorFromBody(res.status, xml);
    // A 200 can still carry an error document.
    const code = tag(xml, 'Code');
    if (code) throw (explainParts && partsRefused(xml)) || errorFromBody(500, xml);
    return decodeEntities(tag(xml, 'ETag') ?? '');
  }

  async abortMultipart(path: string, uploadId: string): Promise<void> {
    const res = await this.fetch({ method: 'DELETE', path, query: { uploadId } });
    discard(res.body);
    if (!res.ok && res.status !== 404) throw await errorFromResponse(res);
  }
}

async function presignedFrom(res: Response): Promise<Presigned> {
  const body = (await res.json().catch(() => undefined)) as { url?: unknown; expiresAt?: unknown; error?: unknown } | undefined;
  const reason = typeof body?.error === 'string' ? body.error : undefined;
  // 413 is a request body over the agent's cap, which only oversized metadata reaches.
  if (res.status === 400 || res.status === 413) {
    throw new BlobError('invalid_input', { message: `the signing service refused the request: ${reason ?? (res.status === 413 ? 'body too large' : 'bad request')}` });
  }
  // A 401 or 403 reason is the bucket owner's billing notice (suspended, read-only), and an upload
  // route hands e.message to its end users, so it rides on cause, which toJSON() never sends.
  if (res.status === 401) throw new BlobError('unauthorized', { message: 'the bucket token was rejected', cause: reason });
  if (res.status === 403) throw new BlobError('forbidden', { message: 'Upstash refused to sign a url for this bucket', cause: reason });
  if (res.status === 429) throw new BlobError('rate_limited', { message: 'presign requests are rate limited' });
  if (!res.ok) throw new BlobError('request_failed', { message: `presign request failed with ${res.status}${reason ? `: ${reason}` : ''}`, status: 502 });

  // The url is handed to whoever the caller gives it to; refuse anything but R2 over https.
  let url: URL | undefined;
  try {
    url = typeof body?.url === 'string' ? new URL(body.url) : undefined;
  } catch {
    url = undefined;
  }
  const expiresAt = body?.expiresAt;
  if (!url || url.protocol !== 'https:' || !url.hostname.endsWith('.r2.cloudflarestorage.com') || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    throw new BlobError('request_failed', { message: 'the signing service answered with an unexpected url', status: 502 });
  }
  return { url: body!.url as string, expiresAt: new Date(expiresAt * 1000) };
}

/**
 * Stops waiting on `p` when `signal` aborts, without cancelling it: a credential fetch is shared by
 * every request on the token, and the others still want its answer.
 */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Resolves early when `signal` aborts, so a cancelled request does not wait out its backoff. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((r) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      r();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Full jitter, doubling from `base` ms per attempt and capped at 4 s; a Retry-After wins when given. */
export function backoff(attempt: number, retryAfter: string | null, base = 200): number {
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 10_000);
  }
  return Math.floor(Math.random() * Math.min(4_000, base * 2 ** attempt));
}

export function headFromHeaders(h: Headers): BlobHead {
  const length = h.get('content-length');
  const size = length !== null && /^\d+$/.test(length) ? Number(length) : NaN;
  if (!Number.isSafeInteger(size)) {
    throw new BlobError('request_failed', { message: 'storage returned a missing or invalid Content-Length' });
  }
  const metadata: Record<string, string> = {};
  h.forEach((v, k) => {
    if (k.startsWith('x-amz-meta-')) metadata[k.slice(11)] = v;
  });
  const lm = h.get('last-modified');
  return {
    size,
    etag: h.get('etag') ?? '',
    contentType: h.get('content-type') ?? 'application/octet-stream',
    cacheControl: h.get('cache-control') ?? undefined,
    ...optional('contentDisposition', h.get('content-disposition')),
    ...optional('contentEncoding', h.get('content-encoding')),
    ...optional('contentLanguage', h.get('content-language')),
    ...optional('sha256', digestHex(h.get('x-amz-checksum-sha256'), 32)),
    ...optional('sha1', digestHex(h.get('x-amz-checksum-sha1'), 20)),
    metadata,
    uploadedAt: lm ? new Date(lm) : new Date(),
  };
}

// Absent rather than undefined, so a record without them compares equal to one built before they existed.
function optional<K extends string>(key: K, value: string | null | undefined): { [P in K]?: string } {
  return value ? ({ [key]: value } as { [P in K]?: string }) : {};
}

/** A checksum header is the digest base64; the SDK hands digests out as hex, the form put() takes. */
function digestHex(value: string | null, length: number): string | undefined {
  if (!value) return undefined;
  let binary: string;
  try {
    binary = atob(value.trim());
  } catch {
    return undefined;
  }
  if (binary.length !== length) return undefined;
  let out = '';
  for (let i = 0; i < binary.length; i++) out += binary.charCodeAt(i).toString(16).padStart(2, '0');
  return out;
}

// Measured 2026-12-10: parts under 5 MiB are EntityTooSmall, unequal parts or a last part larger
// than the rest InvalidPart "All non-trailing parts must have the same length", and a part number or
// etag that did not land InvalidPart "One or more of the specified parts could not be found". The
// upload survives all three, so the caller can fix the list and complete again.
const PART_RULES = 'every part but the last must be the same size, at least 5 MiB, and the last no larger';

function partsRefused(xml: string): BlobError | undefined {
  const code = tag(xml, 'Code');
  const message = tag(xml, 'Message') ?? '';
  const cause = message ? new Error(message) : undefined;
  if (code === 'EntityTooSmall') return new BlobError('invalid_input', { message: 'storage refused the parts: one before the last is under 5 MiB', hint: PART_RULES, cause });
  if (code === 'InvalidPart' && /same length/i.test(message)) return new BlobError('invalid_input', { message: 'storage refused the parts: they are not the same size', hint: PART_RULES, cause });
  if (code === 'InvalidPart' || code === 'InvalidPartOrder') {
    return new BlobError('invalid_input', { message: 'storage refused the parts: one of them did not land for this upload, or its etag is not the one it landed with', cause });
  }
  return undefined;
}

export async function errorFromResponse(res: Response): Promise<BlobError> {
  const text = await res.text().catch(() => '');
  return errorFromBody(res.status, text);
}

export function errorFromBody(status: number, xml: string): BlobError {
  const code = tag(xml, 'Code');
  const message = tag(xml, 'Message');
  if (status === 404 || code === 'NoSuchKey' || code === 'NoSuchUpload') return new BlobError('not_found');
  if (status === 412 || code === 'PreconditionFailed') return new BlobError('conflict');
  if (status === 401) return new BlobError('unauthorized');
  if (status === 403 && code && CREDENTIAL_REJECTED.test(code)) {
    return new BlobError('unauthorized', { message: 'storage refused the temporary credential', hint: 'it expired mid-request; the SDK re-mints and retries once' });
  }
  if (status === 403) return new BlobError('signature_mismatch');
  if (status === 429 || code === 'SlowDown' || code === 'TooManyRequests') return new BlobError('rate_limited', { message: 'storage rate limited the request' });
  if (status === 503) return new BlobError('not_ready');
  if (status === 413 || code === 'EntityTooLarge') return new BlobError('too_large');
  if (code === 'BadDigest') return new BlobError('checksum_mismatch');
  return new BlobError('request_failed', {
    // Storage's own message is for whoever debugs the app, not for a user it would be shown to.
    message: `storage responded ${status}${code ? ` ${code}` : ''}`,
    status: status >= 500 ? 502 : status,
    cause: message ? new Error(message) : undefined,
  });
}
