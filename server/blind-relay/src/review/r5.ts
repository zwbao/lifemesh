/**
 * R5 — semantic similarity query budget (docs/03 §2.1 R5): stops an organisation
 * from probing the vault with a series of near-identical demands that differ in
 * one condition (differential / intersection attacks). New demands are embedded
 * (hashed word + CJK bigram vectors, sublinear TF) and compared with the same
 * organisation's submissions of the last 30 days; eligibility trees are diffed
 * structurally so "age 40–50 → 41–50" is recognised as a one-condition tweak.
 */
import { createHash } from 'node:crypto';
import type { DemandManifest, OmicsProbeClause } from '@lifemesh/dsh-health-core/contracts';
import type { ReviewDecision, SubmissionRecord } from '../store/types.ts';
import { walkElm, type ElmNode } from './r3.ts';

const DIMENSIONS = 1024;

type Vector = Float64Array;

function hashToken(token: string): number {
  const digest = createHash('sha1').update(token).digest();
  return digest.readUInt32BE(0) % DIMENSIONS;
}

/** Latin words, CJK bigrams and clinical codes (LOINC, ICD) of a text. */
export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const word of text.toLowerCase().match(/[a-z][a-z0-9_-]{1,}|[a-z]\d{1,3}\.?\d{0,3}|\d{4,5}-\d|[a-z]{2,}[- ]?\d{6,}/g) ?? []) out.push(word);
  const cjk = text.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const run of cjk) for (let i = 0; i + 1 < run.length; i += 1) out.push(run.slice(i, i + 2));
  return out;
}

/** Sublinear-TF hashed bag of tokens, L2-normalised. */
export function embed(text: string): Vector {
  const vector = new Float64Array(DIMENSIONS);
  const counts = new Map<number, number>();
  for (const token of tokens(text)) counts.set(hashToken(token), (counts.get(hashToken(token)) ?? 0) + 1);
  for (const [index, count] of counts) vector[index] = 1 + Math.log(count);
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return norm ? vector.map((value) => value / norm) : vector;
}

export function cosine(a: Vector, b: Vector): number {
  let sum = 0;
  for (let i = 0; i < DIMENSIONS; i += 1) sum += a[i]! * b[i]!;
  return sum;
}

function manifestText(manifest: DemandManifest): string {
  return [manifest.title.en, manifest.title.zh ?? '', manifest.summary_markdown.en, manifest.summary_markdown.zh ?? '', ...manifest.eligibility.stage2_llm_criteria.map((c) => `${c.type} ${c.text}`)].join('\n');
}

function probeKey(probe: OmicsProbeClause): string {
  return JSON.stringify(Object.entries(probe).filter(([key]) => key !== 'probe_id').sort(([a], [b]) => a.localeCompare(b)));
}

const codeKey = (code: ElmNode): string => {
  const system = code['system'];
  const systemName = typeof system === 'string' ? system : String((system as { name?: unknown } | undefined)?.name ?? '');
  return `${systemName}|${String(code['code'] ?? '')}`;
};

/**
 * `(path | operator) → values` extracted from every comparison in the ELM tree, plus the code list of
 * every coded retrieve: the fingerprint of a CQL query's bounds. A demand that swaps one condition code
 * or nudges one bound changes exactly one entry.
 */
export function cqlBounds(elm: Record<string, unknown>): Map<string, Set<string>> {
  const bounds = new Map<string, Set<string>>();
  const comparisons = new Set(['Greater', 'GreaterOrEqual', 'Less', 'LessOrEqual', 'Equal', 'NotEqual', 'In', 'Between', 'Equivalent', 'Matches', 'Contains', 'Starts', 'Ends']);
  walkElm(elm as ElmNode, (node) => {
    if (node.type === 'Retrieve') {
      const resource = String(node['dataType'] ?? '').replace(/^\{[^}]*\}/, '');
      const codes = new Set<string>();
      walkElm(node, (child) => {
        if (child.type === 'Code') codes.add(codeKey(child));
      });
      if (codes.size) bounds.set(`codes|${resource}`, codes);
      return;
    }
    if (!node.type || !comparisons.has(node.type)) return;
    const properties: string[] = [];
    const values: string[] = [];
    walkElm(node, (child) => {
      if (child.type === 'Property') properties.push(String(child['path']));
      if (child.type === 'Quantity') values.push(`${child['value']}${child['unit'] ?? ''}`);
      if (child.type === 'Literal' && typeof child['value'] !== 'object') values.push(String(child['value']));
      if (child.type === 'CodeRef' || child.type === 'ConceptRef') values.push(String(child['name'] ?? child['id'] ?? ''));
      if (child.type === 'Code') values.push(codeKey(child));
    });
    const key = properties.length ? `${properties.join('.')}|${node.type}` : node.type;
    const set = bounds.get(key) ?? new Set<string>();
    for (const value of values) set.add(value);
    bounds.set(key, set);
  });
  return bounds;
}

