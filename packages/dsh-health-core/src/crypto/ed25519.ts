/**
 * Ed25519 (RFC 8032) over @noble/curves: seeds ↔ raw public keys, sign, verify.
 * Pure JavaScript and constant-time, so the same code signs in the relay, in the
 * plugins and in the browser portal (where WebCrypto's Ed25519 is still unevenly
 * available, and is asynchronous anyway). The DER helpers keep the RFC 8410
 * PKCS#8 / SPKI wrapping for interop with tools that import Ed25519 keys.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { concat, fromHex, randomBytes } from './bytes.ts';

/** RFC 8410: SEQUENCE { INTEGER 0, SEQUENCE { OID 1.3.101.112 }, OCTET STRING { OCTET STRING (32) } } */
const PKCS8_PREFIX = fromHex('302e020100300506032b657004220420');
/** RFC 8410: SEQUENCE { SEQUENCE { OID 1.3.101.112 }, BIT STRING (32) } */
const SPKI_PREFIX = fromHex('302a300506032b6570032100');

export interface Ed25519KeyPair {
  /** 32-byte raw public key. */
  publicKeyBytes: Uint8Array;
  /** 32-byte seed (the private key). */
  seed: Uint8Array;
}

/** 32-byte seed → PKCS#8 DER. */
export function ed25519Pkcs8FromSeed(seed: Uint8Array): Uint8Array {
  if (seed.length !== 32) throw new Error('Ed25519 seed must be 32 bytes');
  return concat(PKCS8_PREFIX, seed);
}

/** 32-byte raw public key → SPKI DER. */
export function ed25519SpkiFromPublic(publicKeyBytes: Uint8Array): Uint8Array {
  if (publicKeyBytes.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return concat(SPKI_PREFIX, publicKeyBytes);
}

export function ed25519KeyPairFromSeed(seed: Uint8Array): Ed25519KeyPair {
  return { publicKeyBytes: ed25519.getPublicKey(seed), seed };
}

export function generateEd25519KeyPair(): Ed25519KeyPair {
  return ed25519KeyPairFromSeed(randomBytes(32));
}

export function ed25519Sign(seed: Uint8Array, data: Uint8Array): Uint8Array {
  return ed25519.sign(data, seed);
}

export function ed25519Verify(publicKeyBytes: Uint8Array, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    return ed25519.verify(signature, data, publicKeyBytes);
  } catch {
    return false;
  }
}

/** Canonical JSON (sorted keys, no whitespace) — the byte string LifeMesh signs and hashes. */
export function canonicalJson(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(sortDeep(value)));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortDeep(v);
    }
    return out;
  }
  return value;
}
