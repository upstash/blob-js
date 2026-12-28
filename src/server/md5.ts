// MD5 (RFC 1321). Web Crypto has none, and the SDK runs where node:crypto does not, so it is here:
// only to recognise the etag storage gives an object built from parts.

const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);

export function md5(data: Uint8Array): Uint8Array {
  const total = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, (data.length * 8) >>> 0, true);
  view.setUint32(total - 4, Math.floor(data.length / 0x20000000), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let off = 0; off < total; off += 64) {
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) [f, g] = [(b & c) | (~b & d), i];
      else if (i < 32) [f, g] = [(d & b) | (~d & c), (5 * i + 1) % 16];
      else if (i < 48) [f, g] = [b ^ c ^ d, (3 * i + 5) % 16];
      else [f, g] = [c ^ (b | ~d), (7 * i) % 16];
      f = (f + a + K[i]! + view.getUint32(off + g * 4, true)) >>> 0;
      a = d;
      d = c;
      c = b;
      const s = SHIFTS[(i >> 4) * 4 + (i % 4)]!;
      b = (b + ((f << s) | (f >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((w, i) => ov.setUint32(i * 4, w, true));
  return out;
}

/**
 * The etag storage gives an object completed from these parts: the MD5 of the parts' MD5s, then
 * `-` and how many there were. Undefined when a part's etag is not a plain MD5.
 */
export function multipartEtag(parts: { n: number; etag: string }[]): string | undefined {
  const sorted = [...parts].sort((x, y) => x.n - y.n);
  const joined = new Uint8Array(sorted.length * 16);
  for (const [i, p] of sorted.entries()) {
    const hex = p.etag.replace(/^"|"$/g, '');
    if (!/^[0-9a-f]{32}$/i.test(hex)) return undefined;
    for (let j = 0; j < 16; j++) joined[i * 16 + j] = parseInt(hex.slice(j * 2, j * 2 + 2), 16);
  }
  const digest = Array.from(md5(joined), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${digest}-${sorted.length}`;
}
