/** A local descriptive summary only. Free text never selects or authorizes executable code. */
import type { Pipeline } from './common.ts';
import { SCRIPT_PRELUDE, buildFinding, snapshot, traced, writeInput } from './common.ts';
import type { TracedNumber } from '../types.ts';

export const freeformPipeline: Pipeline = {
  preset: 'freeform_bioinformatics',

  async ground(services, run) {
    const series = await snapshot(services, run, false);
    const sampleSizes = Object.fromEntries(series.map((s) => [s.name, s.points.length]));
    const notes = series.filter((s) => !s.points.length).map((s) => `${s.name}: no points in scope`);
    notes.push('仅汇总已声明的可比较序列。自由代码、个性化假设检验和模型调用未运行。');
    if (run.spec.dataScope.omicsDatasets.length) notes.push('组学计算时间无法代替采样日，已跳过。');
    return { ok: series.some((s) => s.points.length > 0), sampleSizes, notes, series };
  },

  async hypotheses(_services, run) {
    const prompt = run.spec.dataScope.analysisPrompt ?? run.spec.goals.join('；');
    return [{ id: 'h1', statement: prompt, kind: 'freeform' as const, priority: 50, selector: { question: prompt }, origin: 'template' as const, status: 'pending' as const }];
  },

  async prepare(_services, _run, _hypothesis, inputDir, grounding) {
    const series = (grounding.series ?? []).filter(s => s.points.length);
    await writeInput(inputDir, { series });
    return { seriesCount: series.length };
  },

  async script() {
    return { script: freeformTemplate(), origin: 'template' };
  },

  async extract(_services, _run, hypothesis, result, data, script) {
    const o = result.outputs;
    const numbers = Object.entries(o['numbers'] ?? {}).map(([label, value]) => traced(label, value, `numbers.${label}`))
      .filter((n): n is TracedNumber => !!n);
    if (!numbers.length || o['count'] !== data['seriesCount'] || typeof o['summary'] !== 'string')
      throw new Error('描述统计输出不完整。');
    return buildFinding(hypothesis, script, result, data, {
      title: '本机描述统计',
      summary: o['summary'],
      numbers, descriptive: true, negative: false,
      evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'Exploratory' },
      limitations: ['仅汇总全部可用记录，不回答指定窗口、个性化检验或因果问题。'],
    });
  },
};

export function freeformTemplate(): string {
  return SCRIPT_PRELUDE + `
series = DATA.get('series') or []
out_series, numbers, flagged = [], {}, 0
for s in series:
    v = np.array([p['v'] for p in s['points']], dtype=float)
    if v.size == 0: continue
    mean, sd = float(v.mean()), float(v.std(ddof=1)) if v.size > 1 else 0.0
    latest = float(v[-1]); first = float(v[0])
    name = s['name'].replace(' ', '_')
    numbers[f'{name}_n'] = int(v.size); numbers[f'{name}_mean'] = mean
    if v.size > 1: numbers[f'{name}_sd'] = sd
    numbers[f'{name}_first'] = first; numbers[f'{name}_latest'] = latest
    change = (latest - mean) / sd if sd > 0 else 0.0
    if sd > 0: numbers[f'{name}_latest_z'] = float(change)
    flagged += int(abs(change) > 2)
    out_series.append({'name': s['name'], 'unit': s.get('unit'), 'n': int(v.size), 'mean': mean, 'sd': sd, 'latest': latest, 'latestZ': float(change)})
emit({
    'count': len(out_series), 'threshold': 2, 'flagged': flagged,
    'summary': f'共 {len(out_series)} 条序列；最近一次读数相对自身均值偏离超过 2 个标准差的有 {flagged} 条。',
    'numbers': numbers, 'method': 'descriptive (z of last point vs own history)',
    'limitations': ['模板模式：仅做描述性统计'],
})
`;
}
