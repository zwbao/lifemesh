/**
 * One DAP-09 aggregator (docs/03 §5.1, §5.3; docs/05 §4.2): a Leader or a Helper.
 *
 *   Leader   redeems the Privacy Pass ticket on every report (signature, epoch, nonce spent once),
 *            keeps the batch's reports sealed until the batch closes, runs the aggregation
 *            sub-protocol with the Helper, and hands the raw counts straight to the privacy gateway.
 *   Helper   is the independent second aggregator: it opens only its own share of each report,
 *            verifies the zero-knowledge proof together with the Leader, and keeps one aggregate
 *            share per batch. Its per-report state is deleted as soon as the share is folded in.
 *
 * Either aggregator's store on its own shows no bucket, no match and no device — only ciphertexts,
 * random-looking shares and, per batch, one released interval. The wire formats are those of the
 * official `@divviup/dap` client (see core `crypto/dap.ts`); the Leader↔Helper messages are JSON
 * over the DAP-09 step vocabulary (`prep_init`, `prep_finish`).
 */
import { concat, fromBase64Url, randomBytes, toBase64Url, toHex, utf8 } from '@lifemesh/dsh-health-core/crypto';
import {
  DAP_ROLE,
  dapInputShareAad,
  dapInputShareInfo,
  dapOpen,
  dapSeal,
  decodeAggregatorShare,
  decodeInputShare,
  decodePreparationMessage,
  decodePreparationShare,
  decodePublicShare,
  encodeHpkeConfigList,
  generateDapHpkeKeyPair,
  histogramVdaf,
  importPrivacyPassPublicKey,
  parseDapReport,
  parsePlaintextInputShare,
  parsePrivateTokenAuthorization,
  privacyPassKeyId,
  verifyPrivacyPassToken,
  type DapHpkeConfig,
  type DapHpkeKeyPair,
  type HpkeCiphertext,
  type HistogramPreparationState,
  type PrivacyPassIssuerDirectory,
  type WebCryptoKey,
} from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import type { PrivacyGateway } from './dp.ts';
import type { AggregatorState, AggregatorStore, BatchAggregateRecord, CollectionRecord, StoredCiphertext, TaskRecord } from './store.ts';

export class DapError extends Error {
  readonly status: number;
  readonly type: string;
  constructor(
    status: number,
    /** The DAP problem type, e.g. `unauthorized`. */
    type: string,
    detail: string,
  ) {
    super(detail);
    this.status = status;
    this.type = type;
    this.name = 'DapError';
  }
}

export interface AggregatorLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export const quietLogger: AggregatorLogger = { info() {}, warn() {}, error() {} };

export interface AggregatorOptions {
  role: 'leader' | 'helper';
  store: AggregatorStore;
  /** Bearer token for the internal (operator) API and for registering tasks. */
  adminToken: string;
  /** Bearer token the Leader and the Helper share for their protocol messages. */
  peerToken: string;
  /** Leader: where the Helper listens. */
  helperUrl?: string;
  /** Leader: the relay's Privacy Pass issuer directory. */
  issuerDirectoryUrl?: string;
  /** Leader: the OpenDP privacy gateway that releases finished batches. */
  gateway?: PrivacyGateway;
  fetchImpl?: typeof fetch;
  epochSeconds?: number;
  /** Tickets from the previous epoch are honoured for this long after the boundary. */
  epochGraceSeconds?: number;
  now?: () => Date;
  logger?: AggregatorLogger;
}

export interface RegisterTaskInput {
  taskId: string;
  demandId: string;
  orgId: string;
  timePrecisionSeconds?: number;
  /** Set when the Leader registers the task on the Helper, so both share one verify key. */
  verifyKey?: string;
}

export interface PrepInitStep {
  report_id: string;
  time: number;
  public_share: string;
  helper_share: StoredCiphertext;
}

export interface PrepFinishStep {
  report_id: string;
  prep_message: string;
}

export interface AggregationResponse {
  batch_time: number;
  results: Array<{ report_id: string; ok: boolean; prep_share?: string; error?: string }>;
}

