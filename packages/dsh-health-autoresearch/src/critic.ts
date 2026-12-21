/**
 * The six mandatory critic gates (docs/02 §3.4). They are deterministic checks
 * over the structured finding — a model may add an adversarial rebuttal, but it
 * can never waive a gate. Any failed gate keeps the finding out of the report's
 * main section; it is listed as rejected with the reason instead.
 */
import type { CandidateFinding, EvidenceLevel, GateId, GateResult } from './types.ts';
import { checkSaMd } from '@lifemesh/dsh-health-copilot/guard/nonsamd';

export const GATE_NAMES: Record<GateId, string> = {
  G1: '代码执行可复现性',
  G2: '统计严谨性与多重检验',
  G3: '混杂与数据泄漏排查',
  G4: '文献真实性核验',
  G5: '证据等级强制标尺',
  G6: '医疗安全与阴性结果保留',
};

const ACMG_TERMS = ['Pathogenic', 'Likely Pathogenic', 'VUS', 'Likely Benign', 'Benign'];
const CONFIDENCE = ['High', 'Moderate', 'Exploratory'];
const SIGNIFICANT = /显著|significan|证实|confirmed|证明|prove/i;

export interface CriticContext {
  /** Citation keys the evidence tool actually returned during this run. */
  evidenceKeys: ReadonlySet<string>;
  minSamplePoints: number;
  fdrAlpha: number;
  requireLiteratureGrounding: boolean;
}

/** Every number inside `outputs`, keyed by its dot path. */
export function collectNumbers(outputs: Record<string, unknown>, prefix = ''): Map<string, number> {
  const found = new Map<string, number>();
  const walk = (node: unknown, path: string): void => {
    if (typeof node === 'number' && Number.isFinite(node)) found.set(path, node);
    else if (Array.isArray(node)) node.forEach((item, i) => walk(item, `${path}[${i}]`));
    else if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) walk(value, path ? `${path}.${key}` : key);
  };
  walk(outputs, prefix);
  return found;
}

function readPath(outputs: Record<string, unknown>, path: string): unknown {
  if (!path) return undefined;
  const match = /^([^.[\]]+)((?:\[\d+\]|\.([^.[\]]+))*)$/.exec(path);
  if (!match) return undefined;
  let node: unknown = outputs[match[1]!];
  for (const part of match[2]!.matchAll(/\[(\d+)\]|\.([^.[\]]+)/g)) node = node == null ? undefined : (node as Record<string, unknown>)[part[1] ?? part[2]!];
  return node;
}

const formats = (value: number): string[] => {
  const set = new Set<string>([String(value), value.toFixed(2), value.toFixed(3), value.toFixed(4), value.toFixed(1), value.toPrecision(3), value.toPrecision(4)]);
  if (Number.isInteger(value)) set.add(`${value}%`);
  return [...set];
};

