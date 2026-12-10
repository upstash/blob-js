import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Bucket, BlobError } from '../../src/index.ts';
import { resetCredentialCaches } from '../../src/server/credentials.ts';
import { md5, multipartEtag } from '../../src/server/md5.ts';
import { encodeToken } from '../../src/server/token.ts';

const TOKEN = encodeToken('bucket-id', 'pw-secret', 'b0123456789a');
const ENDPOINT = 'https://acc.r2.cloudflarestorage.com';
const LAST_MODIFIED = 'Wed, 09 Dec 2026 10:00:00 GMT';

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

const realFetch = globalThis.fetch;
let calls: Call[] = [];
let r2Handler: (call: Call) => Response | Promise<Response>;

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/v1/credentials')) {
      return Response.json({ accessKeyId: 'AK', secretAccessKey: 'sk', sessionToken: 'st', endpoint: ENDPOINT, bucket: 'bkt', region: 'auto', expiresAt: Math.floor(Date.now() / 1000) + 600, visibility: 'private' });
    }
    if (url.startsWith(ENDPOINT)) {
      let body: unknown = init.body;
      if (body instanceof ReadableStream) body = new Uint8Array(await new Response(body).arrayBuffer());
      const call: Call = { method: (init.method ?? 'GET').toUpperCase(), url: new URL(url), headers: new Headers(init.headers), body };
      calls.push(call);
      return r2Handler(call);
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  resetCredentialCaches();
  calls = [];
});

const bucket = () => new Bucket({ token: TOKEN });
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

describe('md5', () => {
  test('matches node:crypto on lengths around every block edge', () => {
    for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000]) {
      const data = Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff);
      expect(hex(md5(data))).toBe(createHash('md5').update(data).digest('hex'));
    }
    expect(hex(md5(new TextEncoder().encode('abc')))).toBe('900150983cd24fb0d6963f7d28e17f72');
  });

  test('multipartEtag is the MD5 of the part MD5s in part order, then the count', () => {
    const p1 = createHash('md5').update('one').digest();
    const p2 = createHash('md5').update('two').digest();
    const expected = `${createHash('md5').update(Buffer.concat([p1, p2])).digest('hex')}-2`;
    expect(multipartEtag([{ n: 2, etag: `"${p2.toString('hex')}"` }, { n: 1, etag: `"${p1.toString('hex')}"` }])).toBe(expected);
    expect(multipartEtag([{ n: 1, etag: '"not-an-md5"' }])).toBeUndefined();
  });
});

describe('complete() after its answer was lost', () => {
  const parts = [
    { partNumber: 1, etag: `"${createHash('md5').update('a').digest('hex')}"` },
    { partNumber: 2, etag: `"${createHash('md5').update('b').digest('hex')}"` },
  ];
  const finished = multipartEtag(parts.map((p) => ({ n: p.partNumber, etag: p.etag })))!;
  const NO_UPLOAD = '<Error><Code>NoSuchUpload</Code><Message>The specified multipart upload does not exist.</Message></Error>';

  test('answers the object these parts made', async () => {
    r2Handler = (call) =>
      call.method === 'POST'
        ? new Response(NO_UPLOAD, { status: 404 })
        : new Response(null, { headers: { etag: `"${finished}"`, 'content-length': '12', 'content-type': 'video/mp4', 'last-modified': LAST_MODIFIED } });
    const blob = await (await bucket().multipart('v.mp4', 'up-1')).complete(parts);
    expect(blob).toMatchObject({ path: 'v.mp4', size: 12, etag: `"${finished}"`, contentType: 'video/mp4' });
  });

  test('still not_found when the object at the path is another one, or there is none', async () => {
    r2Handler = (call) =>
      call.method === 'POST' ? new Response(NO_UPLOAD, { status: 404 }) : new Response(null, { headers: { etag: '"0123456789abcdef0123456789abcdef-2"', 'content-length': '12', 'last-modified': LAST_MODIFIED } });
    expect(((await (await bucket().multipart('v.mp4', 'up-1')).complete(parts).catch((e) => e)) as BlobError).code).toBe('not_found');
    r2Handler = (call) => new Response(call.method === 'POST' ? NO_UPLOAD : null, { status: 404 });
    expect(((await (await bucket().multipart('v.mp4', 'up-1')).complete(parts).catch((e) => e)) as BlobError).code).toBe('not_found');
  });
});

