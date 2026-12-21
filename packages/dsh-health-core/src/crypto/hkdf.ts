/** HKDF-SHA256 (RFC 5869, empty salt) and HMAC-SHA256 — the two derivations used by the LifeMesh key tree (docs/01 §2.1). */
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, utf8 } from './bytes.ts';

/** Derive `length` bytes from `ikm` under the label `info`. */
export function hkdfSha256(ikm: Uint8Array, info: string, length = 32): Uint8Array {
  return hkdf(sha256, ikm, undefined, utf8(info), length);
}

/** HMAC-SHA256 over the concatenation of `messageParts`. */
export function hmacSha256(key: Uint8Array, ...messageParts: Uint8Array[]): Uint8Array {
  return hmac(sha256, key, concat(...messageParts));
}
