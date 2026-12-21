/** One endpoint, day assignment, baseline, threshold and fit contract for both local entry points. */
import type { BayesianNof1Result, Nof1SeriesPoint } from '@lifemesh/dsh-health-core/contracts';
import type { Pipeline, PipelineServices, Series } from './common.ts';
import { SCRIPT_PRELUDE, buildFinding, fmt, snapshot, traced, writeInput } from './common.ts';
import type { TracedNumber } from '../types.ts';
import { validWindows, type ResearchDataScope } from '../spec.ts';

type Intervention = NonNullable<ResearchDataScope['intervention']>;
type Fit = Extract<BayesianNof1Result, { status: 'ok' }>;

export function experimentPoints(endpoint: Series, windows: Intervention['windows'], controls: Series[] = []): Nof1SeriesPoint[] {
  if (!validWindows(windows)) throw new Error('请按时间先后填写互不重叠的有效干预日期。');
  const index = (s: Series) => {
    const byDay = new Map(s.points.map(p => [p.t.slice(0, 10), p.v]));
    if (byDay.size !== s.points.length || s.points.some(p => !Number.isFinite(p.v))) throw new Error('记录有无效值或同日重复，无法确定日值。');
    return byDay;
  };
  const covariates = controls.map(c => ({ name: c.name, values: index(c) }));
  return [...index(endpoint)].map(([day, y]) => {
    const confounders: Record<string, number> = {};
    for (const c of covariates) {
      const v = c.values.get(day);
      if (v === undefined) throw new Error('缺少同日协变量，无法按声明的条件估计。');
      confounders[c.name] = v;
    }
    return { t: day, y, treat: Number(windows.some(w => day >= w.start && day <= w.end)),
      ...(controls.length ? { confounders } : {}) };
  });
}

export function baselineFor(points: Nof1SeriesPoint[], mcid?: number) {
  if (mcid !== undefined && (!Number.isFinite(mcid) || mcid <= 0)) throw new Error('MCID 必须是有限正数。');
  const base = points.filter(p => !p.treat);
  if (base.length < 2) return;
  const mean = base.reduce((sum, p) => sum + p.y, 0) / base.length;
  const sd = Math.sqrt(base.reduce((sum, p) => sum + (p.y - mean) ** 2, 0) / (base.length - 1));
  if (!(sd > 0) || !Number.isFinite(sd)) return;
  return { baseline_mean: mean, baseline_sd: sd, mcid: mcid ?? 0.5 * sd };
}

export async function powerFor(services: Pick<PipelineServices, 'sidecar'>, points: Nof1SeriesPoint[], design: NonNullable<Intervention['design']>, mcid?: number) {
  const baseline = baselineFor(points, mcid);
  if (!services.sidecar || !baseline) return;
  const power = await services.sidecar.call('research.power_analysis', { ...baseline, design }, { timeoutMs: 30_000 });
  const expected = design === 'crossover' ? ['A', 'B', ...(power.washoutDays ? ['washout'] : []), 'B', 'A'] : [...design];
  if (!Number.isSafeInteger(power.perPhaseDays) || power.perPhaseDays < 1 ||
      !Number.isSafeInteger(power.washoutDays) || power.washoutDays < 0 || (design !== 'crossover' && power.washoutDays !== 0) ||
      !Number.isFinite(power.effectSize) || power.effectSize <= 0 || !Array.isArray(power.plan) || power.plan.length !== expected.length ||
      power.plan.some((item, i) => item.phase !== expected[i] || item.startOffsetDay !== (i ? power.plan[i - 1]!.endOffsetDay + 1 : 0)
        || item.endOffsetDay - item.startOffsetDay + 1 !== (item.phase === 'washout' ? power.washoutDays : power.perPhaseDays)) ||
      !Number.isSafeInteger(power.totalDays) || power.totalDays !== power.plan.at(-1)!.endOffsetDay + 1)
    throw new Error('计算排期与阶段天数不一致。');
  return { ...power, mcid: baseline.mcid, assumedMcid: mcid === undefined };
}

