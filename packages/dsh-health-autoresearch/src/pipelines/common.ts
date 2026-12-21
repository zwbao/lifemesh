/**
 * Shared plumbing for the five pipelines (docs/02 §3.3): the data view every
 * sandboxed script reads, series helpers, and finding assembly that keeps every
 * number traceable to a program output.
 */
import { calendarSeries,timelineReader } from '@lifemesh/dsh-health-core/util';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HealthOmicsService, HealthVaultService, IndexedVariantRecord, SidecarService, WearableMetricType } from '@lifemesh/dsh-health-core/contracts';
import { analyteByLoinc, wearableByMetricType } from '@lifemesh/dsh-health-core/util';
import type { CandidateFinding, EvidenceLevel, EvidenceLookup, Hypothesis, ResearchModel, RunContext, TracedNumber } from '../types.ts';
import type { SandboxRunResult } from '../sandbox.ts';

export interface PipelineServices {
  vault: HealthVaultService;
  omics: HealthOmicsService;
  sidecar?: Pick<SidecarService, 'call' | 'interpreterPath'>;
  model?: ResearchModel;
  evidence?: EvidenceLookup;
  fetchImpl?: typeof fetch;
}

export interface Grounding {
  ok: boolean;
  /** Points available per named data source, shown in the report's data-grounding section. */
  sampleSizes: Record<string, number>;
  /** Optional display text per source key (`HDL Cholesterol，mmol/L`), so the report reads in the user's own terms. */
  labels?: Record<string, string>;
  notes: string[];
  /** Per-run inputs, never serialized into the log or report. */
  series?: Series[];
}

export interface Pipeline {
  preset: RunContext['preset'];
  ground(services: PipelineServices, run: RunContext): Promise<Grounding>;
  hypotheses(services: PipelineServices, run: RunContext, grounding: Grounding): Promise<Hypothesis[]>;
  /** Write `input/data.json` (and optional `input/sidecar.json`); return the data view for the finding record. */
  prepare(services: PipelineServices, run: RunContext, hypothesis: Hypothesis, inputDir: string, grounding: Grounding): Promise<Record<string, unknown>>;
  /** The script the sandbox runs; `origin` tells whether the coder agent wrote it. */
  script(services: PipelineServices, run: RunContext, hypothesis: Hypothesis, data: Record<string, unknown>): Promise<{ script: string; origin: 'template' | 'model'; note?: string }>;
  extract(services: PipelineServices, run: RunContext, hypothesis: Hypothesis, result: SandboxRunResult, data: Record<string, unknown>, script: string): Promise<CandidateFinding>;
}

export interface SeriesPoint {
  t: string;
  v: number;
}

export interface Series {
  /** Stable key used in selectors and hypothesis ids: `LOINC 2085-9 HDL 胆固醇`, `wearable active_kcal`. */
  name: string;
  /** What the report shows next to the key: the lab's own display text or the built-in Chinese term. */
  display?: string;
  domain: 'clinical' | 'wearable' | 'omics';
  unit?: string;
  points: SeriesPoint[];
}

export const LOINC_LABELS: Record<string, string> = {
  '2089-1': 'LDL 胆固醇', '2085-9': 'HDL 胆固醇', '2571-8': '甘油三酯', '1884-6': 'ApoB', '4548-4': '糖化血红蛋白 HbA1c', '30522-7': 'hsCRP',
  '2345-7': '葡萄糖', '2093-3': '总胆固醇', '2160-0': '肌酐', '29463-7': '体重', '8302-2': '身高', '8480-6': '收缩压', '8462-4': '舒张压', '8310-5': '体温',
};

