import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import type { BlobError } from '../../src/index.ts';
import { bytes, cleanup, p, priv, pub, sweep } from './setup.ts';

beforeAll(async () => {
  await Promise.all([sweep(pub), sweep(priv)]);
});
afterAll(async () => {
  for (const bucket of [pub, priv]) for (const upload of await bucket.listMultipartUploads({ prefix: p('') })) await bucket.abortMultipartUpload(upload);
  await Promise.all([cleanup(pub), cleanup(priv)]);
});

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (e: unknown) => e as BlobError);
const hex = async (algorithm: string, data: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest(algorithm, data as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('');
const MiB = 1024 * 1024;

describe('downloadAs, encoding, language', () => {
  const text = 'hello from a gzip object '.repeat(200);
  const gz = new Uint8Array(gzipSync(text));

  test('put stores them, info and get read them back, and get hands back the stored bytes', async () => {
    await pub.put(p('present/app.txt'), gz, { contentType: 'text/plain', encoding: 'gzip', downloadAs: 'Café ☕.txt', language: 'tr-TR' });
    const info = await pub.info(p('present/app.txt'));
    expect(info).toMatchObject({ size: gz.byteLength, encoding: 'gzip', downloadAs: 'Café ☕.txt', language: 'tr-TR' });

    const got = await pub.get(p('present/app.txt'));
    expect(got.encoding).toBe('gzip');
    expect(new Uint8Array(await new Response(got.body).arrayBuffer())).toEqual(gz);
    const part = await pub.get(p('present/app.txt'), { range: { offset: 0, length: 10 } });
    expect(part.range).toEqual({ offset: 0, length: 10 });
    expect(new Uint8Array(await new Response(part.body).arrayBuffer())).toEqual(gz.subarray(0, 10));

    // A browser reading the public url gets the encoding, decodes it, and is told to save it.
    const res = await fetch(info.url!);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('content-language')).toBe('tr-TR');
    expect(res.headers.get('content-disposition')).toContain("filename*=UTF-8''Caf%C3%A9%20%E2%98%95.txt");
    expect(await res.text()).toBe(text);
  });

  test('nothing stored reads back as nothing', async () => {
    await priv.put(p('present/plain.txt'), 'x');
    const info = await priv.info(p('present/plain.txt'));
    for (const key of ['downloadAs', 'encoding', 'language', 'sha256', 'sha1']) expect(key in info).toBe(false);
  });

  test('a signed upload pins them, and copy keeps them when it replaces the rest', async () => {
    const up = await priv.signedUploadUrl(p('present/signed.txt'), { contentType: 'text/plain', downloadAs: 'signed.txt', language: 'en' });
    expect((await fetch(up.url, { method: 'PUT', headers: up.headers, body: 'signed' })).status).toBe(200);
    expect(await priv.info(p('present/signed.txt'))).toMatchObject({ downloadAs: 'signed.txt', language: 'en' });

    await priv.copy(p('present/signed.txt'), p('present/copied.md'), { contentType: 'text/markdown' });
    expect(await priv.info(p('present/copied.md'))).toMatchObject({ contentType: 'text/markdown', downloadAs: 'signed.txt', language: 'en' });
    await priv.copy(p('present/signed.txt'), p('present/renamed.txt'), { downloadAs: 'other.txt' });
    expect(await priv.info(p('present/renamed.txt'))).toMatchObject({ contentType: 'text/plain', downloadAs: 'other.txt', language: 'en' });
  });
});

describe('md5, sha1 and the digests read back', () => {
  const data = bytes(70_000, 31);

  test('storage checks md5 and sha1 like sha256, and reports sha1 and sha256 back', async () => {
    const md5 = new Bun.CryptoHasher('md5').update(data).digest('hex');
    const sha1 = await hex('SHA-1', data);
    const sha256 = await hex('SHA-256', data);

    await expect(priv.put(p('sum/md5.bin'), data, { md5: '0'.repeat(32) })).rejects.toMatchObject({ code: 'checksum_mismatch' });
    await expect(priv.put(p('sum/sha1.bin'), data, { sha1: '0'.repeat(40) })).rejects.toMatchObject({ code: 'checksum_mismatch' });
    expect(await priv.exists(p('sum/md5.bin'))).toBe(false);
    expect(await priv.exists(p('sum/sha1.bin'))).toBe(false);

    const byMd5 = await priv.put(p('sum/md5.bin'), data, { md5 });
    expect(byMd5.etag).toBe(`"${md5}"`);
    await priv.put(p('sum/sha1.bin'), new Blob([data]).stream(), { sha1, size: data.byteLength });
    await priv.put(p('sum/sha256.bin'), data, { sha256 });

    expect((await priv.info(p('sum/sha1.bin'))).sha1).toBe(sha1);
    expect((await priv.info(p('sum/sha256.bin'))).sha256).toBe(sha256);
    const got = await priv.get(p('sum/sha256.bin'), { range: { offset: 0, length: 4 } });
    await got.body.cancel();
    expect(got.sha256).toBe(sha256);
    // Storage keeps no MD5 apart from the etag, which a single PUT's already is.
    expect('sha1' in (await priv.info(p('sum/md5.bin')))).toBe(false);
    expect(await failure(priv.put(p('sum/both.bin'), data, { md5, sha1 }))).toMatchObject({ code: 'invalid_input' });
  });
});

describe('list folders', () => {
  test('a delimiter lists one level, with the folders under it', async () => {
    await Promise.all(['tree/a/1', 'tree/a/2', 'tree/b/c/1', 'tree/top.txt'].map((k) => pub.put(p(k), 'x')));
    const page = await pub.list({ prefix: p('tree/'), delimiter: '/' });
    expect(page.blobs.map((b) => b.path)).toEqual([p('tree/top.txt')]);
    expect(page.folders).toEqual([p('tree/a/'), p('tree/b/')]);
    const deeper = await pub.list({ prefix: p('tree/b/'), delimiter: '/' });
    expect(deeper.folders).toEqual([p('tree/b/c/')]);
    expect((await pub.list({ prefix: p('tree/') })).folders).toEqual([]);

    // Folders count toward the limit, and the cursor carries on past them.
    const first = await pub.list({ prefix: p('tree/'), delimiter: '/', limit: 2 });
    expect([...first.folders, ...first.blobs.map((b) => b.path)]).toEqual([p('tree/a/'), p('tree/b/')]);
    const next = await pub.list({ prefix: p('tree/'), delimiter: '/', limit: 2, cursor: first.cursor });
    expect(next.blobs.map((b) => b.path)).toEqual([p('tree/top.txt')]);
  });
});

describe('multipart step by step', () => {
  test('three parts from three places: bytes, a signed part link, a sized stream', async () => {
    const path = p('mp/video.mp4');
    const started = await priv.multipart(path, { contentType: 'video/mp4', downloadAs: 'video.mp4', metadata: { owner: 'u7' } });
    const one = bytes(5 * MiB, 41);
    const two = bytes(5 * MiB, 42);
    const three = bytes(1234, 43);
    const p1 = await started.uploadPart(1, one);

    // A later request picks the upload back up by its id.
    const resumed = await priv.multipart(path, started.uploadId);
    const link = await priv.signedUploadUrl(path, { uploadId: resumed.uploadId, part: 2, size: two.byteLength });
    expect(link.headers).toEqual({ 'content-length': String(two.byteLength) });
    const sent = await fetch(link.url, { method: 'PUT', headers: link.headers, body: two });
    expect(sent.status).toBe(200);
    const p3 = await resumed.uploadPart(3, new Blob([three]).stream(), { size: three.byteLength });

    const landed = await resumed.parts();
    expect(landed.map((x) => [x.partNumber, x.size])).toEqual([
      [1, 5 * MiB],
      [2, 5 * MiB],
      [3, 1234],
    ]);
    expect(landed[0]!.etag).toBe(p1.etag);
    expect(landed[2]!.etag).toBe(p3.etag);

    const blob = await resumed.complete(landed);
    expect(blob).toMatchObject({ path, size: 10 * MiB + 1234, contentType: 'video/mp4' });
    expect(blob.etag).toMatch(/-3"$/);
    const retry = await priv.multipart(path, started.uploadId);
    expect(await retry.complete(landed)).toEqual(blob);
    expect(await priv.info(path)).toMatchObject({ downloadAs: 'video.mp4', metadata: { owner: 'u7' } });
    const back = new Uint8Array(await new Response((await priv.get(path)).body).arrayBuffer());
    expect(back.subarray(0, 5 * MiB)).toEqual(one);
    expect(back.subarray(5 * MiB, 10 * MiB)).toEqual(two);
    expect(back.subarray(10 * MiB)).toEqual(three);
    expect(await failure(resumed.parts())).toMatchObject({ code: 'not_found' });
  }, 120_000);

  test('parts that break the size rule are refused, and the upload survives to be fixed or aborted', async () => {
    const upload = await priv.multipart(p('mp/uneven.bin'));
    const small = [await upload.uploadPart(1, bytes(MiB, 1)), await upload.uploadPart(2, bytes(10, 2))];
    expect(await failure(upload.complete(small))).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('under 5 MiB') });
    const big = [await upload.uploadPart(1, bytes(5 * MiB, 1)), await upload.uploadPart(2, bytes(6 * MiB, 2))];
    expect(await failure(upload.complete(big))).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('not the same size') });
    expect((await upload.parts()).length).toBe(2);
    await upload.abort();
    await upload.abort();
    expect(await failure(upload.parts())).toMatchObject({ code: 'not_found' });
  }, 120_000);

  test('allowOverwrite: false refuses a taken path, and the upload is gone after', async () => {
    const path = p('mp/taken.bin');
    const first = await priv.put(path, 'first');
    const upload = await priv.multipart(path);
    const part = await upload.uploadPart(1, 'second');
    expect(await failure(upload.complete([part], { allowOverwrite: false }))).toMatchObject({ code: 'already_exists', etag: first.etag, size: 5 });
    expect(await failure(upload.parts())).toMatchObject({ code: 'not_found' });
    expect((await priv.info(path)).etag).toBe(first.etag);

    const again = await priv.multipart(path);
    const ok = await again.complete([await again.uploadPart(1, 'third')], { ifUnchanged: first.etag });
    expect(ok.size).toBe(5);
  });
});

