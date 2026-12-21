/**
 * `research.md` — the declarative research contract (docs/02 §3.1).
 *
 * Parse YAML 1.2 front matter with the workspace parser. Validation is local,
 * side-effect free, and shared by the UI preview and the execution path.
 */
import { isMap, parseDocument } from 'yaml';
import { validBand } from '@lifemesh/dsh-health-core/util';
import type { ResearchPipelinePreset } from '@lifemesh/dsh-health-core/contracts';

export const PRESETS: readonly ResearchPipelinePreset[] = ['custom_research_md', 'genomic_pgx_prs', 'multiomics_cross_modal', 'n_of_1_experiment', 'literature_radar_sweep', 'freeform_bioinformatics'];

export type Correction = 'benjamini_hochberg_fdr' | 'bonferroni' | 'none';

export interface ResearchBudget {
  maxWallMinutes: number;
  maxIterations: number;
  maxLlmTokens: number;
}

export interface ResearchDataScope {
  clinicalLoinc: string[];
  wearableMetrics: string[];
  omicsDatasets: string[];
  targetGenes: string[];
  pgsTraits?: string[];
  confounders?: string[];
  /** N-of-1: the intervention window(s) already recorded; omitted for the design-only run. */
  intervention?: { name: string; design?: 'AB' | 'ABA' | 'ABAB' | 'crossover'; windows: Array<{ start: string; end: string }>; mcid?: number };
  /** Freeform: the question the sandboxed analysis must answer. */
  analysisPrompt?: string;
}

export interface ResearchRigor {
  minSamplePointsForStats: number;
  multipleTestingCorrection: Correction;
  fdrAlpha: number;
  requireLiteratureGrounding: boolean;
  enableAdversarialCritic: boolean;
  /** Always forced to false: the PRD forbids sandbox egress; literature goes through the main-process allow-list only. */
  allowSandboxInternet: boolean;
}

export interface ResearchSpec {
  runTitle: string;
  /** `self`, `active` or a profile id. */
  profileRef: string;
  pipelinePreset: ResearchPipelinePreset;
  budget: ResearchBudget;
  dataScope: ResearchDataScope;
  rigor: ResearchRigor;
  goals: string[];
  body: string;
}

export type ParseResult = { ok: true; spec: ResearchSpec; warnings: string[] } | { ok: false; errors: string[] };

const LOINC = /^\d{1,5}-\d$/;
const GENE = /^[A-Za-z0-9][A-Za-z0-9-]{1,24}$/;

