/**
 * The anonymous-counting scheduler (docs/03 §5, docs/05 §4.2): explicitly opted-in local rehearsals
 * may submit an encrypted, sharded report to the DAP aggregators — six buckets by match
 * status and provenance tier, nothing else — so the network can publish feasibility estimates
 * without any party ever learning who matched what.
 *
 * The issuer hands each device one blind-signed ticket per demand epoch (15 minutes), so this
 * device's weight in any batch window is exactly 1 however many demands it evaluated. Reports
 * therefore leave one per epoch, newest result first, and a result that waits too long is dropped
 * rather than counted late against a batch that has already closed.
 */
import { PRIVACY_PASS_DIRECTORY_PATH, PRIVACY_PASS_REQUEST_PATH } from '@lifemesh/dsh-health-core/crypto/privacy-pass';
import { DEMAND_EPOCH_SECONDS, epochIndex, epochStartTime, requestVoteTicket, submitAnonymousHistogram, type LivenessDeclaration } from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import { ed25519SpkiFromPublic, fromBase64Url, generateEd25519KeyPair, toBase64Url } from '@lifemesh/dsh-health-core/crypto';
import type { MatchBucket, MatchEvaluationResult, ProvenanceTier } from '@lifemesh/dsh-health-core/contracts';
import { histogramBucket } from '@lifemesh/dsh-health-core/crypto/histogram-vdaf';
import type { HealthVaultService } from '@lifemesh/dsh-health-core/contracts';
import type { CountingQueueEntry, PrivacyStateStore } from './store.ts';
import { activeSession, authorizeDemand, digestOf, rehearsalFor, type LocalRehearsal } from './access.ts';

export interface PrivacyLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export const silentLogger: PrivacyLogger = { debug() {}, info() {}, warn() {}, error() {} };

export interface CountingDeps {
  vault: HealthVaultService;
  rehearsal?: LocalRehearsal;
  store: PrivacyStateStore;
  /** The Privacy Pass issuer — the relay. */
  issuerUrl: string;
  logger?: PrivacyLogger;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  /** Overrides the demand's `dap_leader_url` / `dap_helper_url` (e.g. to route through the relay's proxy). */
  leaderUrl?: string;
  helperUrl?: string;
  /** A queued result older than this many epochs is dropped instead of counted late. */
  maxAgeEpochs?: number;
  maxAttempts?: number;
  client?: string;
  clientVersion?: string;
}

export interface PumpResult {
  submitted: number;
  deferred: number;
  dropped: number;
  reason?: 'outbound_paused' | 'vault_locked' | 'epoch_already_used' | 'queue_empty' | 'nothing_eligible' | 'error';
  error?: string;
}

export interface CountingStatus {
  queueLength: number;
  usedEpochs: number[];
  submitted: number;
  failed: number;
  lastError: string | null;
  epoch: number;
  epochSeconds: number;
  epochStartedAt: string;
  nextEpochAt: string;
  /** True when this device has already reported in the current epoch. */
  reportedThisEpoch: boolean;
  paused: boolean;
}

const DEFAULT_CLIENT = 'dsh-health-privacy';

export class CountingScheduler {
  private readonly now: () => Date;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: PrivacyLogger;
  private readonly maxAgeEpochs: number;
  private readonly maxAttempts: number;
  private readonly rehearsal?: LocalRehearsal;
  private readonly sessions = new WeakMap<CountingQueueEntry, object>();
  private inflight: Promise<PumpResult> | undefined;
  private lastError: string | null = null;

  private deps: CountingDeps;

  constructor(deps: CountingDeps) {
    this.deps = { ...deps };
    this.rehearsal = rehearsalFor(deps.vault, deps.rehearsal);
    this.now = deps.now ?? (() => new Date());
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.logger = deps.logger ?? silentLogger;
    this.maxAgeEpochs = deps.maxAgeEpochs ?? 4;
    this.maxAttempts = deps.maxAttempts ?? 3;
  }

