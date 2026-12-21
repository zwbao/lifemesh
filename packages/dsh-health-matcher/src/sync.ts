/**
 * Verified demand sync (docs/03 §2.3, docs/05 §4.1). The plugin never takes the relay's word that a
 * demand is published: every manifest is checked locally — platform signature, signed tree head,
 * Merkle inclusion proof, and consistency between the head it was published under and the newest
 * head — and the log's keys are pinned the first time they are seen. A relay that swaps its keys,
 * rewinds the log, forks it, or shows a demand that was never logged is refused wholesale and
 * nothing from that sync is stored.
 *
 * The relay's own client module does the cryptographic checks; this file adds what a long-lived
 * client needs on top: key pinning across restarts, a remembered head, a durable cursor, and the
 * comparison with third-party witnesses (split-view defence).
 */
import { fetchKeys, syncAndVerify, verifyHeadChains, verifyPublishedManifest, type Fetch, type RelayKeyInfo } from '@lifemesh/blind-relay/client';
import type { DemandManifest, SignedTreeHead } from '@lifemesh/dsh-health-core/contracts';
import { fromBase64Url, fromHex, verifyConsistency, verifySignedTreeHead } from '@lifemesh/dsh-health-core/crypto';

export interface RelayState {
  baseUrl: string;
  /** Adopted on first contact (trust on first use) and refused if it ever changes. */
  pinned?: RelayKeyInfo;
  /** A log public key the user configured out of band; the relay must present exactly this one. */
  expectedLogKey?: string;
  /** The newest signed tree head this device has seen; the next one must extend it. */
  head?: { treeSize: number; rootHash: string };
  /** Next leaf index to fetch. */
  cursor: number;
  lastSyncAt?: string;
  witnessUrls: string[];
}

export interface RelayStateStore {
  load(): Promise<RelayState>;
  save(state: RelayState): Promise<void>;
}

export type RelayTrustCode = 'key_change' | 'head_rewound' | 'head_forked' | 'bad_consistency' | 'bad_head_signature' | 'page_not_advancing' | 'manifest_proof_invalid';

/** The relay failed a local check; the sync is abandoned and nothing from it is stored. */
export class RelayTrustError extends Error {
  readonly code: RelayTrustCode;
  constructor(
    code: RelayTrustCode,
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = 'RelayTrustError';
  }
}

export function memoryStateStore(initial: RelayState): RelayStateStore & { current: () => RelayState } {
  let state = initial;
  return {
    load: async () => ({ ...state }),
    save: async (next) => void (state = { ...next }),
    current: () => ({ ...state }),
  };
}

export interface SyncResult {
  /** Verified manifests, ready to be stored (new or updated — the caller tells them apart). */
  manifests: DemandManifest[];
  revoked: string[];
  verifiedCount: number;
  rejectedInvalidProofs: number;
  rejected: Array<{ demand_id: string; reasons: string[] }>;
  pages: number;
  state: RelayState;
  /** Newest head after this sync. */
  head: SignedTreeHead;
}

export interface SyncOptions {
  baseUrl: string;
  state: RelayState;
  /** Called once, after every check passed, with the state to persist. */
  save: (state: RelayState) => Promise<void>;
  fetchImpl?: Fetch;
  pageSize?: number;
  maxPages?: number;
}

const trim = (url: string): string => url.replace(/\/+$/, '');

