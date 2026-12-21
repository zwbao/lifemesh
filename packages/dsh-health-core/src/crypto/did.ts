/**
 * `did:key` identifiers for Ed25519 (W3C DID Core, did:key spec v0.7):
 * `did:key:z6Mk…` where the body is multibase(base58btc(0xed 0x01 ‖ public key)).
 * A did:key is self-certifying — the identifier *is* the key — so the relay
 * and the plugin can verify an organisation's signature without a registry lookup.
 */
import { fromHex, toBase64Url, toHex } from './bytes.ts';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ED25519_PREFIX = new Uint8Array([0xed, 0x01]);
/** Every `0xed01 ‖ 32 bytes` value starts with these base58 characters, hence `did:key:z6Mk…`. */
const ED25519_PREFIX_BASE58 = '6Mk';

export function base58Encode(bytes: Uint8Array): string {
  let value = BigInt(`0x${bytes.length ? toHex(bytes) : '0'}`);
  let encoded = '';
  while (value > 0n) {
    encoded = ALPHABET[Number(value % 58n)] + encoded;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    encoded = `1${encoded}`;
  }
  return encoded;
}

export function base58Decode(text: string): Uint8Array {
  let value = 0n;
  for (const char of text) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) throw new Error(`invalid base58 character ${char}`);
    value = value * 58n + BigInt(index);
  }
  // Leading `1`s encode zero bytes; the rest is the big-endian integer.
  let zeros = 0;
  while (zeros < text.length && text[zeros] === '1') zeros += 1;
  let hex = value.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return new Uint8Array([...new Uint8Array(zeros), ...(value === 0n ? new Uint8Array() : fromHex(hex))]);
}

/** `did:key` for a raw 32-byte Ed25519 public key. */
export function didKeyFromEd25519(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new Error('Ed25519 public keys are 32 bytes');
  return `did:key:z${base58Encode(new Uint8Array([...ED25519_PREFIX, ...publicKey]))}`;
}

/** The raw Ed25519 public key behind a `did:key`, or undefined when the DID is not an Ed25519 did:key. */
export function ed25519FromDidKey(did: string): Uint8Array | undefined {
  const match = /^did:key:(z[1-9A-HJ-NP-Za-km-z]+)$/.exec(did.trim());
  if (!match) return undefined;
  let decoded: Uint8Array;
  try {
    decoded = base58Decode(match[1]!.slice(1)); // drop the multibase 'z'
  } catch {
    return undefined;
  }
  if (decoded.length !== 34 || decoded[0] !== ED25519_PREFIX[0] || decoded[1] !== ED25519_PREFIX[1]) return undefined;
  return decoded.slice(2);
}

/** Convenience for wire formats that carry base64url raw keys. */
export function ed25519ToBase64Url(publicKey: Uint8Array): string {
  return toBase64Url(publicKey);
}
