/**
 * What every client of the relay needs (docs/03 §2.3, docs/05 §4.1): fetch the
 * log's keys, pull a demand sync, and verify — on the client, never trusting
 * the relay — the platform signature, the signed tree head and the inclusion
 * proof of every manifest, plus consistency against the newest head. A relay
 * that shows one user a demand it never logged, or forks its history, fails
 * here. The DSH privacy plugin reuses these functions (batch F).
 */
// Isomorphic on purpose: the DSH plugin and the browser portal import this module unchanged.
import { canonicalJson, ed25519Sign, ed25519Verify, fromBase64Url, fromHex, leafHash, sha256, toBase64Url, toHex, utf8, verifyConsistency, verifyInclusion, verifySignedTreeHead } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest, SignedTreeHead } from '@lifemesh/dsh-health-core/contracts';

export interface RelayKeyInfo {
  log_id: string;
  /** base64url Ed25519 public keys of the transparency log and of the platform manifest signer. */
  log_key: string;
  platform_key: string;
}

export interface SyncPage {
  items: DemandManifest[];
  latest_sth: SignedTreeHead;
  next_cursor: number;
  revoked_demand_ids: string[];
}

export type Fetch = typeof fetch;

const trim = (url: string) => url.replace(/\/+$/, '');

export async function fetchKeys(relayUrl: string, fetchImpl: Fetch = fetch): Promise<RelayKeyInfo> {
  const response = await fetchImpl(`${trim(relayUrl)}/v1/keys`, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`GET /v1/keys failed: ${response.status}`);
  const info = (await response.json()) as Partial<RelayKeyInfo>;
  if (typeof info.log_id !== 'string' || typeof info.log_key !== 'string' || typeof info.platform_key !== 'string') throw new Error('relay returned malformed key info');
  for (const key of [info.log_key, info.platform_key]) if (fromBase64Url(key).length !== 32) throw new Error('relay key info is not Ed25519');
  return info as RelayKeyInfo;
}

export async function fetchSync(relayUrl: string, options: { cursor?: number; limit?: number } = {}, fetchImpl: Fetch = fetch): Promise<SyncPage> {
  const query = new URLSearchParams({ cursor: String(options.cursor ?? 0), limit: String(options.limit ?? 100) });
  const response = await fetchImpl(`${trim(relayUrl)}/v1/demands/sync?${query}`, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`GET /v1/demands/sync failed: ${response.status}`);
  return (await response.json()) as SyncPage;
}

export interface ManifestVerification {
  ok: boolean;
  reasons: string[];
}

/** Verifies one published manifest against pinned keys: platform signature, log id, STH signature and inclusion proof. */
export function verifyPublishedManifest(manifest: DemandManifest, keys: RelayKeyInfo): ManifestVerification {
  const reasons: string[] = [];
  const fail = (reason: string): void => void reasons.push(reason);
  const signature = manifest.crypto?.platform_ed25519_signature;
  if (!signature) fail('missing platform signature');
  else {
    const { transparency_proof: _proof, ...signed } = manifest;
    const { platform_ed25519_signature: _signature, ...crypto } = signed.crypto;
    const message = canonicalJson({ ...signed, crypto });
    const valid = ed25519VerifySafe(fromBase64Url(keys.platform_key), message, signature);
    if (!valid) fail('platform signature does not verify');
  }
  const proof = manifest.transparency_proof;
  if (!proof) {
    fail('missing transparency proof');
    return { ok: false, reasons };
  }
  if (proof.log_id !== keys.log_id) fail(`log id ${proof.log_id} is not the pinned log ${keys.log_id}`);
  let sth: SignedTreeHead;
  try {
    sth = JSON.parse(proof.signed_tree_head) as SignedTreeHead;
  } catch {
    fail('signed tree head is not JSON');
    return { ok: false, reasons };
  }
  if (!verifySignedTreeHead(sth, fromBase64Url(keys.log_key))) fail('signed tree head does not verify against the pinned log key');
  if (sth.tree_size !== proof.tree_size) fail(`proof tree size ${proof.tree_size} differs from the signed head ${sth.tree_size}`);
  if (!Number.isInteger(proof.leaf_index) || proof.leaf_index < 0 || proof.leaf_index >= proof.tree_size) fail('leaf index out of range');
  else {
    const { transparency_proof, ...leafInput } = manifest;
    const leaf = leafHash(canonicalJson(leafInput));
    let path: Uint8Array[];
    try {
      path = proof.inclusion_audit_path.map(fromHex);
    } catch {
      path = [];
    }
    if (!verifyInclusion(leaf, proof.leaf_index, proof.tree_size, path, fromHex(sth.root_hash))) fail('inclusion proof does not verify');
  }
  return { ok: reasons.length === 0, reasons };
};

/** A malformed signature is a failed verification, never an exception. */
function ed25519VerifySafe(publicKey: Uint8Array, message: Uint8Array, signature: string): boolean {
  try {
    return ed25519Verify(publicKey, message, fromBase64Url(signature));
  } catch {
    return false;
  }
}