function g1(finding: CandidateFinding): GateResult {
  const notes: string[] = [];
  let passed = finding.script.trim().length > 0 && finding.exitCode === 0;
  if (!finding.script.trim()) notes.push('没有可复现的脚本');
  if (finding.exitCode !== 0) notes.push(`脚本退出码 ${finding.exitCode ?? 'null'}（超时或被熔断）`);
  const produced = collectNumbers(finding.outputs);
  for (const number of finding.numbers) {
    const actual = readPath(finding.outputs, number.path);
    if (typeof actual !== 'number' || !Number.isFinite(actual) || !Number.isFinite(number.value)) {
      passed = false;
      notes.push(`数字「${number.label}」的来源路径 ${number.path} 在沙箱输出中不存在`);
    } else if (actual !== number.value) {
      passed = false;
      notes.push(`数字「${number.label}」(${number.value}) 与沙箱输出 ${number.path}=${actual} 不一致`);
    }
  }
  // Every numeral in the prose must appear in the outputs (allowing rounding), so nothing is hand-computed.
  const allowed = new Set<string>();
  for (const value of produced.values()) for (const form of formats(value)) allowed.add(form);
  for (const number of finding.numbers) for (const form of formats(number.value)) allowed.add(form);
  const stray = new Set<string>();
  // Identifiers (LOINC codes, rsIDs, citations, accessions) are labels, not results.
  // Fixed method phrases (95% HDI, lag-7, AR(1), 第 2, *1) are vocabulary, not results.
  const prose = finding.summary
    .replace(/P\(δ>0\)/g, '')
    .replace(/\b(?:LOINC|rs|PMID|NCT|DOI|chr|PGS|DEMO|ClinVar|CPIC|OCEBM|ACMG)[\w:-]*\s*\d[\w:.-]*/gi, '')
    .replace(/\[[A-Z]+:[^\]]+\]/g, '')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?\b/g, '')
    .replace(/\b\d+%\s*(?:HDI|CI|可信|最高密度)/gi, '')
    .replace(/\blag-?\d+|AR\(\d+\)|\*\d+|第\s*\d+|[GHP]\d\b|CYP\d+[A-Z]?\d*|ABAB|AB[AB]?\b/gi, '');
  for (const token of prose.match(/(?<![\w.\-–—])\d+(?:\.\d+)?(?:e-?\d+)?(?![\w%])|(?<=[\s(（=:，,；;])-(?:\d+(?:\.\d+)?)(?![\w%])/g) ?? []) {
    const raw = token.replace(/\.0+$/, '');
    const numeric = Number(token);
    if (Number.isFinite(numeric) && [...allowed].some((form) => Math.abs(Number(form.replace(/%$/, '')) - numeric) < Math.max(0.05, Math.abs(numeric) * 0.01) || form === token || form === raw)) continue;
    // Years, sample counts and small integers that match a traced number are fine; anything else is unexplained.
    if (/^(19|20)\d\d$/.test(token)) continue;
    stray.add(token);
  }
  if (stray.size) {
    passed = false;
    notes.push(`摘要中的数字未出现在沙箱输出里：${[...stray].join(', ')}`);
  }
  return { id: 'G1', name: GATE_NAMES.G1, passed, notes };
}

function g2(finding: CandidateFinding, context: CriticContext): GateResult {
  const notes: string[] = [];
  let passed = true;
  const stats = finding.statistics;
  if (stats && (!Number.isSafeInteger(stats.tests) || stats.tests < 1 || !Number.isSafeInteger(stats.n) || stats.n < 1 ||
      stats.tests !== stats.pValues.length || (stats.adjusted.length && stats.adjusted.length !== stats.tests) ||
      [...stats.pValues, ...stats.adjusted].some(p => !Number.isFinite(p) || p < 0 || p > 1))) {
    passed = false;
    notes.push('检验数、有效样本量或 p 值不完整。');
  }
  if (stats && stats.tests > 1) {
    const corrected = /(?:^|,\s*)(?:bh|bh-fdr|benjamini_hochberg_fdr|bonferroni|holm)$/i.test(stats.method);
    if (!corrected && finding.descriptive && !stats.significant && stats.method === 'spearman, none' && stats.adjusted.length === 0) {
      notes.push('只报告未校正的探索统计，不作假设裁决。');
    } else if (!corrected) {
      passed = false;
      notes.push(`检验了 ${stats.tests} 个假设但未应用 FDR/Bonferroni 校正（method="${stats.method}"）`);
    } else if (stats.adjusted.length !== stats.pValues.length) {
      passed = false;
      notes.push(`校正后 p 值数量(${stats.adjusted.length})与检验数(${stats.pValues.length})不一致`);
    }
  }
  if (stats && stats.n < context.minSamplePoints) {
    if (stats.significant || SIGNIFICANT.test(finding.summary)) {
      passed = false;
      notes.push(`样本量 N=${stats.n} < ${context.minSamplePoints}，不得宣称“统计显著”，只能标为探索性观察`);
    } else notes.push(`N=${stats.n} < ${context.minSamplePoints}：已按探索性观察标注`);
  }
  if (stats?.significant && (stats.adjusted.length ? stats.adjusted : stats.pValues).every(q => q >= context.fdrAlpha)) {
    passed = false;
    notes.push(`所有校正后 p 值 ≥ α(${context.fdrAlpha})，不应标记为显著`);
  }
  return { id: 'G2', name: GATE_NAMES.G2, passed, notes };
}

