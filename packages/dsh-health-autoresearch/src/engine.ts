/** Local research loop. Ground each selected preset once, execute only approved
 * templates in isolation, audit the results, then report accepted findings.
 * The service owns encrypted archiving and session validity.
 */
import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ResearchSpec } from './spec.ts';
import { DISCLAIMER } from '@lifemesh/dsh-health-copilot/guard/nonsamd';
import type { CandidateFinding, GateResult, Hypothesis, ResearchLogEvent, ResearchPhase } from './types.ts';
import { gatesPassed, reviewFinding, GATE_NAMES } from './critic.ts';
import type { ScriptSandbox } from './sandbox.ts';
import type { Grounding, Pipeline, PipelineServices } from './pipelines/common.ts';
import { fmt } from './pipelines/common.ts';

export type RunStatus = 'running' | 'completed' | 'aborted' | 'failed';

export interface RejectedFinding {
  finding: CandidateFinding;
  gates: GateResult[];
  reviewer?: string;
}

export interface RunState {
  runId: string;
  profileId: string;
  spec: ResearchSpec;
  status: RunStatus;
  phase: ResearchPhase;
  iteration: number;
  hypotheses: Hypothesis[];
  findings: CandidateFinding[];
  accepted: CandidateFinding[];
  rejected: RejectedFinding[];
  evidenceKeys: Map<string, { key: string; title: string; year?: number }>;
  grounding: Array<{ preset: string; grounding: Grounding }>;
  llmTokens: number;
  unmeteredCalls?: number;
  startedAt: string;
  endedAt?: string;
  log: ResearchLogEvent[];
  failure?: string;
  /** Why the loop stopped: budget reached, hypothesis tree converged, or aborted. */
  stopReason?: string;
  reviewerNotes: Map<string, string>;
  scripts: Map<string, { script: string; origin: 'template' | 'model'; attempts: number }>;
}

export interface EngineDeps {
  services: PipelineServices;
  sandbox: ScriptSandbox;
  runDir: string;
  maxSelfDebug?: number;
  now?: () => Date;
  onPhase?: (phase: ResearchPhase, iteration: number) => Promise<void> | void;
}

export interface RunOutcome {
  reportMarkdown: string;
  notebook: string;
  status: RunStatus;
  accepted: CandidateFinding[];
  rejected: RejectedFinding[];
  iterations: number;
}

const DISCLAIMER_LINE = `本插件为个人健康数据管理与循证信息工具，不构成临床诊断或处方决定。`;

export function newState(runId: string, profileId: string, spec: ResearchSpec): RunState {
  return { runId, profileId, spec, status: 'running', phase: 'parse_spec', iteration: 0, hypotheses: [], findings: [], accepted: [], rejected: [], evidenceKeys: new Map(), grounding: [], llmTokens: 0, startedAt: new Date().toISOString(), log: [], reviewerNotes: new Map(), scripts: new Map() };
}