  /** Point the scheduler at another issuer / Leader (the matcher's `configure` is relay-wide). */
  configure(target: Partial<Pick<CountingDeps, 'issuerUrl' | 'leaderUrl' | 'helperUrl'>>): void {
    this.store.current.counting.queue = [];
    Object.assign(this.deps, Object.fromEntries(Object.entries(target).filter(([, value]) => value !== undefined)));
  }

  /** The matcher's hook: remember the result; the report leaves on the next `pump()`. */
  async enqueue(profileId: string, demandId: string, matchResult: MatchEvaluationResult): Promise<boolean> {
    const state = this.store.current;
    // After a Kill Switch nothing accumulates either: the queue stays empty until the user resumes.
    if (state.outboundPaused !== false || !this.rehearsal || !this.deps.vault.isUnlocked() ||
        matchResult.profileId !== profileId || matchResult.demandId !== demandId || matchResult.policyVerdict !== 'allowed' ||
        !['NO_MATCH', 'HIGH_MATCH', 'PARTIAL_MATCH_ACTIONABLE'].includes(matchResult.matchStatus)) return false;
    const scope = await this.scope(profileId, demandId);
    if (!scope) return false;
    const bucket = histogramBucket({ status: matchResult.matchStatus, bestTier: await this.bestTierOf(profileId) });
    const epoch = this.epochNow();
    // The newest evaluation of a demand replaces the older one: only the current verdict should count.
    const queue = state.counting.queue.filter((entry) => !(entry.demandId === demandId && entry.profileId === profileId));
    const seq = state.counting.nextSeq;
    state.counting.nextSeq = seq + 1;
    if (state.outboundPaused || scope.session !== this.deps.vault.localSession) return false;
    const entry = { profileId, demandId, bucket, matchStatus: matchResult.matchStatus, enqueuedEpoch: epoch, enqueuedAt: this.now().toISOString(), seq, attempts: 0, scopeDigest: scope.digest };
    this.sessions.set(entry, scope.session);
    queue.push(entry);
    state.counting.queue = queue.slice(-500);
    await this.store.save();
    return true;
  }

  private get store(): PrivacyStateStore {
    return this.deps.store;
  }

