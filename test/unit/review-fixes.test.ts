import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { Bucket } from '../../src/index.ts';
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
  decompress?: boolean;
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
      const call: Call = { method: (init.method ?? 'GET').toUpperCase(), url: new URL(url), headers: new Headers(init.headers), body, decompress: (init as { decompress?: boolean }).decompress };
      calls.push(call);
      return r2Handler(call);
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
});
afterAll(() => {
  resetCredentialCaches();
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

  const markerHeader = 'x-amz-meta-upstash-multipart';
  const created = '<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>';
  const stored = (marker: string, etag = finished) => new Response(null, {
    headers: { etag: `"${etag}"`, [markerHeader]: marker, 'x-amz-meta-owner': 'u7', 'content-length': '12', 'content-type': 'video/mp4', 'last-modified': LAST_MODIFIED },
  });

  test('a retry in another request needs the same upload and the same bytes', async () => {
    let marker = '';
    r2Handler = (call) => {
      if (call.url.searchParams.has('uploads')) {
        marker = call.headers.get(markerHeader)!;
        return new Response(created);
      }
      if (call.method === 'POST') return new Response(NO_UPLOAD, { status: 404 });
      return stored(marker);
    };
    const first = await bucket().multipart('v.mp4', { metadata: { owner: 'u7' } });
    const resumed = await bucket().multipart(first.path, first.uploadId);
    const success = r2Handler;
    r2Handler = (call) => call.method === 'HEAD' ? new Response(null, { status: 429 }) : success(call);
    const noRetry = await new Bucket({ token: TOKEN, retry: false }).multipart(first.path, first.uploadId);
    await expect(noRetry.complete(parts)).rejects.toMatchObject({ code: 'rate_limited' });
    r2Handler = success;
    const blob = await resumed.complete(parts, { allowOverwrite: false });
    expect(blob).toMatchObject({ path: 'v.mp4', size: 12, etag: `"${finished}"`, contentType: 'video/mp4' });
    expect((await bucket().info(first.path)).metadata).toEqual({ owner: 'u7' });
    expect((await bucket().get(first.path)).metadata).toEqual({ owner: 'u7' });
    await expect(resumed.complete(parts.slice(0, 1))).rejects.toMatchObject({ code: 'not_found' });
    const bare = await bucket().multipart(first.path, 'up-1');
    await expect(bare.complete(parts)).rejects.toMatchObject({ code: 'not_found' });
    // Another upload with the same parts, after this one was aborted or failed its precondition.
    marker = 'mp1-' + '0'.repeat(32);
    await expect(resumed.complete(parts, { allowOverwrite: false })).rejects.toMatchObject({ code: 'not_found' });
    await expect(resumed.complete(parts)).rejects.toMatchObject({ code: 'not_found' });
  });

  test('an overwrite between complete and HEAD never mixes two object records', async () => {
    let marker = '';
    let etag = 'other-2';
    r2Handler = (call) => {
      if (call.url.searchParams.has('uploads')) {
        marker = call.headers.get(markerHeader)!;
        return new Response(created);
      }
      if (call.method === 'POST') return new Response(`<CompleteMultipartUploadResult><ETag>"${finished}"</ETag></CompleteMultipartUploadResult>`);
      return stored(marker, etag);
    };
    const upload = await bucket().multipart('v.mp4');
    await expect(upload.complete(parts)).rejects.toMatchObject({ code: 'conflict' });
    etag = finished;
    expect((await upload.complete(parts)).etag).toBe(`"${finished}"`);
    marker = 'another-upload';
    await expect(upload.complete(parts)).rejects.toMatchObject({ code: 'conflict' });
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

  test('a range unsatisfiable before a replacement can match the new file', async () => {
    let first = true;
    r2Handler = (call) => {
      if (first) {
        first = false;
        return new Response(null, { status: 416, headers: { 'content-range': 'bytes */4' } });
      }
      const headers = { etag: '"larger"', 'content-length': '10' };
      if (!call.headers.has('range')) return new Response('0123456789', { headers });
      return new Response('56789', { status: 206, headers: { ...headers, 'content-length': '5', 'content-range': 'bytes 5-9/10' } });
    };
    const response = await bucket().serve(new Request('https://app.test/f', { headers: { range: 'bytes=5-', 'if-range': '"larger"' } }), 'f');
    expect([response.status, await response.text()]).toEqual([206, '56789']);
  });

  test('transport retries and abort finish before a fetch wrapper reads its tee branches', async () => {
    const siblings: ReadableStream[] = [];
    const pending = (status: number) => {
      const [body, sibling] = new ReadableStream<Uint8Array>().tee();
      siblings.push(sibling);
      return new Response(body, { status });
    };
    let raw = 0;
    let parts = 0;
    r2Handler = (call) => {
      if (call.method === 'DELETE') return pending(404);
      if (call.method === 'PUT') return parts++ === 0 ? pending(503) : new Response(null, { headers: { etag: '"p1"' } });
      if (call.url.searchParams.has('response-content-encoding')) {
        return raw++ === 0 ? pending(503) : new Response('gz', { headers: { etag: '"v1"', 'content-length': '2' } });
      }
      return new Response(null, { headers: { etag: '"v1"', 'content-length': '2', 'content-encoding': 'gzip' } });
    };
    const client = new Bucket({ token: TOKEN, retry: { backoff: () => 0 } });
    const exercise = async () => {
      const file = await client.get('f');
      expect(await new Response(file.body).text()).toBe('gz');
      const upload = await client.multipart('g', 'up-1');
      await upload.uploadPart(1, 'a');
      await upload.abort();
      return siblings.length;
    };
    try {
      expect(await Promise.race([exercise(), Bun.sleep(2000)])).toBe(3);
    } finally {
      for (const sibling of siblings) await sibling.cancel();
    }
  });

  test('an internal retry exhausted by overwrites is not a failed client precondition', async () => {
    let version = 1;
    r2Handler = (call) => {
      const etag = `"v${version}"`;
      if (call.url.searchParams.has('response-content-encoding')) return new Response('', { status: 412 });
      version++;
      return new Response(null, { headers: { etag, 'content-length': '2', 'content-encoding': 'br' } });
    };
    for (const headers of [new Headers(), new Headers({ 'if-match': '*' })]) {
      await expect(bucket().serve(new Request('https://app.test/f', { headers }), 'f')).rejects.toMatchObject({ code: 'conflict' });
    }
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

  for (const encoding of ['gzip', 'br']) {
    test(`a ${encoding} document is decoded by fetch and written back plain, keeping its filename and language`, async () => {
      const json = JSON.stringify({ count: 1 });
      const stored = encoding === 'br' ? brotliCompressSync(json) : gzipSync(json);
      r2Handler = (call) => {
        if (call.method === 'PUT') return new Response('', { headers: { etag: '"v2"' } });
        const raw = call.decompress === false || call.url.searchParams.has('response-content-encoding');
        return new Response(raw ? stored : json, {
          headers: { etag: '"v1"', 'content-length': String(stored.length), 'content-encoding': encoding, 'content-disposition': 'attachment; filename="c.json"', 'content-language': 'en', 'last-modified': LAST_MODIFIED },
        });
      };
      await bucket().updateJson<{ count: number }>('c.json', (prev) => ({ count: prev!.count + 1 }), { maxAttempts: 1 });
      expect(calls.map((c) => c.method)).toEqual(['GET', 'PUT']);
      const put = calls[1]!;
      expect(new TextDecoder().decode(put.body as Uint8Array)).toBe('{"count":2}');
      expect(put.headers.get('if-match')).toBe('"v1"');
      expect(put.headers.get('content-encoding')).toBeNull();
      expect(put.headers.get('content-disposition')).toContain('c.json');
      expect(put.headers.get('content-language')).toBe('en');
    });
  }
});