export function parseYamlSubset(text: string): Record<string, unknown> {
  const doc = parseDocument(text, { schema: 'core', uniqueKeys: true, prettyErrors: false });
  const issue = doc.errors[0] ?? doc.warnings[0];
  if (issue) throw new Error(issue.message);
  if (!isMap(doc.contents)) throw new Error('line 1: front matter must be a mapping');
  return doc.toJS({ maxAliasCount: 0 }) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// research.md
// ---------------------------------------------------------------------------

function stringList(value: unknown, field: string, errors: string[], pattern?: RegExp): string[] {
  if (value === undefined || value === null) return [];
  const items = Array.isArray(value) ? value : String(value).split(/[,\s]+/).filter(Boolean);
  const out: string[] = [];
  for (const item of items) {
    const text = String(item).trim();
    if (!text) continue;
    if (pattern && !pattern.test(text)) errors.push(`${field}: "${text}" is not a valid identifier`);
    else out.push(text);
  }
  return out;
}

function number(value: unknown, field: string, fallback: number, errors: string[], min: number, max: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim().replace(/^['"]|['"]$/g, ''));
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    errors.push(`${field}: expected a number between ${min} and ${max}, got "${String(value)}"`);
    return fallback;
  }
  return parsed;
}

function bool(value: unknown, field: string, fallback: boolean, errors: string[]): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (/^(true|false)$/i.test(String(value).trim())) return String(value).trim().toLowerCase() === 'true';
  errors.push(`${field}: expected true or false, got "${String(value)}"`);
  return fallback;
}

export function validWindows(value: unknown): value is Array<{start: string; end: string}> {
  return Array.isArray(value) && value.length <= 100 && value.every((w, i) =>
    w && typeof w.start === 'string' && typeof w.end === 'string' && validBand({ from: w.start, to: w.end }) &&
    (i === 0 || w.start > value[i - 1].end));
}

export function parseResearchMd(researchMdContent: string): ParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const frontMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(researchMdContent);
  if (!frontMatch) return { ok: false, errors: ['research.md must start with a YAML front matter block (--- … ---)'] };
  const body = researchMdContent.slice(frontMatch[0].length).trim();
  let root: Record<string, unknown>;
  try {
    root = parseYamlSubset(frontMatch[1]!);
  } catch (error) {
    return { ok: false, errors: [`front matter: ${(error as Error).message}`] };
  }
  const section = (key: string): Record<string, unknown> => {
    const value = root[key];
    if (value === undefined) return {};
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(`${key}: expected a mapping`);
      return {};
    }
    return value as Record<string, unknown>;
  };

  const keys = (record: Record<string, unknown>, allowed: string[], field: string) => {
    if (Object.keys(record).some(key => !allowed.includes(key))) errors.push(`${field}: unknown field`);
  };
  keys(root, ['run_title', 'profile_id', 'pipeline_preset', 'budget', 'data_scope', 'rigor_constraints'], 'front matter');
  const runTitle = String(root['run_title'] ?? '').trim();
  if (!runTitle) errors.push('run_title is required');
  else if (runTitle.length > 200) errors.push('run_title: keep it under 200 characters');
  const profileRef = String(root['profile_id'] ?? 'self').trim() || 'self';
  const presetRaw = String(root['pipeline_preset'] ?? '').trim() as ResearchPipelinePreset;
  if (!PRESETS.includes(presetRaw)) errors.push(`pipeline_preset: unknown "${presetRaw}" (expected one of ${PRESETS.join(', ')})`);

  const budget = section('budget');
  keys(budget, ['max_wall_minutes', 'max_iterations', 'max_llm_tokens'], 'budget');
  const parsedBudget: ResearchBudget = {
    maxWallMinutes: number(budget['max_wall_minutes'], 'budget.max_wall_minutes', 30, errors, 1, 24 * 60),
    maxIterations: Math.round(number(budget['max_iterations'], 'budget.max_iterations', 10, errors, 1, 200)),
    maxLlmTokens: Math.round(number(budget['max_llm_tokens'], 'budget.max_llm_tokens', 0, errors, 0, 20_000_000)),
  };

  const scope = section('data_scope');
  keys(scope, ['clinical_loinc', 'wearable_metrics', 'omics_datasets', 'target_genes', 'pgs_traits', 'confounders', 'intervention', 'analysis_prompt'], 'data_scope');
  const clinicalLoinc = stringList(scope['clinical_loinc'], 'data_scope.clinical_loinc', errors, LOINC);
  const wearableMetrics = stringList(scope['wearable_metrics'], 'data_scope.wearable_metrics', errors);
  const omicsDatasets = stringList(scope['omics_datasets'], 'data_scope.omics_datasets', errors);
  const targetGenes = stringList(scope['target_genes'], 'data_scope.target_genes', errors, GENE).map((g) => g.toUpperCase());
  const pgsTraits = stringList(scope['pgs_traits'], 'data_scope.pgs_traits', errors);
  const confounders = stringList(scope['confounders'], 'data_scope.confounders', errors);
  const interventionRaw = scope['intervention'];
  let intervention: ResearchDataScope['intervention'];
  if (interventionRaw !== undefined && (!interventionRaw || typeof interventionRaw !== 'object' || Array.isArray(interventionRaw))) errors.push('data_scope.intervention: expected a mapping');
  if (interventionRaw && typeof interventionRaw === 'object' && !Array.isArray(interventionRaw)) {
    const raw = interventionRaw as Record<string, unknown>;
    keys(raw, ['name', 'windows', 'design', 'mcid'], 'data_scope.intervention');
    if (raw['windows'] !== undefined && !Array.isArray(raw['windows'])) errors.push('data_scope.intervention.windows: expected an array');
    if (raw['mcid'] !== undefined && (typeof raw['mcid'] !== 'number' || !Number.isFinite(raw['mcid']) || raw['mcid'] <= 0))
      errors.push('data_scope.intervention.mcid: expected a finite positive value');
    const windows = (Array.isArray(raw['windows']) ? raw['windows'] : []).flatMap((w) => {
      if (!w || typeof w !== 'object') {
        errors.push('data_scope.intervention.windows: each window must have start and end dates');
        return [];
      }
      const record = w as Record<string, unknown>;
      keys(record, ['start', 'end'], 'data_scope.intervention.windows');
      if (typeof record['start'] !== 'string' || typeof record['end'] !== 'string') {
        errors.push('data_scope.intervention.windows: each window needs start and end (YYYY-MM-DD)');
        return [];
      }
      return [{ start: record['start'], end: record['end'] }];
    });
    if (!validWindows(windows)) errors.push('data_scope.intervention.windows: invalid or overlapping dates');
    const design = String(raw['design'] ?? 'ABAB') as 'AB' | 'ABA' | 'ABAB' | 'crossover';
    if (!['AB', 'ABA', 'ABAB', 'crossover'].includes(design)) errors.push('data_scope.intervention.design: expected AB, ABA, ABAB or crossover');
    intervention = { name: String(raw['name'] ?? 'intervention'), design, windows, ...(typeof raw['mcid'] === 'number' ? { mcid: raw['mcid'] as number } : {}) };
  }

  const rigorRaw = section('rigor_constraints');
  keys(rigorRaw, ['min_sample_points_for_stats', 'multiple_testing_correction', 'fdr_alpha', 'require_literature_grounding', 'enable_adversarial_critic', 'allow_sandbox_internet'], 'rigor_constraints');
  const correctionRaw = String(rigorRaw['multiple_testing_correction'] ?? 'benjamini_hochberg_fdr').toLowerCase();
  const correction: Correction = correctionRaw === 'bonferroni' ? 'bonferroni' : correctionRaw === 'none' ? 'none' : correctionRaw === 'benjamini_hochberg_fdr' || correctionRaw === 'bh_fdr' ? 'benjamini_hochberg_fdr' : 'benjamini_hochberg_fdr';
  if (!['benjamini_hochberg_fdr', 'bonferroni', 'none', 'bh_fdr'].includes(correctionRaw)) errors.push(`rigor_constraints.multiple_testing_correction: unknown "${correctionRaw}" (benjamini_hochberg_fdr | bonferroni | none)`);
  const rigor: ResearchRigor = {
    minSamplePointsForStats: Math.round(number(rigorRaw['min_sample_points_for_stats'], 'rigor_constraints.min_sample_points_for_stats', 20, errors, 3, 10_000)),
    multipleTestingCorrection: correction,
    fdrAlpha: number(rigorRaw['fdr_alpha'], 'rigor_constraints.fdr_alpha', 0.05, errors, 0.001, 0.5),
    requireLiteratureGrounding: bool(rigorRaw['require_literature_grounding'], 'rigor_constraints.require_literature_grounding', false, errors),
    enableAdversarialCritic: bool(rigorRaw['enable_adversarial_critic'], 'rigor_constraints.enable_adversarial_critic', false, errors),
    allowSandboxInternet: false,
  };
  if (bool(rigorRaw['allow_sandbox_internet'], 'rigor_constraints.allow_sandbox_internet', false, errors)) warnings.push('allow_sandbox_internet: true is ignored — the code sandbox never has network access (docs/02 §3.5); literature goes through the allow-listed main-process tool.');

  // Goals: the numbered / bulleted items of the body; without a list, each paragraph is a goal.
  // Blank numbered placeholders are not goals, and must not consume the next line.
  const meaningful = body.replace(/^[ \t]*(?:\d+[.、)]|[-*])[ \t]*\r?$/gm, '');
  const listItems = [...meaningful.matchAll(/^[ \t]*(?:\d+[.、)]|[-*])[ \t]+(.+)$/gm)]
    .map(m => m[1]!.trim()).filter(Boolean);
  const paragraphs = meaningful
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#+\s*.*$/gm, '').replace(/\s+/g, ' ').trim())
    .filter((p) => p && !/^研究目标|^goals?$/i.test(p));
  const goals = listItems.length ? listItems : paragraphs;
  if (!goals.length) errors.push('research.md needs at least one goal below the front matter (numbered list under "## 研究目标")');

  // Preset-specific scope requirements.
  const needs = (condition: boolean, message: string): void => {
    if (condition) errors.push(message);
  };
  if (presetRaw === 'genomic_pgx_prs') {
    needs(!targetGenes.length, 'data_scope.target_genes is required for genomic_pgx_prs');
  } else if (presetRaw === 'multiomics_cross_modal') {
    needs(!clinicalLoinc.length && !wearableMetrics.length, 'data_scope.clinical_loinc and/or wearable_metrics are required for multiomics_cross_modal');
  } else if (presetRaw === 'n_of_1_experiment') {
    needs(clinicalLoinc.length + wearableMetrics.length !== 1, 'n_of_1_experiment needs a primary endpoint: one clinical_loinc code or wearable metric');
  } else if (presetRaw === 'literature_radar_sweep') {
    needs(!targetGenes.length, 'data_scope.target_genes is required for literature_radar_sweep (gene symbols or condition keywords)');
  } else if (presetRaw === 'freeform_bioinformatics') {
    needs(!String(scope['analysis_prompt'] ?? '').trim(), 'data_scope.analysis_prompt is required for freeform_bioinformatics');
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    warnings,
    spec: {
      runTitle,
      profileRef,
      pipelinePreset: presetRaw,
      budget: parsedBudget,
      dataScope: {
        clinicalLoinc,
        wearableMetrics,
        omicsDatasets,
        targetGenes,
        ...(pgsTraits.length ? { pgsTraits } : {}),
        ...(confounders.length ? { confounders } : {}),
        ...(intervention ? { intervention } : {}),
        ...(typeof scope['analysis_prompt'] === 'string' && scope['analysis_prompt'].trim() ? { analysisPrompt: scope['analysis_prompt'].trim() } : {}),
      },
      rigor,
      goals,
      body,
    },
  };
}

