/**
 * Relay keys and signatures (docs/03 §2.3, docs/05 §4.4):
 *   • platform Ed25519 signature over every published Demand Manifest;
 *   • log key that signs tree heads;
 *   • organisation requests signed with the key behind the org's did:key.
 */
import { canonicalJson, ed25519KeyPairFromSeed, ed25519Sign, ed25519Verify, fromBase64Url, sha256, toBase64Url, toHex, utf8, type Ed25519KeyPair } from '@lifemesh/dsh-health-core/crypto';
import { ed25519FromDidKey } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';

export class RelayKeys {
  readonly logKeyPair: Ed25519KeyPair;
  readonly platformKeyPair: Ed25519KeyPair;

  constructor(logKeySeed: Uint8Array, platformKeySeed: Uint8Array) {
    this.logKeyPair = ed25519KeyPairFromSeed(logKeySeed);
    this.platformKeyPair = ed25519KeyPairFromSeed(platformKeySeed);
  }

  get logPublicKey(): string {
    return toBase64Url(this.logKeyPair.publicKeyBytes);
  }

  get platformPublicKey(): string {
    return toBase64Url(this.platformKeyPair.publicKeyBytes);
  }

  /** Everything the platform vouches for: the manifest with the signature and proof fields removed. */
  static manifestSigningBytes(manifest: DemandManifest): Uint8Array {
    const { crypto, transparency_proof: _proof, ...rest } = manifest;
    const { platform_ed25519_signature: _signature, ...cryptoRest } = crypto;
    return canonicalJson({ ...rest, crypto: cryptoRest });
  }

  signManifest(manifest: DemandManifest): string {
    return toBase64Url(ed25519Sign(this.platformKeyPair.seed, RelayKeys.manifestSigningBytes(manifest)));
  }

  /** The transparency-log leaf: the signed manifest without its inclusion proof. */
  static leafBytes(signedManifest: DemandManifest): Uint8Array {
    const { transparency_proof: _proof, ...rest } = signedManifest;
    return canonicalJson(rest);
  }
}

export function verifyPlatformSignature(manifest: DemandManifest, platformPublicKey: Uint8Array): boolean {
  if (!manifest.crypto.platform_ed25519_signature) return false;
  let signature: Uint8Array;
  try {
    signature = fromBase64Url(manifest.crypto.platform_ed25519_signature);
  } catch {
    return false;
  }
  return ed25519Verify(platformPublicKey, RelayKeys.manifestSigningBytes(manifest), signature);
}

/** Verifies `signature` (base64url) against the Ed25519 key behind the org's did:key. */
export function verifyOrgSignature(orgId: string, message: Uint8Array, signature: string): boolean {
  const key = ed25519FromDidKey(orgId);
  if (!key) return false;
  try {
    return ed25519Verify(key, message, fromBase64Url(signature));
  } catch {
    return false;
  }
}

/** Canonical bytes a portal caller signs: method, path, body hash and timestamp bind every request. */
export function portalSigningBytes(method: string, pathWithQuery: string, body: Uint8Array | string, timestamp: string, nonce: string): Uint8Array {
  const bodyHash = toHex(sha256(typeof body === 'string' ? utf8(body) : body));
  return utf8(`${method.toUpperCase()}\n${pathWithQuery}\n${bodyHash}\n${timestamp}\n${nonce}`);
}

export const PORTAL_HEADERS = { org: 'x-lifemesh-org', timestamp: 'x-lifemesh-timestamp', nonce: 'x-lifemesh-nonce', signature: 'x-lifemesh-signature' } as const;