export function toIso(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

// Read the same unit-normalized buckets as the vault, never a component
// selected by array position. Do not silently choose among incompatible units.
export async function clinicalSeries(services: PipelineServices, profileId: string, loinc: string, limit = 20_000): Promise<Series> {
  const groups = (await services.vault.queryLabsTrend({profileId,loincCodes:[loinc]}))
    .filter(g => !g.unitUnverified && g.points.some(p => p.loincCode === loinc));
  const group = groups.length === 1 ? groups[0] : undefined;
  const points: SeriesPoint[] = [];
  for (const point of group?.points ?? []) {
    if (point.loincCode !== loinc || !Number.isFinite(point.valueNumeric) ||
      /^[\s]*[<≥≤>]/u.test(point.rawValueText ?? '')) continue;
    const t = toIso(point.observedAt);
    if (t && Date.parse(t) <= Date.now()) points.push({ t, v: point.valueNumeric! });
  }
  points.sort((a, b) => a.t.localeCompare(b.t));
  if (points.length > limit) throw new Error('研究时间序列超出读取上限，请缩小范围。');
  const source = group?.points.find(p => p.loincCode === loinc);
  // The index has a canonical name. Obtain the laboratory's own spelling from
  // a matching coding on the source document, without reading values from it.
  const stored = source && await services.vault.getFhirResource(source.resourceUid);
  type Concept = { coding?: Array<{system?:string;code?:string;display?:string}> };
  const raw = stored?.profileId === profileId ? stored.fhirJson as { code?: Concept; component?: {code?:Concept}[] } : undefined;
  const concepts = [raw?.code, ...Array.isArray(raw?.component) ? raw.component.map(c => c?.code) : []];
  const coding = concepts.flatMap(c => Array.isArray(c?.coding) ? c.coding : [])
    .find(c => c?.system === 'http://loinc.org' && c.code === loinc && typeof c.display === 'string')?.display ?? source?.analyteName;
  const label = LOINC_LABELS[loinc] ?? analyteByLoinc(loinc)?.zh;
  const name = `LOINC ${loinc}${label ? ` ${label}` : ''}`;
  // The lab's own wording differs from the built-in term (e.g. "HDL Cholesterol" vs "HDL 胆固醇"): keep both.
  return { name, display: coding && coding !== label ? coding : undefined, domain: 'clinical', points, unit: group?.unitUcum };
}

export async function wearableSeries(services: PipelineServices, profileId: string, metric: string): Promise<Series> {
  const rows = await timelineReader(services.vault, profileId)(metric as WearableMetricType);
  const sources = new Set(rows.map(r => r.sourceDevice));
  const units = new Set(rows.map(r => r.unit));
  if (sources.size > 1 || units.size > 1) throw new Error('穿戴来源或单位不一致，不能混合分析。');
  const points = calendarSeries(rows,metric as WearableMetricType).filter(d=>!d.ambiguous && Number.isFinite(d.amount))
    .map(d => ({t:d.date,v:d.amount}));
  points.sort((a, b) => a.t.localeCompare(b.t));
  return { name: `wearable ${metric}`, display: wearableByMetricType(metric)?.zh, domain: 'wearable', points, unit: rows[0]?.unit };
}

/** Series are named `LOINC 2085-9 LDL 胆固醇` / `wearable hrv_rmssd`; confounders may name either the key or the full name. */
export function findSeries(series: Series[], key: string): Series | undefined {
  return series.find((s) => s.name === key || s.name.startsWith(`${key} `) || s.name === key.replace(/^wearable /, 'wearable '));
}

export function confounderKey(c: string): string {
  return /^\d{1,5}-\d$/.test(c) ? `LOINC ${c}` : c.startsWith('LOINC ') || c.startsWith('wearable ') ? c : `wearable ${c}`;
}

/** Load each requested endpoint / control only once. Recalculation time is not specimen collection time. */
export async function snapshot(services: PipelineServices, run: RunContext, withControls = true): Promise<Series[]> {
  const scope = run.spec.dataScope;
  const endpoints = [...scope.clinicalLoinc.map(c => `LOINC ${c}`), ...scope.wearableMetrics.map(c => `wearable ${c}`)];
  const keys = [...endpoints, ...(withControls ? (scope.confounders ?? []).map(confounderKey) : [])];
  if (new Set(keys).size !== keys.length) throw new Error('重复指标或协变量与终点重合。');
  const series: Series[] = [];
  for (const key of keys) {
    run.signal.throwIfAborted();
    const s = key.startsWith('LOINC ') ? await clinicalSeries(services, run.profileId, key.slice(6))
      : await wearableSeries(services, run.profileId, key.slice(9));
    series.push(s);
  }
  return series;
}

export function variantsToRows(variants: IndexedVariantRecord[]): Array<Record<string, unknown>> {
  return variants.map((v) => ({
    chrom: v.chrom, pos: v.pos, ref: v.refAllele, alt: v.altAllele, genotype: v.genotype, rsid: v.rsid, geneSymbol: v.geneSymbol,
    readDepth: v.readDepth, consequence: v.consequence, hgvsC: v.hgvsC, hgvsP: v.hgvsP,
    clinvarClnsig: v.clinvarClnsig, clinvarReviewStars: v.clinvarReviewStars, gnomadAfGlobal: v.gnomadAfGlobal, gnomadAfPopmax: v.gnomadAfPopmax, caddPhred: v.caddPhred, referenceGenome: v.referenceGenome,
  }));
}

export async function writeInput(inputDir: string, data: Record<string, unknown>, sidecar?: object): Promise<void> {
  await mkdir(inputDir, { mode: 0o700 });
  await writeFile(path.join(inputDir, 'data.json'), JSON.stringify(data), { mode: 0o400, flag: 'wx' });
  if (sidecar) await writeFile(path.join(inputDir, 'sidecar.json'), JSON.stringify(sidecar), { mode: 0o400, flag: 'wx' });
}

export function traced(label: string, value: unknown, path: string, unit?: string): TracedNumber | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? { label, value, path, ...(unit ? { unit } : {}) } : undefined;
}