/** A ready-to-edit research.md for a preset (the UI and CLI offer these as templates). */
export function renderResearchMdTemplate(preset: ResearchPipelinePreset, mode: 'template' | 'draft' | 'preset' = 'template'): string {
  const scope: Record<ResearchPipelinePreset, string[]> = {
    custom_research_md: ['clinical_loinc: ["2085-9", "2345-7", "4548-4"]', 'wearable_metrics: ["resting_hr", "hrv_rmssd", "active_kcal", "sleep_stage_deep_min"]', 'omics_datasets: []', 'target_genes: ["APOE", "PCSK9", "LDLR"]'],
    genomic_pgx_prs: ['clinical_loinc: ["2085-9", "2089-1", "2571-8", "4548-4"]', 'wearable_metrics: []', 'omics_datasets: ["wgs_grch38_primary"]', 'target_genes: ["APOE", "PCSK9", "LDLR", "LPA", "SLCO1B1", "CYP2C19", "CYP2D6", "VKORC1", "DPYD"]', 'pgs_traits: ["DEMO-CAD", "DEMO-LDL-C", "DEMO-T2D"]'],
    multiomics_cross_modal: ['clinical_loinc: ["2089-1", "2085-9", "2571-8", "1884-6", "4548-4", "30522-7"]', 'wearable_metrics: ["resting_hr", "hrv_rmssd", "active_kcal", "sleep_stage_deep_min"]', 'omics_datasets: ["gut_microbiome_2026q2"]', 'target_genes: []', 'confounders: ["29463-7"]  # body weight, partialled out'],
    n_of_1_experiment: ['clinical_loinc: []', 'wearable_metrics: ["hrv_rmssd"]', 'omics_datasets: []', 'target_genes: []', 'intervention:', '  name: "evening magnesium 300 mg"', '  design: "ABAB"', '  mcid: 3.0', '  windows:', '    - start: "2026-03-01"', '      end: "2026-03-28"'],
    literature_radar_sweep: ['clinical_loinc: []', 'wearable_metrics: []', 'omics_datasets: []', 'target_genes: ["MYBPC3", "LDLR", "BRCA2"]'],
    freeform_bioinformatics: ['clinical_loinc: ["2345-7"]', 'wearable_metrics: ["steps"]', 'omics_datasets: []', 'target_genes: []', 'analysis_prompt: "Recompute the weekly mean of fasting glucose and flag weeks above 7 mmol/L."'],
  };
  // Keep illustrative dataset names in documentation only. A command-line
  // preset requests a bounded default task. Interactive drafts need a user goal.
  if (mode !== 'template' && preset === 'multiomics_cross_modal') scope[preset][2] = 'omics_datasets: []';
  // An interactive question must not silently inherit demo assays, an HRV
  // method or a covariate. Only the public terminology list can prefill it.
  if (mode === 'draft') {
    scope[preset]=['clinical_loinc: []','wearable_metrics: []','omics_datasets: []','target_genes: []','confounders: []'];
  }
  const goals = mode === 'template' ? ['1. ', '2. '] : mode === 'draft' ? [] :
    ['1. 按所选预设核对声明范围内的数据，列出发现、证据及不足。'];
  return ['---', `run_title: "LifeMesh ${preset} run"`, mode === 'draft' ? 'profile_id: "active"' : 'profile_id: "self"', `pipeline_preset: "${preset}"`, 'budget:', '  max_wall_minutes: 30', '  max_iterations: 15', '  max_llm_tokens: 0', 'data_scope:', ...scope[preset].map((l: string) => `  ${l}`), 'rigor_constraints:', '  min_sample_points_for_stats: 20', '  multiple_testing_correction: "benjamini_hochberg_fdr"', '  fdr_alpha: 0.05', '  require_literature_grounding: false', '  enable_adversarial_critic: false', '  allow_sandbox_internet: false   # 代码沙箱严格断网；文献检索仅能通过主进程白名单 Tool 完成', '---', '', '## 研究目标', ...goals].join('\n');
}