/** The collector's HPKE key a Helper seals its aggregate share to (one per collection). */
export interface CollectorKey {
  config_id: number;
  kem: number;
  kdf: number;
  aead: number;
  /** Base64url raw public key. */
  public_key: string;
}

export interface AggregateShareResponse {
  report_count: number;
  encrypted_aggregate_share: StoredCiphertext;
}

type HistogramVdaf = ReturnType<typeof histogramVdaf>;
type PublicCryptoKey = WebCryptoKey;


const ciphertextOf = (stored: StoredCiphertext): HpkeCiphertext => ({ configId: stored.configId, enc: fromBase64Url(stored.enc), ciphertext: fromBase64Url(stored.ciphertext) });
const storedOf = (ciphertext: HpkeCiphertext): StoredCiphertext => ({ configId: ciphertext.configId, enc: toBase64Url(ciphertext.enc), ciphertext: toBase64Url(ciphertext.ciphertext) });
const iso = (date: Date): string => date.toISOString();

function u64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

export class DapAggregator {
  readonly role: 'leader' | 'helper';
  private readonly vdaf: HistogramVdaf = histogramVdaf();
  private readonly fetchImpl: typeof fetch;
  private readonly epochSeconds: number;
  private readonly graceSeconds: number;
  private readonly now: () => Date;
  private readonly logger: AggregatorLogger;
  private hpkeKeys!: DapHpkeKeyPair;
  private readonly issuerKeys = new Map<string, { publicKey: PublicCryptoKey; epoch: number }>();
  private issuerFetchedAt = 0;

  readonly options: AggregatorOptions;

  constructor(options: AggregatorOptions) {
    this.options = options;
    this.role = options.role;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.epochSeconds = options.epochSeconds ?? 900;
    this.graceSeconds = options.epochGraceSeconds ?? Math.min(120, Math.floor(this.epochSeconds / 4));
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? quietLogger;
    if (options.role === 'leader' && !options.gateway) throw new Error('the Leader needs a privacy gateway');
  }

  get store(): AggregatorStore {
    return this.options.store;
  }

  /** Loads (or creates) the aggregator's HPKE key and the ε ledger. Call once before serving. */
  async init(): Promise<void> {
    const state = await this.options.store.state();
    if (!state.hpke) {
      const pair = await generateDapHpkeKeyPair(0);
      state.hpke = { privateKeyRaw: toBase64Url(pair.privateKeyRaw), publicKey: toBase64Url(pair.config.publicKey), config: { id: pair.config.id, kem: pair.config.kem, kdf: pair.config.kdf, aead: pair.config.aead } };
      await this.options.store.save(state);
    }
    const saved = state.hpke;
    this.hpkeKeys = {
      privateKeyRaw: fromBase64Url(saved.privateKeyRaw),
      config: { id: saved.config.id, kem: saved.config.kem, kdf: saved.config.kdf, aead: saved.config.aead, publicKey: fromBase64Url(saved.publicKey) },
    };
    if (this.options.gateway) await this.options.gateway.load();
  }

  /** `GET /hpke_config`: the one config this aggregator decrypts with. */
  hpkeConfigList(): Uint8Array {
    return encodeHpkeConfigList([this.hpkeKeys.config]);
  }

  // ---------------------------------------------------------------------------
  // Tasks
  // ---------------------------------------------------------------------------

  private taskOf(state: AggregatorState, taskId: string): TaskRecord {
    const task = state.tasks.find((entry) => entry.taskId === taskId);
    if (!task) throw new DapError(404, 'unknownTask', `task ${taskId} is not registered on this ${this.role}`);
    return task;
  }

