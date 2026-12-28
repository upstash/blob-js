import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Bucket, BlobError, type MultipartHandle } from '../../src/index.ts';
import { resetCredentialCaches } from '../../src/server/credentials.ts';
import { encodeToken } from '../../src/server/token.ts';

// serve(), step-by-step multipart, part links, folders, how an object is presented and its digests,
// against a scripted storage, so each answer storage can give is exercised on purpose.

const TOKEN = encodeToken('bucket-id', 'pw-secret', 'b0123456789a');
const ENDPOINT = 'https://acc.r2.cloudflarestorage.com';

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

const realFetch = globalThis.fetch;
let calls: Call[] = [];
let presigns: Record<string, unknown>[] = [];
let r2Handler: (call: Call) => Response | Promise<Response>;

const mockFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.includes('/v1/credentials')) {
    return Response.json({ accessKeyId: 'AK', secretAccessKey: 'sk', sessionToken: 'st', endpoint: ENDPOINT, bucket: 'bkt', region: 'auto', expiresAt: Math.floor(Date.now() / 1000) + 600, visibility: 'private' });
  }
  if (url.includes('/v1/presign')) {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    presigns.push(body);
    return Response.json({ url: `${ENDPOINT}/bucket-id/${String(body.key)}?X-Amz-Signature=x`, expiresAt: Math.floor(Date.now() / 1000) + 600 });
  }
  if (url.startsWith(ENDPOINT)) {
    // A streamed body is read to its end the way a real fetch sends it, so one that fails, fails here.
    let body: unknown = init.body;
    if (body instanceof ReadableStream) body = new Uint8Array(await new Response(body).arrayBuffer());
    const call: Call = { method: (init.method ?? 'GET').toUpperCase(), url: new URL(url), headers: new Headers(init.headers), body };
    calls.push(call);
    return r2Handler(call);
  }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;

beforeAll(() => {
  globalThis.fetch = mockFetch;
});
afterAll(() => {
  resetCredentialCaches();
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  resetCredentialCaches();
  calls = [];
  presigns = [];
  r2Handler = () => new Response('', { status: 200, headers: { etag: '"e"' } });
});

const bucket = () => new Bucket({ token: TOKEN });
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as BlobError);
const TEN = '0123456789';
const LAST_MODIFIED = 'Wed, 09 Dec 2026 10:00:00 GMT';

