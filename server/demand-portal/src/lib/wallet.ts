/**
 * The organisation's identity and keys (docs/05 §4.4, PRD-Master M4): an Ed25519
 * seed behind a `did:key`, and the X25519 key pair that drops are sealed to.
 * Both are generated in the browser and never leave it — the relay only ever
 * sees the did, the HPKE public key, and signatures made here.
 */
import { canonicalJson, didKeyFromEd25519, ed25519KeyPairFromSeed, ed25519Sign, fromBase64Url, generateHpkeKeyPair, hpkePublicKeyFromPrivateKey, hpkePublicKeyToBase64Url, randomBytes, sha256, toBase64Url, toHex, utf8 } from '@lifemesh/dsh-health-core/crypto';
import type { EthicsAttestation, KybTrustGrade, OrgType } from '@lifemesh/dsh-health-core/contracts';
import type { KeyValueStore } from './storage.ts';

export const ORG_TYPES: ReadonlyArray<{ value: OrgType; label: string; hint: string }> = [
  { value: 'pharma', label: '制药企业', hint: 'Pharma' },
  { value: 'cro', label: '合同研究组织', hint: 'CRO' },
  { value: 'academic_hospital', label: '学术医院', hint: 'Academic hospital' },
  { value: 'research_institute', label: '科研院所', hint: 'Research institute' },
  { value: 'biotech', label: '生物科技公司', hint: 'Biotech' },
  { value: 'public_health', label: '公共卫生机构', hint: 'Public health' },
];
export const KYB_GRADES: readonly KybTrustGrade[] = ['A+', 'A', 'B'];
export const WALLET_KEY = 'org';

export interface OrgProfile {
  orgName: string;
  orgType: OrgType;
  kybTrustGrade: KybTrustGrade;
  /** ClinicalTrials.gov / ChiCTR / EUCT / ISRCTN id when the organisation runs trials itself. */
  registryId?: string;
  contact?: string;
  ethics: EthicsAttestation;
}

export interface OrgWallet {
  version: 1;
  /** `did:key:z6Mk…` derived from the seed. */
  orgId: string;
  /** base64url Ed25519 seed — the organisation's signing secret. */
  seed: string;
  /** base64url X25519 private key — opens every drop sealed to this organisation. */
  hpkePrivateKey: string;
  /** base64url X25519 public key published in KYB and in every demand manifest. */
  hpkePublicKey: string;
  profile: OrgProfile;
  createdAt: string;
}

/** Everything the relay's KYB route needs, in its wire format. */
export interface OrgKybPayload {
  org_id: string;
  org_name: string;
  org_type: OrgType;
  kyb_trust_grade: KybTrustGrade;
  hpke_x25519_pubkey: string;
  ethics_attestation: EthicsAttestation;
  registry_id?: string;
  contact?: string;
}

/** Reads and writes the one wallet the portal keeps. */
export class WalletRepository {
  private readonly store: KeyValueStore;
  constructor(store: KeyValueStore) {
    this.store = store;
  }

  load(): Promise<OrgWallet | undefined> {
    return this.store.get<OrgWallet>(WALLET_KEY);
  }

  async save(wallet: OrgWallet): Promise<OrgWallet> {
    await this.store.set(WALLET_KEY, wallet);
    return wallet;
  }

  async clear(): Promise<void> {
    await this.store.delete(WALLET_KEY);
  }
}

export const newSeed = (): string => toBase64Url(randomBytes(32));

export async function createWallet(profile: OrgProfile, now: Date = new Date()): Promise<OrgWallet> {
  const seed = newSeed();
  const hpke = await generateHpkeKeyPair();
  return finish({ seed, hpkePrivateKey: toBase64Url(hpke.privateKeyRaw), hpkePublicKey: hpkePublicKeyToBase64Url(hpke.publicKeyRaw) }, profile, now);
}

/** Re-creates the wallet from a backup seed (and HPKE private key when the backup carries one). */
export async function restoreWallet(profile: OrgProfile, seed: string, hpkePrivateKey?: string, now: Date = new Date()): Promise<OrgWallet> {
  const seedBytes = decodeKey(seed, '恢复种子');
  let privateKey: string;
  let publicKey: string;
  if (hpkePrivateKey) {
    const raw = decodeKey(hpkePrivateKey, 'HPKE 私钥');
    privateKey = toBase64Url(raw);
    publicKey = hpkePublicKeyToBase64Url(await hpkePublicKeyFromPrivateKey(raw));
  } else {
    const hpke = await generateHpkeKeyPair();
    privateKey = toBase64Url(hpke.privateKeyRaw);
    publicKey = hpkePublicKeyToBase64Url(hpke.publicKeyRaw);
  }
  return finish({ seed: toBase64Url(seedBytes), hpkePrivateKey: privateKey, hpkePublicKey: publicKey }, profile, now);
}

