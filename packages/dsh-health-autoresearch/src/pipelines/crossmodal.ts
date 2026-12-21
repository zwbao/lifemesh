/** One snapshot and one family of lag tests. The sidecar estimates, the fixed script checks the correction. */
import type { AssociationTest } from '@lifemesh/dsh-health-core/contracts';
import type { Pipeline } from './common.ts';
import { SCRIPT_PRELUDE, buildFinding, fmt, fmtP, snapshot, traced, writeInput } from './common.ts';
import type { TracedNumber } from '../types.ts';

const labels = { benjamini_hochberg_fdr: 'BH-FDR', bonferroni: 'Bonferroni', none: '未校正' };

export const crossModalPipeline: Pipeline = {
  preset: 'multiomics_cross_modal',
  async ground(services, run) {
    const series = await snapshot(services, run);
    const min = run.spec.rigor.minSamplePointsForStats;
    const n = run.spec.dataScope.clinicalLoinc.length + run.spec.dataScope.wearableMetrics.length;
    const notes = ['按声明顺序，前项先于后项。临床取 UTC 日，穿戴取设备日。滞后 0 至 84 天，步长 7 天，容差 3 天。协变量只用后项同日实测值。'];
    if (run.spec.dataScope.omicsDatasets.length) notes.push('未核实采样时间及方法，未将组学计算日作为观测日。');
    for (const s of series) if (s.points.length < min) notes.push(`${s.name} 低于最小样本量 ${min}。`);
    const sampleSizes = Object.fromEntries(series.map(s => [s.name, s.points.length]));
    const displays = Object.fromEntries(series.map(s => [s.name, [s.display, s.unit].filter(Boolean).join('，')]));
    const ok = series.slice(0, n).filter(s => s.points.length >= min).length >= 2 && series.slice(n).every(s => s.points.length >= min);
    return { ok, series, notes, sampleSizes, labels: displays };
  },
  async hypotheses(_services, run) {
    return [{ id: 'h1', statement: `探索所声明序列的滞后相关，检验族涵盖所有可估计的序列对和滞后（${labels[run.rigor.multipleTestingCorrection]}）。`,
      kind: 'cross_modal', priority: 50, selector: {}, origin: 'template', status: 'pending' }];
  },
  async prepare(services, run, _hypothesis, inputDir, grounding) {
    if (!services.sidecar) throw new Error('本机统计组件不可用。');
    const n = run.spec.dataScope.clinicalLoinc.length + run.spec.dataScope.wearableMetrics.length;
    const series = grounding.series!;
    const confounders = series.slice(n).map(s => s.name);
    const correction = run.rigor.multipleTestingCorrection;
    const result = await services.sidecar.call('research.cross_modal_association', {
      series: series.map(({ name, domain, points }) => ({ name, domain, points })),
      confounders, correction, lag_days_max: 84, match_tolerance_days: 3,
      min_n: run.rigor.minSamplePointsForStats, fdr_alpha: run.rigor.fdrAlpha,
    }, { timeoutMs: 180_000, signal: run.signal });
    const method = correction === 'benjamini_hochberg_fdr' ? 'benjamini_hochberg' : correction;
    const targets = new Set(series.slice(0, n).filter(s => s.points.length >= 3).map(s => s.name));
    const covered = new Set([...result.tests, ...(result.excluded ?? [])].map(t => JSON.stringify([t.seriesA,t.seriesB,t.lagDays])));
    if (!result.tests.length || result.m !== result.tests.length || result.fdrMethod !== method ||
        result.fdrAlpha !== run.rigor.fdrAlpha || result.minN !== run.rigor.minSamplePointsForStats ||
        covered.size !== targets.size * (targets.size - 1) / 2 * 13 || covered.size !== result.tests.length + (result.excluded?.length ?? 0) ||
        result.tests.some(t => t.degenerate || !targets.has(t.seriesA) || !targets.has(t.seriesB) || t.seriesA === t.seriesB ||
          !Number.isSafeInteger(t.n) || t.n < result.minN || !Number.isFinite(t.coefficient) || Math.abs(t.coefficient) > 1 ||
          JSON.stringify(t.confoundersControlled) !== JSON.stringify(confounders)))
      throw new Error('配对、协变量或检验族无法核实。');
    await writeInput(inputDir, { correction, alpha: run.rigor.fdrAlpha }, result);
    return { correction, confounders };
  },
  async script() { return { script: CROSS_MODAL_SCRIPT, origin: 'template' }; },
  async extract(services, run, h, result, data, script) {
    const o = result.outputs;
    const tests = o['tests'] as AssociationTest[];
    const best = o['best'] as AssociationTest;
    if (!best || !Array.isArray(tests) || !tests.length) throw new Error('没有可估计的配对。');
    const correction = run.rigor.multipleTestingCorrection;
    const method = labels[correction];
    const controls = data['confounders'] as string[];
    const numbers = [
      traced('可估计的检验数', o['m'], 'm'), traced('排除的组合数', o['excludedCount'], 'excludedCount'),
      traced('滞后天数', best.lagDays, 'best.lagDays', 'd'), traced('Spearman ρ', best.coefficient, 'best.coefficient'),
      traced('样本量 n', best.n, 'best.n'), traced(method + ' p', best.pAdjusted, 'best.pAdjusted'),
    ].filter((v): v is TracedNumber => !!v);
    const citations = services.evidence?.localOnly ? await services.evidence.search('lagged rank correlation time series') : [];
    for (const c of citations) run.evidenceKeys.set(c.key, c);
    const summary = `共估计 ${tests.length} 个组合，排除 ${o['excludedCount']} 个。按 ${method} p 值从小到大选取首项，${best.seriesA} → ${best.seriesB}，滞后 ${best.lagDays} 天，ρ=${fmt(best.coefficient, 4)}，n=${best.n}，p=${fmtP(best.pAdjusted)}。`;
    return buildFinding(h, script, result, data, {
      title: `滞后相关探索（${method}）`, numbers, summary,
      statistics: { tests: tests.length, method: `spearman, ${correction}`, pValues: tests.map(t => t.pValue),
        adjusted: correction === 'none' ? [] : tests.map(t => t.pAdjusted), n: best.n, significant: false },
      evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'Exploratory' },
      descriptive: true, negative: false, citations,
      confoundersControlled: controls, autocorrelationChecked: o['autocorrelationChecked'] === true,
      outliersChecked: typeof best.robustToOutlier === 'boolean',
      limitations: ['序列自相关、滞后选择与未测混杂会影响估计。这里给出近似统计量，不判定因果或阴性。',
        ...(!controls.length ? ['未调整协变量。'] : []),
        ...(o['autocorrelationDetected'] ? ['存在序列自相关，不能按相互独立的样本解读 p 值。'] : [])],
      sidecarRuns: ['research.cross_modal_association'],
    });
  },
};

export const CROSS_MODAL_SCRIPT = SCRIPT_PRELUDE + `
rows = SIDE['tests']
p = np.array([row['pValue'] for row in rows])
if not len(rows) or not ((0 <= p) & (p <= 1)).all():
    raise ValueError("invalid test family")
method = DATA['correction']
if method == 'bonferroni':
    q = np.minimum(1., p * len(p))
elif method == 'benjamini_hochberg_fdr':
    from scipy.stats import false_discovery_control
    q = false_discovery_control(p)
elif method == 'none':
    q = p
else:
    raise ValueError("unsupported correction")
if not np.allclose(q, [row['pAdjusted'] for row in rows], atol=0, rtol=1e-12):
    raise ValueError("correction mismatch")
best = rows[int(np.argmin(q))]
diagnostics = [d for d in SIDE['autocorrelation'] if d['series'] in (best['seriesA'], best['seriesB'])]
emit({**SIDE, 'best': best, 'excludedCount': len(SIDE['excluded']),
      'association': {'robustToOutlier': best['robustToOutlier']},
      'autocorrelationChecked': len({d['series'] for d in diagnostics if np.isfinite(d['acf1'])}) == 2,
      'autocorrelationDetected': any(d['autocorrelated'] for d in diagnostics)})
`;