/** Standard result-reading shell shared by the sandboxed scripts: writes out/result.json from a `result` dict. */
export const SCRIPT_PRELUDE = `import json, os, sys
import numpy as np
DATA = json.load(open(os.path.join('input', 'data.json'), encoding='utf-8'))
SIDE = json.load(open(os.path.join('input', 'sidecar.json'), encoding='utf-8')) if os.path.exists(os.path.join('input', 'sidecar.json')) else None
def emit(result):
    json.dump(result, open(os.path.join('out', 'result.json'), 'w', encoding='utf-8'), ensure_ascii=False, allow_nan=False)
def bh_fdr(p):
    p = np.asarray(p, dtype=float); m = len(p)
    if m == 0: return []
    order = np.argsort(p); ranked = p[order] * m / (np.arange(m) + 1)
    adj = np.minimum.accumulate(ranked[::-1])[::-1]; out = np.empty(m); out[order] = np.clip(adj, 0, 1)
    return [float(x) for x in out]
`;

export interface FindingDraft {
  title: string;
  summary: string;
  numbers: TracedNumber[];
  statistics?: CandidateFinding['statistics'];
  evidenceLevel: EvidenceLevel;
  negative: boolean;
  descriptive?: boolean;
  citations?: CandidateFinding['citations'];
  limitations?: string[];
  sidecarRuns?: string[];
  confoundersControlled?: string[];
  autocorrelationChecked?: boolean;
  outliersChecked?: boolean;
  referenceGenome?: string;
}

export function buildFinding(hypothesis: Hypothesis, script: string, result: SandboxRunResult, data: Record<string, unknown>, draft: FindingDraft, attempt = 1): CandidateFinding {
  return {
    id: `${hypothesis.id}-f${Date.now().toString(36)}`,
    hypothesisId: hypothesis.id,
    title: draft.title,
    kind: hypothesis.kind,
    script: result.error?.startsWith('script blocked') ? `# blocked by the audit: ${result.error}\n# audit: ${JSON.stringify(result.audit.violations)}\n${script}` : script,
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    attempts: attempt,
    outputs: { ...result.outputs, dataSummary: summariseData(data) },
    numbers: draft.numbers,
    ...(draft.statistics ? { statistics: draft.statistics } : {}),
    ...(draft.confoundersControlled ? { confoundersControlled: draft.confoundersControlled } : {}),
    ...(draft.autocorrelationChecked !== undefined ? { autocorrelationChecked: draft.autocorrelationChecked } : {}),
    ...(draft.outliersChecked !== undefined ? { outliersChecked: draft.outliersChecked } : {}),
    ...(draft.referenceGenome ? { referenceGenome: draft.referenceGenome } : {}),
    citations: draft.citations ?? [],
    evidenceLevel: draft.evidenceLevel,
    negative: draft.negative,
    ...(draft.descriptive ? { descriptive: true } : {}),
    summary: draft.summary,
    limitations: draft.limitations ?? [],
    sidecarRuns: draft.sidecarRuns ?? [],
  };
}

function summariseData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) out[key] = { rows: value.length };
    else if (value && typeof value === 'object' && 'points' in (value as object)) out[key] = { points: (value as { points: unknown[] }).points.length };
    else if (typeof value !== 'object') out[key] = value;
  }
  return out;
}

/** Run a sidecar method and record its name; failures become limitations, never silent omissions. */
export async function sidecarRun<T>(services: PipelineServices, method: string, params: Record<string, unknown>): Promise<{ result?: T; error?: string }> {
  if (!services.sidecar) return { error: 'sidecar unavailable' };
  try {
    return { result: (await services.sidecar.call(method as never, params as never, { timeoutMs: 180_000 })) as T };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Numbers helpers for prose: formats that the G1 check will accept. */
export const fmt = (value: number | undefined, digits = 2): string => (value === undefined ? 'n/a' : Number(value.toFixed(digits)).toString());
export const fmtP = (value: number | undefined): string => (value === undefined ? 'n/a' : value < 0.001 ? value.toExponential(2) : value.toFixed(3));
