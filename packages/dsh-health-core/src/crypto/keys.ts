/**
 * The four-level hierarchical key tree (docs/01 §2.1):
 *
 *   MVK
 *    ├─ HKDF(MVK, "lifemesh:sqlcipher:v1")            → SQLCipher DB key
 *    ├─ HKDF(MVK, "lifemesh:profile:<profile_id>")    → Profile DEK (per family member)
 *    │    ├─ HKDF(ProfileDEK, "blob:<blob_id>")       → File DEK
 *    │    └─ HKDF(ProfileDEK, "tiledb:v1")            → TileDB AES-256-GCM array key
 *    ├─ HKDF(MVK, "lifemesh:identity:ed25519")        → local eConsent signing seed
 *    └─ HKDF(MVK, "lifemesh:backup:v1")               → backup manifest authentication key
 *
 * Every label is distinct, so no key is ever reused across roles, and a Profile
 * DEK never leaves the process that holds the MVK.
 */
import { hkdfSha256, hmacSha256 } from './hkdf.ts';
import { ed25519Pkcs8FromSeed } from './ed25519.ts';
import { toHex, utf8, zeroize } from './bytes.ts';
import type { VaultKeyRing } from '../contracts/services.ts';

export const HKDF_LABELS = {
  sqlcipher: 'lifemesh:sqlcipher:v1',
  profile: (profileId: string) => `lifemesh:profile:${profileId}`,
  blob: (blobId: string) => `blob:${blobId}`,
  tiledb: 'tiledb:v1',
  identity: 'lifemesh:identity:ed25519',
  backup: 'lifemesh:backup:v1',
} as const;

export class KeyRing implements VaultKeyRing {
  readonly mvk: Uint8Array;

  constructor(mvk: Uint8Array) {
    if (mvk.length !== 32) throw new Error('MVK must be 32 bytes');
    this.mvk = new Uint8Array(mvk);
  }

  sqlCipherKey(): Uint8Array {
    return hkdfSha256(this.mvk, HKDF_LABELS.sqlcipher);
  }

  /** `x'<64 hex>'` — the raw-key form the SQLCipher engine accepts. */
  sqlCipherKeyPragma(): string {
    return `x'${toHex(this.sqlCipherKey())}'`;
  }

  profileDek(profileId: string): Uint8Array {
    if (!profileId) throw new Error('profileId is required to derive a Profile DEK');
    return hkdfSha256(this.mvk, HKDF_LABELS.profile(profileId));
  }

  fileDek(profileId: string, blobId: string): Uint8Array {
    return hkdfSha256(this.profileDek(profileId), HKDF_LABELS.blob(blobId));
  }

  tileDbKey(profileId: string): Uint8Array {
    return hkdfSha256(this.profileDek(profileId), HKDF_LABELS.tiledb);
  }

  identitySeed(): Uint8Array {
    return hkdfSha256(this.mvk, HKDF_LABELS.identity);
  }

  identitySigningKeyPkcs8(): Uint8Array {
    return ed25519Pkcs8FromSeed(this.identitySeed());
  }

  backupKey(): Uint8Array {
    return hkdfSha256(this.mvk, HKDF_LABELS.backup);
  }

  /**
   * Per-study pseudonym (docs/04 §1.4): `HMAC-SHA256(ProfileDEK, demand_id || salt)`
   * so two institutions cannot join their tables on the same person.
   */
  studyPseudonym(profileId: string, demandId: string, salt: Uint8Array): string {
    return toHex(hmacSha256(this.profileDek(profileId), utf8(demandId), salt)).slice(0, 32);
  }

  destroy(): void {
    zeroize(this.mvk);
  }
}