/** `next` must extend `previous`: same or larger size, and a consistency proof between the two roots. */
export async function assertHeadExtends(baseUrl: string, previous: RelayState['head'], next: SignedTreeHead, keys: RelayKeyInfo, fetchImpl: Fetch): Promise<void> {
  if (!verifySignedTreeHead(next, fromBase64Url(keys.log_key))) throw new RelayTrustError('bad_head_signature', '中继的最新签名树头无法用固定的日志公钥验证');
  if (!previous) return;
  if (next.tree_size < previous.treeSize) throw new RelayTrustError('head_rewound', `透明日志回退：从 ${previous.treeSize} 条退回到 ${next.tree_size} 条`);
  if (next.tree_size === previous.treeSize) {
    if (next.root_hash !== previous.rootHash) throw new RelayTrustError('head_forked', '同样大小的树头出现了不同的根哈希：中继分叉了历史');
    return;
  }
  const response = await fetchImpl(`${trim(baseUrl)}/v1/tlog/consistency?first=${previous.treeSize}&second=${next.tree_size}`, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new RelayTrustError('bad_consistency', `GET /v1/tlog/consistency ${previous.treeSize}..${next.tree_size} failed: ${response.status}`);
  const body = (await response.json()) as { consistency_path?: string[] };
  if (!Array.isArray(body.consistency_path) || !verifyConsistency(previous.treeSize, next.tree_size, fromHex(previous.rootHash), fromHex(next.root_hash), body.consistency_path.map(fromHex))) {
    throw new RelayTrustError('bad_consistency', `一致性证明 ${previous.treeSize}..${next.tree_size} 无法验证：中继可能隐瞒了此前的叶子`);
  }
}

/** Pulls every manifest since the cursor, verifying all of them; persists the state only on success. */
export async function syncDemands(options: SyncOptions): Promise<SyncResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = trim(options.baseUrl);
  const pageSize = options.pageSize ?? 100;
  const state: RelayState = { ...options.state, baseUrl, cursor: Math.max(0, options.state.cursor) };

  const keys = await fetchKeys(baseUrl, fetchImpl);
  if (state.expectedLogKey && state.expectedLogKey !== keys.log_key) throw new RelayTrustError('key_change', '中继的日志公钥与配置中指定的公钥不一致');
  if (state.pinned && (state.pinned.log_key !== keys.log_key || state.pinned.platform_key !== keys.platform_key || state.pinned.log_id !== keys.log_id)) {
    throw new RelayTrustError('key_change', `中继公钥已变化（日志 ${state.pinned.log_id} → ${keys.log_id}）。若这是有意的迁移，请重新配置中继地址并清除固定的公钥。`);
  }
  const pinned = state.pinned ?? keys;

  const manifests: DemandManifest[] = [];
  const revoked = new Set<string>();
  const rejected: Array<{ demand_id: string; reasons: string[] }> = [];
  let verifiedCount = 0;
  let pages = 0;
  let latest: SignedTreeHead | undefined;
  for (;;) {
    const { page, verified, failures, consistency } = await syncAndVerify(baseUrl, { cursor: state.cursor, limit: pageSize, pinned, fetchImpl });
    pages += 1;
    latest = page.latest_sth;
    verifiedCount += verified;
    rejected.push(...failures);
    const failed = new Set(failures.map((failure) => failure.demand_id));
    manifests.push(...page.items.filter((manifest) => !failed.has(manifest.demand_id)));
    for (const id of page.revoked_demand_ids) revoked.add(id);
    if (!consistency.ok) throw new RelayTrustError('manifest_proof_invalid', `需求所在树头与最新树头不一致：${consistency.reason ?? 'consistency proof failed'}`);
    const advanced = page.next_cursor > state.cursor;
    state.cursor = page.next_cursor;
    if (!advanced) break;
    if (pages >= (options.maxPages ?? 10_000)) throw new RelayTrustError('page_not_advancing', `同步超过 ${options.maxPages ?? 10_000} 页仍未到日志末尾`);
  }
  if (!latest) throw new RelayTrustError('bad_head_signature', '中继没有返回签名树头');

  await assertHeadExtends(baseUrl, state.head, latest, pinned, fetchImpl);
  const next: RelayState = { ...state, pinned, head: { treeSize: latest.tree_size, rootHash: latest.root_hash }, lastSyncAt: new Date().toISOString() };
  await options.save(next);
  return { manifests, revoked: [...revoked], verifiedCount, rejectedInvalidProofs: rejected.length, rejected, pages, state: next, head: latest };
}

export interface WitnessCheck {
  url: string;
  ok: boolean;
  treeSize?: number;
  detail: string;
}

export interface TransparencyLogCheck {
  consistent: boolean;
  treeSize: number;
  rootHash: string;
  witnessAgreements: number;
  witnessDisagreements: number;
  problems: string[];
  witnesses: WitnessCheck[];
}

const STH_KEYS = new Set(['tree_size', 'root_hash', 'timestamp', 'ed25519_sig']);
const looksLikeSth = (value: unknown): value is SignedTreeHead => !!value && typeof value === 'object' && [...STH_KEYS].every((key) => key in (value as object));

/** The newest head a witness has signed; it answers with an STH, or `{ sth }` wrapping one. */
async function witnessHead(url: string, fetchImpl: Fetch): Promise<SignedTreeHead> {
  const base = trim(url);
  const candidates = [base, `${base}/sth`];
  for (const [index, candidate] of candidates.entries()) {
    const response = await fetchImpl(candidate, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      if (index === candidates.length - 1) throw new Error(`witness responded ${response.status}`);
      continue;
    }
    const body = (await response.json()) as Record<string, unknown>;
    const sth = looksLikeSth(body) ? body : (body['sth'] as SignedTreeHead | undefined);
    if (looksLikeSth(sth)) return sth;
    if (index === candidates.length - 1) throw new Error('witness returned no signed tree head');
  }
  throw new Error('witness unreachable');
}

/**
 * Split-view defence (docs/03 §2.3 item 3): the relay's newest head is compared with what the
 * independent witnesses have signed. A witness that is behind must chain to the relay's head with a
 * consistency proof; a witness ahead means the relay is withholding entries from this device.
 */
