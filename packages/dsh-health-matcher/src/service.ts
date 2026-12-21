/** Signed public demand sync and deterministic screening for one active profile.
 * Model evaluation, anonymous counting and delivery require separate authorisation.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DemandManifest, HealthMatcherService, HealthOmicsService, HealthVaultService, LocalPolicy, MatchEvaluationResult, MatchResultRecord, SyncedDemandRecord, MatchStatus, ProfileRecord, TransparencyLogCheck, Opportunity } from '@lifemesh/dsh-health-core/contracts';
import { dataPaths, ToolFailure, type DataPaths } from '@lifemesh/dsh-health-core/host';
import { canonicalJson, fromHex, leafHash, verifyInclusion, verifySignedTreeHead } from '@lifemesh/dsh-health-core/crypto';
import type { Fetch, RelayKeyInfo } from '@lifemesh/blind-relay/client';
import { CqlEngine, type StatementVerdict, type TriState } from './cql.ts';
import { decidePolicy, describePolicy, effectivePolicy, isQuietHours, readLocalPolicy, PolicyError, remainingNotifications, type EffectivePolicy } from './policy.ts';
import { meetsTier, runStage1, type Stage1Result } from './stage1.ts';
import type { Stage2Model } from './stage2.ts';
import { RelayTrustError, checkWitnesses, syncDemands, type RelayState, type WitnessCheck } from './sync.ts';

export interface MatcherLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface MatcherState {
  relay: RelayState;
  /** Notifications already surfaced today (local date), for the daily budget. */
  notifications?: { date: string; count: number };
}

export interface MatcherStateStore {
  load(): Promise<MatcherState>;
  save(state: MatcherState): Promise<void>;
}

export function memoryMatcherStore(initial: MatcherState = { relay: { baseUrl: '', cursor: 0, witnessUrls: [] } }): MatcherStateStore & { current: () => MatcherState } {
  let state: MatcherState = initial;
  return {
    load: async () => JSON.parse(JSON.stringify(state)) as MatcherState,
    save: async (next) => void (state = JSON.parse(JSON.stringify(next)) as MatcherState),
    current: () => JSON.parse(JSON.stringify(state)) as MatcherState,
  };
}

/**
 * `<data dir>/matcher.json`: relay address, pinned keys, remembered head, cursor and today's
 * notification count. No secrets — but the pinned keys are what the trust decisions rest on, so the
 * file is written atomically with owner-only permissions.
 */
export function fileMatcherStore(file: string, defaults: { baseUrl: string; witnessUrls: string[] }): MatcherStateStore {
  const blank: MatcherState = { relay: { baseUrl: defaults.baseUrl, cursor: 0, witnessUrls: defaults.witnessUrls } };
  return {
    async load() {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return blank;
        throw error;
      }
      const parsed = JSON.parse(text) as Partial<MatcherState>;
      const relay: Partial<RelayState> = parsed.relay ?? {};
      return { ...blank, ...parsed, relay: { ...blank.relay, ...relay, baseUrl: defaults.baseUrl, witnessUrls: defaults.witnessUrls, cursor: Number.isSafeInteger(relay.cursor) && relay.cursor! >= 0 ? relay.cursor! : 0 } };
    },
    async save(state) {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, file);
    },
  };
}

/** @deprecated Matching cannot grant permission to report a count. */
export interface CountingHook {
  submitAnonymousDapCount(profileId: string, demandId: string, matchResult: MatchEvaluationResult): Promise<void>;
}

/** Everything `evaluateDemand` learned, beyond the stored result. */
export interface MatchEvaluationDetail extends MatchEvaluationResult {
  policyReasons: string[];
  stage1?: { verdict: TriState; pruned: boolean; reason?: string; durationMs: number; statements: StatementVerdict[]; omics?: { verdict: TriState; evidence: Record<string, unknown> } };
  stage2?: { score: number; status: MatchStatus; reasons: string[]; modelUsed: boolean; tokensUsed: number; warnings: string[] };
  counted: boolean;
}

export interface OpportunityCard extends Opportunity {
  /** Whether the card may be surfaced right now (quiet hours and daily budget). */
  notify: boolean;
  /** One line per Stage 2 criterion with its evidence. */
  criteria: NonNullable<MatchResultRecord['criteriaEvidence']>;
}

