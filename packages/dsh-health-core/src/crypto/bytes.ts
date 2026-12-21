/**
 * Byte helpers shared by the crypto layer. All functions treat input as untrusted length-wise and copy
 * defensively, and nothing here needs Node: the same module runs in the relay, the plugins and the browser portal.
 */

export const HEX = '0123456789abcdef';

/** Every helper returns a `Uint8Array<ArrayBuffer>`: acceptable to WebCrypto, Blob and fetch bodies alike. */

/** Cryptographically random bytes from the platform CSPRNG (WebCrypto; asked in ≤ 64 KiB slices as the API requires). */
export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  for (let at = 0; at < n; at += 65_536) globalThis.crypto.getRandomValues(out.subarray(at, Math.min(n, at + 65_536)));
  return out;
}

/** A 256-bit random token, returned raw. */
export function randomToken256(): Uint8Array {
  return randomBytes(32);
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += HEX[b >> 4]! + HEX[b & 15];
  return out;
}

export function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || /[^0-9a-f]/.test(clean)) throw new Error('invalid hex string');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!, b1 = bytes[i + 1], b2 = bytes[i + 2];
    const n = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]!;
    out += b1 === undefined ? '' : B64URL[(n >> 6) & 63]!;
    out += b2 === undefined ? '' : B64URL[n & 63]!;
  }
  return out;
}

/** Decodes base64url (standard base64 is accepted too; padding optional; whitespace ignored). Throws on any other character. */
export function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  const clean = s.replace(/\s+/g, '');
  if (clean.length % 4 === 1 || /[^A-Za-z0-9+\/_=-]/.test(clean)) throw new Error('invalid base64url string');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let at = 0;
  for (const char of clean) {
    if (char === '=') break;
    const code = char.charCodeAt(0);
    const value = char === '-' || char === '+' ? 62 : char === '_' || char === '/' ? 63 : code >= 97 ? code - 71 : code >= 65 ? code - 65 : code + 4;
    buffer = ((buffer << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (buffer >>> bits) & 0xff;
    }
  }
  return out.subarray(0, at);
}

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function u16le(n: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, true);
  return b;
}

export function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

export function u64le(n: bigint | number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
}

export function readU16le(b: Uint8Array, at: number): number {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(at, true);
}

export function readU32le(b: Uint8Array, at: number): number {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at, true);
}

export function readU64le(b: Uint8Array, at: number): bigint {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(at, true);
}

export function utf8(s: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(s);
}

/** Equality by XOR-folding every byte, so the time taken does not depend on where two inputs first differ. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Best-effort memory scrubbing. JS gives no guarantee the engine keeps no copy, but overwriting is still the right hygiene. */
export function zeroize(...buffers: Uint8Array[]): void {
  for (const b of buffers) b.fill(0);
}

/** Uniformly distributed integer in [0, maxExclusive) using rejection sampling. */
export function randomInt(maxExclusive: number): number {
  if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) throw new Error('maxExclusive must be a positive integer');
  if (maxExclusive === 1) return 0;
  const range = 0x1_0000_0000;
  const limit = range - (range % maxExclusive);
  for (;;) {
    const v = randomBytes(4);
    const x = ((v[0]! << 24) >>> 0) + (v[1]! << 16) + (v[2]! << 8) + v[3]!;
    if (x < limit) return x % maxExclusive;
  }
}