describe('serve', () => {
  const req = (headers: Record<string, string> = {}, method = 'GET') => new Request('https://app.test/f', { method, headers });

  test('ranges, conditions and HEAD, against a public and a private bucket', async () => {
    for (const bucket of [pub, priv]) {
      const path = p('serve/clip.mp4');
      const data = bytes(100_000, 51);
      const put = await bucket.put(path, data, { contentType: 'video/mp4', cache: 'revalidate', language: 'en' });

      const whole = await bucket.serve(req(), path);
      expect(whole.status).toBe(200);
      expect(Object.fromEntries(whole.headers)).toMatchObject({ 'content-type': 'video/mp4', 'content-length': '100000', etag: put.etag, 'accept-ranges': 'bytes', 'content-language': 'en' });
      expect(whole.headers.get('cache-control')).toContain('max-age=0, must-revalidate');
      expect(new Uint8Array(await whole.arrayBuffer())).toEqual(data);

      const part = await bucket.serve(req({ range: 'bytes=1000-1999' }), path);
      expect([part.status, part.headers.get('content-range'), part.headers.get('content-length')]).toEqual([206, 'bytes 1000-1999/100000', '1000']);
      expect(new Uint8Array(await part.arrayBuffer())).toEqual(data.subarray(1000, 2000));

      const repeat = await bucket.serve(req({ 'if-none-match': put.etag }), path);
      expect([repeat.status, repeat.headers.get('etag'), await repeat.text()]).toEqual([304, put.etag, '']);
      const lastModified = whole.headers.get('last-modified')!;
      expect((await bucket.serve(req({ 'if-modified-since': lastModified }), path)).status).toBe(304);
      expect((await bucket.serve(req({ 'if-match': '"stale"' }), path)).status).toBe(412);
      const past = await bucket.serve(req({ range: 'bytes=200000-' }), path);
      expect([past.status, past.headers.get('content-range')]).toEqual([416, 'bytes */100000']);

      const stale = await bucket.serve(req({ range: 'bytes=0-9', 'if-range': '"stale"' }), path);
      expect([stale.status, (await stale.arrayBuffer()).byteLength]).toEqual([200, 100_000]);
      const held = await bucket.serve(req({ range: 'bytes=0-9', 'if-range': put.etag }), path);
      expect([held.status, (await held.arrayBuffer()).byteLength]).toEqual([206, 10]);
      const dated = await bucket.serve(req({ range: 'bytes=0-9', 'if-range': lastModified }), path);
      expect([dated.status, (await dated.arrayBuffer()).byteLength]).toEqual([200, 100_000]);

      const head = await bucket.serve(req({}, 'HEAD'), path);
      expect([head.status, head.headers.get('content-length'), head.body]).toEqual([200, '100000', null]);
      expect((await bucket.serve(req(), p('serve/missing'))).status).toBe(404);

      const saved = await bucket.serve(req(), path, { downloadAs: 'clip.mp4' });
      await saved.body?.cancel();
      expect(saved.headers.get('content-disposition')).toContain('filename="clip.mp4"');
    }
  });

  test('a gzip file is sent as stored, for the browser to decode', async () => {
    const text = 'served gzip '.repeat(500);
    const gz = new Uint8Array(gzipSync(text));
    await priv.put(p('serve/app.js'), gz, { contentType: 'text/javascript', encoding: 'gzip' });
    const res = await priv.serve(req(), p('serve/app.js'));
    expect([res.headers.get('content-encoding'), res.headers.get('content-length')]).toEqual(['gzip', String(gz.byteLength)]);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(gz);
  });
});