export async function checkWitnesses(baseUrl: string, keys: RelayKeyInfo, witnessUrls: string[], fetchImpl: Fetch = fetch): Promise<TransparencyLogCheck> {
  const response = await fetchImpl(`${trim(baseUrl)}/v1/tlog/sth`, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`GET /v1/tlog/sth failed: ${response.status}`);
  const relay = (await response.json()) as SignedTreeHead;
  const problems: string[] = [];
  const witnesses: WitnessCheck[] = [];
  if (!verifySignedTreeHead(relay, fromBase64Url(keys.log_key))) problems.push('中继签名树头无法用固定的日志公钥验证');
  let agreements = 0;
  let disagreements = 0;
  for (const url of witnessUrls) {
    let sth: SignedTreeHead;
    try {
      sth = await witnessHead(url, fetchImpl);
    } catch (error) {
      witnesses.push({ url, ok: false, detail: (error as Error).message });
      problems.push(`见证者 ${url} 不可达：${(error as Error).message}`);
      continue;
    }
    if (sth.tree_size === relay.tree_size) {
      const same = sth.root_hash === relay.root_hash;
      witnesses.push({ url, ok: same, treeSize: sth.tree_size, detail: same ? '与中继最新树头一致' : '同样大小的树头根哈希不同' });
      same ? (agreements += 1) : (disagreements += 1);
      if (!same) problems.push(`见证者 ${url} 在 ${sth.tree_size} 条处记录的根哈希与中继不同：疑似分叉`);
    } else if (sth.tree_size < relay.tree_size) {
      const proofResponse = await fetchImpl(`${trim(baseUrl)}/v1/tlog/consistency?first=${sth.tree_size}&second=${relay.tree_size}`, { headers: { accept: 'application/json' } });
      const proof = proofResponse.ok ? ((await proofResponse.json()) as { consistency_path?: string[] }).consistency_path ?? [] : [];
      const chains = verifyConsistency(sth.tree_size, relay.tree_size, fromHex(sth.root_hash), fromHex(relay.root_hash), proof.map(fromHex));
      witnesses.push({ url, ok: chains, treeSize: sth.tree_size, detail: chains ? `落后 ${relay.tree_size - sth.tree_size} 条，但与中继一致` : '与中继最新树头之间的一致性证明无法验证' });
      chains ? (agreements += 1) : (disagreements += 1);
      if (!chains) problems.push(`见证者 ${url} 的树头无法链到中继最新树头：中继可能改写了历史`);
    } else {
      witnesses.push({ url, ok: false, treeSize: sth.tree_size, detail: `比中继领先 ${sth.tree_size - relay.tree_size} 条` });
      disagreements += 1;
      problems.push(`见证者 ${url} 比中继领先：中继可能向本机隐瞒了 ${sth.tree_size - relay.tree_size} 条需求`);
    }
  }
  return { consistent: problems.length === 0, treeSize: relay.tree_size, rootHash: relay.root_hash, witnessAgreements: agreements, witnessDisagreements: disagreements, problems, witnesses };
}

/** One manifest as the relay serves it by id (CLI `inspect`): verified before it is shown. */
export async function fetchVerifiedDemand(baseUrl: string, demandId: string, keys: RelayKeyInfo, fetchImpl: Fetch = fetch): Promise<DemandManifest> {
  const base = trim(baseUrl);
  const response = await fetchImpl(`${base}/v1/demands/${encodeURIComponent(demandId)}`, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`GET /v1/demands/${demandId} failed: ${response.status}`);
  const manifest = ((await response.json()) as { manifest: DemandManifest }).manifest;
  const check = verifyPublishedManifest(manifest, keys);
  if (!check.ok) throw new RelayTrustError('manifest_proof_invalid', `需求 ${demandId} 未通过本地验证：${check.reasons.join('；')}`);
  const sthResponse = await fetchImpl(`${base}/v1/tlog/sth`, { headers: { accept: 'application/json' } });
  if (!sthResponse.ok) throw new Error(`GET /v1/tlog/sth failed: ${sthResponse.status}`);
  const latest = (await sthResponse.json()) as SignedTreeHead;
  if (manifest.transparency_proof.tree_size !== latest.tree_size) {
    const proofResponse = await fetchImpl(`${base}/v1/tlog/consistency?first=${manifest.transparency_proof.tree_size}&second=${latest.tree_size}`, { headers: { accept: 'application/json' } });
    const consistencyPath = proofResponse.ok ? ((await proofResponse.json()) as { consistency_path?: string[] }).consistency_path ?? [] : [];
    const chained = verifyHeadChains(manifest.transparency_proof, latest, consistencyPath);
    if (!chained.ok) throw new RelayTrustError('manifest_proof_invalid', `需求 ${demandId} 所在树头无法链到最新树头：${chained.reason}`);
  }
  return manifest;
}
