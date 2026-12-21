/**
 * Persistence contract of the relay. Two implementations share this interface:
 * an in-process one (tests, single-node dev) and PostgreSQL (docs/05 §1).
 * Nothing in here is ever a plaintext of user data — the relay stores signed
 * demand manifests, ciphertext locations, hashes of tokens and ledgers.
 */
import type { HpkeEnvelope } from '@lifemesh/dsh-health-core/crypto';
import type { BlindedVoucherRequest } from '@lifemesh/dsh-health-core/crypto/blind-voucher';
import type { DemandManifest, EthicsAttestation, FeasibilityEstimate, KybTrustGrade, OrgType, SignedTreeHead } from '@lifemesh/dsh-health-core/contracts';

export type OrgStatus = 'pending' | 'verified' | 'suspended' | 'frozen';

export interface OrgRecord {
  org_id: string;
  org_name: string;
  org_type: OrgType;
  /** Highest grade the relay has verified; a manifest may not claim more than this. */
  kyb_trust_grade: KybTrustGrade;
  /** base64url Ed25519 public key behind the org's DID verification method. */
  did_public_key: string;
  /** base64url raw X25519 public key that drops to this org are sealed to. */
  hpke_x25519_pubkey: string;
  registry_id?: string;
  ethics_attestation: EthicsAttestation;
  status: OrgStatus;
  risk_points: number;
  frozen_until?: string;
  contact?: string;
  created_at: string;
}

export type SubmissionStatus = 'pending_review' | 'published' | 'rejected' | 'returned' | 'suspended' | 'frozen' | 'revoked' | 'expired';

export interface ReviewDecision {
  rule: 'SCHEMA' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6';
  outcome: 'pass' | 'reject' | 'return_for_edit' | 'suspend' | 'freeze' | 'manual' | 'not_applicable';
  reasons: string[];
  details?: Record<string, unknown>;
}

export interface ReviewReport {
  submission_id: string;
  demand_id: string;
  org_id: string;
  reviewed_at: string;
  decisions: ReviewDecision[];
  final: 'publish' | 'pending_review' | 'rejected' | 'returned' | 'suspended' | 'frozen';
  /** Why a human has to look even though no rule rejected the demand. */
  manual_flags: string[];
  risk_points_added: number;
}

export interface SubmissionEnvelope {
  manifest: DemandManifest;
  org_signature: string;
  /** Scenario D only: the analysis script the relay audits and dry-runs. */
  compute_script?: string;
  /** Scenario D only: per-record L2 clipping bound the script promises (docs/03 R6). */
  dp_clip_bound?: number;
}

export interface SubmissionRecord {
  submission_id: string;
  demand_id: string;
  org_id: string;
  /** The manifest exactly as submitted (unsigned, proof fields empty). */
  manifest: DemandManifest;
  envelope: Omit<SubmissionEnvelope, 'manifest'>;
  status: SubmissionStatus;
  review: ReviewReport | null;
  /** Earlier reviews of a demand that was returned / suspended / rejected and then resubmitted. */
  review_history?: ReviewReport[];
  review_note?: string;
  created_at: string;
  updated_at: string;
  leaf_index?: number;
  published_at?: string;
  /** The signed manifest as written to the log (set when published). */
  signed_manifest?: DemandManifest;
}

export type DropStatus = 'initialized' | 'committed' | 'accepted_burned' | 'rejected_burned' | 'expired_burned' | 'revoked_by_sender';

export interface DropRecord {
  drop_id: string;
  demand_id: string;
  org_id: string;
  chunk_count: number;
  total_ciphertext_bytes: number;
  status: DropStatus;
  /** SHA-256 of the client's receipt token; the token itself is never stored. */
  receipt_token_hash: string;
  blinded_voucher_req?: BlindedVoucherRequest;
  envelope?: HpkeEnvelope;
  blinded_voucher_sig?: string;
  return_of_results?: HpkeEnvelope;
  return_of_results_at?: string;
  ack_reason?: string;
  created_at: string;
  expires_at?: string;
  acked_at?: string;
}

export interface ShlRecord {
  manifest_id: string;
  blob_key: string;
  content_type: string;
  management_token_hash: string;
  passcode_hash?: { salt: string; hash: string };
  wrong_passcodes: number;
  max_reads: number;
  reads: number;
  expires_at: string;
  created_at: string;
  label?: string;
  revoked_at?: string;
}

export interface EscrowRecord {
  commitment_id: string;
  org_id: string;
  /** Cents locked in escrow, minus what was already paid out through vouchers. */
  locked_cents: number;
  created_at: string;
}

