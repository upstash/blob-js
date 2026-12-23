import { describe, expect, spyOn, test } from 'bun:test';
import { aboutFile, BlobError, type BlobErrorCode, warnDev } from '../../src/shared/errors.ts';

// The table SPEC.tsx publishes. e.status is what a route answers with, so drift here is an API break.
const TABLE: Record<BlobErrorCode, number> = {
  not_found: 404,
  already_exists: 409,
  conflict: 409,
  not_modified: 304,
  range_not_satisfiable: 416,
  content_type_not_allowed: 400,
  invalid_input: 400,
  too_large: 413,
  empty_body: 400,
  length_required: 411,
  checksum_mismatch: 400,
  signature_mismatch: 403,
  unauthorized: 401,
  forbidden: 403,
  rate_limited: 429,
  mint_backoff: 429,
  not_ready: 503,
  partial_delete: 500,
  move_left_a_copy: 500,
  invalid_content_type_pattern: 500,
  request_failed: 500,
};

describe('status', () => {
  test('every code carries its documented status', () => {
    for (const [code, status] of Object.entries(TABLE)) {
      expect(new BlobError(code as BlobErrorCode).status).toBe(status);
    }
  });

  test('request_failed is the one code whose status the caller sets', () => {
    expect(new BlobError('request_failed', { status: 418 }).status).toBe(418);
    expect(new BlobError('request_failed').status).toBe(500);
  });

  test('every code has a message and none of them is empty', () => {
    for (const code of Object.keys(TABLE) as BlobErrorCode[]) {
      const e = new BlobError(code);
      expect(e.name).toBe('BlobError');
      expect(e.code).toBe(code);
      expect(e.message.length).toBeGreaterThan(0);
    }
  });
});

describe('aboutFile', () => {
  test('opens with the name when sentence case leaves it alone', () => {
    expect(aboutFile('cat.png', 'is empty')).toBe('cat.png is empty');
    expect(aboutFile('README', 'is empty')).toBe('README is empty');
  });

  test("puts 'the file' first when sentence case would raise the name", () => {
    expect(new BlobError('empty_body', aboutFile('notes', 'is empty')).message).toBe('The file notes is empty');
  });
});

describe('the hint stays out of the message', () => {
  test('e.message is what a page shows, e.hint is for the developer', () => {
    const e = new BlobError('length_required');
    expect(e.hint).toBe('pass { size } or { maxSize } so the length is known before the first byte');
    expect(e.message).toBe('Length required');
  });

  test('a caller hint stays on e.hint', () => {
    const e = new BlobError('content_type_not_allowed', { message: 'cat.txt is not a supported file type', hint: 'text/plain is not in contentTypes: image/png' });
    expect(e.message).toBe('cat.txt is not a supported file type');
    expect(e.hint).toBe('text/plain is not in contentTypes: image/png');
    expect(e.toJSON()).toMatchObject({ message: 'cat.txt is not a supported file type', hint: 'text/plain is not in contentTypes: image/png' });
  });

  test('a bare string is the message', () => {
    expect(new BlobError('forbidden', 'not your thread').message).toBe('Not your thread');
  });

  test('maxSize rejections do not carry the platform body cap hint', () => {
    const e = new BlobError('too_large', { message: 'body is 3000 bytes, over maxSize (2000)' });
    expect(e.hint).toBeUndefined();
    expect(e.message).toBe('Body is 3000 bytes, over maxSize (2000)');
  });
});

describe('sentence case', () => {
  test('every default message reads as a sentence, so an app prints it as it stands', () => {
    for (const code of Object.keys(TABLE) as BlobErrorCode[]) {
      expect(new BlobError(code).message[0]).toBe(new BlobError(code).message[0]!.toUpperCase());
    }
    expect(new BlobError('not_found').message).toBe('Not found');
    expect(new BlobError('conflict').message).toBe('The object changed since it was read');
  });

  test('a caller message is raised too', () => {
    expect(new BlobError('forbidden', 'not your thread').message).toBe('Not your thread');
  });

  test('an identifier at the start keeps its case', () => {
    expect(new BlobError('content_type_not_allowed', 'text/html is not allowed').message).toBe('text/html is not allowed');
    expect(new BlobError('content_type_not_allowed', 'image/svg+xml is not allowed').message).toBe('image/svg+xml is not allowed');
    expect(new BlobError('too_large', 'cat.png is 3.1 MB, over the 2 MB limit').message).toBe('cat.png is 3.1 MB, over the 2 MB limit');
    expect(new BlobError('invalid_input', 'metadata.note has characters storage does not carry back').message).toBe(
      'metadata.note has characters storage does not carry back',
    );
  });

  test('nothing to raise is left alone', () => {
    expect(new BlobError('partial_delete', '2 of 3 paths were not deleted').message).toBe('2 of 3 paths were not deleted');
    expect(new BlobError('request_failed', '').message).toBe('');
  });

  test('the wire round trip does not raise it twice', () => {
    const e = new BlobError('forbidden', 'not your thread');
    const back = BlobError.fromJSON(JSON.parse(JSON.stringify(e.toJSON())))!;
    expect(e.toJSON().message).toBe('Not your thread');
    expect(back.message).toBe('Not your thread');
  });
});