function g3(finding: CandidateFinding): GateResult {
  const notes: string[] = [];
  let passed = true;
  if (['cross_modal', 'change_point', 'nof1_effect'].includes(finding.kind)) {
    if (!finding.autocorrelationChecked) {
      passed = false;
      notes.push('未检查时间序列自相关');
    }
    if (!finding.outliersChecked) {
      passed = false;
      notes.push('未检查单次异常值是否主导结果');
    }
    if (finding.kind === 'nof1_effect' && (finding.outputs['converged'] !== true || finding.outputs['divergences'] !== 0 ||
        finding.outputs['backend'] !== 'pymc' || !(Number(finding.outputs['treatedN']) > 0 && Number(finding.outputs['untreatedN']) > 0))) {
      passed = false;
      notes.push('缺少可核对的拟合诊断或组别。');
    }
    if (finding.kind === 'cross_modal' && !finding.descriptive && !finding.confoundersControlled?.length) {
      passed = false;
      notes.push('未控制任何混杂因子');
    }
    if (readPath(finding.outputs, 'association.robustToOutlier') !== true) {
      passed = false;
      notes.push('相关性在剔除异常值后不再稳健');
    }
  }
  if (['acmg_sf', 'pgx', 'prs'].includes(finding.kind)) {
    if (!finding.referenceGenome) {
      passed = false;
      notes.push('未声明参考基因组版本');
    } else if (!/^GRCh(37|38)$|T2T-CHM13/.test(finding.referenceGenome)) {
      passed = false;
      notes.push(`参考基因组版本无法识别：${finding.referenceGenome}`);
    }
    const builds = new Set<string>();
    for (const row of (readPath(finding.outputs, 'variants') as Array<{ referenceGenome?: string }> | undefined) ?? []) if (row.referenceGenome) builds.add(row.referenceGenome);
    for (const build of (readPath(finding.outputs, 'builds') as string[] | undefined) ?? []) builds.add(String(build));
    if (builds.size > 1) {
      passed = false;
      notes.push(`混用了参考基因组版本：${[...builds].join(', ')}`);
    }
  }
  return { id: 'G3', name: GATE_NAMES.G3, passed, notes };
}

function g4(finding: CandidateFinding, context: CriticContext): GateResult {
  const notes: string[] = [];
  let passed = true;
  for (const citation of finding.citations) {
    if (!context.evidenceKeys.has(citation.key)) {
      passed = false;
      notes.push(`引用 ${citation.key} 不在本次会话 evidence 工具的返回结果中（疑似编造）`);
    }
  }
  const needsLiterature = context.requireLiteratureGrounding && ['acmg_sf', 'cross_modal', 'nof1_effect', 'radar', 'freeform'].includes(finding.kind) && !finding.negative;
  if (needsLiterature && !finding.citations.length) {
    passed = false;
    notes.push('正向发现没有任何经核验的文献支撑');
  }
  return { id: 'G4', name: GATE_NAMES.G4, passed, notes };
}