export interface FeasibilityRecord {
  demand_id: string;
  estimate: FeasibilityEstimate;
  stored_at: string;
}

/** One demand epoch's Privacy Pass signing key (docs/03 §5.3 step 1). */
export interface PrivacyPassKeyRecord {
  epoch: number;
  /** JWK of the RSA-PSS private key, JSON-encoded. */
  private_jwk: string;
  /** JWK of the RSA-PSS public key, JSON-encoded. */
  public_jwk: string;
  created_at: string;
}

export interface WitnessReceipt {
  witness: string;
  tree_size: number;
  root_hash: string;
  /** The witness's own signature over the tree head (base64url). */
  signature: string;
  received_at: string;
}

export interface RelayStore {
  // ---- organisations ----
  orgs: {
    upsert(org: OrgRecord): Promise<void>;
    get(orgId: string): Promise<OrgRecord | undefined>;
    list(): Promise<OrgRecord[]>;
    setStatus(orgId: string, status: OrgStatus, frozenUntil?: string): Promise<void>;
    addRiskPoints(orgId: string, points: number): Promise<void>;
  };
  // ---- demand submissions ----
  submissions: {
    insert(record: SubmissionRecord): Promise<void>;
    get(submissionId: string): Promise<SubmissionRecord | undefined>;
    getByDemandId(demandId: string): Promise<SubmissionRecord | undefined>;
    update(record: SubmissionRecord): Promise<void>;
    list(): Promise<SubmissionRecord[]>;
    listByOrgSince(orgId: string, sinceIso: string): Promise<SubmissionRecord[]>;
    /** Published manifests with a leaf index of at least `sinceLeaf`, oldest first. */
    listPublishedSince(sinceLeaf: number, limit: number): Promise<SubmissionRecord[]>;
    listRevoked(): Promise<SubmissionRecord[]>;
  };
  // ---- transparency log leaves (append-only) ----
  tlog: {
    appendLeaf(leafHashHex: string, demandId: string): Promise<number>;
    leaves(): Promise<Array<{ leaf_index: number; leaf_hash: string; demand_id: string }>>;
  };
  // ---- drop boxes ----
  drops: {
    insert(record: DropRecord): Promise<void>;
    get(dropId: string): Promise<DropRecord | undefined>;
    update(record: DropRecord): Promise<void>;
    listByDemand(demandId: string): Promise<DropRecord[]>;
    listByStatus(status: DropStatus): Promise<DropRecord[]>;
  };
  // ---- SMART Health Link hosting ----
  shl: {
    insert(record: ShlRecord): Promise<void>;
    get(manifestId: string): Promise<ShlRecord | undefined>;
    update(record: ShlRecord): Promise<void>;
    delete(manifestId: string): Promise<void>;
    list(): Promise<ShlRecord[]>;
  };
  // ---- escrow, vouchers, replay protection ----
  escrow: {
    upsert(record: EscrowRecord): Promise<void>;
    get(commitmentId: string): Promise<EscrowRecord | undefined>;
    update(record: EscrowRecord): Promise<void>;
  };
  voucherKeys: {
    get(denominationId: string): Promise<{ private_pem: string; public_pem: string } | undefined>;
    put(denominationId: string, keys: { private_pem: string; public_pem: string }): Promise<void>;
  };
  /** Returns false when the key was already spent (double spend). */
  voucherSpends: {
    record(spendKey: string): Promise<boolean>;
  };
  nonces: {
    /** Returns false when the nonce was seen before or has expired. */
    putOnce(nonce: string, expiresAt: string): Promise<boolean>;
  };
  feasibility: {
    put(record: FeasibilityRecord): Promise<void>;
    get(demandId: string): Promise<FeasibilityRecord | undefined>;
  };
  // ---- Privacy Pass issuer (docs/03 §5.3 step 1) ----
  privacyPass: {
    putKeys(record: PrivacyPassKeyRecord): Promise<void>;
    keys(): Promise<PrivacyPassKeyRecord[]>;
    /** Records one issuance to a device in an epoch; false when the device already had one. */
    issueOnce(epoch: number, deviceKey: string, origin: string): Promise<boolean>;
    /** Tickets one network origin has received in an epoch. */
    countOrigin(epoch: number, origin: string): Promise<number>;
  };
  witnesses: {
    append(receipt: WitnessReceipt): Promise<void>;
    list(treeSize: number): Promise<WitnessReceipt[]>;
  };
  close(): Promise<void>;
}

/** Signed tree head as serialised inside a manifest's `transparency_proof.signed_tree_head`. */
export function serialiseSth(sth: SignedTreeHead): string {
  return JSON.stringify(sth);
}
