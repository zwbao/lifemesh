/**
 * `HealthAutoResearchService` implementation: runs, N-of-1 experiments, the
 * literature radar, and encrypted archiving of every finished run.
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { WearableMetricType, BayesianNof1Result, HealthAutoResearchService, HealthOmicsService, HealthVaultService, Nof1DesignType, Nof1ExperimentRecord, ResearchLogEvent, ResearchRunRecord, ResearchRunStatus, SidecarService } from '@lifemesh/dsh-health-core/contracts';
import { wearableByMetricType } from '@lifemesh/dsh-health-core/util';
import { dataPaths, researchRunDir, type DataPaths } from '@lifemesh/dsh-health-core/host';
import { executeRun, newState, type EngineDeps, type RunOutcome, type RunState } from './engine.ts';
import { parseResearchMd, validWindows, type ResearchSpec } from './spec.ts';
import { ScriptSandbox, type SandboxOptions } from './sandbox.ts';
import type { EvidenceLookup, ResearchModel } from './types.ts';
import { ALL_PIPELINES, pipelinesFor } from './pipelines/index.ts';
import { clinicalSeries, wearableSeries, type PipelineServices } from './pipelines/common.ts';
import { DESIGN_SCRIPT, EFFECT_SCRIPT, experimentPoints, fitFor, powerFor } from './pipelines/nof1.ts';
import { freeformTemplate } from './pipelines/freeform.ts';
import { CROSS_MODAL_SCRIPT } from './pipelines/crossmodal.ts';

export class ResearchSpecError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`research.md is invalid:\n- ${errors.join('\n- ')}`);
    this.errors = errors;
    this.name = 'ResearchSpecError';
  }
}

export interface ResearchServiceDeps {
  vault: HealthVaultService;
  omics: HealthOmicsService;
  paths: DataPaths;
  sidecar?: Pick<SidecarService, 'call' | 'interpreterPath'>;
  model?: ResearchModel;
  evidence?: EvidenceLookup;
  fetchImpl?: typeof fetch;
  logger?: { debug(message: string): void; info(message: string): void; warn(message: string): void; error(message: string): void };
  sandboxOptions?: SandboxOptions;
  now?: () => Date;
}

interface ActiveRun {
  state: RunState;
  controller: AbortController;
  done: Promise<RunOutcome>;
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

export class AutoResearchService implements HealthAutoResearchService {
  private readonly runs = new Map<string, ActiveRun>();
  private readonly finished = new Map<string, RunOutcome>();
  private readonly logs = new Map<string, ResearchLogEvent[]>();
  private readonly listeners = new Set<(event: ResearchLogEvent) => void>();
  private readonly sandbox: ScriptSandbox;

  private readonly deps: ResearchServiceDeps;
  private readonly offLock: () => void;
  private session?: object;
  private readonly owners = new Map<string, string>();

  private invalidate(): void {
    for (const active of this.runs.values()) active.controller.abort();
    this.finished.clear();
    this.logs.clear();
    this.owners.clear();
    this.listeners.clear();
    this.session = undefined;
  }

  dispose(): void {
    this.offLock();
    this.invalidate();
  }

  private current(profileId?: string, expected?: object): object {
    const vault = this.deps.vault;
    if (vault.localSession !== this.session) this.invalidate();
    if (!vault.isUnlocked() || !vault.localSession || (expected && expected !== vault.localSession) ||
        (profileId && profileId !== vault.getActiveProfileId()))
      throw new ResearchSpecError(['金库已锁定或档案不一致，请重新核对。']);
    this.session = vault.localSession;
    return this.session;
  }

  private async scoped<T>(profileId: string, load: () => Promise<T>): Promise<T> {
    const session = this.current(profileId);
    const result = await load();
    this.current(profileId, session);
    return result;
  }

  constructor(deps: ResearchServiceDeps) {
    this.deps = deps;
    if (path.resolve(deps.vault.dataDir) !== path.resolve(deps.paths.root)) throw new Error('研究目录与金库不一致。');
    this.offLock = deps.vault.on('lock', () => this.invalidate());
    this.sandbox = new ScriptSandbox({ ...(deps.sandboxOptions ?? {}), trustedScripts: [freeformTemplate(), CROSS_MODAL_SCRIPT, DESIGN_SCRIPT, EFFECT_SCRIPT] }, deps.sidecar, { dataDir: deps.paths.root, researchRoot: deps.paths.researchRuns });
  }

  // ---- PRD contract ----

  parseResearchMd<T extends object = Record<string, unknown>>(researchMdContent: string): { ok: true; spec: T; warnings?: string[] } | { ok: false; errors: string[] } {
    const parsed = parseResearchMd(researchMdContent);
    return parsed.ok ? { ok: true, spec: parsed.spec as T, warnings: parsed.warnings } : parsed;
  }

  /** Template roles are not wildcards. Only resolve an unambiguous dataset in this profile. */
  private async bindScope(profile: string, spec: ResearchSpec) {
    const requested = spec.dataScope.omicsDatasets;
    const needsDataset = pipelinesFor(spec).some(p => p.preset === 'genomic_pgx_prs');
    if (!requested.length) return needsDataset ? ['请选择本档案中的一个数据集'] : [];
    const datasets = await this.deps.vault.listOmicsDatasets(profile);
    const ids = new Set(datasets.map(d => d.datasetId));
    const primary = datasets.filter(d => d.omicsModality === 'wgs' && d.referenceGenome === 'GRCh38');
    const bound = requested.map(id => id === 'wgs_grch38_primary' && primary.length === 1 ? primary[0]!.datasetId : id);
    spec.dataScope.omicsDatasets = [...new Set(bound)];
    return bound.filter(id => !ids.has(id));
  }

  /** Local, read-only preflight. Use the execution parser and series readers,
   * without a sandbox run, model, evidence request, subscription or audit entry. */
  async previewResearch(profileId: string, content: string) {
    const parsed = parseResearchMd(content);
    if (!parsed.ok) return parsed;
    const { spec, warnings } = parsed;
    const session = this.current(profileId);
    const resolved = await this.resolveProfile(profileId, spec.profileRef);
    const services = { vault: this.deps.vault, omics: this.deps.omics };
    const readings: { name: string; count: number }[] = [];
    const scope = spec.dataScope;
    const channels = [...new Set(scope.clinicalLoinc), ...new Set(scope.wearableMetrics)];
    for (const key of channels.slice(0, 20)) {
      const series = scope.clinicalLoinc.includes(key)
        ? await clinicalSeries(services, resolved, key)
        : await wearableSeries(services, resolved, key);
      readings.push({ name: series.display || series.name, count: series.points.length });
    }
    const unresolved = await this.bindScope(resolved, spec);
    this.current(resolved, session);
    if (spec.budget.maxLlmTokens > 0 || spec.rigor.enableAdversarialCritic) warnings.push('仅执行固定本机计算，未授权模型调用或审稿。');
    if (spec.rigor.requireLiteratureGrounding || spec.pipelinePreset === 'literature_radar_sweep') warnings.push('没有独立授权的远程检索，本次仅能使用已配置的离线资料。');
    return {
      ok: true as const, profileId: resolved, title: spec.runTitle, preset: spec.pipelinePreset,
      goals: spec.goals, budget: spec.budget, scope, readings, unresolved, literature:!!this.deps.evidence?.localOnly && spec.rigor.requireLiteratureGrounding,
      remaining: channels.length - readings.length, minPoints: spec.rigor.minSamplePointsForStats, warnings,
    };
  }

  async startResearchRun(profileId: string, researchMdContent: string): Promise<{ runId: string; warnings?: string[] }> {
    const parsed = parseResearchMd(researchMdContent);
    if (!parsed.ok) throw new ResearchSpecError(parsed.errors);
    const spec = parsed.spec;
    const session = this.current(profileId);
    const resolved = await this.resolveProfile(profileId, spec.profileRef);
    const missing = await this.bindScope(resolved, spec);
    if (missing.length) throw new ResearchSpecError(['未能确定研究数据集，请核对计划中的数据范围。', ...missing]);
    this.current(resolved, session);
    const record = await this.deps.vault.insertResearchRun({ profileId: resolved, title: spec.runTitle, researchMdContent, pipelinePreset: spec.pipelinePreset });
    const runId = record.runId;
    const runDir = researchRunDir(this.deps.paths, runId);
    const state = newState(runId, resolved, spec);
    const controller = new AbortController();
    this.current(resolved, session);
    this.owners.set(runId, resolved);
    this.logs.set(runId, state.log);
    const services: PipelineServices = { vault: this.deps.vault, omics: this.deps.omics,
      ...(this.deps.sidecar ? { sidecar: this.deps.sidecar } : {}),
      ...(this.deps.evidence?.localOnly ? { evidence: this.deps.evidence } : {}) };
    const pipelines = pipelinesFor(spec);
    try {
      await this.deps.vault.appendAuditEvent('RESEARCH_RUN_STARTED', 'autoresearch', { runId, preset: spec.pipelinePreset, budget: spec.budget, pipelines: pipelines.map(p => p.preset) }, resolved);
      this.current(resolved, session);
    } catch {
      this.logs.delete(runId);
      this.owners.delete(runId);
      if (session === this.deps.vault.localSession) await this.deps.vault.updateResearchRun(runId, { status: 'failed' });
      throw new Error('研究审计未完成，未运行分析。');
    }
    const engineDeps: EngineDeps = {
      services,
      sandbox: this.sandbox,
      runDir,
      now: this.deps.now,
      onPhase: async (phase, iteration) => {
        this.current(resolved, session);
        this.emit({ runId, at: new Date().toISOString(), phase, level: 'debug', message: `phase → ${phase}`, iteration });
        await this.deps.vault.updateResearchRun(runId, { iterationsCompleted: iteration }).catch(() => undefined);
      },
    };
    const done = executeRun(engineDeps, state, controller.signal, pipelines)
      .then(async (outcome) => {
        this.current(resolved, session);
        await this.archive(state, outcome, resolved, session);
        this.current(resolved, session);
        this.finished.set(runId, outcome);
        return outcome;
      })
      .catch(async () => {
        if (this.deps.vault.localSession !== session || !this.deps.vault.isUnlocked()) {
          return { reportMarkdown: '', notebook: '{}', status: 'aborted' as const, accepted: [], rejected: [], iterations: state.iteration };
        }
        state.status = 'failed';
        state.failure = '研究执行或加密归档未完成。';
        this.emit({ runId, at: new Date().toISOString(), phase: state.phase, level: 'error', message: state.failure, iteration: state.iteration });
        await this.deps.vault.updateResearchRun(runId, { status: 'failed' }).catch(() => undefined);
        const outcome: RunOutcome = { reportMarkdown: `# ${spec.runTitle}\n\n运行失败：${state.failure}`, notebook: '{}', status: 'failed', accepted: [], rejected: [], iterations: state.iteration };
        this.finished.set(runId, outcome);
        return outcome;
      })
      .finally(async () => {
        this.runs.delete(runId);
        await rm(runDir, { recursive: true, force: true, maxRetries: 3 });
      });
    this.runs.set(runId, { state, controller, done });
    this.emit({ runId, at: new Date().toISOString(), phase: 'parse_spec', level: 'info', message: `研究运行已创建：${spec.runTitle}`, detail: { preset: spec.pipelinePreset, pipelines: pipelines.map((p) => p.preset) } });
    return { runId, ...(parsed.warnings.length ? { warnings: parsed.warnings } : {}) };
  }

  async getResearchRunStatus(runId: string): Promise<ResearchRunStatus> {
    const session = this.current();
    const active = this.runs.get(runId);
    if (active) this.current(active.state.profileId, session);
    if (active) {
      const { state } = active;
      return { runId, profileId: state.profileId, status: state.status, currentPhase: state.phase, iterationsCompleted: state.iteration, acceptedFindings: state.accepted.length, rejectedFindings: state.rejected.length };
    }
    const record = await this.getRun(runId);
    if (!record) throw new Error(`research run ${runId} not found`);
    return { runId, profileId: record.profileId, status: record.status, currentPhase: record.status === 'completed' ? 'synthesize_report' : record.status === 'failed' ? 'parse_spec' : 'ideate', iterationsCompleted: record.iterationsCompleted, acceptedFindings: record.acceptedFindingsCount, rejectedFindings: record.rejectedFindingsCount, ...(record.reportMarkdown ? { reportMarkdown: record.reportMarkdown } : {}) };
  }

  async abortResearchRun(runId: string): Promise<void> {
    const session = this.current();
    const active = this.runs.get(runId);
    if (active) this.current(active.state.profileId, session);
    if (!active) throw new Error(`research run ${runId} is not running`);
    active.controller.abort();
    await active.done;
  }

  /** Waits for a run to finish (CLI / tests); resolves immediately for finished runs. */
  async wait(runId: string): Promise<RunOutcome> {
    const session = this.current();
    const active = this.runs.get(runId);
    if (active) this.current(active.state.profileId, session);
    if (active) {
      const outcome = await active.done;
      this.current(active.state.profileId, session);
      return outcome;
    }
    const finished = this.finished.get(runId);
    if (finished) { this.current(this.owners.get(runId), session); return finished; }
    const record = await this.getRun(runId);
    if (!record) throw new Error(`research run ${runId} not found`);
    return { reportMarkdown: record.reportMarkdown ?? '', notebook: '{}', status: record.status, accepted: [], rejected: [], iterations: record.iterationsCompleted };
  }

  async triggerLiteratureRadarSweep(profileId: string): Promise<{ alertsGenerated: number }> {
    this.current(profileId);
    throw new Error('未授权外部文献检索，未运行雷达或更新订阅。');
  }

  async createNof1Experiment(profileId: string, config: Record<string, unknown>): Promise<{ experimentId: string; power?: Record<string, unknown> }> {
    const session = this.current(profileId);
    const endpoints = config['primaryEndpoints'];
    if (!Array.isArray(endpoints) || endpoints.length !== 1) throw new Error('请明确指定一个主要终点。');
    const designType = (config['designType'] ?? config['design'] ?? 'ABAB') as Nof1DesignType;
    if (!['AB','ABA','ABAB','crossover','stepped_wedge'].includes(designType)) throw new Error('请选择有效的实验设计。');
    const intervention = { ...((config['intervention'] ?? {}) as Record<string, unknown>) };
    const windows = intervention['windows'] ?? [];
    if (!validWindows(windows)) throw new Error('请按时间先后填写互不重叠的有效干预日期。');
    const mcid = config['mcid'] ?? intervention['mcid'];
    if (mcid !== undefined) {
      if (typeof mcid !== 'number' || !Number.isFinite(mcid) || mcid <= 0 ||
          (intervention['mcid'] !== undefined && intervention['mcid'] !== mcid)) throw new Error('请使用一致的正数 MCID。');
      intervention['mcid'] = mcid;
    }
    if (config['confounders'] || intervention['confounders']) throw new Error('包含协变量的实验须在研究计划中声明。');
    const series = await this.endpoint(profileId, endpoints);
    const points = experimentPoints(series, windows);
    this.current(profileId, session);
    const power = designType === 'stepped_wedge' ? undefined : await powerFor(this.deps, points, designType, mcid as number | undefined);
    this.current(profileId, session);
    const record = await this.deps.vault.insertNof1Experiment({ profileId, title: String(config['title'] ?? 'N-of-1 experiment'), designType, intervention, primaryEndpoints: endpoints });
    this.current(profileId, session);
    await this.deps.vault.appendAuditEvent('NOF1_EXPERIMENT_CREATED', 'autoresearch', { experimentId: record.experimentId, designType, endpoints: 1, powerComputed: !!power }, profileId);
    this.current(profileId, session);
    return { experimentId: record.experimentId, ...(power ? { power } : {}) };
  }

  private async endpoint(profileId: string, endpoints: unknown[]) {
    const endpoint = endpoints[0] as Record<string, unknown> | undefined;
    const code = endpoint?.['loinc'], metric = endpoint?.['metric'];
    const services = { vault: this.deps.vault, omics: this.deps.omics };
    if (endpoints.length === 1) {
      if (metric === undefined && typeof code === 'string' && /^\d{1,7}-\d$/.test(code)) return clinicalSeries(services, profileId, code);
      if (code === undefined && typeof metric === 'string' && wearableByMetricType(metric as WearableMetricType)) return wearableSeries(services, profileId, metric);
    }
    throw new Error('请核对唯一的化验编码或穿戴指标。');
  }

  async evaluateNof1Experiment(experimentId: string): Promise<Record<string, unknown>> {
    const session = this.current();
    const record = await this.getExperiment(experimentId);
    if (!record) throw new Error('experiment not found');
    this.current(record.profileId, session);
    const windows = record.intervention['windows'] ?? [];
    if (!validWindows(windows) || !windows.length || record.intervention['confounders'] || record.designType === 'stepped_wedge')
      throw new Error('缺少有效干预时段或实验条件不受支持。');
    const series = await this.endpoint(record.profileId, record.primaryEndpoints);
    const points = experimentPoints(series, windows);
    this.current(record.profileId, session);
    const fit = await fitFor(this.deps, points, windows, record.intervention['mcid'] as number | undefined);
    this.current(record.profileId, session);
    const summary = { ...fit, endpoint: series.name, unit: series.unit ?? null, plannedDesign: record.designType,
      design: fit.design ?? 'unknown', exploratory: true, evaluatedAt: new Date().toISOString() };
    await this.deps.vault.appendAuditEvent('NOF1_EXPERIMENT_EVALUATED', 'autoresearch', { experimentId, converged: true }, record.profileId);
    this.current(record.profileId, session);
    await this.deps.vault.updateNof1Experiment(experimentId, { latestBayesianSummary: summary, status: 'active' });
    this.current(record.profileId, session);
    return summary;
  }

  // ---- extensions ----

  listRuns(profileId: string): Promise<ResearchRunRecord[]> {
    return this.scoped(profileId, () => this.deps.vault.listResearchRuns(profileId));
  }

  async getRun(runId: string): Promise<ResearchRunRecord | undefined> {
    const session = this.current();
    const record = await this.deps.vault.getResearchRun(runId);
    this.current(record?.profileId, session);
    return record;
  }

  listExperimentRecords(profileId: string): Promise<Nof1ExperimentRecord[]> {
    return this.scoped(profileId, () => this.deps.vault.listNof1Experiments(profileId));
  }

  async getExperiment(experimentId: string): Promise<Nof1ExperimentRecord | undefined> {
    const session = this.current();
    const record = await this.deps.vault.getNof1Experiment(experimentId);
    this.current(record?.profileId, session);
    return record;
  }

  getLog(runId: string): ResearchLogEvent[] {
    this.current(this.owners.get(runId));
    return [...(this.logs.get(runId) ?? [])];
  }

  onLog(listener: (event: ResearchLogEvent) => void): () => void {
    this.current();
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The archived notebook of a finished run, decrypted from the vault. */
  async getNotebook(runId: string): Promise<string> {
    const record = await this.getRun(runId);
    if (!record?.artifactBlobId) return '{}';
    const session = this.current(record.profileId);
    const blob = await this.deps.vault.getBlobManifest(record.artifactBlobId);
    if (blob?.profileId !== record.profileId || blob.category !== 'research_artifact') throw new Error('研究制品归属无法核对。');
    this.current(record.profileId, session);
    const bytes = await this.deps.omics.readBlobBytes(record.artifactBlobId);
    this.current(record.profileId, session);
    return new TextDecoder().decode(bytes);
  }

  // ---- internals ----

  private emit(event: ResearchLogEvent): void {
    (this.logs.get(event.runId) ?? this.logs.set(event.runId, []).get(event.runId)!).push(event);
    for (const listener of this.listeners) listener(event);
    this.deps.logger?.[event.level]?.(`research: ${event.phase}`);
  }

  private async resolveProfile(profileId: string, profileRef: string): Promise<string> {
    const id = profileId || this.deps.vault.getActiveProfileId();
    this.current(id);
    if ((profileRef && !['self', 'active', 'default'].includes(profileRef) && id !== profileRef) ||
        !(await this.deps.vault.getProfile(id)))
      throw new ResearchSpecError(['profile_id 与选中的档案不一致，请切换到目标档案或修正研究计划。']);
    return id;
  }

  private async archive(state: RunState, outcome: RunOutcome, profileId: string, session: object): Promise<void> {
    const vault = this.deps.vault;
    const parsedNotebook = JSON.parse(outcome.notebook) as { metadata?: Record<string, unknown> };
    const notebook = JSON.stringify({ ...parsedNotebook, metadata: { ...(parsedNotebook.metadata ?? {}), lifemesh: { ...((parsedNotebook.metadata?.['lifemesh'] as Record<string, unknown> | undefined) ?? {}), log: state.log } } });
    const { blobId } = await this.deps.omics.storeBlobBytes(profileId, new TextEncoder().encode(notebook), {
      originalFilename: `${state.runId}.ipynb`, mimeType: 'application/x-ipynb+json', category: 'research_artifact',
    });
    this.current(profileId, session);
    await vault.appendAuditEvent('RESEARCH_RUN_COMPLETED', 'autoresearch', { runId: state.runId, status: outcome.status, iterations: state.iteration, accepted: state.accepted.length, rejected: state.rejected.length, negativeResults: state.accepted.filter(f => f.negative).length, llmTokens: state.llmTokens }, profileId);
    this.current(profileId, session);
    await vault.updateResearchRun(state.runId, { status: outcome.status, reportMarkdown: outcome.reportMarkdown, iterationsCompleted: state.iteration, acceptedFindingsCount: state.accepted.length, rejectedFindingsCount: state.rejected.length, artifactBlobId: blobId });
  }
}

export { dataPaths };
export type { BayesianNof1Result, ResearchSpec, ResearchModel, EvidenceLookup };
export { ALL_PIPELINES };