/** One stored object, answered the way storage answers: a range, the conditions, a HEAD. */
function storeOne(extra: Record<string, string> = {}, body = TEN): void {
  r2Handler = (call) => {
    const headers: Record<string, string> = { etag: '"v1"', 'last-modified': LAST_MODIFIED, 'content-type': 'video/mp4', 'cache-control': 'private, max-age=60', ...extra };
    if (call.headers.get('if-match') && call.headers.get('if-match') !== '"v1"') return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
    if (call.headers.get('if-none-match') === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"', 'last-modified': LAST_MODIFIED, 'cache-control': 'private, max-age=60' } });
    const range = /^bytes=(\d+)-(\d*)$/.exec(call.headers.get('range') ?? '');
    if (range) {
      const start = Number(range[1]);
      if (start >= body.length) return new Response('<Error><Code>InvalidRange</Code></Error>', { status: 416 });
      const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      const part = body.slice(start, end + 1);
      return new Response(call.method === 'HEAD' ? null : part, { status: 206, headers: { ...headers, 'content-length': String(part.length), 'content-range': `bytes ${start}-${end}/${body.length}` } });
    }
    return new Response(call.method === 'HEAD' ? null : body, { headers: { ...headers, 'content-length': String(body.length) } });
  };
}

describe('put: downloadAs, encoding, language', () => {
  test('they are stored as the headers a read sends back', async () => {
    await bucket().put('a.txt', 'x', { downloadAs: 'Report Q3.txt', encoding: 'gzip', language: 'de-CH' });
    const h = calls[0]!.headers;
    expect(h.get('content-disposition')).toBe(`attachment; filename="Report Q3.txt"; filename*=UTF-8''Report%20Q3.txt`);
    expect(h.get('content-encoding')).toBe('gzip');
    expect(h.get('content-language')).toBe('de-CH');
  });

  test('without them none of the three is sent', async () => {
    await bucket().put('a.txt', 'x');
    for (const name of ['content-disposition', 'content-encoding', 'content-language']) expect(calls[0]!.headers.has(name)).toBe(false);
  });

  test('a value a header cannot carry is invalid_input before any request', async () => {
    for (const options of [{ encoding: 'gzip\r\nx: y' }, { encoding: '' }, { language: 'en us' }, { downloadAs: 42 as never }]) {
      expect(await failure(bucket().put('a.txt', 'x', options))).toMatchObject({ code: 'invalid_input' });
    }
    expect(calls).toEqual([]);
  });

  test('encoded bytes are not sniffed: only the declared type is checked against contentTypes', async () => {
    const gzip = new Uint8Array([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3]);
    await bucket().put('a.png', gzip, { contentType: 'image/png', contentTypes: ['image/*'], encoding: 'gzip' });
    expect(calls[0]!.headers.get('content-type')).toBe('image/png');
    expect(await failure(bucket().put('a.txt', gzip, { contentType: 'text/plain', contentTypes: ['image/*'], encoding: 'gzip' }))).toMatchObject({ code: 'content_type_not_allowed' });
  });
});

describe('put: md5 and sha1', () => {
  const MD5 = '5d41402abc4b2a76b9719d911017c592'; // md5('hello')
  const SHA1 = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d'; // sha1('hello')
  const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));

  test('hex or bytes go out as the base64 header storage checks', async () => {
    for (const md5 of [MD5, MD5.toUpperCase(), bytes(MD5), bytes(MD5).buffer]) {
      calls = [];
      await bucket().put('a.txt', 'hello', { md5 });
      expect(calls[0]!.headers.get('content-md5')).toBe('XUFAKrxLKna5cZ2REBfFkg==');
    }
    calls = [];
    await bucket().put('a.txt', 'hello', { sha1: SHA1 });
    expect(calls[0]!.headers.get('x-amz-checksum-sha1')).toBe('qvTGHdzF6KLavt4PO0gs2a6pQ00=');
    expect(calls[0]!.headers.has('content-md5')).toBe(false);
  });

  test('a wrong length, or more than one digest, is invalid_input before any request', async () => {
    for (const options of [{ md5: SHA1 }, { sha1: MD5 }, { md5: new Uint8Array(20) }, { md5: MD5, sha1: SHA1 }, { sha1: SHA1, sha256: '0'.repeat(64) }]) {
      expect(await failure(bucket().put('a.txt', 'hello', options))).toMatchObject({ code: 'invalid_input' });
    }
    expect(await failure(bucket().put('a.txt', 'hello', { md5: MD5, multipart: true }))).toMatchObject({ code: 'invalid_input' });
    expect(calls).toEqual([]);
  });

  test('they keep a large body one PUT, like sha256', async () => {
    await bucket().put('big.bin', new Uint8Array(17_000_000), { sha1: SHA1 });
    expect(calls.map((c) => c.method)).toEqual(['PUT']);
  });

  test('a mismatch is checksum_mismatch naming the digest', async () => {
    r2Handler = () => new Response('<Error><Code>BadDigest</Code></Error>', { status: 400 });
    expect(await failure(bucket().put('a.txt', 'hello', { md5: MD5 }))).toMatchObject({ code: 'checksum_mismatch', message: 'The body did not match its md5' });
    expect(await failure(bucket().put('a.txt', 'hello', { sha1: SHA1 }))).toMatchObject({ code: 'checksum_mismatch', message: 'The body did not match its sha1' });
  });
});