/** Decodes a base64url secret, with one clear message for anything that is not 32 bytes. */
function decodeKey(text: string, what: string): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64Url(text);
  } catch {
    throw new Error(`${what}必须是 32 字节的 base64url 字符串`);
  }
  if (bytes.length !== 32) throw new Error(`${what}必须是 32 字节的 base64url 字符串`);
  return bytes;
}

function finish(keys: { seed: string; hpkePrivateKey: string; hpkePublicKey: string }, profile: OrgProfile, now: Date): OrgWallet {
  return {
    version: 1,
    orgId: didKeyFromEd25519(ed25519KeyPairFromSeed(fromBase64Url(keys.seed)).publicKeyBytes),
    seed: keys.seed,
    hpkePrivateKey: keys.hpkePrivateKey,
    hpkePublicKey: keys.hpkePublicKey,
    profile: { ...profile, orgName: profile.orgName.trim() },
    createdAt: now.toISOString(),
  };
}

/** The KYB body plus its did:key signature over the canonical JSON of `org`. */
export function kybEnvelope(wallet: OrgWallet): { org: OrgKybPayload; kyb_signature: string } {
  const org = kybPayload(wallet);
  return { org, kyb_signature: toBase64Url(ed25519Sign(fromBase64Url(wallet.seed), canonicalJson(org))) };
}

/** Signs arbitrary bytes with the organisation's key (demand manifests, portal requests). */
export function orgSign(wallet: OrgWallet, bytes: Uint8Array): string {
  return toBase64Url(ed25519Sign(fromBase64Url(wallet.seed), bytes));
}

export function kybPayload(wallet: OrgWallet): OrgKybPayload {
  const { profile } = wallet;
  return {
    org_id: wallet.orgId,
    org_name: profile.orgName,
    org_type: profile.orgType,
    kyb_trust_grade: profile.kybTrustGrade,
    hpke_x25519_pubkey: wallet.hpkePublicKey,
    ethics_attestation: profile.ethics,
    ...(profile.registryId?.trim() ? { registry_id: profile.registryId.trim() } : {}),
    ...(profile.contact?.trim() ? { contact: profile.contact.trim() } : {}),
  };
}

/** SHA-256 of a Data Use Agreement the operator pastes or selects, recorded in the ethics attestation. */
export function duaSha256Of(content: string | Uint8Array): string {
  return toHex(sha256(typeof content === 'string' ? utf8(content) : content));
}

export async function duaSha256OfFile(file: Blob | ArrayBuffer): Promise<string> {
  const bytes = file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(file);
  return toHex(sha256(bytes));
}

export const DUA_SHA256_PATTERN = /^[a-f0-9]{64}$/;

/** Plain-text backup. Anyone holding it *is* the organisation: show it once, never store it. */
export function backupText(wallet: OrgWallet): string {
  return ['LIFEMESH-ORG-WALLET-v1', `seed=${wallet.seed}`, `hpke_private_key=${wallet.hpkePrivateKey}`, `did=${wallet.orgId}`].join('\n');
}

export interface WalletBackup {
  seed: string;
  hpkePrivateKey?: string;
  did?: string;
}

export function parseBackup(text: string): WalletBackup {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines[0] !== 'LIFEMESH-ORG-WALLET-v1') throw new Error('不是 LifeMesh 机构钱包备份（首行应为 LIFEMESH-ORG-WALLET-v1）');
  const fields = new Map(lines.slice(1).map((line) => {
    const at = line.indexOf('=');
    return at > 0 ? [line.slice(0, at), line.slice(at + 1)] : [line, ''];
  }));
  const seed = fields.get('seed');
  if (!seed) throw new Error('备份缺少 seed');
  const key = fields.get('hpke_private_key');
  return { seed, ...(key ? { hpkePrivateKey: key } : {}), ...(fields.get('did') ? { did: fields.get('did')! } : {}) };
}
