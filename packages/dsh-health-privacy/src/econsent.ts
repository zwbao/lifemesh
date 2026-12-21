/**
 * The electronic consent document (docs/04 §3): a structured record of exactly what the user agreed to
 * share with one study, signed on the device and kept twice — in the vault (`consent_grants`,
 * hash-chained audit log) and inside the encrypted payload, so the organisation holds the same
 * legal and ethical evidence the user does. The relay never sees it.
 *
 * Every document is signed with a key derived for that one grant, so two organisations comparing the
 * public keys of the eConsents they received learn nothing about whether the same person signed both.
 */
import { canonicalJson, ed25519KeyPairFromSeed, ed25519Sign, ed25519SpkiFromPublic, ed25519Verify, fromBase64Url, hkdfSha256, toBase64Url } from '@lifemesh/dsh-health-core/crypto';
import type { DeidentificationPreset, OmicsSliceMode, ScenarioType } from '@lifemesh/dsh-health-core/contracts';

export const ECONSENT_VERSION = '1.0.0' as const;
const SIGNER_INFO = 'lifemesh:econsent-signer:v1:';
/** SPKI for Ed25519 = 12 fixed DER bytes ahead of the 32 raw key bytes. */
const SPKI_BYTES = 44;
const SPKI_RAW_OFFSET = 12;

export interface ConsentedScope {
  fhir_resource_count: number;
  fhir_resource_types: string[];
  omics_slice_mode: OmicsSliceMode;
  omics_regions_grch38?: string[];
  omics_feature_domains?: string[];
  wearable_metrics?: string[];
  deidentification_preset: DeidentificationPreset;
  retention_days: number;
  interval_days?: number;
  total_duration_days?: number;
}

/** The document without its signature: what is signed, and what the preview shows before signing. */
export type UnsignedEConsent = Omit<EConsentDocument, 'signature_ed25519'>;

export interface EConsentDocument {
  econsent_version: typeof ECONSENT_VERSION;
  grant_id: string;
  demand_id: string | null;
  demand_merkle_leaf_index: number | null;
  study_pseudonym: string;
  scenario_type: ScenarioType;
  consented_scope: ConsentedScope;
  dua_sha256_accepted: string | null;
  /** SHA-256 of the exact data payload the organisation will decrypt. */
  payload_plaintext_sha256: string;
  signed_at: string;
  revocable_until: string | null;
  /** SPKI Ed25519 public key, base64url; unique to this grant. */
  signer_ephemeral_ed25519_pubkey: string;
  signature_ed25519: string;
}

/** The signing key of one grant: derived from the profile key, never stored, different for every grant. */
export function econsentSignerSeed(profileDek: Uint8Array, grantId: string): Uint8Array {
  return hkdfSha256(profileDek, `${SIGNER_INFO}${grantId}`);
}

export function econsentSignerPublicKey(seed: Uint8Array): string {
  return toBase64Url(ed25519SpkiFromPublic(ed25519KeyPairFromSeed(seed).publicKeyBytes));
}

/** Canonical JSON (sorted keys, no whitespace): the byte string that is signed. */
export function econsentSigningBytes(document: UnsignedEConsent): Uint8Array {
  const { signature_ed25519: _omitted, ...unsigned } = document as EConsentDocument;
  void _omitted;
  return canonicalJson(unsigned);
}

export function signEconsent(document: UnsignedEConsent, seed: Uint8Array): EConsentDocument {
  return { ...document, signature_ed25519: toBase64Url(ed25519Sign(seed, econsentSigningBytes(document))) };
}

/** Verifies a document with the key it names — what the organisation, and the user's own audit, run. */
export function verifyEconsent(document: EConsentDocument): boolean {
  if (document.econsent_version !== ECONSENT_VERSION || !document.signature_ed25519) return false;
  let spki: Uint8Array;
  let signature: Uint8Array;
  try {
    spki = fromBase64Url(document.signer_ephemeral_ed25519_pubkey);
    signature = fromBase64Url(document.signature_ed25519);
  } catch {
    return false;
  }
  if (spki.length !== SPKI_BYTES) return false;
  return ed25519Verify(spki.subarray(SPKI_RAW_OFFSET), econsentSigningBytes(document), signature);
}

/** Canonical JSON as a string: what is hashed into `payload_plaintext_sha256` and shown in the plaintext tab. */
export function stableJson(value: unknown): string {
  return new TextDecoder().decode(canonicalJson(value));
}