describe('info and get read back how the object was stored', () => {
  const stored = {
    'content-disposition': `attachment; filename="caf_ _.pdf"; filename*=UTF-8''caf%C3%A9%20%E2%98%95.pdf`,
    'content-encoding': 'gzip',
    'content-language': 'fr',
    'x-amz-checksum-sha256': 'LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=',
    'x-amz-checksum-sha1': 'qvTGHdzF6KLavt4PO0gs2a6pQ00=',
  };

  test('info has downloadAs, encoding, language and the digests, in hex', async () => {
    storeOne(stored);
    const info = await bucket().info('a.pdf');
    expect(info).toMatchObject({
      downloadAs: 'café ☕.pdf',
      encoding: 'gzip',
      language: 'fr',
      sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      sha1: 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d',
    });
  });

  test('none of the fields is there when nothing was stored', async () => {
    storeOne();
    const info = await bucket().info('a.pdf');
    for (const key of ['downloadAs', 'encoding', 'language', 'sha256', 'sha1']) expect(key in info).toBe(false);
  });

  test('downloadAs reads a plain filename, and nothing from an inline disposition', async () => {
    const read = async (disposition: string) => {
      storeOne({ 'content-disposition': disposition });
      return (await bucket().info('a')).downloadAs;
    };
    expect(await read('attachment; filename="a \\"b\\".txt"')).toBe('a "b".txt');
    expect(await read('attachment; filename=plain.txt')).toBe('plain.txt');
    expect(await read(`Attachment; filename*=iso-8859-1''caf%E9.txt`)).toBe('café.txt');
    expect(await read('inline; filename="a.txt"')).toBeUndefined();
    expect(await read('attachment')).toBeUndefined();
  });

  test('get of an encoded object reads the stored bytes in a second request pinned to the version', async () => {
    let n = 0;
    r2Handler = (call) => {
      n++;
      if (call.url.searchParams.get('response-content-encoding') === 'identity') {
        return new Response('gz!', { status: 206, headers: { etag: '"v1"', 'content-length': '3', 'content-encoding': 'identity', 'content-range': 'bytes 0-2/40', 'last-modified': LAST_MODIFIED } });
      }
      return new Response(null, { status: 206, headers: { etag: '"v1"', 'content-length': '3', 'content-encoding': 'gzip', 'content-range': 'bytes 0-2/40', 'last-modified': LAST_MODIFIED } });
    };
    const d = await bucket().get('a.txt', { range: { offset: 0, length: 3 } });
    expect(n).toBe(2);
    expect(calls[1]!.headers.get('if-match')).toBe('"v1"');
    expect(calls[1]!.headers.get('range')).toBe('bytes=0-2');
    expect(d.encoding).toBe('gzip');
    expect(d.range).toEqual({ offset: 0, length: 3 });
    expect(await new Response(d.body).text()).toBe('gz!');
  });

  test('a second read of identical bytes keeps the metadata that passed the conditions', async () => {
    let sibling: ReadableStream | undefined;
    r2Handler = (call) => {
      const headers = { etag: '"same"', 'content-length': '2' };
      if (call.url.searchParams.has('response-content-encoding')) {
        return new Response('gz', { headers: { ...headers, 'content-type': 'text/plain', 'last-modified': 'Thu, 10 Dec 2026 10:00:00 GMT' } });
      }
      const [body, other] = new ReadableStream<Uint8Array>().tee();
      sibling = other;
      return new Response(body, { headers: { ...headers, 'content-type': 'text/css', 'content-encoding': 'gzip', 'last-modified': LAST_MODIFIED } });
    };
    try {
      const read = bucket().get('a', { ifUnmodifiedSince: new Date(LAST_MODIFIED) });
      const file = await Promise.race([read, Bun.sleep(1000)]);
      expect(file).toMatchObject({ contentType: 'text/css', encoding: 'gzip', uploadedAt: new Date(LAST_MODIFIED) });
    } finally {
      await sibling?.cancel();
    }
  });

  test('an object overwritten between the two reads is read again from the top', async () => {
    let version = 1;
    r2Handler = (call) => {
      const etag = `"v${version}"`;
      if (call.url.searchParams.has('response-content-encoding')) {
        if (call.headers.get('if-match') !== etag) return new Response('', { status: 412 });
        return new Response('xy', { headers: { etag, 'content-length': '2' } });
      }
      const res = new Response(null, { headers: { etag, 'content-length': '2', 'content-encoding': 'br' } });
      // Overwritten once, right after the first read.
      if (version === 1) version = 2;
      return res;
    };
    const d = await bucket().get('a.txt');
    expect(d.etag).toBe('"v2"');
    expect(d.encoding).toBe('br');
    expect(calls.length).toBe(4);
  });

  test('an object without an encoding is one request', async () => {
    storeOne();
    await (await bucket().get('a')).body.cancel();
    expect(calls.length).toBe(1);
    expect(calls[0]!.url.searchParams.has('response-content-encoding')).toBe(false);
  });
});

describe('list folders', () => {
  test('a delimiter groups keys into folders, entities decoded', async () => {
    r2Handler = () =>
      new Response(
        '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>p/a.txt</Key><Size>1</Size><ETag>"e"</ETag></Contents><CommonPrefixes><Prefix>p/2026/</Prefix></CommonPrefixes><CommonPrefixes><Prefix>p/a&amp;b/</Prefix></CommonPrefixes></ListBucketResult>',
      );
    const page = await bucket().list({ prefix: 'p/', delimiter: '/' });
    expect(calls[0]!.url.searchParams.get('delimiter')).toBe('/');
    expect(page.blobs.map((b) => b.path)).toEqual(['p/a.txt']);
    expect(page.folders).toEqual(['p/2026/', 'p/a&b/']);
  });

  test('without a delimiter folders is empty and none is sent; an empty one is refused', async () => {
    r2Handler = () => new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
    const page = await bucket().list({ prefix: 'p/' });
    expect(page.folders).toEqual([]);
    expect(calls[0]!.url.searchParams.has('delimiter')).toBe(false);
    expect(await failure(bucket().list({ delimiter: '' }))).toMatchObject({ code: 'invalid_input' });
  });
});