function g5(finding: CandidateFinding): GateResult {
  const notes: string[] = [];
  const level: EvidenceLevel = finding.evidenceLevel ?? {};
  let passed = true;
  if (finding.kind === 'acmg_sf') {
    if (!level.acmg || !ACMG_TERMS.includes(level.acmg)) {
      passed = false;
      notes.push('临床变异结论必须附 ACMG 5 级分类');
    }
    if (level.clinvarStars === undefined || level.clinvarStars < 0 || level.clinvarStars > 4) {
      passed = false;
      notes.push('临床变异结论必须附 ClinVar 星级（0–4）');
    }
  } else {
    if (level.ocebmLevel === undefined || level.ocebmLevel < 1 || level.ocebmLevel > 5) {
      passed = false;
      notes.push('科研/生活方式结论必须附 OCEBM 证据等级（Level 1–5）');
    }
    if (!level.nof1Confidence || !CONFIDENCE.includes(level.nof1Confidence)) {
      passed = false;
      notes.push('个人 N-of-1 置信等级必须标为 High / Moderate / Exploratory');
    }
    if (finding.statistics && finding.statistics.n < 20 && level.nof1Confidence === 'High') {
      passed = false;
      notes.push('N < 20 时置信等级不得标为 High');
    }
  }
  return { id: 'G5', name: GATE_NAMES.G5, passed, notes };
}

function g6(finding: CandidateFinding): GateResult {
  const notes: string[] = [];
  let passed = true;
  const violations = checkSaMd(finding.summary + ' ' + finding.title);
  if (violations.length) {
    passed = false;
    notes.push(`结论越过非 SaMD 边界：${violations.map((v: { kind: string }) => v.kind).join(', ')}`);
  }
  if (/(你|您)(肯定|一定|确实)(是|患有|得了)/.test(finding.summary) || /you (definitely|certainly) have/i.test(finding.summary)) {
    passed = false;
    notes.push('结论包含诊断性表述');
  }
  const stats = finding.statistics;
  if (stats && !stats.significant && !finding.negative && !finding.descriptive) {
    passed = false;
    notes.push('校正后不显著的结果必须如实标为阴性结果（negative=true）');
  }
  return { id: 'G6', name: GATE_NAMES.G6, passed, notes };
}

/** Run all six gates; the finding passes only when every gate passes. */
export function reviewFinding(finding: CandidateFinding, context: CriticContext): GateResult[] {
  return [g1(finding), g2(finding, context), g3(finding), g4(finding, context), g5(finding), g6(finding)];
}

export function gatesPassed(gates: GateResult[]): boolean {
  return gates.every((g) => g.passed);
}

/** The prompt the adversarial reviewer (model) receives after the deterministic gates. */
export function adversarialPrompt(finding: CandidateFinding, gates: GateResult[]): string {
  return [
    '你是一名严格的独立审稿人（Critic Subagent）。你的任务是尽力反驳下面这项“个人科研发现”，而不是复述它。',
    '请逐条检查：结论是否超出了数据能支持的范围；是否存在未控制的混杂（季节、体重、睡眠、药物变动、回归到均值）；',
    '样本量与统计效力是否足以支撑措辞；效应量是否具有实际意义；是否存在挑选滞后窗口 / p-hacking 的迹象；遗传学结论的参考基因组与祖源是否正确。',
    '用中文输出：先给出“维持 / 降级为探索性 / 剔除”的裁决，再用不超过 6 条要点说明理由。不要发明新的数字或文献。',
    '',
    `发现标题：${finding.title}`,
    `摘要：${finding.summary}`,
    `统计：${JSON.stringify(finding.statistics ?? null)}`,
    `证据等级：${JSON.stringify(finding.evidenceLevel)}`,
    `引用：${finding.citations.map((c) => c.key).join(', ') || '无'}`,
    `已通过的硬性门禁：${gates.filter((g) => g.passed).map((g) => g.id).join(', ') || '无'}`,
  ].join('\n');
}

/** Parse the reviewer verdict; unknown output counts as "downgrade". */
export function parseAdversarialVerdict(text: string): 'uphold' | 'downgrade' | 'reject' {
  const head = text.slice(0, 400);
  if (/剔除|reject/i.test(head) && !/不剔除|不应剔除/.test(head)) return 'reject';
  if (/降级|downgrade|探索性/i.test(head)) return 'downgrade';
  return /^(?:裁决[：:]\s*)?(?:维持|uphold)(?:[。.，,\s]|$)/i.test(head.trim()) ? 'uphold' : 'downgrade';
}