  /** Registers a counting task for a demand. The Leader also registers it on the Helper. */
  async registerTask(input: RegisterTaskInput): Promise<TaskRecord> {
    const state = await this.options.store.state();
    const existing = state.tasks.find((entry) => entry.taskId === input.taskId);
    if (existing) return existing;
    const record: TaskRecord = {
      taskId: input.taskId,
      demandId: input.demandId,
      orgId: input.orgId,
      timePrecisionSeconds: input.timePrecisionSeconds ?? this.epochSeconds,
      verifyKey: input.verifyKey ?? toBase64Url(randomBytes(this.vdaf.verifyKeySize)),
      createdAt: iso(this.now()),
    };
    state.tasks.push(record);
    await this.options.store.save(state);
    if (this.role === 'leader') {
      const helperUrl = this.options.helperUrl;
      if (!helperUrl) throw new Error('the Leader has no Helper configured');
      const response = await this.fetchImpl(`${helperUrl.replace(/\/+$/, '')}/internal/tasks`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.options.adminToken}` },
        body: JSON.stringify({ task_id: record.taskId, demand_id: record.demandId, org_id: record.orgId, time_precision_seconds: record.timePrecisionSeconds, verify_key: record.verifyKey }),
      });
      if (!response.ok) {
        state.tasks = state.tasks.filter((entry) => entry !== record);
        await this.options.store.save(state);
        throw new DapError(502, 'helperUnavailable', `the Helper refused the task: ${response.status} ${(await response.text()).slice(0, 200)}`);
      }
    }
    return record;
  }

  // ---------------------------------------------------------------------------
  // Leader: report upload
  // ---------------------------------------------------------------------------

  private async refreshIssuerKeys(): Promise<void> {
    if (!this.options.issuerDirectoryUrl) throw new DapError(503, 'issuerUnavailable', 'the Leader has no issuer directory configured');
    const response = await this.fetchImpl(this.options.issuerDirectoryUrl, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new DapError(503, 'issuerUnavailable', `the issuer directory responded ${response.status}`);
    const directory = (await response.json()) as PrivacyPassIssuerDirectory;
    for (const entry of directory['token-keys']) {
      const publicKeyBytes = fromBase64Url(entry['token-key']);
      const keyId = toHex(privacyPassKeyId(publicKeyBytes));
      if (this.issuerKeys.has(keyId)) continue;
      this.issuerKeys.set(keyId, { publicKey: await importPrivacyPassPublicKey(publicKeyBytes), epoch: entry.epoch });
    }
    this.issuerFetchedAt = this.now().getTime();
    // Keys of epochs older than the grace window are forgotten.
    const current = Math.floor(this.now().getTime() / 1000 / this.epochSeconds);
    for (const [keyId, entry] of this.issuerKeys) if (entry.epoch < current - 1) this.issuerKeys.delete(keyId);
  }

  private async issuerKeyFor(keyId: string): Promise<{ publicKey: PublicCryptoKey; epoch: number } | undefined> {
    let entry = this.issuerKeys.get(keyId);
    if (!entry && this.now().getTime() - this.issuerFetchedAt > 5_000) {
      await this.refreshIssuerKeys();
      entry = this.issuerKeys.get(keyId);
    }
    return entry;
  }

  /**
   * Spends the ticket: the signature must verify under an issuer key of the report's epoch, and the
   * nonce must never have been spent before. A replayed ticket is the double vote the protocol refuses.
   */
  private async redeemTicket(authorization: string | undefined, reportTime: number, taskId: string): Promise<void> {
    if (!authorization) throw new DapError(401, 'unauthorized', 'a PrivateToken ticket is required');
    let token;
    try {
      token = parsePrivateTokenAuthorization(authorization);
    } catch (error) {
      throw new DapError(400, 'invalidMessage', `malformed PrivateToken: ${(error as Error).message}`);
    }
    const key = await this.issuerKeyFor(token.keyId);
    const epoch = Math.floor(reportTime / this.epochSeconds);
    const epochStart = epoch * this.epochSeconds * 1000;
    const previousWithinGrace = key?.epoch === epoch - 1 && this.now().getTime() - epochStart <= this.graceSeconds * 1000;
    if (!key || (key.epoch !== epoch && !previousWithinGrace)) throw new DapError(401, 'unauthorized', 'the ticket was not issued for this demand epoch');
    if (!(await verifyPrivacyPassToken(key.publicKey, token))) throw new DapError(401, 'unauthorized', 'the ticket signature does not verify');
    const state = await this.options.store.state();
    const nonce = toHex(token.nonce);
    if (state.spentNonces.some((spent) => spent.nonce === nonce)) throw new DapError(429, 'tooManyRequests', 'this ticket has already been spent');
    state.spentNonces.push({ nonce, taskId, time: reportTime });
    await this.options.store.save(state);
  }

  /** `PUT /tasks/{id}/reports` (Leader). */
  async acceptReport(taskId: string, body: Uint8Array, authorization: string | undefined): Promise<{ reportId: string; time: number }> {
    const state = await this.options.store.state();
    const task = this.taskOf(state, taskId);
    let report;
    try {
      report = parseDapReport(body);
    } catch (error) {
      throw new DapError(400, 'invalidMessage', `malformed report: ${(error as Error).message}`);
    }
    if (report.time % task.timePrecisionSeconds !== 0) throw new DapError(400, 'invalidMessage', 'the report time is not aligned to the task');
    if (report.leaderCiphertext.configId !== this.hpkeKeys.config.id) throw new DapError(400, 'outdatedConfig', 'the report was sealed for another Leader HPKE config');
    const reportId = toBase64Url(report.reportId);
    if (state.leaderReports.some((entry) => entry.taskId === taskId && entry.reportId === reportId)) throw new DapError(409, 'reportRejected', 'this report was already accepted');

    await this.redeemTicket(authorization, report.time, taskId);
    const fresh = await this.options.store.state();
    fresh.leaderReports.push({
      taskId,
      reportId,
      time: report.time,
      publicShare: toBase64Url(report.publicShare),
      leaderCiphertext: storedOf(report.leaderCiphertext),
      helperCiphertext: storedOf(report.helperCiphertext),
      receivedAt: iso(this.now()),
    });
    await this.options.store.save(fresh);
    return { reportId, time: report.time };
  }

  // ---------------------------------------------------------------------------
  // Leader: the aggregation sub-protocol
  // ---------------------------------------------------------------------------

  private async helperRequest(path: string, payload: unknown): Promise<unknown> {
    const helperUrl = this.options.helperUrl?.replace(/\/+$/, '');
    if (!helperUrl) throw new DapError(503, 'helperUnavailable', 'the Leader has no Helper configured');
    const response = await this.fetchImpl(`${helperUrl}${path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.options.peerToken}` },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const problem = (await response.json().catch(() => ({}))) as { detail?: string; type?: string };
      throw new DapError(502, 'helperUnavailable', `the Helper refused ${path}: ${response.status} ${problem.detail ?? problem.type ?? ''}`.trim());
    }
    return response.json();
  }

  /**
   * Runs one closed batch through both aggregators: the Leader prepares its shares, the Helper
   * prepares theirs, the proof decides each report, and only then are the shares folded in.
   */
  async aggregateBatch(taskId: string, batchTime: number): Promise<BatchAggregateRecord | undefined> {
    if (this.role !== 'leader') throw new Error('only the Leader aggregates');
    const state = await this.options.store.state();
    const task = this.taskOf(state, taskId);
    const done = state.batches.find((entry) => entry.taskId === taskId && entry.batchTime === batchTime);
    if (done) return done;
    const reports = state.leaderReports.filter((entry) => entry.taskId === taskId && entry.time === batchTime);
    if (!reports.length) return undefined;
    const verifyKey = Buffer.from(fromBase64Url(task.verifyKey));

    // 1. The Leader opens its own share of every report and computes its preparation share.
    const prepared = new Map<string, { state: HistogramPreparationState; share: Uint8Array }>();
    const initSteps: PrepInitStep[] = [];
    for (const record of reports) {
      try {
        const aad = dapInputShareAad(fromBase64Url(taskId), fromBase64Url(record.reportId), record.time, fromBase64Url(record.publicShare));
        const plain = parsePlaintextInputShare(await dapOpen(this.hpkeKeys, ciphertextOf(record.leaderCiphertext), dapInputShareInfo(DAP_ROLE.leader), aad));
        const result = await this.vdaf.prepareInit(verifyKey, 0, null, Buffer.from(fromBase64Url(record.reportId)), decodePublicShare(this.vdaf, fromBase64Url(record.publicShare)), await decodeInputShare(this.vdaf, 0, plain.payload));
        prepared.set(record.reportId, { state: result.preparationState, share: this.vdaf.encodePreparationShare(result.preparationShare) });
        initSteps.push({ report_id: record.reportId, time: record.time, public_share: record.publicShare, helper_share: record.helperCiphertext });
      } catch (error) {
        this.logger.warn('report could not be opened by the Leader; it is dropped', { taskId, reportId: record.reportId, error: (error as Error).message });
      }
    }

    // 2. The Helper prepares its shares.
    const init = (await this.helperRequest(`/tasks/${taskId}/aggregations`, { batch_time: batchTime, steps: initSteps })) as AggregationResponse;
    const finishSteps: PrepFinishStep[] = [];
    const outputs = new Map<string, bigint[]>();
    for (const step of initSteps) {
      const mine = prepared.get(step.report_id)!;
      const theirs = init.results.find((entry) => entry.report_id === step.report_id);
      if (!theirs?.ok) continue;
      try {
        // 3. Together the shares decide the proof: an honest report yields a preparation message, a lying one throws.
        const message = await this.vdaf.unshardPreparationShares(null, [decodePreparationShare(this.vdaf, mine.share), decodePreparationShare(this.vdaf, fromBase64Url(theirs.prep_share!))]);
        outputs.set(step.report_id, (this.vdaf.prepareNext(mine.state, message) as { outputShare: bigint[] }).outputShare);
        finishSteps.push({ report_id: step.report_id, prep_message: toBase64Url(this.vdaf.encodePreparationMessage(message)) });
      } catch {
        // The proof failed: neither aggregator folds this report in.
      }
    }

    // 4. The Helper verifies the same message and folds in exactly the reports the Leader did.
    const finish = (await this.helperRequest(`/tasks/${taskId}/aggregations`, { batch_time: batchTime, steps: finishSteps })) as AggregationResponse;
    const kept = finishSteps.filter((step) => finish.results.find((entry) => entry.report_id === step.report_id)?.ok);
    for (const reportId of outputs.keys()) if (!kept.some((step) => step.report_id === reportId)) outputs.delete(reportId);

    const record: BatchAggregateRecord = {
      taskId,
      batchTime,
      aggregateShare: toBase64Url(this.vdaf.encodeAggregatorShare(this.vdaf.aggregate(null, [...outputs.values()]))),
      count: outputs.size,
      rejected: reports.length - outputs.size,
      aggregatedAt: iso(this.now()),
    };
    const after = await this.options.store.state();
    after.leaderReports = after.leaderReports.filter((entry) => !(entry.taskId === taskId && entry.time === batchTime));
    after.batches.push(record);
    await this.options.store.save(after);
    this.logger.info('batch aggregated', { taskId, batchTime, count: record.count, rejected: record.rejected });
    return record;
  }

  // ---------------------------------------------------------------------------
  // Helper: the other side of the sub-protocol
  // ---------------------------------------------------------------------------

  private async helperAggregateInto(state: AggregatorState, taskId: string, batchTime: number, outputShare: bigint[]): Promise<void> {
    const existing = state.batches.find((entry) => entry.taskId === taskId && entry.batchTime === batchTime);
    const total = existing ? this.vdaf.aggregate(null, [decodeAggregatorShare(this.vdaf, fromBase64Url(existing.aggregateShare)), outputShare]) : outputShare;
    const record: BatchAggregateRecord = existing ?? { taskId, batchTime, aggregateShare: '', count: 0, rejected: 0, aggregatedAt: iso(this.now()) };
    record.aggregateShare = toBase64Url(this.vdaf.encodeAggregatorShare(total));
    record.count += 1;
    if (!existing) state.batches.push(record);
  }

  /** `PUT /tasks/{id}/aggregations` (Helper). */
  async helperAggregate(taskId: string, payload: { batch_time: number; steps: Array<PrepInitStep | PrepFinishStep> }): Promise<AggregationResponse> {
    if (this.role !== 'helper') throw new DapError(400, 'invalidMessage', 'only the Helper runs this step');
    const state = await this.options.store.state();
    const task = this.taskOf(state, taskId);
    const verifyKey = Buffer.from(fromBase64Url(task.verifyKey));
    const results: AggregationResponse['results'] = [];
    for (const step of payload.steps) {
      try {
        if ('helper_share' in step) {
          const aad = dapInputShareAad(fromBase64Url(taskId), fromBase64Url(step.report_id), step.time, fromBase64Url(step.public_share));
          const plain = parsePlaintextInputShare(await dapOpen(this.hpkeKeys, ciphertextOf(step.helper_share), dapInputShareInfo(DAP_ROLE.helper), aad));
          const result = await this.vdaf.prepareInit(verifyKey, 1, null, Buffer.from(fromBase64Url(step.report_id)), decodePublicShare(this.vdaf, fromBase64Url(step.public_share)), await decodeInputShare(this.vdaf, 1, plain.payload));
          state.helperPrepared.push({
            taskId,
            reportId: step.report_id,
            outputShare: result.preparationState.outputShare.map(String),
            correctedJointRandSeed: toBase64Url(result.preparationState.correctedJointRandSeed),
          });
          results.push({ report_id: step.report_id, ok: true, prep_share: toBase64Url(this.vdaf.encodePreparationShare(result.preparationShare)) });
        } else {
          const index = state.helperPrepared.findIndex((entry) => entry.taskId === taskId && entry.reportId === step.report_id);
          if (index < 0) throw new Error('no preparation state for this report');
          const prepared = state.helperPrepared[index]!;
          const output = this.vdaf.prepareNext(
            { outputShare: prepared.outputShare.map(BigInt), correctedJointRandSeed: Buffer.from(fromBase64Url(prepared.correctedJointRandSeed)) },
            decodePreparationMessage(this.vdaf, fromBase64Url(step.prep_message)),
          ) as { outputShare: bigint[] };
          await this.helperAggregateInto(state, taskId, payload.batch_time, output.outputShare);
          state.helperPrepared.splice(index, 1);
          results.push({ report_id: step.report_id, ok: true });
        }
      } catch (error) {
        results.push({ report_id: step.report_id, ok: false, error: (error as Error).message });
      }
    }
    await this.options.store.save(state);
    return { batch_time: payload.batch_time, results };
  }

  /** `PUT /tasks/{id}/aggregate_shares` (Helper): its half of a finished batch, sealed to the collector. */
  async helperAggregateShare(taskId: string, payload: { batch_time: number; report_count: number; collector: CollectorKey }): Promise<AggregateShareResponse> {
    if (this.role !== 'helper') throw new DapError(400, 'invalidMessage', 'only the Helper answers this');
    const state = await this.options.store.state();
    const batch = state.batches.find((entry) => entry.taskId === taskId && entry.batchTime === payload.batch_time);
    if (!batch) throw new DapError(404, 'batchUnknown', 'the Helper has no such batch');
    if (payload.report_count > batch.count) throw new DapError(400, 'batchQueriedTooManyReports', `the batch holds ${batch.count} reports, not ${payload.report_count}`);
    if (payload.report_count < batch.count) throw new DapError(400, 'batchQueriedTooFewReports', `the batch holds ${batch.count} reports, not ${payload.report_count}`);
    const collector: DapHpkeConfig = { id: payload.collector.config_id, kem: payload.collector.kem, kdf: payload.collector.kdf, aead: payload.collector.aead, publicKey: fromBase64Url(payload.collector.public_key) };
    const info = aggregateShareInfo(taskId, payload.batch_time);
    const sealed = await dapSeal(collector, info, fromBase64Url(batch.aggregateShare), new Uint8Array());
    return { report_count: batch.count, encrypted_aggregate_share: storedOf(sealed) };
  }

  // ---------------------------------------------------------------------------
  // Leader: collection through the privacy gateway
  // ---------------------------------------------------------------------------

  /** Combines both halves of a closed batch and releases it — once per batch, charged to the ε ledger. */
  async collect(taskId: string, batchTime: number): Promise<CollectionRecord> {
    if (this.role !== 'leader') throw new Error('only the Leader collects');
    const gateway = this.options.gateway!;
    const state = await this.options.store.state();
    const task = this.taskOf(state, taskId);
    const existing = state.collections.find((entry) => entry.taskId === taskId && entry.batchTime === batchTime);
    if (existing) return existing;
    const batch = state.batches.find((entry) => entry.taskId === taskId && entry.batchTime === batchTime);
    if (!batch) throw new DapError(404, 'batchUnknown', 'the batch has not been aggregated');

    // The Helper seals its half to a collector key made for this collection alone.
    const collector = await generateDapHpkeKeyPair(0);
    const answer = (await this.helperRequest(`/tasks/${taskId}/aggregate_shares`, {
      batch_time: batchTime,
      report_count: batch.count,
      collector: { config_id: collector.config.id, kem: collector.config.kem, kdf: collector.config.kdf, aead: collector.config.aead, public_key: toBase64Url(collector.config.publicKey) },
    })) as AggregateShareResponse;
    if (answer.report_count !== batch.count) throw new DapError(502, 'helperUnavailable', 'the Helper counted a different number of reports');
    const helperShare = decodeAggregatorShare(this.vdaf, await dapOpen(collector, ciphertextOf(answer.encrypted_aggregate_share), aggregateShareInfo(taskId, batchTime), new Uint8Array()));
    const leaderShare = decodeAggregatorShare(this.vdaf, fromBase64Url(batch.aggregateShare));
    const counts = (this.vdaf.unshard(null, [leaderShare, helperShare], batch.count) as number[]).map((count) => Math.round(count));

    const { release, estimate } = await gateway.release({ demandId: task.demandId, cluster: task.orgId, batchTime, counts });
    const record: CollectionRecord = { taskId, batchTime, release, estimate, collectedAt: iso(this.now()) };
    const after = await this.options.store.state();
    if (after.collections.some((entry) => entry.taskId === taskId && entry.batchTime === batchTime)) return after.collections.find((entry) => entry.taskId === taskId && entry.batchTime === batchTime)!;
    after.collections.push(record);
    await this.options.store.save(after);
    this.logger.info('batch collected', { taskId, batchTime, count: batch.count, mechanism: release.mechanism, status: estimate.estimated_cohort.status });
    return record;
  }

  async latestCollection(taskId: string): Promise<CollectionRecord | undefined> {
    const state = await this.options.store.state();
    return state.collections.filter((entry) => entry.taskId === taskId).sort((a, b) => b.batchTime - a.batchTime)[0];
  }

  async listTasks(): Promise<Array<TaskRecord & { pendingReports: number; releasedBatches: number }>> {
    const state = await this.options.store.state();
    return state.tasks.map((task) => ({ ...task, pendingReports: state.leaderReports.filter((entry) => entry.taskId === task.taskId).length, releasedBatches: state.collections.filter((entry) => entry.taskId === task.taskId).length }));
  }

  /**
   * The Leader's clockwork: every batch whose window has closed is aggregated and released, so a
   * dashboard can read a fresh estimate shortly after each 15-minute window ends.
   */
  async processDueBatches(): Promise<{ aggregated: number; collected: number }> {
    if (this.role !== 'leader') return { aggregated: 0, collected: 0 };
    const state = await this.options.store.state();
    const nowSeconds = this.now().getTime() / 1000;
    let aggregated = 0;
    let collected = 0;
    for (const task of state.tasks) {
      const times = [...new Set(state.leaderReports.filter((entry) => entry.taskId === task.taskId).map((entry) => entry.time))].sort((a, b) => a - b);
      for (const time of times) {
        if (time + task.timePrecisionSeconds > nowSeconds) continue;
        if (await this.aggregateBatch(task.taskId, time)) aggregated += 1;
      }
      // The batches aggregated just above are only in the store now.
      const after = await this.options.store.state();
      for (const batch of after.batches.filter((entry) => entry.taskId === task.taskId)) {
        if (after.collections.some((entry) => entry.taskId === task.taskId && entry.batchTime === batch.batchTime)) continue;
        try {
          await this.collect(task.taskId, batch.batchTime);
          collected += 1;
        } catch (error) {
          this.logger.warn('collection refused', { taskId: task.taskId, batchTime: batch.batchTime, error: (error as Error).message });
        }
      }
    }
    return { aggregated, collected };
  }
}

/** HPKE `info` for an aggregate share: `"dap-09 aggregate share" || task_id || batch_time`. */
function aggregateShareInfo(taskId: string, batchTime: number): Uint8Array {
  return concat(utf8('dap-09 aggregate share'), fromBase64Url(taskId), u64(batchTime));
}
