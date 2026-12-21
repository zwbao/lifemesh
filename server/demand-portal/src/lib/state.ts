/**
 * The portal's single source of truth: what is persisted (wallet, drafts,
 * submission history, settings), what is in memory, and every operation the
 * pages can trigger. React subscribes through `usePortal()`; tests call the
 * same methods directly against a real relay.
 */
import type { DemandManifest, DemandScenarioType } from '@lifemesh/dsh-health-core/contracts';
import type { OrgProfile, OrgWallet } from './wallet.ts';
import { WalletRepository, createWallet, restoreWallet, type WalletBackup } from './wallet.ts';
import type { KeyValueStore } from './storage.ts';
import { openStore } from './storage.ts';
import { PortalClient, RelayError, type AckAnswer, type CompileAnswer, type DropListing, type PortalFetch, type SubmitAnswer } from './relay.ts';
import { buildManifest, draftHints, newDraft, type DemandDraft } from './demands.ts';
import { downloadChunks, openListing, sealReturnReport, type OpenedDrop } from './mailbox.ts';
import { feasibilityView, type FeasibilityView } from './feasibility.ts';
import type { ReviewReport, SubmissionStatus } from '@lifemesh/blind-relay/types';
import type { RelayKeyInfo } from '@lifemesh/blind-relay/client';

export interface SubmissionEntry {
  demandId: string;
  submissionId?: string;
  draftId?: string;
  title: string;
  scenarioType: DemandScenarioType;
  status: SubmissionStatus | 'error';
  review: ReviewReport | null;
  /** The platform-signed manifest once published. */
  manifest?: DemandManifest;
  idempotent?: boolean;
  error?: string;
  updatedAt: string;
}

export interface RelayHealth {
  ok: boolean;
  treeSize?: number;
  checkedAt: string;
  error?: string;
}

export interface Settings {
  relayUrl: string;
  /** The log and platform keys seen on first contact; every later answer is checked against them. */
  pinnedKeys?: RelayKeyInfo;
  kybStatus?: string;
}

export interface PortalState {
  loaded: boolean;
  wallet?: OrgWallet;
  settings: Settings;
  drafts: Record<string, DemandDraft>;
  submissions: Record<string, SubmissionEntry>;
  relayHealth?: RelayHealth;
}

export const DEFAULT_RELAY_URL = 'http://127.0.0.1:8787';

export type PortalStores = { wallet: KeyValueStore; drafts: KeyValueStore; submissions: KeyValueStore; settings: KeyValueStore };

export class Portal {
  private state: PortalState = { loaded: false, settings: { relayUrl: DEFAULT_RELAY_URL }, drafts: {}, submissions: {} };
  private readonly listeners = new Set<() => void>();
  private readonly wallets: WalletRepository;

  private readonly stores: PortalStores;
  private readonly fetchImpl: PortalFetch;

  constructor(
    stores: PortalStores,
    fetchImpl: PortalFetch = fetch,
  ) {
    this.stores = stores;
    this.fetchImpl = fetchImpl;
    this.wallets = new WalletRepository(stores.wallet);
  }