/** Verifies that the head a manifest was published under still chains to `latest` (split-view detection). */
export function verifyHeadChains(proof: { tree_size: number; signed_tree_head: string }, latest: SignedTreeHead, consistencyPath: string[]): { ok: boolean; reason?: string } {
  const sth = JSON.parse(proof.signed_tree_head) as SignedTreeHead;
  if (proof.tree_size === latest.tree_size) return sth.root_hash === latest.root_hash ? { ok: true } : { ok: false, reason: 'same tree size, different roots' };
  if (proof.tree_size > latest.tree_size) return { ok: false, reason: 'manifest head is newer than the latest head' };
  const ok = verifyConsistency(proof.tree_size, latest.tree_size, fromHex(sth.root_hash), fromHex(latest.root_hash), consistencyPath.map(fromHex));
  return ok ? { ok: true } : { ok: false, reason: 'consistency proof does not verify' };
}

export interface SyncVerification {
  page: SyncPage;
  keys: RelayKeyInfo;
  verified: number;
  failures: Array<{ demand_id: string; reasons: string[] }>;
  consistency: { ok: boolean; reason?: string };
}

/** Pulls one page and checks every manifest plus the consistency of its heads with the newest one. */
export async function syncAndVerify(relayUrl: string, options: { cursor?: number; limit?: number; pinned?: RelayKeyInfo; fetchImpl?: Fetch } = {}): Promise<SyncVerification> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const keys = options.pinned ?? (await fetchKeys(relayUrl, fetchImpl));
  const page = await fetchSync(relayUrl, options, fetchImpl);
  const failures: Array<{ demand_id: string; reasons: string[] }> = [];
  let verified = 0;
  const sizes = new Set<number>();
  for (const manifest of page.items) {
    const result = verifyPublishedManifest(manifest, keys);
    if (result.ok) verified += 1;
    else failures.push({ demand_id: manifest.demand_id, reasons: result.reasons });
    sizes.add(manifest.transparency_proof?.tree_size ?? -1);
  }
  let consistency: SyncVerification['consistency'] = { ok: true };
  for (const size of sizes) {
    if (size < 0 || size === page.latest_sth.tree_size) continue;
    const response = await fetchImpl(`${trim(relayUrl)}/v1/tlog/consistency?first=${size}&second=${page.latest_sth.tree_size}`, { headers: { accept: 'application/json' } });
    if (!response.ok) {
      consistency = { ok: false, reason: `GET /v1/tlog/consistency ${size}..${page.latest_sth.tree_size} failed: ${response.status}` };
      break;
    }
    const body = (await response.json()) as { consistency_path: string[] };
    const sample = page.items.find((m) => m.transparency_proof.tree_size === size)!;
    const result = verifyHeadChains(sample.transparency_proof, page.latest_sth, body.consistency_path);
    if (!result.ok) {
      consistency = result;
      break;
    }
  }
  return { page, keys, verified, failures, consistency };
}

/** A continuously-running client remembers the newest head it saw and refuses a relay that rewinds or forks. */
export class HeadTracker {
  private latest: SignedTreeHead | undefined;

  private readonly keys: RelayKeyInfo;

  constructor(keys: RelayKeyInfo) {
    this.keys = keys;
  }

  /** Returns the problems found when `sth` does not extend the remembered head; undefined when it is fine. */
  async check(sth: SignedTreeHead, consistencyProof: (first: number, second: number) => Promise<string[]>): Promise<string[] | undefined> {
    const problems: string[] = [];
    if (!verifySignedTreeHead(sth, fromBase64Url(this.keys.log_key))) problems.push('signed tree head does not verify against the pinned log key');
    const previous = this.latest;
    if (previous) {
      if (sth.tree_size < previous.tree_size) problems.push(`tree rewound from ${previous.tree_size} to ${sth.tree_size}`);
      else if (sth.tree_size === previous.tree_size) {
        if (sth.root_hash !== previous.root_hash) problems.push('same tree size, different root: the relay forked its history');
      } else if (verifyConsistency(previous.tree_size, sth.tree_size, fromHex(previous.root_hash), fromHex(sth.root_hash), (await consistencyProof(previous.tree_size, sth.tree_size)).map(fromHex)) === false) {
        problems.push(`consistency proof ${previous.tree_size}..${sth.tree_size} does not verify`);
      }
    }
    if (problems.length) return problems;
    this.latest = sth;
    return undefined;
  }

  get head(): SignedTreeHead | undefined {
    return this.latest;
  }
}

export interface OrgIdentity {
  did: string;
  /** 32-byte Ed25519 seed behind the did:key, base64url. */
  seed: string;
}

export const PORTAL_HEADER_NAMES = { org: 'x-lifemesh-org', timestamp: 'x-lifemesh-timestamp', nonce: 'x-lifemesh-nonce', signature: 'x-lifemesh-signature' } as const;

/** The five headers every portal request carries; the signature covers method, path, body hash, timestamp and nonce. */
export function portalHeaders(identity: OrgIdentity, method: string, pathWithQuery: string, body: string, timestamp = new Date().toISOString(), nonce = toHex(sha256(utf8(`${Date.now()}${Math.random()}`))).slice(0, 32)): Record<string, string> {
  const bodyHash = toHex(sha256(utf8(body)));
  const message = utf8(`${method.toUpperCase()}\n${pathWithQuery}\n${bodyHash}\n${timestamp}\n${nonce}`);
  const signature = toBase64Url(ed25519Sign(fromBase64Url(identity.seed), message));
  return { 'content-type': 'application/json', [PORTAL_HEADER_NAMES.org]: identity.did, [PORTAL_HEADER_NAMES.timestamp]: timestamp, [PORTAL_HEADER_NAMES.nonce]: nonce, [PORTAL_HEADER_NAMES.signature]: signature };
}
