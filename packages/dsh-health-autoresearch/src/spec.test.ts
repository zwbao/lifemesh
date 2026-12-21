import { describe, expect, it } from 'vitest';
import { PRESETS, parseResearchMd, parseYamlSubset, renderResearchMdTemplate } from './spec.ts';
import { reviewFinding, collectNumbers, parseAdversarialVerdict } from './critic.ts';
import type { CandidateFinding } from './types.ts';

const PRD_EXAMPLE = `---
run_title: "个人血脂代谢多组学与有氧运动 N-of-1 因果深度研究"
profile_id: "self"
pipeline_preset: "multiomics_cross_modal"
budget:
  max_wall_minutes: 30
  max_iterations: 15
  max_llm_tokens: 250000
data_scope:
  clinical_loinc: ["2089-1", "2085-9", "2571-8", "1884-6", "4548-4", "30522-7"] # LDL, HDL, TG, ApoB, HbA1c, hsCRP
  wearable_metrics: ["resting_hr", "hrv_rmssd", "active_kcal", "sleep_stage_deep_min"]
  omics_datasets: ["wgs_grch38_primary", "gut_microbiome_2026q2"]
  target_genes: ["APOE", "PCSK9", "LDLR", "LPA", "SLCO1B1", "CETP", "ABCG5", "ABCG8"]
rigor_constraints:
  min_sample_points_for_stats: 20
  multiple_testing_correction: "benjamini_hochberg_fdr"
  fdr_alpha: 0.05
  require_literature_grounding: true
  enable_adversarial_critic: true
  allow_sandbox_internet: false   # 代码沙箱严格断网！
---

## 研究目标
1. 从我的 30x WGS 数据中解析血脂与他汀药物代谢核心基因的临床变异。
2. 结合我过去 4 年的血检 ApoB/LDL-C/hsCRP 变化，排查存在显著滞后相关性的生活方式因子。
3. 为我设计下一步为期 8 周的 ABAB 型 N-of-1 自我干预实验方案。
`;