  get snapshot(): Readonly<PortalState> {
    return this.state;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<PortalState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Hydrates everything from browser storage. Idempotent. */
  async load(): Promise<void> {
    const [wallet, settings, draftKeys, submissionKeys] = await Promise.all([this.wallets.load(), this.stores.settings.get<Settings>('current'), this.stores.drafts.keys(), this.stores.submissions.keys()]);
    const drafts: Record<string, DemandDraft> = {};
    for (const key of draftKeys) {
      const draft = await this.stores.drafts.get<DemandDraft>(key);
      if (draft) drafts[draft.id] = draft;
    }
    const submissions: Record<string, SubmissionEntry> = {};
    for (const key of submissionKeys) {
      const entry = await this.stores.submissions.get<SubmissionEntry>(key);
      if (entry) submissions[entry.demandId] = entry;
    }
    this.set({ loaded: true, wallet, settings: { relayUrl: DEFAULT_RELAY_URL, ...settings }, drafts, submissions });
  }

  // ---- settings --------------------------------------------------------------------------

  get relayUrl(): string {
    return this.state.settings.relayUrl.replace(/\/+$/, '');
  }

  /** Accepts http(s) URLs only; rejects anything else so a typo cannot send signatures to a file: or javascript: target. */
  async setRelayUrl(url: string): Promise<void> {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('中继地址必须是 http(s):// URL');
    await this.saveSettings({ relayUrl: parsed.href.replace(/\/+$/, ''), pinnedKeys: undefined, kybStatus: undefined });
    this.set({ relayHealth: undefined });
  }

  /** Health and key check. First contact pins the relay's keys; later contacts must match them. */
  async checkRelay(): Promise<RelayHealth> {
    const health = await this.health();
    this.set({ relayHealth: health });
    if (!health.ok) throw new Error(health.error);
    const keys = await new PortalClient(this.dummyWallet, this.relayUrl, this.fetchImpl).keys();
    const pinned = this.state.settings.pinnedKeys;
    if (pinned && (pinned.log_key !== keys.log_key || pinned.platform_key !== keys.platform_key || pinned.log_id !== keys.log_id)) {
      throw new Error('中继公钥与首次固定时不同：这可能是分叉或冒充，已拒绝继续');
    }
    if (!pinned) await this.saveSettings({ pinnedKeys: keys });
    return health;
  }

  private async health(): Promise<RelayHealth> {
    try {
      const answer = await new PortalClient(this.dummyWallet, this.relayUrl, this.fetchImpl).health();
      return { ok: true, treeSize: answer.tree_size, checkedAt: new Date().toISOString() };
    } catch (error) {
      return { ok: false, checkedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async saveSettings(patch: Partial<Settings>): Promise<void> {
    const settings = { ...this.state.settings, ...patch };
    await this.stores.settings.set('current', settings);
    this.set({ settings });
  }

  // ---- wallet / KYB ----------------------------------------------------------------------

  /** Throws when no wallet is loaded. Pages render the onboarding instead of catching this. */
  get client(): PortalClient {
    const wallet = this.state.wallet;
    if (!wallet) throw new Error('尚未创建机构身份');
    return new PortalClient(wallet, this.relayUrl, this.fetchImpl);
  }

  /** A stand-in identity for the two unauthenticated calls (health, keys); nothing is ever signed with it. */
  private get dummyWallet(): OrgWallet {
    return this.state.wallet ?? { version: 1, orgId: 'did:key:z6Mkunauthenticated', seed: '', hpkePrivateKey: '', hpkePublicKey: '', profile: { orgName: '', orgType: 'research_institute', kybTrustGrade: 'B', ethics: { irb_or_ec_id: '', issuing_board: '', dua_sha256: '', dua_url: '' } }, createdAt: '' };
  }

  async createWallet(profile: OrgProfile): Promise<OrgWallet> {
    const wallet = await createWallet(profile);
    await this.wallets.save(wallet);
    this.set({ wallet, submissions: {} });
    await this.stores.submissions.replace({});
    return wallet;
  }

  async restoreWallet(profile: OrgProfile, backup: WalletBackup): Promise<OrgWallet> {
    const wallet = await restoreWallet(profile, backup.seed, backup.hpkePrivateKey);
    if (backup.did && backup.did !== wallet.orgId) throw new Error('备份中的 did 与种子不匹配');
    await this.wallets.save(wallet);
    this.set({ wallet, submissions: {} });
    await this.stores.submissions.replace({});
    return wallet;
  }

  async updateProfile(patch: Partial<OrgProfile>): Promise<OrgWallet | undefined> {
    const wallet = this.state.wallet;
    if (!wallet) return undefined;
    const updated = { ...wallet, profile: { ...wallet.profile, ...patch } };
    await this.wallets.save(updated);
    this.set({ wallet: updated });
    return updated;
  }

  /** Forgets the organisation on this device. The relay keeps its KYB record; the backup seed restores the identity. */
  async clearWallet(): Promise<void> {
    await this.wallets.clear();
    await this.stores.submissions.replace({});
    await this.saveSettings({ kybStatus: undefined });
    this.set({ wallet: undefined, submissions: {} });
  }

  async submitKyb(): Promise<{ status: string }> {
    const answer = await this.client.submitKyb();
    await this.saveSettings({ kybStatus: answer.status });
    return answer;
  }

  // ---- drafts ----------------------------------------------------------------------------

  async createDraft(scenarioType?: DemandScenarioType, patch: Partial<DemandDraft> = {}): Promise<DemandDraft> {
    return this.saveDraft({ ...newDraft(scenarioType), ...patch });
  }

  async saveDraft(draft: DemandDraft): Promise<DemandDraft> {
    const stored = { ...draft, updatedAt: new Date().toISOString() };
    await this.stores.drafts.set(stored.id, stored);
    this.set({ drafts: { ...this.state.drafts, [stored.id]: stored } });
    return stored;
  }

  async deleteDraft(id: string): Promise<void> {
    await this.stores.drafts.delete(id);
    const drafts = { ...this.state.drafts };
    delete drafts[id];
    this.set({ drafts });
  }

  /** Sends the eligibility prose to the relay's compiler and keeps the answer with the draft. */
  async compile(draftId: string): Promise<CompileAnswer> {
    const draft = this.draft(draftId);
    if (!draft.eligibilityText.trim()) throw new Error('请先填写入排标准');
    const answer = await this.client.compile({ natural_language: draft.eligibilityText, scenario_type: draft.scenarioType, id: draft.slug });
    await this.saveDraft({ ...draft, compiled: { answer, sourceText: draft.eligibilityText, compiledAt: new Date().toISOString() } });
    return answer;
  }

  draft(id: string): DemandDraft {
    const draft = this.state.drafts[id];
    if (!draft) throw new Error('草稿不存在');
    return draft;
  }

  manifestOf(draft: DemandDraft, now = new Date()): DemandManifest {
    return buildManifest(draft, this.requireWallet(), now);
  }

  hintsOf(draft: DemandDraft): ReturnType<typeof draftHints> {
    return draftHints(draft, this.manifestOf(draft));
  }

  private requireWallet(): OrgWallet {
    const wallet = this.state.wallet;
    if (!wallet) throw new Error('尚未创建机构身份');
    return wallet;
  }

  // ---- submissions -----------------------------------------------------------------------

  async submitDraft(draftId: string): Promise<SubmissionEntry> {
    const draft = this.draft(draftId);
    const errors = this.hintsOf(draft).filter((hint) => hint.level === 'error');
    if (errors.length) throw new Error(`草稿尚未就绪：${errors[0]!.text}`);
    const manifest = this.manifestOf(draft);
    const answer = await this.client.submitDemand(manifest, draft.scenarioType === 'D_compute' && draft.computeScript.trim() ? { compute_script: draft.computeScript, dp_clip_bound: draft.dpClipBound } : {});
    const entry = this.entryOf(answer, draft);
    await this.recordSubmission(entry);
    return entry;
  }

  async refreshSubmission(demandId: string): Promise<SubmissionEntry> {
    const previous = this.state.submissions[demandId];
    const { submission } = await this.client.submission(demandId);
    const entry: SubmissionEntry = {
      demandId,
      submissionId: submission.submission_id,
      draftId: previous?.draftId,
      title: submission.manifest.title?.en ?? previous?.title ?? demandId,
      scenarioType: submission.manifest.scenario_type ?? previous?.scenarioType ?? 'B_rwd',
      status: submission.status,
      review: submission.review,
      manifest: submission.status === 'published' ? (submission.signed_manifest ?? previous?.manifest) : previous?.manifest,
      updatedAt: new Date().toISOString(),
    };
    await this.recordSubmission(entry);
    return entry;
  }

  async refreshAll(): Promise<void> {
    await Promise.all(Object.keys(this.state.submissions).map((demandId) => this.refreshSubmission(demandId).catch(() => undefined)));
  }

  async revoke(demandId: string): Promise<SubmissionEntry> {
    await this.client.revoke(demandId);
    return this.refreshSubmission(demandId);
  }

  /** Checks the published manifest against the pinned keys and the newest tree head. */
  async verifyInLog(demandId: string): Promise<{ ok: boolean; reasons: string[]; latestTreeSize: number }> {
    const manifest = this.state.submissions[demandId]?.manifest;
    if (!manifest?.crypto.platform_ed25519_signature) throw new Error('该需求尚未发布');
    return this.client.verifyInLog(manifest, this.state.settings.pinnedKeys);
  }

  private entryOf(answer: SubmitAnswer, draft: DemandDraft): SubmissionEntry {
    return {
      demandId: answer.demand_id,
      submissionId: answer.submission_id,
      draftId: draft.id,
      title: draft.titleEn,
      scenarioType: draft.scenarioType,
      status: answer.status,
      review: answer.review,
      manifest: answer.manifest,
      idempotent: answer.idempotent,
      updatedAt: new Date().toISOString(),
    };
  }

  private async recordSubmission(entry: SubmissionEntry): Promise<void> {
    await this.stores.submissions.set(entry.demandId, entry);
    this.set({ submissions: { ...this.state.submissions, [entry.demandId]: entry } });
  }

  /** Records a submission that failed on the way (network, KYB) so the list shows why. */
  async recordFailure(draft: DemandDraft, error: unknown): Promise<void> {
    const entry: SubmissionEntry = {
      demandId: this.manifestOf(draft).demand_id,
      draftId: draft.id,
      title: draft.titleEn,
      scenarioType: draft.scenarioType,
      status: 'error',
      review: null,
      error: error instanceof Error ? error.message : String(error),
      updatedAt: new Date().toISOString(),
    };
    await this.recordSubmission(entry);
  }

  // ---- feasibility -----------------------------------------------------------------------

  async feasibility(demandId: string): Promise<FeasibilityView> {
    return feasibilityView(await this.client.feasibility(demandId));
  }

  // ---- mailbox ---------------------------------------------------------------------------

  async listDrops(demandId: string): Promise<DropListing[]> {
    return this.client.drops(demandId);
  }

  /** Downloads, verifies and decrypts a drop with the organisation's key. The plaintext stays in the caller's memory only. */
  async openDrop(listing: DropListing, onProgress?: (done: number, total: number) => void): Promise<OpenedDrop> {
    const wallet = this.requireWallet();
    const chunks = await downloadChunks(listing.chunk_download_urls, this.fetchImpl, onProgress);
    return openListing(wallet, listing, chunks);
  }

  async ackDrop(dropId: string, status: 'ACCEPTED' | 'REJECTED', reason?: string): Promise<AckAnswer> {
    return this.client.ack(dropId, status, reason);
  }

  /** Seals an individual-level report to the drop's return channel and uploads it. */
  async sendReturnReport(listing: DropListing, plaintext: Uint8Array): Promise<{ attached: boolean; chunkCount: number }> {
    const sealed = await sealReturnReport(listing, plaintext);
    const urls = await this.client.initReturn(listing.drop_id, sealed.chunks.length);
    const attached = await this.client.attachReturn(listing.drop_id, sealed.envelope, sealed.chunks, urls);
    return { attached: attached.attached, chunkCount: sealed.chunks.length };
  }
}

export { parseBackup as parseWalletBackup } from './wallet.ts';

/** Opens the four persistent stores and hands back the portal. */
export async function openPortal(fetchImpl: PortalFetch = fetch): Promise<Portal> {
  const [wallet, drafts, submissions, settings] = await Promise.all([openStore('wallet'), openStore('drafts'), openStore('submissions'), openStore('settings')]);
  const portal = new Portal({ wallet, drafts, submissions, settings }, fetchImpl);
  await portal.load();
  return portal;
}