describe('serve', () => {
  test('an asctime If-Modified-Since is read as GMT, whatever the server time zone', async () => {
    r2Handler = (call) => {
      const since = call.headers.get('if-modified-since');
      if (since && Date.parse(since) >= Date.parse(LAST_MODIFIED)) return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      return new Response('0123456789', { headers: { etag: '"v1"', 'content-length': '10', 'last-modified': LAST_MODIFIED } });
    };
    const res = await bucket().serve(new Request('https://app.test/f', { headers: { 'if-modified-since': 'Wed Dec  9 10:00:00 2026' } }), 'f');
    expect(res.status).toBe(304);
  });

  test('a file that kept changing while read is an error, not a 412, when the request had no precondition', async () => {
    let version = 1;
    r2Handler = (call) => {
      const etag = `"v${version}"`;
      if (call.url.searchParams.has('response-content-encoding')) return new Response('', { status: 412 });
      version++;
      return new Response(null, { headers: { etag, 'content-length': '2', 'content-encoding': 'br' } });
    };
    const e = (await bucket().serve(new Request('https://app.test/f'), 'f').catch((err) => err)) as BlobError;
    expect(BlobError.is(e) && e.code).toBe('conflict');
  });
});

describe('serve headers', () => {
  test('every Set-Cookie in headers reaches the response', async () => {
    r2Handler = () => new Response('x', { headers: { etag: '"v1"', 'content-length': '1', 'last-modified': LAST_MODIFIED } });
    const headers = new Headers([
      ['set-cookie', 'a=1'],
      ['set-cookie', 'b=2'],
      ['x-app', 'y'],
    ]);
    const res = await bucket().serve(new Request('https://app.test/f'), 'f', { headers });
    expect(res.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(res.headers.get('x-app')).toBe('y');
  });
});

describe('updateJson', () => {
  test('a stored language put() would refuse is dropped, not a failure on every attempt', async () => {
    r2Handler = (call) => {
      if (call.method === 'PUT') return new Response('', { headers: { etag: '"v2"' } });
      return new Response('{"n":1}', { headers: { etag: '"v1"', 'content-length': '7', 'content-language': 'en US (English)', 'last-modified': LAST_MODIFIED } });
    };
    await bucket().updateJson<{ n: number }>('c.json', (prev) => ({ n: prev!.n + 1 }), { maxAttempts: 1 });
    expect(calls.find((c) => c.method === 'PUT')!.headers.get('content-language')).toBeNull();
  });

  test('a gzip document is read decompressed and written back plain, keeping its filename and language', async () => {
    const stored = gzipSync(JSON.stringify({ count: 1 }));
    r2Handler = (call) => {
      if (call.method === 'PUT') return new Response('', { headers: { etag: '"v2"' } });
      const raw = call.url.searchParams.has('response-content-encoding');
      return new Response(raw ? stored : null, {
        headers: { etag: '"v1"', 'content-length': String(stored.length), 'content-encoding': 'gzip', 'content-disposition': 'attachment; filename="c.json"', 'content-language': 'en', 'last-modified': LAST_MODIFIED },
      });
    };
    await bucket().updateJson<{ count: number }>('c.json', (prev) => ({ count: prev!.count + 1 }), { maxAttempts: 1 });
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(new TextDecoder().decode(put.body as Uint8Array)).toBe('{"count":2}');
    expect(put.headers.get('content-encoding')).toBeNull();
    expect(put.headers.get('content-disposition')).toContain('c.json');
    expect(put.headers.get('content-language')).toBe('en');
  });
});
