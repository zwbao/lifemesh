/**
 * Key-encryption key and Master Vault Key handling (docs/01 §2).
 *
 *   passphrase ──Argon2id(64 MiB, 3 passes, 4 lanes)──▶ KEK ──AES-256-GCM──▶ wraps MVK
 *   24-word BIP39 ──256-bit entropy──▶ MVK = SHA-256(entropy)
 *
 * Only the wrapped MVK ever touches disk (`vault.meta.json`). Changing the
 * passphrase re-wraps 32 bytes; the hundred-GB blob store is untouched.
 */
import { gcm } from '@noble/ciphers/aes.js';
import { argon2id } from 'hash-wasm';
import { fromHex, randomBytes, toHex, zeroize } from './bytes.ts';

export const ARGON2ID_PARAMS = { memorySize: 65536, iterations: 3, parallelism: 4, hashLength: 32 } as const;
export const KEK_SALT_BYTES = 32;
export const MVK_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export interface Argon2Params {
  memorySize: number;
  iterations: number;
  parallelism: number;
  hashLength: number;
}

/** Argon2id via the hash-wasm WASM implementation (the PRD's 64 MiB / 3 / 4 profile by default). */
export async function deriveKek(passphrase: string, salt: Uint8Array, params: Argon2Params = ARGON2ID_PARAMS): Promise<Uint8Array> {
  if (salt.length !== KEK_SALT_BYTES) throw new Error(`KEK salt must be ${KEK_SALT_BYTES} bytes`);
  if (passphrase.length === 0) throw new Error('passphrase must not be empty');
  return argon2id({
    password: passphrase,
    salt,
    iterations: params.iterations,
    parallelism: params.parallelism,
    memorySize: params.memorySize,
    hashLength: params.hashLength,
    outputType: 'binary',
  });
}

export interface WrappedKey {
  /** hex */
  nonce: string;
  /** hex — ciphertext || GCM tag */
  ciphertext: string;
}

/** AES-256-GCM wrap. `aad` binds the ciphertext to its context (e.g. the vault id). */
export function wrapKey(kek: Uint8Array, keyMaterial: Uint8Array, aad: Uint8Array = new Uint8Array(0)): WrappedKey {
  const nonce = randomBytes(GCM_IV_BYTES);
  // The AEAD ciphertext is written as ciphertext ‖ tag, the layout every GCM consumer in the project expects.
  const ct = gcm(kek, nonce, aad).encrypt(keyMaterial);
  return { nonce: toHex(nonce), ciphertext: toHex(ct) };
}

/** Throws when the KEK is wrong (GCM tag mismatch) — i.e. when the passphrase or mnemonic is wrong. */
export function unwrapKey(kek: Uint8Array, wrapped: WrappedKey, aad: Uint8Array = new Uint8Array(0)): Uint8Array {
  const ct = fromHex(wrapped.ciphertext);
  if (ct.length < GCM_TAG_BYTES) throw new Error('wrapped key is truncated');
  try {
    return gcm(kek, fromHex(wrapped.nonce), aad).decrypt(ct);
  } catch {
    throw new Error('unwrap failed: wrong key or tampered ciphertext');
  }
}

/** Generate a fresh random 256-bit MVK. */
export function generateMvk(): Uint8Array {
  return randomBytes(MVK_BYTES);
}

/** Scrub every secret handed in. Callers use it in `finally` blocks. */
export function scrub(...keys: Uint8Array[]): void {
  zeroize(...keys);
}