export interface MatcherDeps {
  vault: HealthVaultService;
  omics: HealthOmicsService;
  paths: DataPaths;
  store: MatcherStateStore;
  fetchImpl?: Fetch;
  relayUrl: string;
  witnessUrls: string[];
  stage1TimeoutMs?: number;
  /** @deprecated Accepted for old callers. No batch starts a model. */
  maxStage2PerRun?: number;
  logger?: MatcherLogger;
  now?: () => Date;
}

const silent: MatcherLogger = { debug() {}, info() {}, warn() {}, error() {} };
type SyncStats = { newDemands: number; verifiedCount: number; rejectedInvalidProofs: number; revokedRemoved: number };

const localDate = (now: Date): string => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

type Subject = { profileId: string; session: object };
type PendingReason = 'incomplete' | 'stage2_pending' | 'unavailable' | 'changed';
type ScreeningOutcome = MatchEvaluationDetail | PendingReason | 'blocked' | 'unchanged';

export class MatcherService implements HealthMatcherService {
  private policyIssue: PolicyError | undefined;
  private readonly engine: CqlEngine;
  private readonly logger: MatcherLogger;
  private readonly now: () => Date;
  private readonly fetchImpl: Fetch;
  private syncing: Promise<SyncStats> | undefined;

  private readonly deps: MatcherDeps;