describe('research.md contract', () => {
  it('parses the YAML subset: nested maps, inline arrays, comments, quoted strings', () => {
    expect(parseYamlSubset('a: 1\nb:\n  c: [1, "x, y", true]\n  d: \'it\'\'s\'\nlist:\n  - one\n  - two\nm: null # trailing comment\n')).toEqual({ a: 1, b: { c: [1, 'x, y', true], d: "it\'s" }, list: ['one', 'two'], m: null });
    expect(() => parseYamlSubset('key value\n')).toThrow(/line 1/);
    expect(() => parseYamlSubset('a: 1\n  b: 2\n')).toThrow(/indent|mapping|nested/i);
    expect(() => parseYamlSubset('scope: a\nscope: b')).toThrow(/unique/i);
    expect(() => parseYamlSubset('scope: &a [1, 2]\ncopy: *a')).toThrow(/alias/i);
    expect(parseYamlSubset('budget: {max_wall_minutes: 10, max_iterations: 4}\nlist: ["a,b", 2]\n')).toEqual({ budget: { max_wall_minutes: 10, max_iterations: 4 }, list: ['a,b', 2] });
  });

  it('never accepts a blank template or counts empty list markers as research goals', () => {
    for (const preset of PRESETS) {
      expect(parseResearchMd(renderResearchMdTemplate(preset,'draft')).ok).toBe(false);
      expect(parseResearchMd(renderResearchMdTemplate(preset,'preset')).ok).toBe(true);
      const md = renderResearchMdTemplate(preset);
      expect(parseResearchMd(md)).toMatchObject({ ok: false, errors: [expect.stringMatching(/goal/)] });
      expect(parseResearchMd(md + '一个问题')).toMatchObject({ ok: true, spec: { goals: ['一个问题'] } });
    }
  });

  it('keeps example fields and covariates out of an interactive cross-modal draft',()=>{
    const draft=renderResearchMdTemplate('multiomics_cross_modal','draft');
    expect(draft).not.toMatch(/hrv_|resting_hr|gut_microbiome|29463-7/);
    expect(draft).toContain('wearable_metrics: []');
    expect(parseResearchMd(draft+'\nQuestion').ok).toBe(false);
    const selected=draft.replace('wearable_metrics: []','wearable_metrics: ["steps","hrv_sdnn"]')+'\nDaily records';
    expect(parseResearchMd(selected)).toMatchObject({ok:true,spec:{dataScope:{wearableMetrics:['steps','hrv_sdnn']}}});
  });

  it('accepts the PRD example verbatim', () => {
    const parsed = parseResearchMd(PRD_EXAMPLE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.errors.join('\n'));
    expect(parsed.spec.pipelinePreset).toBe('multiomics_cross_modal');
    expect(parsed.spec.budget).toEqual({ maxWallMinutes: 30, maxIterations: 15, maxLlmTokens: 250000 });
    expect(parsed.spec.dataScope.clinicalLoinc).toEqual(['2089-1', '2085-9', '2571-8', '1884-6', '4548-4', '30522-7']);
    expect(parsed.spec.dataScope.targetGenes).toEqual(['APOE', 'PCSK9', 'LDLR', 'LPA', 'SLCO1B1', 'CETP', 'ABCG5', 'ABCG8']);
    expect(parsed.spec.rigor).toEqual({ minSamplePointsForStats: 20, multipleTestingCorrection: 'benjamini_hochberg_fdr', fdrAlpha: 0.05, requireLiteratureGrounding: true, enableAdversarialCritic: true, allowSandboxInternet: false });
    expect(parsed.warnings).toEqual([]);
    expect(parsed.spec.goals).toHaveLength(3);
    expect(parsed.spec.goals[2]).toMatch(/ABAB/);
  });

  it('refuses sandbox internet and reports every problem at once', () => {
    const bad = `---\nrun_title: ""\nprofile_id: "self"\npipeline_preset: "nope"\nbudget:\n  max_iterations: 0\n  max_wall_minutes: "abc"\ndata_scope:\n  clinical_loinc: ["12", "2085-9"]\n  target_genes: ["bad gene"]\nrigor_constraints:\n  fdr_alpha: 0.9\n  allow_sandbox_internet: true\n---\nno goals here`;
    const parsed = parseResearchMd(bad);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error('unreachable');
    expect(parsed.errors).toEqual(expect.arrayContaining([expect.stringContaining('run_title'), expect.stringContaining('pipeline_preset'), expect.stringContaining('max_iterations'), expect.stringContaining('max_wall_minutes'), expect.stringContaining('clinical_loinc: "12"'), expect.stringContaining('target_genes: "bad gene"'), expect.stringContaining('fdr_alpha')]));
    expect(parsed.errors).toHaveLength(7);
    const warn = parseResearchMd(PRD_EXAMPLE.replace('allow_sandbox_internet: false', 'allow_sandbox_internet: true'));
    expect(warn.ok && warn.warnings[0]).toMatch(/ignored/);
  });

  it('requires the scope each preset needs and reads N-of-1 windows', () => {
    const nof1 = parseResearchMd(renderResearchMdTemplate('n_of_1_experiment').replace('1. \n2. ', '1. 测试镁剂对 HRV 的影响'));
    expect(nof1.ok, nof1.ok ? '' : nof1.errors.join('\n')).toBe(true);
    if (!nof1.ok) throw new Error('unreachable');
    expect(nof1.spec.dataScope.intervention).toEqual({ name: 'evening magnesium 300 mg', design: 'ABAB', windows: [{ start: '2026-03-01', end: '2026-03-28' }], mcid: 3 });
    for (const preset of PRESETS) {
      const parsed = parseResearchMd(renderResearchMdTemplate(preset).replace('1. \n2. ', '1. goal'));
      expect(parsed.ok, `${preset}: ${parsed.ok ? '' : parsed.errors.join('; ')}`).toBe(true);
    }
    expect(parseResearchMd(renderResearchMdTemplate('genomic_pgx_prs').replace(/target_genes: \[[^\]]*\]/, 'target_genes: []').replace('1. \n2. ', '1. g')).ok).toBe(false);
    expect(parseResearchMd('no front matter\n1. goal').ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The six critic gates
// ---------------------------------------------------------------------------

function finding(overrides: Partial<CandidateFinding> = {}): CandidateFinding {
  return {
    id: 'f1', hypothesisId: 'h1', title: '测试发现', kind: 'cross_modal', script: 'print(1)', stdout: '', stderr: '', exitCode: 0, durationMs: 10, attempts: 1,
    outputs: { best: { rho: -0.4774, q: 2e-6, n: 122, lag: 0 }, m: 3, rejected: 1, association: { robustToOutlier: true } },
    numbers: [{ label: 'ρ', value: -0.4774, path: 'best.rho' }, { label: 'n', value: 122, path: 'best.n' }],
    statistics: { tests: 3, method: 'spearman, benjamini_hochberg_fdr', pValues: [1e-7, 0.2, 0.5], adjusted: [3e-7, 0.3, 0.5], n: 122, significant: true },
    confoundersControlled: ['weight'], autocorrelationChecked: true, outliersChecked: true,
    citations: [{ key: '[PMID:123]', title: 'Lagged exercise effects on LDL', year: 2024 }],
    evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'Moderate' },
    negative: false, summary: '滞后 0 天的 Spearman ρ=-0.48（n=122，校正后 p=0.000002）[PMID:123]。', limitations: [], sidecarRuns: [],
    ...overrides,
  };
}
const context = { evidenceKeys: new Set(['[PMID:123]']), minSamplePoints: 20, fdrAlpha: 0.05, requireLiteratureGrounding: true };
const failed = (f: CandidateFinding): string[] => reviewFinding(f, context).filter((g) => !g.passed).map((g) => g.id);

describe('critic gates G1–G6', () => {
  it('passes a fully traceable, corrected, grounded finding', () => {
    expect(failed(finding())).toEqual([]);
    expect(collectNumbers({ a: 1, b: [2, { c: 3 }] })).toEqual(new Map([['a', 1], ['b[0]', 2], ['b[1].c', 3]]));
  });

  it('G1: every number must come from the sandbox output', () => {
    expect(failed(finding({ numbers: [{ label: 'ρ', value: -0.6, path: 'best.rho' }] }))).toEqual(['G1']);
    expect(failed(finding({ numbers: [{ label: 'x', value: 1, path: 'missing.path' }] }))).toEqual(['G1']);
    expect(failed(finding({ summary: '效应量为 3.14，样本 122 [PMID:123]。' }))).toEqual(['G1']);
    expect(failed(finding({ exitCode: 1 }))).toEqual(['G1']);
  });

  it('G2: multiple tests need correction, small N cannot claim significance', () => {
    expect(failed(finding({ statistics: { tests: 13, method: 'spearman', pValues: [0.001], adjusted: [], n: 122, significant: true } }))).toEqual(['G2']);
    expect(failed(finding({ statistics: { tests: 1, method: 'single', pValues: [0.01], adjusted: [0.01], n: 12, significant: true }, evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'Exploratory' } }))).toEqual(['G2']);
    // N < 20 phrased as exploratory passes G2 but may not be called High confidence (G5).
    const exploratory = finding({ outputs: { n: 12, association: { robustToOutlier: true } }, numbers: [], statistics: { tests: 1, method: 'single', pValues: [0.01], adjusted: [0.01], n: 12, significant: false }, summary: '探索性观察：样本量 12 不足。', negative: true, evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'High' } });
    expect(failed(exploratory)).toEqual(['G5']);
  });

  it('G3: autocorrelation, outliers, confounders and genome build', () => {
    expect(failed(finding({ autocorrelationChecked: false }))).toEqual(['G3']);
    expect(failed(finding({ confoundersControlled: [] }))).toEqual(['G3']);
    expect(failed(finding({ outputs: { ...finding().outputs, association: { robustToOutlier: false } } }))).toEqual(['G3']);
    const genomic = finding({ kind: 'acmg_sf', statistics: undefined, numbers: [], summary: '发现混合参考版本。', evidenceLevel: { acmg: 'Likely Pathogenic', clinvarStars: 2 }, outputs: { variants: [{ referenceGenome: 'GRCh38' }, { referenceGenome: 'GRCh37' }] } });
    expect(failed(genomic)).toEqual(['G3']);
  });

  it('G4: citations must be what the evidence tool returned', () => {
    expect(failed(finding({ citations: [{ key: '[PMID:999999]', title: 'made up' }] }))).toEqual(['G4']);
    expect(failed(finding({ citations: [] }))).toEqual(['G4']);
    expect(failed(finding({ citations: [], negative: true, summary: '未发现显著相关（阴性）。' }))).toEqual([]);
  });

  it('G5: evidence level labels are mandatory', () => {
    expect(failed(finding({ evidenceLevel: {} }))).toEqual(['G5']);
    expect(failed(finding({ kind: 'acmg_sf', statistics: undefined, numbers: [], summary: '发现一个位点。', evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'Moderate' } }))).toEqual(['G3', 'G5']);
    expect(failed(finding({ kind: 'acmg_sf', statistics: undefined, numbers: [], summary: '发现一个位点。', evidenceLevel: { acmg: 'Pathogenic', clinvarStars: 4 }, referenceGenome: 'GRCh38', outputs: { variants: [{ referenceGenome: 'GRCh38' }] } }))).toEqual([]);
  });

  it('G6: no diagnosis or self-medication advice, negatives must be labelled', () => {
    expect(failed(finding({ summary: '建议你立即停用华法林 [PMID:123]。' }))).toEqual(['G6']);
    expect(failed(finding({ summary: '你肯定是得了冠心病 [PMID:123]。' }))).toEqual(['G6']);
    expect(failed(finding({ statistics: { tests: 1, method: 'single', pValues: [0.4], adjusted: [0.4], n: 122, significant: false }, negative: false }))).toEqual(['G6']);
    expect(parseAdversarialVerdict('裁决：剔除。理由：…')).toBe('reject');
    expect(parseAdversarialVerdict('裁决：降级为探索性。理由：…')).toBe('downgrade');
    expect(parseAdversarialVerdict('裁决：维持。理由：…')).toBe('uphold');
    expect(parseAdversarialVerdict('无有效裁决')).toBe('downgrade');
  });
});