export async function executeRun(deps: EngineDeps, state: RunState, signal: AbortSignal, pipelines: Pipeline[]): Promise<RunOutcome> {
  // A token ceiling, a prompt and the presence of a client are never grants.
  deps = { ...deps, services: {
    vault: deps.services.vault, omics: deps.services.omics, sidecar: deps.services.sidecar,
    evidence: state.spec.rigor.requireLiteratureGrounding && deps.services.evidence?.localOnly ? deps.services.evidence : undefined,
  } };
  const now = deps.now ?? (() => new Date());
  const log = (level: ResearchLogEvent['level'], message: string, detail?: Record<string, unknown>): void => {
    state.log.push({ runId: state.runId, at: now().toISOString(), phase: state.phase, level, message, iteration: state.iteration, ...(detail ? { detail } : {}) });
  };
  const phase = async (next: ResearchPhase): Promise<void> => {
    state.phase = next;
    await deps.onPhase?.(next, state.iteration);
  };
  const budgetExhausted = (): string | undefined => {
    const { budget } = state.spec;
    if (state.iteration >= budget.maxIterations) return `达到最大迭代次数 ${budget.maxIterations}`;
    if (Date.now() - Date.parse(state.startedAt) >= budget.maxWallMinutes * 60_000) return `达到时间预算 ${budget.maxWallMinutes} 分钟`;
    if (budget.maxLlmTokens > 0 && state.llmTokens >= budget.maxLlmTokens) return `达到 Token 预算 ${budget.maxLlmTokens}`;
    return undefined;
  };
  const context = {
    runId: state.runId,
    profileId: state.profileId,
    spec: state.spec,
    rigor: state.spec.rigor,
    preset: state.spec.pipelinePreset,
    runDir: deps.runDir,
    evidenceKeys: state.evidenceKeys,
    signal,
    log,
  };

  if (signal.aborted) {
    state.status = 'aborted';
    return outcome(state, deps, pipelines);
  }
  // ---- parse_spec ----
  log('info', `解析 research.md：${state.spec.runTitle}（${state.spec.pipelinePreset}）`, { goals: state.spec.goals.length });
  if (!pipelines.length) {
    state.status = 'failed';
    state.failure = 'no pipeline matches the declared data scope';
    return outcome(state, deps, []);
  }

  // ---- data_grounding ----
  await phase('data_grounding');
  for (const pipeline of pipelines) {
    try {
      signal.throwIfAborted();
      const grounding = await pipeline.ground(deps.services, context);
      state.grounding.push({ preset: pipeline.preset, grounding });
      log(grounding.ok ? 'info' : 'warn', `${pipeline.preset}: ${grounding.ok ? '数据可用' : '数据不足'}`, { sampleSizes: grounding.sampleSizes });
      for (const note of grounding.notes) log('warn', `${pipeline.preset}: ${note}`);
    } catch (error) {
      state.grounding.push({ preset: pipeline.preset, grounding: { ok: false, sampleSizes: {}, notes: ['未能核对本次声明的观测资料及可比性。'] } });
    }
  }
  if (!state.grounding.some((g) => g.grounding.ok)) {
    state.status = 'failed';
    state.failure = `data grounding failed: ${state.grounding.flatMap((g) => g.grounding.notes).join('; ') || 'no data in the declared scope'}`;
    log('error', state.failure);
    return outcome(state, deps, pipelines);
  }

  // ---- ideate ----
  await phase('ideate');
  for (const [index, pipeline] of pipelines.entries()) {
    const grounding = state.grounding[index]!.grounding;
    if (!grounding.ok) continue;
    try {
      const proposed = await pipeline.hypotheses(deps.services, context, grounding);
      for (const h of proposed) state.hypotheses.push({ ...h, id: `p${index + 1}-${h.id}` });
    } catch (error) {
      log('warn', `${pipeline.preset}: 未能生成待检验假设。`);
    }
  }
  log('info', `假设树：${state.hypotheses.length} 个待检验假设`, { kinds: countBy(state.hypotheses, (h) => h.kind) });

  // ---- research iterations ----
  /** Hypothesis ids are `p<pipeline index>-…`. */
  const pipelineOf = (h: Hypothesis): Pipeline => pipelines[Math.max(0, (Number(/^p(\d+)-/.exec(h.id)?.[1]) || 1) - 1)] ?? pipelines[0]!;
  const criticContext = () => ({ evidenceKeys: new Set(state.evidenceKeys.keys()), minSamplePoints: state.spec.rigor.minSamplePointsForStats, fdrAlpha: state.spec.rigor.fdrAlpha, requireLiteratureGrounding: state.spec.rigor.requireLiteratureGrounding });
  const pending = (): Hypothesis[] => state.hypotheses.filter((h) => h.status === 'pending').sort((a, b) => b.priority - a.priority);
  while (!signal.aborted) {
    const exhausted = budgetExhausted();
    const next = pending()[0];
    if (exhausted || !next) {
      state.stopReason = exhausted ? `预算检查：${exhausted}` : '假设树已收敛（没有待检验的假设）';
      log('info', state.stopReason);
      break;
    }
    state.iteration += 1;
    next.status = 'running';
    const pipeline = pipelineOf(next);
    const grounding = state.grounding[pipelines.indexOf(pipeline)]?.grounding ?? { ok: true, sampleSizes: {}, notes: [] };
    const hypothesisDir = path.join(deps.runDir, 'iterations', String(state.iteration));
    try {
      // ideate → sandbox_exec
      await phase('sandbox_exec');
      if (next.origin !== 'template') throw new Error('unregistered hypothesis');
      await mkdir(path.dirname(hypothesisDir), { recursive: true, mode: 0o700 });
      await mkdir(hypothesisDir, { mode: 0o700 });
      signal.throwIfAborted();
      const data = await pipeline.prepare(deps.services, context, next, path.join(hypothesisDir, 'input'), grounding);
      const generated = await pipeline.script(deps.services, context, next, data);
      next.origin = generated.origin;
      if (generated.origin !== 'template') throw new Error('generated code refused');
      signal.throwIfAborted();
      const script = generated.script;
      const result = await deps.sandbox.run({ script, runDir: hypothesisDir, signal });
      state.scripts.set(next.id, { script, origin: 'template', attempts: 1 });
      if (!result.ok || !result.audit.ok || result.exitCode !== 0 || result.fileEnforcement === 'none' || result.isolation.backend === 'none') {
        next.status='pruned';
        const blocked=result.exitCode===71 || result.exitCode===null;
        state.failure=blocked?'本机隔离环境未能执行分析，未生成结果。请核对运行环境或改用本机配对。'
          : '本机分析未完成，没有可以解读的结果。请先核对运行环境和数据范围。';
        log('error',state.failure,{status:result.exitCode});
        if(blocked)break;
        continue;
      }
      // stat_audit + lit_grounding happen inside extract (numbers traced, citations fetched through the allow-listed tool).
      await phase('stat_audit');
      const finding = await pipeline.extract(deps.services, context, next, result, data, script);
      finding.attempts = 1;
      state.findings.push(finding);
      await phase('lit_grounding');
      log('info', `${next.id}: 文献核验 ${finding.citations.length} 条`, { citations: finding.citations.map((c) => c.key) });

      // The local checks run for every result. No independent model review is claimed.
      await phase('adversarial_critic');
      const gates = reviewFinding(finding, criticContext());
      if (state.spec.rigor.enableAdversarialCritic) {
        finding.evidenceLevel.nof1Confidence = 'Exploratory';
        finding.limitations.push('未获独立授权，模型审稿未运行。');
      }
      if (gatesPassed(gates)) {
        state.accepted.push(finding);
        next.status = 'accepted';
        log('info', `${next.id}: 锁定发现（Ratchet commit）`, { negative: finding.negative });
      } else {
        state.rejected.push({ finding, gates });
        next.status = 'rejected';
        log('warn', `${next.id}: 丢弃（${gates.filter((g) => !g.passed).map((g) => `${g.id}: ${g.notes.join(' ')}`).join(' | ') || 'reviewer reject'}）`);
      }
    } catch (error) {
      next.status = 'pruned';
      log('error', `${next.id}: 未完成，不能据此推断阴性。`);
    } finally {
      if (next.status === 'running') next.status = 'tested';
      // The plaintext data view lives only for the duration of the iteration.
      await rm(hypothesisDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  if (signal.aborted) state.status = 'aborted';
  else if (!state.findings.length) {
    state.status = 'failed';
    state.failure ??= '没有可用的分析结果，候选计算未完成。不能据此推断没有变化或没有关联。';
    state.stopReason = state.failure;
  } else state.status = 'completed';

  await phase('synthesize_report');
  return outcome(state, deps, pipelines);
}

function countBy<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return out;
}

export function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function gateTable(gates: GateResult[]): string {
  return ['| 门禁 | 维度 | 结果 | 说明 |', '| :-- | :-- | :-- | :-- |', ...gates.map((g) => `| ${g.id} | ${g.name} | ${g.passed ? '✅ 通过' : '❌ 未通过'} | ${g.notes.join('；') || '—'} |`)].join('\n');
}

function findingSection(finding: CandidateFinding, index: number): string {
  const level = finding.evidenceLevel;
  const labels = [
    finding.kind === 'acmg_sf' ? `ACMG ${level.acmg ?? '—'} · ClinVar ${level.clinvarStars ?? '—'} 星` : '',
    level.ocebmLevel ? `OCEBM Level ${level.ocebmLevel}` : '',
    level.nof1Confidence ? `N-of-1 置信 ${level.nof1Confidence}` : '',
    level.cpicLevel && level.cpicLevel !== 'none' ? `CPIC ${level.cpicLevel}` : '',
  ].filter(Boolean).join(' · ');
  const numbers = finding.numbers.length ? ['| 指标 | 值 | 来源 |', '| :-- | --: | :-- |', ...finding.numbers.map((n) => `| ${n.label} | ${fmt(n.value, 4)}${n.unit ? ` ${n.unit}` : ''} | \`${n.path}\` |`)].join('\n') : '';
  const stats = finding.statistics ? `检验数 m=${finding.statistics.tests}（${finding.statistics.method}），n=${finding.statistics.n}；${finding.statistics.adjusted.length ? `校正后 p：${finding.statistics.adjusted.map((p) => fmt(p, 4)).join(', ')}` : ''}` : '';
  return [
    `### ${index}. ${finding.title}${finding.negative ? '（阴性结果）' : ''}`,
    '',
    finding.summary,
    '',
    labels ? `> 证据等级：${labels}` : '',
    numbers,
    '',
    stats,
    finding.citations.length ? `文献：${finding.citations.map((c) => `${c.key} ${c.title}${c.year ? ` (${c.year})` : ''}`).join('；')}` : '',
    finding.limitations.length ? `局限：${finding.limitations.join('；')}` : '',
    `脚本标识 sha256 \`${sha(finding.script).slice(0, 16)}\`，执行 ${finding.durationMs} ms，退出码 ${finding.exitCode}`,
  ].filter((line) => line !== '').join('\n');
}

export function renderReport(state: RunState, pipelines: Pipeline[]): string {
  const positive = state.accepted.filter((f) => !f.negative && !f.descriptive);
  const descriptions = state.accepted.filter(f => f.descriptive);
  const negative = state.accepted.filter((f) => f.negative);
  const used = { iterations: state.iteration, wall: Math.round((Date.parse(state.endedAt ?? new Date().toISOString()) - Date.parse(state.startedAt)) / 60_000), llmTokens: state.llmTokens };
  const grounding = state.grounding.flatMap((g) => [`- **${g.preset}**：${Object.entries(g.grounding.sampleSizes).map(([k, v]) => `${k}${g.grounding.labels?.[k] ? `（${g.grounding.labels[k]}）` : ''}=${v}`).join('， ') || '无数据'}${g.grounding.notes.length ? `\n  - ${g.grounding.notes.join('\n  - ')}` : ''}`]).join('\n');
  const decisions = state.hypotheses.map((h) => `- ${h.id}（${h.kind}${h.origin === 'model' ? '，模型' : '，模板'}）：${h.statement} → **${h.status}**`).join('\n');
  return [
    `# ${state.spec.runTitle}`,
    '',
    `> 状态：${state.status} · 流水线：${pipelines.map((p) => p.preset).join(' + ')} · 预算使用：${used.iterations}/${state.spec.budget.maxIterations} 次迭代，${used.wall}/${state.spec.budget.maxWallMinutes} 分钟，${state.unmeteredCalls?'已记录 '+used.llmTokens+'，有 '+state.unmeteredCalls+' 次用量未知，预算 '+state.spec.budget.maxLlmTokens:used.llmTokens+'/'+state.spec.budget.maxLlmTokens} Token${state.stopReason ? ` · 终止原因：${state.stopReason}` : ''}`,
    '',
    '## 1. 摘要',
    '',
    !state.accepted.length ? '本次没有通过核对的计算结果，不能据此判断指标是否有关联。'
      : `本机描述或探索估计 ${descriptions.length} 项，正向发现 ${positive.length} 项，阴性结果 ${negative.length} 项。另有 ${state.rejected.length} 项未通过核对。`,
    '',
    ...positive.map((f, i) => `${i + 1}. ${f.title}：${f.summary.split('。')[0]}。`),
    '',
    '## 2. 数据落地（Data Grounding）',
    grounding || '- 无',
    '',
    '## 3. 研究目标',
    ...state.spec.goals.map((g, i) => `${i + 1}. ${g}`),
    '',
    '## 4. 通过门禁的发现',
    ...state.accepted.map((f, i) => findingSection(f, i + 1)),
    '',
    '## 5. 被门禁/审稿人丢弃的候选',
    state.rejected.length ? state.rejected.map((r, i) => [`### R${i + 1}. ${r.finding.title}`, '', gateTable(r.gates)].join('\n')).join('\n\n') : '- 无',
    '',
    '## 6. 假设树与裁决',
    decisions || '- 无',
    '',
    `## 7. 局限性与声明`,
    ...state.grounding.flatMap((g) => g.grounding.notes.map((n) => `- ${n}`)),
    '- 仅执行固定的本机计算。可追踪来源不代表结论经独立验证，未运行模型或外部检索。',
    `- ${DISCLAIMER_LINE}`,
    '',
    '## 附录 A：本机记录',
    '已核对的固定脚本以加密笔记本归档，未保留明文输入。',
    '',
    '## 附录 B：阴性结果（防幸存者偏差）',
    negative.length ? negative.map((f) => `- ${f.title}：${f.summary}`) : '- 本次运行没有阴性结果记录。',
    '',
  ].join('\n');
}

/** An nbformat-4 notebook: one code cell per finding with its real stdout, so the run can be replayed. */
export function renderNotebook(state: RunState, pipelines: Pipeline[]): string {
  const cells: unknown[] = [
    { cell_type: 'markdown', metadata: {}, source: [`# ${state.spec.runTitle}`, '', `LifeMesh Auto-Research run ${state.runId} · ${state.spec.pipelinePreset} · pipelines: ${pipelines.map((p) => p.preset).join(', ')}`, '', '每个代码单元读取 `input/data.json`（运行结束后已删除明文视图），写入 `out/result.json`。'] },
  ];
  for (const f of state.accepted) {
    cells.push({ cell_type: 'markdown', metadata: {}, source: [`## ${f.title}`, f.summary, `证据等级：${JSON.stringify(f.evidenceLevel)}`, `假设 ${f.hypothesisId} · 尝试 ${f.attempts} 次 · sha256 ${sha(f.script).slice(0, 16)}`] });
    const outputs: unknown[] = [{ name: 'stdout', output_type: 'stream', text: f.stdout.split('\n').slice(0, 200) }];
    if (typeof f.outputs['plotPngBase64'] === 'string') outputs.push({ output_type: 'display_data', data: { 'image/png': f.outputs['plotPngBase64'] }, metadata: {} });
    cells.push({ cell_type: 'code', execution_count: null, metadata: {}, outputs, source: f.script.split('\n') });
  }
  return JSON.stringify({ cells, metadata: { kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' }, language_info: { name: 'python' }, lifemesh: { runId: state.runId, preset: state.spec.pipelinePreset } }, nbformat: 4, nbformat_minor: 5 }, null, 1);
}

async function outcome(state: RunState, deps: EngineDeps, pipelines: Pipeline[]): Promise<RunOutcome> {
  state.endedAt = new Date().toISOString();
  const reportMarkdown = renderReport(state, pipelines);
  const notebook = renderNotebook(state, pipelines);
  return { reportMarkdown, notebook, status: state.status, accepted: state.accepted, rejected: state.rejected, iterations: state.iteration };
}

export { GATE_NAMES, DISCLAIMER };