  constructor(deps: MatcherDeps) {
    this.deps = { ...deps, paths: dataPaths(deps.vault.dataDir) };
    this.engine = new CqlEngine(deps.stage1TimeoutMs ?? 500);
    this.logger = deps.logger ?? silent;
    this.now = deps.now ?? (() => new Date());
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  // ---- wiring ---------------------------------------------------------------------------------------------

  /** Legacy wiring is inert, including during forced evaluations and retries. */
  setModel(_model: Stage2Model | undefined): void {}
  setCounting(_counting: CountingHook | undefined): void {}

  private requireSession(session = this.deps.vault.localSession): object {
    const vault = this.deps.vault;
    if (!vault.isUnlocked()) throw new ToolFailure('金库已锁定', 'vault_locked');
    if (!session || typeof session !== 'object' || session !== vault.localSession) throw new ToolFailure('授权会话已失效', 'session_required');
    return session;
  }

  private subject(profileId?: string, session = this.deps.vault.localSession): Subject {
    const currentSession = this.requireSession(session);
    const active = this.deps.vault.getActiveProfileId();
    if (!active || (profileId !== undefined && profileId !== active)) throw new ToolFailure('仅可操作当前档案', 'profile_mismatch');
    return { profileId: active, session: currentSession };
  }

  private async context({ profileId, session }: Subject) {
    this.subject(profileId, session);
    const policy = await this.getPolicy();
    this.subject(profileId, session);
    const profile = await this.deps.vault.getProfile(profileId);
    this.subject(profileId, session);
    if (!profile || profile.profileId !== profileId) throw new ToolFailure('当前档案不可用', 'profile_unavailable');
    return { profile, effective: effectivePolicy(policy, profile) };
  }

  /** Point the plugin at a relay; a given log public key is enforced from the next sync on. */
  configure(relay: { baseUrl: string; ed25519PublicKey?: string; witnessUrls?: string[] }): void {
    this.deps.relayUrl = relay.baseUrl;
    if (relay.witnessUrls) this.deps.witnessUrls = relay.witnessUrls;
    if (relay.ed25519PublicKey) void this.deps.store.load().then((state) => this.deps.store.save({ ...state, relay: { ...state.relay, expectedLogKey: relay.ed25519PublicKey } })).catch((error) => this.logger.warn('could not pin the log key', { message: (error as Error).message }));
  }

  async warmEngine(): Promise<void> {
    await this.engine.warm();
  }

  async dispose(): Promise<void> {
    await this.engine.dispose();
  }

  // ---- policy ---------------------------------------------------------------------------------------------

  async reloadLocalPolicy(): Promise<void> {
    await this.readPolicy();
  }

  /** Never retain an earlier grant after deletion, malformed YAML or a read error. */
  private async readPolicy(): Promise<LocalPolicy> {
    try {
      const policy = await readLocalPolicy(this.deps.paths.policy);
      this.policyIssue = undefined;
      return policy;
    } catch (error) {
      this.policyIssue = error instanceof PolicyError ? error : new PolicyError('无法读取研究策略');
      throw this.policyIssue;
    }
  }

  policyProblem(): PolicyError | undefined {
    return this.policyIssue;
  }

  async loadPolicyLenient(): Promise<void> {
    try {
      await this.reloadLocalPolicy();
    } catch {
      this.logger.warn('policy unavailable; sync and matching disabled');
    }
  }

  async getPolicy(): Promise<LocalPolicy> {
    const session = this.requireSession();
    const policy = await this.readPolicy();
    this.requireSession(session);
    return policy;
  }

  async effectivePolicyFor(profile: Pick<ProfileRecord, 'profileId' | 'displayName' | 'relationship'>): Promise<EffectivePolicy> {
    return (await this.context(this.subject(profile.profileId))).effective;
  }

  async writePolicy(policy: LocalPolicy, passphrase?: string): Promise<void> {
    await this.deps.vault.writePolicy(policy, passphrase);
    await this.reloadLocalPolicy();
  }

  describePolicy(policy: EffectivePolicy): string[] {
    return describePolicy(policy);
  }

  // ---- sync ------------------------------------------------------------------------------------------------

  private async requireSync(session: object): Promise<void> {
    this.requireSession(session);
    const policy = await this.getPolicy();
    this.requireSession(session);
    if (policy.global_defaults?.sync_enabled !== true) throw new ToolFailure('请先在本地策略中明确允许需求同步（sync_enabled: true）', 'sync_disabled');
  }

  private publicFetch(session: object): Fetch {
    return async (input, init) => {
      await this.requireSync(session);
      return this.fetchImpl(input, { ...init, redirect: 'error' });
    };
  }

  async syncGlobalDemands(): Promise<SyncStats> {
    const session = this.requireSession();
    await this.requireSync(session);
    this.syncing ??= this.runSync(session).finally(() => {
      this.syncing = undefined;
    });
    const stats = await this.syncing;
    this.requireSession(session);
    return stats;
  }

  private async runSync(session: object): Promise<SyncStats> {
    const vault = this.deps.vault;
    const state = await this.deps.store.load();
    let result: Awaited<ReturnType<typeof syncDemands>>;
    try {
      result = await syncDemands({
        baseUrl: this.deps.relayUrl,
        state: { ...state.relay, baseUrl: this.deps.relayUrl, witnessUrls: this.deps.witnessUrls },
        fetchImpl: this.publicFetch(session),
        // Keep the first verified keys even if only part of the batch reaches the vault.
        // The old cursor and head stay in place until the entire batch succeeds.
        save: async next => {
          if (!state.relay.pinned && next.pinned) {
            await this.requireSync(session);
            await this.deps.store.save({ ...state, relay: { ...state.relay, pinned: next.pinned } });
          }
        },
      });
    } catch (error) {
      await vault.appendAuditEvent('RELAY_TRUST_FAILED', 'matcher', { code: error instanceof RelayTrustError ? error.code : 'error' }).catch(() => undefined);
      throw error;
    }
    await this.requireSync(session);
    let fresh = 0;
    for (const manifest of result.manifests) {
      const existing = await vault.getSyncedDemand(manifest.demand_id);
      if (!existing || existing.merkleLeafIndex !== manifest.transparency_proof.leaf_index) fresh += 1;
      await vault.upsertSyncedDemand({ demandId: manifest.demand_id, manifest: manifest as unknown as Record<string, unknown>, merkleLeafIndex: manifest.transparency_proof.leaf_index, merkleVerified: true, scenarioType: manifest.scenario_type, expiresAt: manifest.expires_at });
    }
    let removed = 0;
    for (const demandId of result.revoked) {
      const existing = await vault.getSyncedDemand(demandId);
      if (!existing) continue;
      await vault.deleteSyncedDemand(demandId);
      await vault.deleteMatchResultsForDemand(demandId);
      removed += 1;
    }
    // A failed vault write must never advance the cursor past unapplied records.
    await this.requireSync(session);
    await this.deps.store.save({ ...state, relay: result.state });
    await vault.appendAuditEvent('DEMANDS_SYNCED', 'matcher', { verified: result.verifiedCount, rejected: result.rejectedInvalidProofs, fresh, revokedRemoved: removed, treeSize: result.head.tree_size, pages: result.pages });
    this.logger.info('demands synced', { verified: result.verifiedCount, rejected: result.rejectedInvalidProofs, fresh, revokedRemoved: removed, treeSize: result.head.tree_size });
    return { newDemands: fresh, verifiedCount: result.verifiedCount, rejectedInvalidProofs: result.rejectedInvalidProofs, revokedRemoved: removed };
  }

  /** The keys pinned for the configured relay, if it has been contacted. */
  async pinnedKeys(): Promise<RelayKeyInfo | undefined> {
    return (await this.deps.store.load()).relay.pinned;
  }

  async verifyLog(): Promise<TransparencyLogCheck & { witnesses: WitnessCheck[] }> {
    const session = this.requireSession();
    await this.requireSync(session);
    const pinned = await this.pinnedKeys();
    if (!pinned) throw new Error('尚未联系过中继：请先执行一次同步以固定公钥');
    const result = await checkWitnesses(this.deps.relayUrl, pinned, this.deps.witnessUrls, this.publicFetch(session));
    await this.requireSync(session);
    return result;
  }

  verifyManifestProof(manifest: Record<string, unknown>, sth: { tree_size: number; root_hash: string; timestamp: string; ed25519_sig: string }, logPublicKey: Uint8Array): { ok: boolean; reason?: string } {
    if (!verifySignedTreeHead(sth, logPublicKey)) return { ok: false, reason: '签名树头无法用给定的日志公钥验证' };
    const proof = manifest['transparency_proof'] as { leaf_index?: number; tree_size?: number; inclusion_audit_path?: string[] } | undefined;
    if (!proof || !Number.isInteger(proof.leaf_index) || !Array.isArray(proof.inclusion_audit_path)) return { ok: false, reason: '需求没有透明日志包含证明' };
    if (proof.tree_size !== sth.tree_size) return { ok: false, reason: `证明所在的树（${proof.tree_size}）不是给定的树头（${sth.tree_size}）` };
    const { transparency_proof: _proof, ...leafInput } = manifest;
    const ok = verifyInclusion(leafHash(canonicalJson(leafInput)), proof.leaf_index!, proof.tree_size, proof.inclusion_audit_path.map(fromHex), fromHex(sth.root_hash));
    return ok ? { ok: true } : { ok: false, reason: 'Merkle 包含证明无法推导出树头根哈希' };
  }

  // ---- evaluation -----------------------------------------------------------------------------------------

  /** Old model/lexical verdicts cannot be reused as deterministic results. */
  private fingerprint(profile: ProfileRecord, demand: SyncedDemandRecord, policy: EffectivePolicy): string {
    const revision = this.deps.vault.measurements?.inputRevision(profile.profileId);
    if (!Number.isSafeInteger(revision)) throw new Error('缺少档案版本，无法核验筛选结果');
    const now = this.now();
    const gate = decidePolicy(policy, demand.manifest as unknown as DemandManifest, { verified: demand.merkleVerified, now });
    return createHash('sha256').update(JSON.stringify([2, profile.profileId, revision, profile.updatedAt, localDate(now), gate,
      demand.demandId, demand.merkleVerified, demand.merkleLeafIndex, demand.manifest])).digest('hex');
  }

  private async unchanged(subject: Subject, demandId: string, fingerprint: string): Promise<boolean> {
    const { profile, effective } = await this.context(subject);
    if (profile.allowDemandMatching !== true || !effective.sync_enabled) return false;
    const latest = await this.deps.vault.getSyncedDemand(demandId);
    this.subject(subject.profileId, subject.session);
    return !!latest && latest.demandId === demandId && this.fingerprint(profile, latest, effective) === fingerprint;
  }

  async currentMatch(profileId: string, demand: SyncedDemandRecord): Promise<MatchResultRecord | undefined> {
    const subject = this.subject(profileId);
    const { profile, effective } = await this.context(subject);
    if (profile.allowDemandMatching !== true || !effective.sync_enabled) return;
    const stored = await this.deps.vault.getMatchResult(profileId, demand.demandId);
    if (!stored || stored.profileId !== profileId || stored.demandId !== demand.demandId || stored.policyVerdict !== 'allowed') return;
    if (stored.inputFingerprint !== this.fingerprint(profile, demand, effective)) return;
    if (!(await this.unchanged(subject, demand.demandId, stored.inputFingerprint))) return;
    const { inputFingerprint: _local, ...visible } = stored;
    return visible;
  }

  async evaluateAllPending(profileId?: string, options: { force?: boolean } = {}): Promise<MatchEvaluationDetail[]> {
    return (await this.evaluatePendingBatch(profileId, options)).results;
  }

  async evaluatePendingBatch(profileId?: string, options: { force?: boolean } = {}) {
    const subject = this.subject(profileId);
    const { profile, effective } = await this.context(subject);
    if (profile.allowDemandMatching !== true) throw new ToolFailure('当前档案未开启本机匹配', 'profile_matching_disabled');
    if (!effective.sync_enabled) throw new ToolFailure('研究策略未允许需求同步与匹配', 'sync_disabled');
    const demands = await this.deps.vault.listSyncedDemands();
    const results: MatchEvaluationDetail[] = [];
    const pending = { incomplete: 0, stage2_pending: 0, unavailable: 0, changed: 0 };
    let blocked = 0;
    for (const demand of demands) {
      const outcome = await this.evaluate(subject, demand.demandId, options.force === true);
      if (typeof outcome !== 'string') results.push(outcome);
      else if (outcome === 'blocked') blocked++;
      else if (outcome !== 'unchanged') pending[outcome]++;
    }
    const latest = await this.context(subject);
    if (latest.profile.allowDemandMatching !== true || JSON.stringify(latest.effective) !== JSON.stringify(effective)) {
      throw new ToolFailure('研究授权已更新，请重新核对', 'policy_changed');
    }
    return { results, blocked, pending, deferred: Object.values(pending).reduce((sum, count) => sum + count, 0) };
  }

  async evaluateDemand(profileId: string, demandId: string): Promise<MatchEvaluationDetail> {
    const outcome = await this.evaluate(this.subject(profileId), demandId, true);
    if (outcome === 'blocked') throw new Error('档案或研究策略未授权本次匹配');
    if (typeof outcome === 'string') throw new Error('尚未判定，请在本机查看初筛和待核条款');
    return outcome;
  }

  private async screen(subject: Subject, profile: ProfileRecord, manifest: DemandManifest, fingerprint: string): Promise<Stage1Result> {
    const { vault, omics } = this.deps;
    const { profileId, session } = subject;
    this.subject(profileId, session);
    const bestTier = await vault.highestProvenanceTier(profileId);
    if (!(await this.unchanged(subject, manifest.demand_id, fingerprint))) throw new ToolFailure('匹配依据已变更', 'match_inputs_changed');
    const data = { patient: vault.patientResource(profileId), resources: vault.listFhirJson(profileId) };
    return runStage1({
      profile, data, manifest, bestTier, engine: this.engine, now: this.now(),
      omics: {
        evaluateOmicsProbes: async (id, probes) => {
          if (id !== profileId || !(await this.unchanged(subject, manifest.demand_id, fingerprint))) throw new Error('研究授权已更新');
          // The probe API cannot select a subset of datasets by provenance.
          const datasets = await vault.listOmicsDatasets(profileId);
          if (!datasets.length || datasets.some(row => !meetsTier(row.provenanceTier, manifest.min_provenance_tier))) {
            return { verdict: 'INDETERMINATE', evidence: {} };
          }
          this.subject(profileId, session);
          return omics.evaluateOmicsProbes(profileId, probes);
        },
      },
    });
  }

  private async evaluate(subject: Subject, demandId: string, force: boolean): Promise<ScreeningOutcome> {
    const { vault } = this.deps;
    const { profileId, session } = subject;
    const { profile, effective } = await this.context(subject);
    if (profile.allowDemandMatching !== true || !effective.sync_enabled) return 'blocked';
    const record = await vault.getSyncedDemand(demandId);
    this.subject(profileId, session);
    if (!record) return 'changed';
    const manifest = record.manifest as unknown as DemandManifest;
    const decision = decidePolicy(effective, manifest, { verified: record.merkleVerified, now: this.now() });
    if (!decision.allowed || record.demandId !== demandId || manifest.demand_id !== demandId || record.merkleVerified !== true) {
      await vault.appendAuditEvent('MATCH_BLOCKED_BY_POLICY', 'matcher', { demandId }, profileId).catch(() => undefined);
      return 'blocked';
    }

    const inputFingerprint = this.fingerprint(profile, record, effective);
    if (!force && (await vault.getMatchResult(profileId, demandId))?.inputFingerprint === inputFingerprint) return 'unchanged';
    const stage1 = await this.screen(subject, profile, manifest, inputFingerprint);
    if (!(await this.unchanged(subject, demandId, inputFingerprint))) return 'changed';
    if (stage1.pruneReason === 'unavailable') {
      await vault.appendAuditEvent('MATCH_RETRY_PENDING', 'matcher', { demandId, timedOut: !!stage1.clinical?.timedOut }, profileId).catch(() => undefined);
      return 'unavailable';
    }
    // A hard failure is the only terminal outcome currently supported. Passing
    // Stage 1 never proves eligibility. Missing terms and model access stay pending.
    if (stage1.verdict !== 'FAIL' || (stage1.pruneReason !== 'clinical_fail' && stage1.pruneReason !== 'omics_fail')) {
      return stage1.verdict === 'PASS' && manifest.eligibility?.stage2_llm_criteria?.length ? 'stage2_pending' : 'incomplete';
    }
    const stored = await vault.upsertMatchResult({ inputFingerprint, profileId, demandId, policyVerdict: 'allowed', stage1Passed: false, stage2Executed: false, matchStatus: 'NO_MATCH', matchScore: 0, criteriaEvidence: [], dapReported: false, userDismissed: false });
    await vault.appendAuditEvent('MATCH_EVALUATED', 'matcher', { demandId, status: 'NO_MATCH', pruned: stage1.pruneReason, stage1Ms: Math.round(stage1.durationMs) }, profileId).catch(() => undefined);
    this.subject(profileId, session);
    return toEvaluation(stored, [], stage1Detail(stage1));
  }

  /** Display public terms and, only when allowed, the active subject's local deterministic evidence. */
  async inspectDemand(demandId: string, profileId?: string): Promise<Record<string, unknown> | undefined> {
    const vault = this.deps.vault;
    const subject = this.subject(profileId);
    const { profile, effective } = await this.context(subject);
    const record = await vault.getSyncedDemand(demandId);
    this.subject(subject.profileId, subject.session);
    if (!record) return;
    const manifest = record.manifest as unknown as DemandManifest;
    if (manifest.demand_id !== demandId || record.demandId !== demandId) throw new Error('需求标识不一致');
    const decision = decidePolicy(effective, manifest, { verified: record.merkleVerified, now: this.now() });
    if (profile.allowDemandMatching !== true) decision.reasons.push('当前档案未开启本机匹配');
    if (record.merkleVerified !== true) decision.reasons.push('需求未经验证');
    const allowed = !decision.reasons.length;
    let stage1: MatchEvaluationDetail['stage1'];
    let stored: MatchResultRecord | undefined;
    if (allowed) {
      const fingerprint = this.fingerprint(profile, record, effective);
      stage1 = stage1Detail(await this.screen(subject, profile, manifest, fingerprint));
      stored = await this.currentMatch(subject.profileId, record);
      if (!(await this.unchanged(subject, demandId, fingerprint))) throw new Error('匹配依据已变更');
    }
    return {
      demandId, verified: record.merkleVerified, leafIndex: record.merkleLeafIndex, syncedAt: record.syncedAt,
      manifest: { title: manifest.title, scenario_type: manifest.scenario_type, publisher: manifest.publisher, expires_at: manifest.expires_at, min_provenance_tier: manifest.min_provenance_tier, requested_data_schema: manifest.requested_data_schema, value_proposition: manifest.value_proposition, stage2_llm_criteria: manifest.eligibility?.stage2_llm_criteria ?? [], stage1_omics_probes: manifest.eligibility?.stage1_omics_probes ?? null },
      policy: { allowed, reasons: decision.reasons, override: effective.overrideKey ?? null },
      ...(stage1 ? { stage1 } : {}),
      ...(allowed && !stored ? { stage2: { status: 'UNDETERMINED', modelUsed: false, tokensUsed: 0 } } : {}),
      match: stored ?? null,
    };
  }

  // ---- opportunities ---------------------------------------------------------------------------------------

  /** Cards worth the user's attention: matched, not dismissed, not expired, above the profile's threshold. */
  async listOpportunities(profileId: string): Promise<OpportunityCard[]> {
    const vault = this.deps.vault;
    const subject = this.subject(profileId);
    const { profile, effective } = await this.context(subject);
    if (profile.allowDemandMatching !== true || !effective.sync_enabled) return [];
    const threshold = effective.preferred_match_score_threshold ?? 0.6;
    const now = this.now();
    const state = await this.deps.store.load();
    const shownToday = state.notifications?.date === localDate(now) ? state.notifications.count : 0;
    const notify = !isQuietHours(effective.quiet_hours_local, now) && remainingNotifications(effective, shownToday) > 0;
    const cards: OpportunityCard[] = [];
    for (const match of await vault.listMatchResults(profileId)) {
      this.subject(profileId, subject.session);
      if (match.profileId !== profileId || match.userDismissed || match.matchStatus === 'NO_MATCH' || match.policyVerdict !== 'allowed' || match.matchScore < threshold) continue;
      const record = await vault.getSyncedDemand(match.demandId);
      if (!record || Date.parse(record.expiresAt) <= now.getTime()) continue;
      if (match.inputFingerprint !== this.fingerprint(profile, record, effective)) continue;
      const { inputFingerprint: _local, ...visible } = match;
      cards.push({ match: visible, manifest: record.manifest, notify, criteria: match.criteriaEvidence ?? [] });
    }
    const latest = await this.context(subject);
    if (latest.profile.allowDemandMatching !== true || JSON.stringify(latest.effective) !== JSON.stringify(effective)) return [];
    return cards;
  }

  /** The card was surfaced: it uses up one of today's notifications. */
  async markNotified(demandIds: string[]): Promise<void> {
    const subject = this.subject();
    if (!demandIds.length) return;
    const allowed = new Set((await this.listOpportunities(subject.profileId)).filter(card => card.notify).map(card => card.match.demandId));
    if (!demandIds.every(id => allowed.has(id))) throw new ToolFailure('未授权的机会提醒', 'unknown_match');
    const now = this.now();
    const state = await this.deps.store.load();
    const today = localDate(now);
    this.subject(subject.profileId, subject.session);
    const count = (state.notifications?.date === today ? state.notifications.count : 0) + new Set(demandIds).size;
    await this.deps.store.save({ ...state, notifications: { date: today, count } });
  }

  async dismissOpportunity(profileId: string, demandId: string): Promise<void> {
    const vault = this.deps.vault;
    const subject = this.subject(profileId);
    const existing = await vault.getMatchResult(profileId, demandId);
    if (!existing?.inputFingerprint || existing.profileId !== profileId || existing.demandId !== demandId ||
      !(await this.unchanged(subject, demandId, existing.inputFingerprint))) throw new ToolFailure('没有可操作的当前匹配', 'unknown_match');
    await vault.upsertMatchResult({ ...existing, userDismissed: true });
  }
}

export type { SyncStats };

function stage1Detail(stage: Stage1Result): MatchEvaluationDetail['stage1'] {
  return { verdict: stage.verdict, pruned: stage.pruned, reason: stage.reason, durationMs: stage.durationMs, statements: stage.clinical?.statements ?? [], ...(stage.omics ? { omics: stage.omics } : {}) };
}

function toEvaluation(record: MatchResultRecord, policyReasons: string[], stage1?: MatchEvaluationDetail['stage1'], stage2?: MatchEvaluationDetail['stage2']): MatchEvaluationDetail {
  return { matchUid: record.matchUid, profileId: record.profileId, demandId: record.demandId, policyVerdict: record.policyVerdict, stage1Passed: record.stage1Passed, matchStatus: record.matchStatus, matchScore: record.matchScore, criteriaEvidence: record.criteriaEvidence ?? [], policyReasons, ...(stage1 ? { stage1 } : {}), ...(stage2 ? { stage2 } : {}), counted: false };
}