/** Number of eligibility elements that differ between two demands (criteria, probes, CQL bounds). */
export function structuralDiff(a: DemandManifest, b: DemandManifest): number {
  let changed = 0;
  const criteriaA = a.eligibility.stage2_llm_criteria.map((c) => embed(`${c.type} ${c.text}`));
  const usedB = new Set<number>();
  for (const vector of criteriaA) {
    let best = -1;
    let bestScore = 0;
    b.eligibility.stage2_llm_criteria.forEach((c, index) => {
      if (usedB.has(index)) return;
      const score = cosine(vector, embed(`${c.type} ${c.text}`));
      if (score > bestScore) {
        bestScore = score;
        best = index;
      }
    });
    if (best >= 0 && bestScore >= 0.92) usedB.add(best);
    else changed += 1;
  }
  changed += b.eligibility.stage2_llm_criteria.length - usedB.size;
  const probesA = new Set(a.eligibility.stage1_omics_probes.clauses.map(probeKey));
  const probesB = new Set(b.eligibility.stage1_omics_probes.clauses.map(probeKey));
  for (const key of probesA) if (!probesB.has(key)) changed += 1;
  for (const key of probesB) if (!probesA.has(key)) changed += 1;
  const boundsA = cqlBounds(a.eligibility.stage1_cql_elm);
  const boundsB = cqlBounds(b.eligibility.stage1_cql_elm);
  const keys = new Set([...boundsA.keys(), ...boundsB.keys()]);
  for (const key of keys) {
    const left = [...(boundsA.get(key) ?? [])].sort().join('|');
    const right = [...(boundsB.get(key) ?? [])].sort().join('|');
    if (left !== right) changed += 1;
  }
  return changed;
}

export interface R5Input {
  manifest: DemandManifest;
  /** The organisation's published demands of the window (rejected or returned drafts never reached the vault). */
  history: SubmissionRecord[];
  /** The organisation's current freeze (ISO) from the registry, when still active. */
  frozenUntil?: string;
  now: Date;
  windowDays: number;
  semanticThreshold: number;
  maxSimilarSubmissions: number;
}

export function reviewR5(input: R5Input): ReviewDecision & { freeze: boolean; freezeUntil?: string } {
  const { manifest, history, now } = input;
  const since = new Date(now.getTime() - input.windowDays * 86_400_000).toISOString();
  const recent = history.filter((record) => record.demand_id !== manifest.demand_id && record.created_at >= since);
  const reasons: string[] = [];
  const details: Record<string, unknown> = { window_days: input.windowDays, compared: recent.length };

  if (input.frozenUntil && new Date(input.frozenUntil) > now) {
    return { rule: 'R5', outcome: 'freeze', reasons: [`机构可行性查询额度已冻结至 ${input.frozenUntil}`], details: { ...details, frozen_until: input.frozenUntil }, freeze: false };
  }

  const vector = embed(manifestText(manifest));
  const probes = recent.map((record) => {
    const similarity = cosine(vector, embed(manifestText(record.manifest)));
    // The eligibility tree is what a probe actually varies, so it is diffed regardless of how the prose was reworded.
    const changed = structuralDiff(record.manifest, manifest);
    return { demand_id: record.demand_id, created_at: record.created_at, similarity: Number(similarity.toFixed(4)), changed_conditions: changed };
  });
  // "Age 40–50 → 41–50": same query to a reader, one bound moved.
  const tweaks = probes.filter((probe) => probe.similarity >= input.semanticThreshold && probe.changed_conditions === 1);
  // The very same demand under a new id: not a probe, but it must not be published twice either.
  const duplicates = probes.filter((probe) => probe.similarity >= input.semanticThreshold && probe.changed_conditions === 0);
  const dense = probes.filter((probe) => probe.similarity >= input.semanticThreshold).length;
  details.most_similar = probes.sort((a, b) => b.similarity - a.similarity).slice(0, 5);
  if (tweaks.length) {
    reasons.push(`疑似差分/交集探测：与 ${tweaks.map((t) => t.demand_id).join('、')} 语义相似度 ≥ ${input.semanticThreshold} 且仅微调 1 个条件`);
    return { rule: 'R5', outcome: 'freeze', reasons, details, freeze: true };
  }
  if (duplicates.length) {
    reasons.push(`与已发布需求 ${duplicates.map((d) => d.demand_id).join('、')} 的入排条件完全相同：重复需求不得再次发布`);
    return { rule: 'R5', outcome: 'return_for_edit', reasons, details, freeze: false };
  }
  if (dense >= input.maxSimilarSubmissions) {
    reasons.push(`${input.windowDays} 天内已发布 ${dense} 条高度相似需求，超过阈值 ${input.maxSimilarSubmissions}：熔断并冻结该机构可行性查询额度`);
    return { rule: 'R5', outcome: 'freeze', reasons, details, freeze: true };
  }
  return { rule: 'R5', outcome: 'pass', reasons, details, freeze: false };
}