describe('signedUploadUrl', () => {
  test('part and uploadId sign one part, pinning only its length', async () => {
    const link = await bucket().signedUploadUrl('big.bin', { uploadId: 'up-1', part: 3, size: 5 * 1024 * 1024, expiresIn: '2m' });
    expect(presigns).toEqual([{ method: 'PUT', key: 'big.bin', expiresIn: 120, headers: { 'content-length': '5242880' }, partNumber: 3, uploadId: 'up-1' }]);
    expect(link.headers).toEqual({ 'content-length': '5242880' });
    await bucket().signedUploadUrl('big.bin', { uploadId: 'up-1', part: 1 });
    expect(presigns[1]).toEqual({ method: 'PUT', key: 'big.bin', expiresIn: 600, partNumber: 1, uploadId: 'up-1' });
  });

  test('how the object is stored is refused on a part, as is half a part', async () => {
    for (const extra of [{ contentType: 'text/plain' }, { cache: '1m' }, { metadata: { a: 'b' } }, { allowOverwrite: false }, { downloadAs: 'x' }, { encoding: 'gzip' }, { language: 'en' }]) {
      expect(await failure(bucket().signedUploadUrl('big.bin', { uploadId: 'up-1', part: 1, ...extra }))).toMatchObject({ code: 'invalid_input' });
    }
    expect(await failure(bucket().signedUploadUrl('big.bin', { uploadId: 'up-1', part: 1, allowOverwrite: false }))).toMatchObject({ hint: 'pass allowOverwrite to complete()' });
    for (const half of [{ part: 1 }, { uploadId: 'up-1' }, { uploadId: 'up-1', part: 0 }, { uploadId: 'up-1', part: 10_001 }, { uploadId: 'up-1', part: 1.5 }, { uploadId: '', part: 1 }]) {
      expect(await failure(bucket().signedUploadUrl('big.bin', half))).toMatchObject({ code: 'invalid_input' });
    }
    expect(presigns).toEqual([]);
  });

  test('downloadAs, encoding and language are pinned into a whole-object link', async () => {
    const link = await bucket().signedUploadUrl('a.txt', { downloadAs: 'a.txt', encoding: 'br', language: 'en' });
    expect(link.headers).toMatchObject({ 'content-disposition': `attachment; filename="a.txt"; filename*=UTF-8''a.txt`, 'content-encoding': 'br', 'content-language': 'en' });
  });
});

describe('copy', () => {
  test('a source replaced after HEAD cannot be moved with stale compression headers', async () => {
    r2Handler = (call) => {
      if (call.method === 'HEAD') return new Response(null, { headers: { etag: '"gzip"', 'content-length': '4', 'content-encoding': 'gzip' } });
      return call.headers.get('x-amz-copy-source-if-match') === '"gzip"' ? new Response(null, { status: 412 }) : new Response('<CopyObjectResult/>');
    };
    await expect(bucket().move('a', 'b', { language: 'en' })).rejects.toMatchObject({ code: 'conflict' });
    expect(calls.map((c) => c.method)).toEqual(['HEAD', 'PUT']);
  });

  test('downloadAs alone switches to REPLACE; what the source was stored with is carried over', async () => {
    r2Handler = (call) => {
      if (call.method === 'HEAD') {
        return new Response(null, { headers: { 'content-length': '3', etag: '"s"', 'content-type': 'text/plain', 'cache-control': 'no-store', 'content-encoding': 'gzip', 'content-language': 'en', 'x-amz-meta-a': 'b' } });
      }
      return new Response('<CopyObjectResult></CopyObjectResult>');
    };
    await bucket().copy('a.txt', 'b.txt', { downloadAs: 'b.txt' });
    const put = calls.find((c) => c.method === 'PUT')!.headers;
    expect(put.get('x-amz-metadata-directive')).toBe('REPLACE');
    expect(put.get('content-disposition')).toContain('filename="b.txt"');
    expect([put.get('content-encoding'), put.get('content-language'), put.get('content-type'), put.get('cache-control'), put.get('x-amz-meta-a')]).toEqual(['gzip', 'en', 'text/plain', 'no-store', 'b']);

    calls = [];
    await bucket().copy('a.txt', 'c.txt', { contentType: 'text/markdown', language: 'de' });
    const second = calls.find((c) => c.method === 'PUT')!.headers;
    expect([second.get('content-encoding'), second.get('content-language'), second.has('content-disposition')]).toEqual(['gzip', 'de', false]);
  });
});