export async function fitFor(services: Pick<PipelineServices, 'sidecar'>, points: Nof1SeriesPoint[], windows: Intervention['windows'], mcid?: number, controls: string[] = []): Promise<Fit> {
  if (!services.sidecar || !windows.length) throw new Error('缺少本机估计组件或实际干预时段。');
  if (points.length < 14 || !points.some(p => p.treat) || !points.some(p => !p.treat) || new Set(points.map(p => p.y)).size < 2)
    throw new Error('需至少 14 条有变化的观察，且在干预时段内外都有记录。');
  if (mcid !== undefined && (!Number.isFinite(mcid) || mcid <= 0)) throw new Error('MCID 必须是有限正数。');
  const fit = await services.sidecar.call('research.fit_bayesian_nof1', {
    timeseries_records: points, intervention_windows: windows, confounders: controls,
    ...(mcid !== undefined ? { mcid_threshold: mcid } : {}), draws: 1000, tune: 1000,
  }, { timeoutMs: 300_000 });
  if (fit.status !== 'ok' || fit.nObs !== points.length || !fit.effect || !fit.convergence ||
      JSON.stringify(fit.confounders ?? []) !== JSON.stringify(controls)) throw new Error('本机估计未完成或所用观测与计划不一致。');
  const e = fit.effect, c = fit.convergence;
  if (c.backend !== 'pymc' || c.converged !== true || c.divergences !== 0 || !Number.isFinite(c.rhatMax) ||
      c.rhatMax <= 0 || c.rhatMax >= 1.05 || !Number.isFinite(c.essMin) || c.essMin < 100 ||
      !Array.isArray(e.hdi95) || e.hdi95.length !== 2 || e.hdi95[0] > e.hdi95[1] ||
      ![e.deltaMean, e.deltaSd, ...e.hdi95, e.probPositive].every(Number.isFinite) || e.deltaSd <= 0 ||
      e.probPositive < 0 || e.probPositive > 1 || e.mcid !== mcid ||
      (mcid !== undefined && (typeof e.probExceedsMcid !== 'number' || !(e.probExceedsMcid >= 0 && e.probExceedsMcid <= e.probPositive))))
    throw new Error('后验或诊断不足，未采用效应估计。');
  return fit;
}

export const nof1Pipeline: Pipeline = {
  preset: 'n_of_1_experiment',
  async ground(services, run) {
    const scope = run.spec.dataScope;
    if (scope.clinicalLoinc.length + scope.wearableMetrics.length !== 1)
      return { ok: false, sampleSizes: {}, notes: ['请明确指定一个主要终点。'] };
    const series = await snapshot(services, run);
    const notes = ['临床资料按 UTC 日，穿戴资料按设备日。协变量须有同日观测。'];
    const windows = scope.intervention?.windows ?? [];
    if (!windows.length) notes.push('未声明实际干预期，仅估算设计时长。');
    return { ok: !!series[0]?.points.length, sampleSizes: Object.fromEntries(series.map(s => [s.name, s.points.length])), series, notes };
  },
  async hypotheses(_services, run) {
    const out: Awaited<ReturnType<Pipeline['hypotheses']>> = [
      { id: 'h1', statement: '基于未干预期的观测，估算设计所需时长。', kind: 'nof1_design', priority: 50, selector: {}, origin: 'template', status: 'pending' },
    ];
    if (run.spec.dataScope.intervention?.windows.length)
      out.push({ id: 'h2', statement: '估计干预时段与终点变化的关联。', kind: 'nof1_effect', priority: 60, selector: {}, origin: 'template', status: 'pending' });
    return out;
  },
  async prepare(services, run, hypothesis, inputDir, grounding) {
    const [endpoint, ...controls] = grounding.series!;
    const { windows = [], design = 'ABAB', mcid } = run.spec.dataScope.intervention ?? {};
    const effect = hypothesis.kind === 'nof1_effect';
    const points = experimentPoints(endpoint!, windows, effect ? controls : []);
    const confounders = controls.map(c => c.name);
    const info = { endpoint: endpoint!.name, unit: endpoint!.unit, design, confounders };
    if (!effect) {
      const result = await powerFor(services, points, design, mcid);
      if (!result) throw new Error('未干预期数据不足或无变化，无法生成排期。');
      await writeInput(inputDir, { points, design }, result);
    } else {
      const fit = await fitFor(services, points, windows, mcid, confounders);
      await writeInput(inputDir, { points, confounders }, { effect: fit.effect, convergence: fit.convergence, nObs: fit.nObs });
    }
    return info;
  },
  async script(_services, _run, h) {
    return { script: h.kind === 'nof1_design' ? DESIGN_SCRIPT : EFFECT_SCRIPT, origin: 'template' };
  },
  async extract(_services, _run, h, result, data, script) {
    const o = result.outputs;
    const design = h.kind === 'nof1_design';
    const fields = design ? { baselineMean: '未干预期均值', baselineSd: '未干预期标准差', effectSize: 'MCID/SD', perPhaseDays: '每阶段天数', totalDays: '排期天数', washoutDays: '洗脱天数', mcid: 'MCID' }
      : { deltaMean: '后验均值', deltaSd: '后验标准差', hdiLo: '95% HDI 下限', hdiHi: '95% HDI 上限', probPositive: 'P(δ>0)', probExceedsMcid: 'P(δ>MCID)', nObs: '观测数', rhatMax: 'R-hat 最大值', essMin: 'ESS 最小值', acf1: '线性残差 lag-1 自相关' };
    const numbers = Object.entries(fields).map(([key, label]) => traced(label, o[key], key)).filter((n): n is TracedNumber => !!n);
    if (design) return buildFinding(h, script, result, data, {
      title: `N-of-1 设计与功效估算（${data['design']}）`,
      summary: `按 MCID=${fmt(o['mcid'] as number)} 估算，每阶段约 ${o['perPhaseDays']} 天，洗脱共 ${o['washoutDays']} 天，排期共 ${o['totalDays']} 天。`,
      numbers, descriptive: true, negative: false, evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'Exploratory' },
      limitations: ['按每日观察和正态近似估算，不能保证实际功效。', ...(o['assumedMcid'] ? ['未指定 MCID，设计暂按未干预期标准差的一半估算。'] : [])],
      sidecarRuns: ['research.power_analysis'],
    });
    const delta = o['deltaMean'] as number;
    // P(δ>0) is well-defined on either side of zero. Do not relabel it as a negative-tail probability.
    return buildFinding(h, script, result, data, {
      title: `N-of-1 探索估计 · ${data['endpoint']}`,
      summary: `模型中干预时段对应的后验均值为 ${fmt(delta)} ${data['unit'] ?? ''}，95% HDI [${fmt(o['hdiLo'] as number)}, ${fmt(o['hdiHi'] as number)}]，P(δ>0)=${fmt(o['probPositive'] as number, 4)}。`,
      numbers, descriptive: true, negative: false,
      evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'Exploratory' },
      confoundersControlled: data['confounders'] as string[],
      autocorrelationChecked: Number.isFinite(o['acf1']), outliersChecked: typeof o['association'] === 'object',
      limitations: ['单人时间序列只能描述关联。诊断使用线性模型的残差和异常值敏感性复算，不能排除未观测混杂。'],
      sidecarRuns: ['research.fit_bayesian_nof1'],
    });
  },
};

