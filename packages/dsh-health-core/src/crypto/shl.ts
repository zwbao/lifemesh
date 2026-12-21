/**
 * SMART Health Links (HL7/smart-health-cards-and-links, `links-specification.md`).
 *
 *   payload  = { url, key, exp, flag, label, v }   (minified JSON)
 *   link     = `shlink:/` + base64url(payload)     (also `https://viewer#shlink:/…`)
 *   manifest = POST url { passcode? } → { files: [{ contentType, location | embedded }] }
 *   file     = JWE compact, alg "dir", enc "A256GCM", cty <content type>, optional zip "DEF"
 *
 * The `key` (32 random bytes) never leaves the sharer and the receiver; the host
 * only ever stores ciphertext. `flag` "P" requires a passcode at manifest fetch.
 */
import { CompactEncrypt, compactDecrypt } from 'jose';
import { constantTimeEqual, fromBase64Url, randomBytes, toBase64Url, utf8 } from './bytes.ts';

export const SHL_VERSION = '1';
export const SHL_FLAG_PASSCODE = 'P';
export const SHL_FLAG_LONG_TERM = 'L';
export const SHL_PASSCODE_LENGTH = 6;
/** The spec's lifetime cap on wrong passcode attempts per link. */
export const SHL_MAX_WRONG_PASSCODES = 10;
const PBKDF2_ITERATIONS = 210_000;

export interface ShlPayload {
  url: string;
  /** 43 characters: 32 random bytes, base64url, unpadded. */
  key: string;
  /** Expiration, epoch seconds. */
  exp: number;
  flag?: string;
  label?: string;
  v: typeof SHL_VERSION;
}

export interface ShlKey {
  /** raw 32 bytes */
  key: Uint8Array;
  /** base64url form carried in the link */
  keyB64Url: string;
}

export function generateShlKey(): ShlKey {
  const key = randomBytes(32);
  return { key, keyB64Url: toBase64Url(key) };
}

/** Six digits from the CSPRNG, zero-padded (1e6 possibilities, so the host rate-limits guesses). */
export function generateShlPasscode(): string {
  // Rejection sampling keeps the distribution uniform over 0..999999.
  for (;;) {
    const bytes = randomBytes(4);
    const n = ((bytes[0]! << 24) >>> 0) + (bytes[1]! << 16) + (bytes[2]! << 8) + bytes[3]!;
    if (n < 4_294_000_000) return String(n % 1_000_000).padStart(SHL_PASSCODE_LENGTH, '0');
  }
}

export interface ShlCreateOptions {
  manifestUrl: string;
  expiresAt: Date;
  requirePasscode: boolean;
  longTerm?: boolean;
  label?: string;
  key?: ShlKey;
}

/** Build the standard SHL payload and the `shlink:/` form. */
export function createShlLink(options: ShlCreateOptions): { payload: ShlPayload; shl: string; key: ShlKey } {
  const key = options.key ?? generateShlKey();
  const flags = [options.requirePasscode ? SHL_FLAG_PASSCODE : null, options.longTerm ? SHL_FLAG_LONG_TERM : null]
    .filter((f): f is string => Boolean(f))
    .sort()
    .join('');
  const payload: ShlPayload = {
    url: options.manifestUrl,
    key: key.keyB64Url,
    exp: Math.floor(options.expiresAt.getTime() / 1000),
    ...(flags ? { flag: flags } : {}),
    ...(options.label ? { label: options.label } : {}),
    v: SHL_VERSION,
  };
  const shl = `shlink:/${toBase64Url(utf8(JSON.stringify(payload)))}`;
  return { payload, shl, key };
}

/** Wrap an SHL in a viewer URL; the `#` fragment keeps the payload out of server logs. */
export function shlViewerUrl(viewerBaseUrl: string, shl: string): string {
  return `${viewerBaseUrl.replace(/\/+$/, '')}#${shl}`;
}

export function parseShlLink(link: string): ShlPayload {
  const at = link.indexOf('shlink:/');
  if (at < 0) throw new Error('not a SMART Health Link');
  const encoded = link.slice(at + 'shlink:/'.length).replace(/#.*$/, '').trim();
  const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(encoded))) as ShlPayload;
  if (typeof payload.url !== 'string' || typeof payload.key !== 'string' || payload.key.length !== 43) {
    throw new Error('SMART Health Link payload is malformed');
  }
  if (payload.v !== SHL_VERSION) throw new Error(`unsupported SMART Health Link version ${payload.v}`);
  return payload;
}

export interface ShlFileInput {
  contentType: string;
  content: Uint8Array;
}

export interface ShlManifest {
  files: Array<{ contentType: string; location: string }>;
}

/** Encrypt one file per the spec (JWE dir / A256GCM). A fresh IV is generated for every call. */
export function encryptShlFile(content: Uint8Array, contentType: string, key: Uint8Array, compress = true): Promise<string> {
  const enc = new CompactEncrypt(content).setProtectedHeader({ alg: 'dir', enc: 'A256GCM', cty: contentType, ...(compress ? { zip: 'DEF' } : {}) });
  return enc.encrypt(key);
}

export async function decryptShlFile(jwe: string, key: Uint8Array): Promise<{ content: Uint8Array; contentType?: string }> {
  const { plaintext, protectedHeader } = await compactDecrypt(jwe, key);
  return { content: plaintext, contentType: typeof protectedHeader.cty === 'string' ? protectedHeader.cty : undefined };
}

/**
 * Salted, iterated hash of the passcode for the host to store. The host compares
 * hashes, so a database leak yields neither the passcode nor (with it) the data,
 * which additionally requires the 256-bit key held only in the link.
 */
export async function hashShlPasscode(passcode: string): Promise<{ salt: string; hash: string }> {
  if (!/^\d{6}$/.test(passcode)) throw new Error('passcode must be exactly 6 digits');
  const salt = randomBytes(16);
  const hash = await pbkdf2Sha256(passcode, salt, 32);
  return { salt: toBase64Url(salt), hash: toBase64Url(hash) };
}

export async function verifyShlPasscode(passcode: string, stored: { salt: string; hash: string }): Promise<boolean> {
  const expected = fromBase64Url(stored.hash);
  const actual = await pbkdf2Sha256(passcode, fromBase64Url(stored.salt), expected.length);
  return constantTimeEqual(actual, expected);
}

/** PBKDF2-HMAC-SHA-256 through WebCrypto: native and off the event loop in Node, the only option in the browser. */
async function pbkdf2Sha256(passcode: string, salt: Uint8Array<ArrayBuffer>, lengthBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', utf8(passcode), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS }, key, lengthBytes * 8));
}