describe('multipart(path)', () => {
  const CREATED = '<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>';

  function script(): void {
    r2Handler = (call) => {
      if (call.url.searchParams.has('uploads')) return new Response(CREATED);
      const n = call.url.searchParams.get('partNumber');
      if (n) return new Response('', { headers: { etag: `"p${n}"` } });
      if (call.method === 'POST') return new Response('<CompleteMultipartUploadResult><ETag>"done-2"</ETag></CompleteMultipartUploadResult>');
      if (call.method === 'HEAD') return new Response(null, { headers: { 'content-length': '6291456', etag: '"done-2"', 'content-type': 'video/mp4', 'last-modified': LAST_MODIFIED } });
      if (call.method === 'GET') {
        return new Response('<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>"p1"</ETag><Size>5242880</Size></Part><Part><PartNumber>2</PartNumber><ETag>"p2"</ETag><Size>1048576</Size></Part></ListPartsResult>');
      }
      return new Response('', { status: 204 });
    };
  }

  test('starts an upload stored the way the options say', async () => {
    script();
    const upload = await bucket().multipart('v.mp4', { contentType: 'video/mp4', cache: 'immutable', metadata: { owner: 'u7' }, downloadAs: 'v.mp4', encoding: 'identity', language: 'en' });
    expect(upload.path).toBe('v.mp4');
    const h = calls[0]!.headers;
    expect(h.get('x-amz-meta-upstash-multipart')).toBeTruthy();
    expect(upload.uploadId).toBe(`${h.get('x-amz-meta-upstash-multipart')}.up-1`);
    expect(calls[0]!.method).toBe('POST');
    expect([h.get('content-type'), h.get('cache-control'), h.get('x-amz-meta-owner'), h.get('content-language'), h.get('content-encoding')]).toEqual([
      'video/mp4',
      'private, max-age=31536000, immutable',
      'u7',
      'en',
      'identity',
    ]);
    expect(h.get('content-disposition')).toContain('filename="v.mp4"');
  });

  test('the saved handle id works for parts, signed links and both abort methods', async () => {
    script();
    const started = await bucket().multipart('v.mp4');
    const upload = await bucket().multipart('v.mp4', started.uploadId);
    expect(calls.length).toBe(1);
    await upload.uploadPart(1, 'a');
    await upload.parts();
    await bucket().signedUploadUrl(upload.path, { uploadId: upload.uploadId, part: 2 });
    expect(presigns[0]?.uploadId).toBe('up-1');
    await upload.abort();
    await bucket().abortMultipartUpload(upload);
    expect(calls.slice(1).map((c) => c.url.searchParams.get('uploadId'))).toEqual(['up-1', 'up-1', 'up-1', 'up-1']);
    expect(await failure(bucket().multipart('v.mp4', { metadata: { 'upstash-multipart': 'mine' } }))).toMatchObject({ code: 'invalid_input' });
  });

  test('an overlong tee branch rejects without waiting for its sibling to finish', async () => {
    const upload = await bucket().multipart('v.mp4', 'up-1');
    for (const size of [0, 1]) {
      const [body, sibling] = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(2)); } }).tee();
      try {
        expect(await Promise.race([failure(upload.uploadPart(1, body, { size })), Bun.sleep(1000)])).toMatchObject({ code: 'invalid_input' });
      } finally {
        await sibling.cancel();
      }
    }
  });

  test('an uploadId resumes it without a request, and a bad one is refused', async () => {
    const upload = await bucket().multipart('v.mp4', 'up-1');
    expect([upload.path, upload.uploadId]).toEqual(['v.mp4', 'up-1']);
    expect(calls).toEqual([]);
    expect(await failure(bucket().multipart('v.mp4', ''))).toMatchObject({ code: 'invalid_input' });
    expect(() => bucket().multipart('../x', 'up-1')).toThrow();
  });

  test('uploadPart sends the part with its number, its length and the upload', async () => {
    script();
    const upload = await bucket().multipart('v.mp4', 'up-1');
    expect(await upload.uploadPart(2, new Uint8Array(10))).toEqual({ partNumber: 2, etag: '"p2"' });
    expect(await upload.uploadPart(1, new Blob(['abc']))).toEqual({ partNumber: 1, etag: '"p1"' });
    expect(await upload.uploadPart(3, 'hello')).toEqual({ partNumber: 3, etag: '"p3"' });
    expect(calls.map((c) => [c.method, c.url.searchParams.get('partNumber'), c.url.searchParams.get('uploadId'), c.headers.get('content-length')])).toEqual([
      ['PUT', '2', 'up-1', '10'],
      ['PUT', '1', 'up-1', '3'],
      ['PUT', '3', 'up-1', '5'],
    ]);
  });

  test('bytes are retried on a 503; a stream is sent once and needs its size', async () => {
    let failures = 1;
    r2Handler = () => (failures-- > 0 ? new Response('', { status: 503 }) : new Response('', { headers: { etag: '"p1"' } }));
    const upload = await bucket().multipart('v.mp4', 'up-1');
    expect((await upload.uploadPart(1, new Uint8Array(4))).etag).toBe('"p1"');
    expect(calls.length).toBe(2);

    expect(await failure(upload.uploadPart(1, new Blob(['abcd']).stream()))).toMatchObject({ code: 'length_required' });
    calls = [];
    failures = 1;
    expect(await failure(upload.uploadPart(1, new Blob(['abcd']).stream(), { size: 4 }))).toMatchObject({ code: 'not_ready' });
    expect(calls.length).toBe(1);
  });

  test('a body that disagrees with size, or a part number out of range, is invalid_input', async () => {
    script();
    const upload = await bucket().multipart('v.mp4', 'up-1');
    expect(await failure(upload.uploadPart(1, 'hello', { size: 4 }))).toMatchObject({ code: 'invalid_input' });
    expect(await failure(upload.uploadPart(1, new Blob(['abc']).stream(), { size: 4 }))).toMatchObject({ code: 'invalid_input' });
    expect(await failure(upload.uploadPart(1, new Blob(['abcde']).stream(), { size: 4 }))).toMatchObject({ code: 'invalid_input' });
    for (const n of [0, 10_001, 1.5, NaN]) expect(await failure(upload.uploadPart(n, 'x'))).toMatchObject({ code: 'invalid_input' });
    expect(calls.filter((c) => c.method === 'PUT' && c.headers.get('content-length') !== '4')).toEqual([]);
  });

  test('parts() lists what landed; complete() joins them in order and answers with the stored object', async () => {
    script();
    const upload = await bucket().multipart('v.mp4', 'up-1');
    const parts = await upload.parts();
    expect(parts).toEqual([
      { partNumber: 1, etag: '"p1"', size: 5242880 },
      { partNumber: 2, etag: '"p2"', size: 1048576 },
    ]);
    calls = [];
    const blob = await upload.complete([parts[1]!, parts[0]!]);
    const body = String(calls[0]!.body);
    expect([...body.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => m[1])).toEqual(['1', '2']);
    expect(blob).toMatchObject({ path: 'v.mp4', size: 6291456, etag: '"done-2"', contentType: 'video/mp4' });
    expect(calls.map((c) => c.method)).toEqual(['POST', 'HEAD']);
  });

  test('complete() refuses a list it cannot send', async () => {
    const upload = await bucket().multipart('v.mp4', 'up-1');
    for (const parts of [[], new Array(2), [{ partNumber: 1, etag: '' }], [{ partNumber: 1, etag: '"a"' }, { partNumber: 1, etag: '"b"' }], [{ partNumber: 0, etag: '"a"' }], 'x' as never]) {
      expect(await failure(upload.complete(parts))).toMatchObject({ code: 'invalid_input' });
    }
    expect(calls).toEqual([]);
  });

  test('allowOverwrite: false and ifUnchanged go on the completion; a refusal says the parts are gone', async () => {
    r2Handler = (call) => {
      if (call.method === 'HEAD') return new Response(null, { headers: { 'content-length': '3', etag: '"there"' } });
      return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
    };
    const upload = await bucket().multipart('v.mp4', 'up-1');
    const exists = await failure(upload.complete([{ partNumber: 1, etag: '"p1"' }], { allowOverwrite: false }));
    expect(exists).toMatchObject({ code: 'already_exists', etag: '"there"', size: 3, hint: 'storage discarded the upload and its parts' });
    expect(calls[0]!.headers.get('if-none-match')).toBe('*');
    calls = [];
    expect(await failure(upload.complete([{ partNumber: 1, etag: '"p1"' }], { ifUnchanged: '"old"' }))).toMatchObject({ code: 'conflict', hint: 'storage discarded the upload and its parts' });
    expect(calls[0]!.headers.get('if-match')).toBe('"old"');
  });

  test('parts storage refuses are invalid_input saying which rule they broke', async () => {
    const upload = await bucket().multipart('v.mp4', 'up-1');
    const refuse = (code: string, message: string) => {
      r2Handler = () => new Response(`<Error><Code>${code}</Code><Message>${message}</Message></Error>`, { status: 400 });
    };
    refuse('EntityTooSmall', 'Your proposed upload is smaller than the minimum allowed object size.');
    expect(await failure(upload.complete([{ partNumber: 1, etag: '"p1"' }]))).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('under 5 MiB') });
    refuse('InvalidPart', 'All non-trailing parts must have the same length.');
    expect(await failure(upload.complete([{ partNumber: 1, etag: '"p1"' }]))).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('not the same size') });
    refuse('InvalidPart', 'One or more of the specified parts could not be found.');
    expect(await failure(upload.complete([{ partNumber: 1, etag: '"p1"' }]))).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('did not land') });
    refuse('NoSuchUpload', 'The specified multipart upload does not exist.');
    expect(await failure(upload.complete([{ partNumber: 1, etag: '"p1"' }]))).toMatchObject({ code: 'not_found' });
  });

  test('abort() sends the DELETE, and a gone upload is not an error', async () => {
    r2Handler = () => new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404 });
    const upload: MultipartHandle = await bucket().multipart('v.mp4', 'up-1');
    await upload.abort();
    expect([calls[0]!.method, calls[0]!.url.searchParams.get('uploadId')]).toEqual(['DELETE', 'up-1']);
  });
});