describe('is()', () => {
  test('accepts a structurally identical error from another copy of the package', () => {
    const foreign = Object.assign(new Error('not found'), {
      [Symbol.for('@upstash/blob/BlobError')]: true,
      code: 'not_found',
      status: 404,
    });
    expect(foreign instanceof BlobError).toBe(false);
    expect(BlobError.is(foreign)).toBe(true);
    if (BlobError.is(foreign)) expect(foreign.status).toBe(404);
  });

  test('rejects anything else', () => {
    expect(BlobError.is(new Error('x'))).toBe(false);
    expect(BlobError.is({ code: 'not_found', status: 404 })).toBe(false);
    expect(BlobError.is(null)).toBe(false);
    expect(BlobError.is(undefined)).toBe(false);
    expect(BlobError.is('not_found')).toBe(false);
    expect(BlobError.is({ [Symbol.for('@upstash/blob/BlobError')]: 'yes' })).toBe(false);
  });

  test('accepts its own', () => {
    expect(BlobError.is(new BlobError('conflict'))).toBe(true);
  });
});

describe('toJSON / fromJSON', () => {
  test('round trips the fields a route sends over the wire', () => {
    const e = new BlobError('partial_delete', { message: '2 of 3 paths were not deleted', failed: ['a', 'b'] });
    const json = e.toJSON();
    expect(json).toEqual({ code: 'partial_delete', message: '2 of 3 paths were not deleted', status: 500, failed: ['a', 'b'] });

    const back = BlobError.fromJSON(JSON.parse(JSON.stringify(json)));
    expect(BlobError.is(back)).toBe(true);
    expect(back!.code).toBe('partial_delete');
    expect(back!.message).toBe(e.message);
    expect(back!.status).toBe(500);
    expect(back!.failed).toEqual(['a', 'b']);
  });

  test('carries already_exists { etag, size } and does not fold the hint twice', () => {
    const e = new BlobError('already_exists', { message: 'x already exists', etag: '"abc"', size: 3 });
    const back = BlobError.fromJSON(e.toJSON())!;
    expect(back.etag).toBe('"abc"');
    expect(back.size).toBe(3);
    expect(back.status).toBe(409);

    const hinted = BlobError.fromJSON(new BlobError('signature_mismatch').toJSON())!;
    expect(hinted.message).toBe(new BlobError('signature_mismatch').message);
  });

  test('an http status overrides the body', () => {
    expect(BlobError.fromJSON({ code: 'request_failed', message: 'nope' }, 418)!.status).toBe(418);
  });

  test('undefined when the body is not one of ours', () => {
    expect(BlobError.fromJSON(undefined)).toBeUndefined();
    expect(BlobError.fromJSON(null)).toBeUndefined();
    expect(BlobError.fromJSON('not_found')).toBeUndefined();
    expect(BlobError.fromJSON({ error: 'nope' })).toBeUndefined();
    expect(BlobError.fromJSON({ code: 'made_up' })).toBeUndefined();
  });
});

test('a bare status gets the code that status means', () => {
  expect(BlobError.fromStatus(401).code).toBe('unauthorized');
  expect(BlobError.fromStatus(403, { message: 'nope' }).code).toBe('forbidden');
  expect(BlobError.fromStatus(413).code).toBe('too_large');
  expect(BlobError.fromStatus(401, { message: 'session expired' }).message).toBe('Session expired');
  // Nothing sensible to say about a 500 or a 502 beyond that the request failed.
  expect(BlobError.fromStatus(500).code).toBe('request_failed');
  expect(BlobError.fromStatus(502).status).toBe(502);
});

test('warnDev logs the hint in development only', () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  const was = process.env.NODE_ENV;
  try {
    const e = new BlobError('request_failed', { message: 'Upload failed. Try again', hint: 'storage responded 500' });
    process.env.NODE_ENV = 'production';
    warnDev(e);
    expect(warn).not.toHaveBeenCalled();
    process.env.NODE_ENV = 'development';
    warnDev(e);
    expect(warn).toHaveBeenCalledWith('[@upstash/blob] Upload failed. Try again: storage responded 500');
  } finally {
    process.env.NODE_ENV = was;
    warn.mockRestore();
  }
});