  /** Sends at most one report: the newest eligible result, if this epoch has not been used yet. */
  pump(): Promise<PumpResult> {
    if (!this.inflight) {
      this.inflight = this.run().finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  private async run(): Promise<PumpResult> {
    const state = this.store.current;
    const epoch = this.epochNow();
    const before = state.counting.queue.length;
    state.counting.queue = state.counting.queue.filter((entry) => epoch - entry.enqueuedEpoch <= this.maxAgeEpochs);
    const dropped = before - state.counting.queue.length;
    const deferred = (): PumpResult => ({ submitted: 0, deferred: state.counting.queue.length, dropped, ...(state.counting.queue.length ? { reason: 'epoch_already_used' as const } : { reason: 'queue_empty' as const }) });
    if (state.outboundPaused) return { submitted: 0, deferred: state.counting.queue.length, dropped, reason: 'outbound_paused' };
    if (!this.deps.vault.isUnlocked()) return { submitted: 0, deferred: state.counting.queue.length, dropped, reason: 'vault_locked' };
    if (state.counting.usedEpochs.includes(epoch)) {
      if (dropped) await this.store.save();
      return deferred();
    }
    const ordered = [...state.counting.queue].sort((a, b) => b.seq - a.seq);
    for (const entry of ordered) {
      if (entry.attempts >= this.maxAttempts) {
        state.counting.queue = state.counting.queue.filter((item) => item !== entry);
        continue;
      }
      const scope = await this.scope(entry.profileId, entry.demandId);
      if (!scope || !state.counting.queue.includes(entry) || this.sessions.get(entry) !== scope.session || scope.digest !== entry.scopeDigest) {
        state.counting.queue = state.counting.queue.filter((item) => item !== entry);
        continue;
      }
      const outcome = await this.report(entry, epoch, scope.taskId);
      if (outcome.ok) {
        state.counting.queue = state.counting.queue.filter((item) => item !== entry);
        state.counting.usedEpochs = [...state.counting.usedEpochs, epoch].slice(-16);
        state.counting.submitted += 1;
        this.lastError = null;
        await this.store.save();
        return { submitted: 1, deferred: state.counting.queue.length, dropped };
      }
      entry.attempts += 1;
      state.counting.failed += 1;
      this.lastError = outcome.error;
      if (outcome.epochSpent) state.counting.usedEpochs = [...state.counting.usedEpochs, epoch].slice(-16);
      if (entry.attempts >= this.maxAttempts) state.counting.queue = state.counting.queue.filter((item) => item !== entry);
      await this.store.save();
      if (outcome.epochSpent) return { submitted: 0, deferred: state.counting.queue.length, dropped, reason: 'error', error: outcome.error };
    }
    await this.store.save();
    return { submitted: 0, deferred: state.counting.queue.length, dropped, ...(state.counting.queue.length ? { reason: 'nothing_eligible' as const } : { reason: 'queue_empty' as const }) };
  }

  private async scope(profileId: string, demandId: string) {
    const targets = this.rehearsal;
    if (!targets || this.store.current.outboundPaused !== false || this.deps.issuerUrl !== targets.issuer ||
        this.deps.leaderUrl !== targets.leader || this.deps.helperUrl !== targets.helper) return;
    try {
      const session = activeSession(this.deps.vault, profileId);
      const { manifest, policyDigest, counting } = await authorizeDemand(this.deps.vault, profileId, demandId, this.now());
      const taskId = manifest.crypto?.dap_task_id;
      if (!counting || !taskId || manifest.crypto.dap_leader_url !== targets.leader || manifest.crypto.dap_helper_url !== targets.helper ||
          this.store.current.outboundPaused || session !== activeSession(this.deps.vault, profileId)) return;
      return { session, digest: digestOf([manifest, policyDigest]), taskId };
    } catch {
      return;
    }
  }

  private async report(entry: CountingQueueEntry, epoch: number, taskId: string): Promise<{ ok: true } | { ok: false; error: string; epochSpent: boolean }> {
    let ticketIssued = false;
    try {
      const { issuer, leader, helper } = this.rehearsal!;
      // A directory response is not authority to send a liveness proof to
      // another recipient. Recheck the subject and policy at each HTTP call.
      const guardedFetch: typeof fetch = async (request, init) => {
        const url = new URL(request instanceof Request ? request.url : String(request));
        const method = init?.method ?? (request instanceof Request ? request.method : 'GET');
        const policy = await this.scope(entry.profileId, entry.demandId);
        const allowed = method === 'POST' ? url.origin === issuer && url.pathname === PRIVACY_PASS_REQUEST_PATH
          : method === 'PUT' ? url.origin === leader && url.pathname === '/tasks/' + taskId + '/reports'
          : method === 'GET' && ((url.origin === issuer && url.pathname === PRIVACY_PASS_DIRECTORY_PATH)
            || ([leader, helper].includes(url.origin) && url.pathname === '/hpke_config'));
        if (!allowed || url.username || url.password || !policy || policy.digest !== entry.scopeDigest ||
            this.sessions.get(entry) !== policy.session || this.epochNow() !== epoch ||
            this.store.current.outboundPaused || !this.store.current.counting.queue.includes(entry)) throw new Error('counting_not_authorized');
        if (method === 'POST') ticketIssued = true; // a lost response may already have consumed the epoch
        return this.fetchImpl(request, { ...init, redirect: 'error' });
      };
      const device = await this.deviceKey();
      const declaration: LivenessDeclaration = {
        profile_active: true,
        best_provenance_tier: (await this.bestTierOf(entry.profileId)) ?? null,
        attested_resources: await this.deps.vault.countFhirResources(entry.profileId),
        client: this.deps.client ?? DEFAULT_CLIENT,
        client_version: this.deps.clientVersion ?? '1.0.0',
      };
      const now = this.now();
      const ticket = await requestVoteTicket({ issuerUrl: issuer, deviceSeed: device.seed, devicePublicKey: device.publicKey, declaration, fetchImpl: guardedFetch, now });
      ticketIssued = true;
      const report = await submitAnonymousHistogram({ taskId, leaderUrl: leader, helperUrl: helper, authorization: ticket.token.authorization, bucket: entry.bucket, timePrecisionSeconds: DEMAND_EPOCH_SECONDS, timestamp: now, fetchImpl: guardedFetch });
      await this.deps.vault.appendAuditEvent('ANONYMOUS_COUNT_SUBMITTED', 'privacy', { demand_id: entry.demandId, epoch, task_id: taskId, report_id: report.reportId }, entry.profileId);
      this.logger.info('anonymous count submitted', { epoch });
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A ticket, once issued, is this device's single vote for the epoch whatever happens next; a 429
      // from the issuer means the epoch's ticket was already spent elsewhere.
      const rejected = /rejected: (\d{3})/.exec(message)?.[1];
      const epochSpent = ticketIssued || rejected === '429';
      this.logger.warn('counting failed', { epoch, epochSpent });
      return { ok: false, error: 'counting_not_confirmed', epochSpent };
    }
  }

  /** The device's Ed25519 key for liveness proofs, created on first use and kept sealed in the state store. */
  async deviceKey(): Promise<{ seed: Uint8Array; publicKey: Uint8Array; createdAt: string }> {
    const state = this.store.current;
    const existing = state.sealed['device-key'];
    if (existing) {
      const record = await this.store.open<{ seed: string; publicKey: string; createdAt: string }>('device-key', existing);
      return { seed: fromBase64Url(record.seed), publicKey: fromBase64Url(record.publicKey), createdAt: record.createdAt };
    }
    const pair = generateEd25519KeyPair();
    const createdAt = this.now().toISOString();
    await this.store.put('device-key', { seed: toBase64Url(pair.seed), publicKey: toBase64Url(pair.publicKeyBytes), createdAt });
    return { seed: pair.seed, publicKey: pair.publicKeyBytes, createdAt };
  }

  /** The device key's public half as SPKI, for display and for an issuer that wants to pin it. */
  async devicePublicKeySpki(): Promise<string> {
    return toBase64Url(ed25519SpkiFromPublic((await this.deviceKey()).publicKey));
  }

  /** Forget everything still waiting (Kill Switch). Nothing in flight is recalled: a sent report is unlinkable. */
  async clearQueue(): Promise<number> {
    const state = this.store.current;
    const cleared = state.counting.queue.length;
    state.counting.queue = [];
    await this.store.save();
    return cleared;
  }

  status(): CountingStatus {
    const state = this.store.current;
    const unlocked = this.deps.vault.isUnlocked();
    const epoch = this.epochNow();
    const counting = unlocked ? state.counting : undefined;
    return {
      queueLength: counting?.queue.filter(item => this.sessions.get(item) === this.deps.vault.localSession).length ?? 0,
      usedEpochs: counting ? [...counting.usedEpochs] : [],
      submitted: counting?.submitted ?? 0,
      failed: counting?.failed ?? 0,
      lastError: unlocked ? this.lastError : null,
      epoch,
      epochSeconds: DEMAND_EPOCH_SECONDS,
      epochStartedAt: new Date(epochStartTime(epoch) * 1000).toISOString(),
      nextEpochAt: new Date(epochStartTime(epoch + 1) * 1000).toISOString(),
      reportedThisEpoch: counting?.usedEpochs.includes(epoch) ?? false,
      paused: !unlocked || state.outboundPaused,
    };
  }

  private epochNow(): number {
    return epochIndex(this.now(), DEMAND_EPOCH_SECONDS);
  }

  private async bestTierOf(profileId: string): Promise<ProvenanceTier | undefined> {
    return this.deps.vault.highestProvenanceTier(profileId).catch(() => undefined);
  }
}