describe('serve', () => {
  const req = (headers: Record<string, string> = {}, method = 'GET') => new Request('https://app.test/f', { method, headers });

  test('a GET answers the file with the headers it was stored with', async () => {
    storeOne({ 'content-disposition': 'attachment; filename="v.mp4"', 'content-language': 'en' });
    const res = await bucket().serve(req(), 'v.mp4');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(TEN);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      'content-type': 'video/mp4',
      'content-length': '10',
      etag: '"v1"',
      'last-modified': LAST_MODIFIED,
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=60',
      'content-disposition': 'attachment; filename="v.mp4"',
      'content-language': 'en',
    });
  });

  test('a Range is a 206 with Content-Range; past the end a 416 with the size', async () => {
    storeOne();
    const part = await bucket().serve(req({ range: 'bytes=2-4' }), 'v.mp4');
    expect([part.status, part.headers.get('content-range'), part.headers.get('content-length'), await part.text()]).toEqual([206, 'bytes 2-4/10', '3', '234']);
    const past = await bucket().serve(req({ range: 'bytes=20-' }), 'v.mp4');
    expect([past.status, past.headers.get('content-range')]).toEqual([416, 'bytes */10']);
  });

  test('a current copy is a 304 with the validators; a failed If-Match a 412', async () => {
    storeOne();
    const same = await bucket().serve(req({ 'if-none-match': '"v1"' }), 'v.mp4');
    expect([same.status, same.headers.get('etag'), same.headers.get('cache-control'), await same.text()]).toEqual([304, '"v1"', 'private, max-age=60', '']);
    const stale = await bucket().serve(req({ 'if-match': '"v0"' }), 'v.mp4');
    expect(stale.status).toBe(412);
  });

  test('If-Unmodified-Since is dropped beside If-Match, If-Modified-Since beside If-None-Match, a bad date ignored', async () => {
    storeOne();
    await bucket().serve(req({ 'if-match': '"v1"', 'if-unmodified-since': LAST_MODIFIED, 'if-none-match': '"x"', 'if-modified-since': LAST_MODIFIED }), 'v.mp4');
    expect([calls[0]!.headers.has('if-unmodified-since'), calls[0]!.headers.has('if-modified-since')]).toEqual([false, false]);
    calls = [];
    for (const invalid of ['yesterday-ish', '2099', '2099-12-01', 'Wed, 31 Feb 2099 10:00:00 GMT', 'Bog, 24 Dec 2099 10:00:00 GMT']) {
      await bucket().serve(req({ 'if-modified-since': invalid, 'if-unmodified-since': invalid }), 'v.mp4');
      expect(calls.at(-1)!.headers.has('if-modified-since')).toBe(false);
      expect(calls.at(-1)!.headers.has('if-unmodified-since')).toBe(false);
    }
  });

  test('a valid etag still matches alongside a non-ASCII tag with a comma', async () => {
    storeOne();
    const list = '"café,au-lait", "v1"';
    expect((await bucket().serve(req({ 'if-none-match': list }), 'v.mp4')).status).toBe(304);
    expect((await bucket().serve(req({ 'if-match': list }), 'v.mp4')).status).toBe(200);
  });

  test('retries a range covered by a larger object at the fallback HEAD', async () => {
    storeOne();
    const next = r2Handler;
    r2Handler = () => {
      r2Handler = next;
      return new Response(null, { status: 416 });
    };
    const result = await bucket().serve(req({ range: 'bytes=5-' }), 'v.mp4');
    expect([result.status, await result.text()]).toEqual([206, '56789']);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'HEAD', 'GET']);
  });

  test('If-Range: the part for the version the client has, the whole file for any other', async () => {
    storeOne();
    const held = await bucket().serve(req({ range: 'bytes=0-1', 'if-range': '"v1"' }), 'v.mp4');
    expect([held.status, await held.text()]).toEqual([206, '01']);
    const dated = await bucket().serve(req({ range: 'bytes=0-1', 'if-range': LAST_MODIFIED }), 'v.mp4');
    expect([dated.status, await dated.text()]).toEqual([200, TEN]);
    calls = [];
    const other = await bucket().serve(req({ range: 'bytes=0-1', 'if-range': '"v0"' }), 'v.mp4');
    expect([other.status, await other.text(), calls.length]).toEqual([200, TEN, 2]);
    calls = [];
    const weak = await bucket().serve(req({ range: 'bytes=0-1', 'if-range': 'W/"v1"' }), 'v.mp4');
    expect([weak.status, calls.length, calls[0]!.headers.has('range')]).toEqual([200, 1, false]);
  });

  test('If-Range with a range past the end: 416 for the same version, the whole file for another', async () => {
    storeOne();
    expect((await bucket().serve(req({ range: 'bytes=50-', 'if-range': '"v1"' }), 'v.mp4')).status).toBe(416);
    const other = await bucket().serve(req({ range: 'bytes=50-', 'if-range': '"v0"' }), 'v.mp4');
    expect([other.status, await other.text()]).toEqual([200, TEN]);
  });

  test('HEAD answers the headers without a body; other methods 405', async () => {
    storeOne();
    const head = await bucket().serve(req({}, 'HEAD'), 'v.mp4');
    expect([head.status, head.headers.get('content-length'), head.body]).toEqual([200, '10', null]);
    const post = await bucket().serve(req({}, 'POST'), 'v.mp4');
    expect([post.status, post.headers.get('allow')]).toEqual([405, 'GET, HEAD']);
    expect(calls.length).toBe(1);
  });

  test('HEAD ignores Range and If-Range, keeps preconditions and never downloads even an encoded object', async () => {
    storeOne({ 'content-encoding': 'gzip' });
    const head = await bucket().serve(req({ range: 'bytes=0-1', 'if-range': '"v1"' }, 'HEAD'), 'v.mp4');
    expect([head.status, head.headers.get('content-length'), head.headers.get('content-encoding'), head.headers.get('content-range'), head.body]).toEqual([200, '10', 'gzip', null, null]);
    expect((await bucket().serve(req({ range: 'bytes=50-' }, 'HEAD'), 'v.mp4')).status).toBe(200);
    expect((await bucket().serve(req({ 'if-none-match': '"v1"' }, 'HEAD'), 'v.mp4')).status).toBe(304);
    expect((await bucket().serve(req({ 'if-match': '"old"' }, 'HEAD'), 'v.mp4')).status).toBe(412);
    expect(calls.map((c) => c.method)).toEqual(['HEAD', 'HEAD', 'HEAD', 'HEAD']);
    expect(calls.some((c) => c.headers.has('range'))).toBe(false);
  });

  test('a missing file is a 404 Response; another storage error throws', async () => {
    r2Handler = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const missing = await bucket().serve(req(), 'nope');
    expect([missing.status, await missing.text()]).toEqual([404, 'Not found']);
    r2Handler = () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    expect(await failure(bucket().serve(req(), 'v.mp4'))).toMatchObject({ code: 'signature_mismatch' });
  });

  test('downloadAs and headers override what was stored, on every answer', async () => {
    storeOne({ 'content-disposition': 'inline' });
    const res = await bucket().serve(req(), 'v.mp4', { downloadAs: 'clip.mp4', headers: { 'cache-control': 'no-store', 'x-frame-options': 'DENY' } });
    expect([res.headers.get('content-disposition'), res.headers.get('cache-control'), res.headers.get('x-frame-options')]).toEqual([
      `attachment; filename="clip.mp4"; filename*=UTF-8''clip.mp4`,
      'no-store',
      'DENY',
    ]);
    const notModified = await bucket().serve(req({ 'if-none-match': '"v1"' }), 'v.mp4', { headers: { 'x-frame-options': 'DENY' } });
    expect(notModified.headers.get('x-frame-options')).toBe('DENY');
  });

  test('an encoded file goes out as stored, with its Content-Encoding', async () => {
    r2Handler = (call) => {
      const identity = call.url.searchParams.get('response-content-encoding') === 'identity';
      return new Response(identity ? 'GZ' : null, { headers: { etag: '"v1"', 'content-length': '2', 'content-type': 'text/plain', 'content-encoding': identity ? 'identity' : 'gzip' } });
    };
    const res = await bucket().serve(req(), 'app.js');
    expect([res.headers.get('content-encoding'), res.headers.get('content-length'), await res.text()]).toEqual(['gzip', '2', 'GZ']);
  });

  test('an If-Match a header cannot carry is a 400, not an error', async () => {
    storeOne();
    const res = await bucket().serve(new Request('https://app.test/f', { headers: [['if-match', '"café"']] }), 'v.mp4');
    expect(res.status).toBe(400);
    expect(BlobError.is(res)).toBe(false);
  });
});