export const DESIGN_SCRIPT = SCRIPT_PRELUDE + `
base = np.array([p['y'] for p in DATA['points'] if not p['treat']], dtype=float)
sd = float(base.std(ddof=1))
if not (sd > 0 and np.isclose(SIDE['effectSize'], SIDE['mcid'] / sd) and SIDE['totalDays'] == SIDE['plan'][-1]['endOffsetDay'] + 1):
    raise ValueError("design mismatch")
emit({**SIDE, 'baselineMean': float(base.mean()), 'baselineSd': sd})
`;

export const EFFECT_SCRIPT = SCRIPT_PRELUDE + `
points = DATA['points']
y = np.array([p['y'] for p in points])
treat = np.array([p['treat'] for p in points])
t = np.array([np.datetime64(p['t'], 'D').astype(int) for p in points], dtype=float)
if len(y) != SIDE['nObs'] or not np.all(np.diff(t) == t[1] - t[0]) or t[1] <= t[0]:
    raise ValueError("incompatible observation days")
columns = [np.ones(len(y)), (t - t.mean())/t.std(), treat]
for c in DATA['confounders']:
    columns.append(np.array([p['confounders'][c] for p in points]))
X = np.column_stack(columns)
if np.linalg.matrix_rank(X) < X.shape[1]:
    raise ValueError("rank deficient")
coef = np.linalg.lstsq(X, y, rcond=None)[0]
resid = y - X @ coef
if not resid.std() > 0:
    raise ValueError("undefined residual diagnostic")
keep = np.abs(resid - resid.mean()) <= 3 * resid.std()
if np.linalg.matrix_rank(X[keep]) < X.shape[1]:
    raise ValueError("insufficient observations for sensitivity analysis")
refit = np.linalg.lstsq(X[keep], y[keep], rcond=None)[0]
effect = SIDE['effect']
conv = SIDE['convergence']
emit({**effect, **conv, 'nObs': len(y), 'treatedN': int(treat.sum()), 'untreatedN': int(len(y)-treat.sum()),
      'hdiLo': effect['hdi95'][0], 'hdiHi': effect['hdi95'][1],
      'acf1': float(resid[1:] @ resid[:-1] / (resid @ resid)),
      'association': {'olsDelta': float(coef[2]), 'refitDelta': float(refit[2]), 'excluded': int((~keep).sum()),
                      'robustToOutlier': bool(np.sign(refit[2]) == np.sign(coef[2]) == np.sign(effect['deltaMean']))}})
`;
