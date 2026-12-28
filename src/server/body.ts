import { BlobError } from '../shared/errors.ts';
import { SNIFF_BYTES } from './sniff.ts';

export type PutBody = Request | Blob | ArrayBuffer | ArrayBufferView | string | ReadableStream<Uint8Array>;

export interface ResolvedBody {
  stream: ReadableStream<Uint8Array>;
  /** Undefined when the length is unknown up front. */
  size: number | undefined;
  contentType: string | undefined;
}

const enc = new TextEncoder();

function fromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      if (bytes.byteLength) c.enqueue(bytes);
      c.close();
    },
  });
}

export function resolveBody(body: PutBody): ResolvedBody {
  if (body instanceof Request) {
    if (body.body === null || body.bodyUsed) throw new BlobError('empty_body', { message: 'the request has no body' });
    const len = body.headers.get('content-length');
    const size = len !== null && /^\d+$/.test(len) ? Number(len) : undefined;
    return { stream: body.body, size, contentType: body.headers.get('content-type') ?? undefined };
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return { stream: body.stream() as ReadableStream<Uint8Array>, size: body.size, contentType: body.type || undefined };
  }
  if (typeof body === 'string') {
    const bytes = enc.encode(body);
    return { stream: fromBytes(bytes), size: bytes.byteLength, contentType: undefined };
  }
  if (body instanceof ArrayBuffer) return { stream: fromBytes(new Uint8Array(body)), size: body.byteLength, contentType: undefined };
  if (ArrayBuffer.isView(body)) {
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return { stream: fromBytes(bytes), size: bytes.byteLength, contentType: undefined };
  }
  if (body instanceof ReadableStream) return { stream: body, size: undefined, contentType: undefined };
  throw new TypeError('put() body must be a Request, Blob, ArrayBuffer, typed array, string or ReadableStream');
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Reads up to SNIFF_BYTES, then hands back a stream that replays them ahead of the rest. */
export async function peek(stream: ReadableStream<Uint8Array>): Promise<{ head: Uint8Array; stream: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  let ended = false;
  while (got < SNIFF_BYTES) {
    const { value, done } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    chunks.push(value);
    got += value.byteLength;
  }
  const buffered = concat(chunks);
  const replay = new ReadableStream<Uint8Array>({
    start(c) {
      if (buffered.byteLength) c.enqueue(buffered);
      if (ended) c.close();
    },
    async pull(c) {
      const { value, done } = await reader.read();
      if (done) c.close();
      else c.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { head: buffered.subarray(0, SNIFF_BYTES), stream: replay };
}

export async function readAll(stream: ReadableStream<Uint8Array>, maxSize: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    got += value.byteLength;
    if (got > maxSize) {
      void reader.cancel().catch(() => {});
      throw new BlobError('too_large', { message: `body exceeds maxSize (${maxSize} bytes)` });
    }
    chunks.push(value);
  }
  return concat(chunks);
}

type FixedLengthStreamCtor = new (length: number) => TransformStream<Uint8Array, Uint8Array>;

export interface SizedBody {
  stream: ReadableStream<Uint8Array>;
  /** What failed the body while it was being sent, if anything did. */
  failure(): unknown;
}

/**
 * A single PUT's body, held to the length it is signed with.
 *
 * Every runtime fails a body that runs short or long its own way (a signature mismatch, "fetch
 * failed", a lost connection) and drops the error the stream failed with, so the bytes are counted
 * here and the first failure kept for put() to throw in place of whatever the fetch reports.
 *
 * Cloudflare Workers sends a streamed fetch body chunked, without the signed Content-Length, unless
 * the stream itself tells the runtime its length, and storage then refuses the PUT. Its
 * FixedLengthStream is how a stream says so. Other runtimes have no such global and send the
 * Content-Length header as given.
 */
export function sizedBody(source: ReadableStream<Uint8Array>, size: number): SizedBody {
  const reader = source.getReader();
  let seen = 0;
  let failed: { error: unknown } | undefined;
  const fail = (error: unknown): never => {
    failed ??= { error };
    throw failed.error;
  };
  const read = async (): Promise<Uint8Array | undefined> => {
    try {
      const { done, value } = await reader.read();
      return done ? undefined : value;
    } catch (e) {
      return fail(e);
    }
  };
  const tooLong = async (): Promise<never> => {
    const error = new BlobError('invalid_input', { message: `body is longer than the declared ${size} bytes` });
    // A tee branch can wait for its sibling forever. Report the error without waiting for cleanup.
    void reader.cancel(error).catch(() => {});
    return fail(error);
  };
  let stream = new ReadableStream<Uint8Array>({
    async pull(c) {
      const chunk = await read();
      if (chunk === undefined) {
        if (seen !== size) fail(new BlobError('invalid_input', { message: `body was ${seen} bytes, ${size} were declared` }));
        c.close();
        return;
      }
      seen += chunk.byteLength;
      if (seen > size) await tooLong();
      if (seen === size) {
        // The last declared byte is held back until the source has ended: once the runtime has sent
        // it, storage answers and nothing would read whatever came after, storing a truncated body.
        for (let next = await read(); next !== undefined; next = await read()) if (next.byteLength) await tooLong();
        c.enqueue(chunk);
        c.close();
        return;
      }
      c.enqueue(chunk);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  const FixedLengthStream = (globalThis as { FixedLengthStream?: FixedLengthStreamCtor }).FixedLengthStream;
  if (typeof FixedLengthStream === 'function') stream = stream.pipeThrough(new FixedLengthStream(size));
  return { stream, failure: () => failed?.error };
}

/**
 * What a failed fetch of a sized body should throw: the body's own failure when it had one, since
 * the runtime reports it as something else, then a BlobError the fetch carried.
 */
export function unwrapBodyError(e: unknown, failure: unknown): unknown {
  if (BlobError.is(failure)) return failure;
  if (BlobError.is(e)) return e;
  if (e && typeof e === 'object' && BlobError.is((e as { cause?: unknown }).cause)) return (e as { cause: BlobError }).cause;
  return e;
}

export interface PartRequestBody {
  body: Uint8Array<ArrayBuffer> | Blob | ReadableStream<Uint8Array>;
  size: number;
  /** Set for a streamed body: what failed it while it was being sent. */
  failure?: () => unknown;
}

/**
 * One part's body. Bytes and a Blob go out as they are, so a failed attempt can be sent again; a
 * stream or a Request is sent once, held to its declared length the way put() holds a single PUT,
 * which on Workers is also what makes the runtime send that length.
 */
export async function partBody(body: PutBody, declared: number | undefined): Promise<PartRequestBody> {
  if (declared !== undefined && !(Number.isSafeInteger(declared) && declared >= 0)) {
    throw new BlobError('invalid_input', { message: `size: expected a whole number of bytes, got ${String(declared)}` });
  }
  const mismatch = (size: number): never => {
    throw new BlobError('invalid_input', { message: `body is ${size} bytes, ${declared} were declared` });
  };
  let bytes: Uint8Array<ArrayBuffer> | Blob | undefined;
  if (typeof body === 'string') bytes = enc.encode(body);
  else if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
  // A view over a SharedArrayBuffer cannot be a fetch body; copied, it can.
  else if (ArrayBuffer.isView(body)) bytes = body.buffer instanceof ArrayBuffer ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength) : new Uint8Array(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  else if (typeof Blob !== 'undefined' && body instanceof Blob) bytes = body;
  if (bytes !== undefined) {
    const size = bytes instanceof Uint8Array ? bytes.byteLength : bytes.size;
    if (declared !== undefined && declared !== size) mismatch(size);
    return { body: bytes, size };
  }
  const resolved = resolveBody(body);
  const size = resolved.size ?? declared;
  if (size === undefined) throw new BlobError('length_required', { hint: 'pass { size } for a stream, so the part can be sent with its length' });
  if (declared !== undefined && declared !== size) mismatch(size);
  if (size === 0) {
    await expectEmpty(resolved.stream);
    return { body: new Uint8Array(), size };
  }
  const sent = sizedBody(resolved.stream, size);
  return { body: sent.stream, size, failure: sent.failure };
}

/** For a body declared empty: read to its end, so one that is not fails rather than being stored as nothing. */
export async function expectEmpty(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    if (value.byteLength) {
      void reader.cancel().catch(() => {});
      throw new BlobError('invalid_input', { message: 'body is longer than the declared 0 bytes' });
    }
  }
}

/** Counts bytes through; over maxSize the stream errors so the PUT never completes. */
export function limit(stream: ReadableStream<Uint8Array>, maxSize: number, onCount?: (n: number) => void): ReadableStream<Uint8Array> {
  let seen = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        seen += chunk.byteLength;
        if (seen > maxSize) throw new BlobError('too_large', { message: `body exceeds maxSize (${maxSize} bytes)` });
        onCount?.(seen);
        c.enqueue(chunk);
      },
    }),
  );
}
