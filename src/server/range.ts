import { BlobError } from '../shared/errors.ts';
import type { GetOptions } from './bucket.ts';

/** Visible ASCII, space and tab: what a header value can carry without starting another header. */
const HEADER_SAFE = /^[\t\x20-\x7e]*$/;

// One byte range, as RFC 9110 14.1.1 writes it. The unit is case-insensitive; storage only reads it
// lowercase, so the header is rebuilt rather than forwarded.
const SINGLE_RANGE = /^[ \t]*bytes[ \t]*=[ \t]*(\d*)[ \t]*-[ \t]*(\d*)[ \t]*$/i;

function headerValue(value: string, name: string): string {
  if (!HEADER_SAFE.test(value)) throw new BlobError('invalid_input', { message: `${name}: expected printable ASCII, without line breaks` });
  return value;
}

function count(value: unknown, name: string, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new BlobError('invalid_input', { message: `range.${name}: expected a whole number of ${min} or more, got ${String(value)}` });
  }
  return value;
}

/**
 * The Range header to send, or undefined to read the whole object. A string is a Range header passed
 * through from a request: one it cannot read as a single byte range (several ranges, another unit,
 * a malformed one) is ignored and the whole object comes back, as RFC 9110 14.2 lets a server do.
 */
export function rangeHeader(range: GetOptions['range']): string | undefined {
  if (range === undefined || range === null) return undefined;
  if (typeof range === 'string') {
    const m = SINGLE_RANGE.exec(headerValue(range, 'range'));
    if (!m) return undefined;
    const [, first = '', last = ''] = m;
    if (first === '' && last === '') return undefined;
    // An end before the start is not a range at all; ignored like any other malformed value.
    if (first !== '' && last !== '' && BigInt(last) < BigInt(first)) return undefined;
    return `bytes=${first}-${last}`;
  }
  if (typeof range !== 'object') throw new BlobError('invalid_input', { message: 'range: expected { offset, length }, { suffix } or a Range header value' });
  if ('suffix' in range) {
    if ('offset' in range || 'length' in range) throw new BlobError('invalid_input', { message: 'range: pass either { suffix } or { offset, length }, not both' });
    return `bytes=-${count(range.suffix, 'suffix', 1)}`;
  }
  const offset = count((range as { offset?: unknown }).offset, 'offset', 0);
  const length = (range as { length?: unknown }).length;
  if (length === undefined) return `bytes=${offset}-`;
  const n = count(length, 'length', 1);
  // Past the largest exact number, no object is that long anyway: to the end means the same.
  return n <= Number.MAX_SAFE_INTEGER - offset ? `bytes=${offset}-${offset + n - 1}` : `bytes=${offset}-`;
}

type Conditions = Pick<GetOptions, 'ifNoneMatch' | 'ifModifiedSince' | 'ifMatch' | 'ifUnmodifiedSince'>;

function httpDate(value: Date, name: string): string {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new BlobError('invalid_input', { message: `${name}: expected a valid Date` });
  return value.toUTCString();
}

/** The conditional headers, with null and undefined both meaning "not set". */
export function conditionHeaders(c: Conditions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (c.ifNoneMatch !== undefined && c.ifNoneMatch !== null && c.ifNoneMatch !== '') headers['if-none-match'] = headerValue(c.ifNoneMatch, 'ifNoneMatch');
  if (c.ifMatch !== undefined && c.ifMatch !== null) {
    // An empty guard would be dropped, and the read would go ahead unguarded.
    if (c.ifMatch === '') throw new BlobError('invalid_input', { message: 'ifMatch: expected an etag, got an empty string' });
    headers['if-match'] = headerValue(c.ifMatch, 'ifMatch');
  }
  if (c.ifModifiedSince !== undefined && c.ifModifiedSince !== null) headers['if-modified-since'] = httpDate(c.ifModifiedSince, 'ifModifiedSince');
  if (c.ifUnmodifiedSince !== undefined && c.ifUnmodifiedSince !== null) headers['if-unmodified-since'] = httpDate(c.ifUnmodifiedSince, 'ifUnmodifiedSince');
  return headers;
}

/** `bytes <first>-<last>/<size>` off a 206, as the part read and the size of the whole object. */
export function contentRange(value: string | null): { offset: number; length: number; size: number } {
  const m = value === null ? null : /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value.trim());
  const [first, last, size] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [NaN, NaN, NaN];
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || !Number.isSafeInteger(size) || last < first || last >= size) {
    throw new BlobError('request_failed', { message: 'storage answered a range with a missing or invalid Content-Range' });
  }
  return { offset: first, length: last - first + 1, size };
}

// The size in `bytes */<size>` on a 416, when storage sends one.
export function unsatisfiedSize(value: string | null): number | undefined {
  const m = value === null ? null : /^bytes \*\/(\d+)$/.exec(value.trim());
  const size = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(size) ? size : undefined;
}
