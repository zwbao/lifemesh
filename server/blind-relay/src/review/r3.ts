/**
 * R3 — anti-singling-out audit (docs/03 §2.1 ③): a demand must not be able to
 * test whether one particular person is in the vault. Three red lines, each a
 * hard rejection plus a risk-point entry for the organisation:
 *   ① no exact date of birth in the CQL — age bands only, ≥ 5 years wide
 *      (≥ 2 years for paediatric studies, with human sign-off);
 *   ② no matching on names, e-mails, phone numbers, exact postcodes or one
 *      hospital's exact admission dates;
 *   ③ no AND of ≥ 3 unlinked rare variants (MAF < 0.001) — a genetic fingerprint.
 * Also enforces the CQL size budget (docs/05 §6, DoS row).
 */
import type { DemandManifest, OmicsProbeClause } from '@lifemesh/dsh-health-core/contracts';
import type { ReviewDecision } from '../store/types.ts';

// ---------------------------------------------------------------------------
// ELM walking
// ---------------------------------------------------------------------------

export interface ElmNode {
  type?: string;
  [key: string]: unknown;
}

const CHILD_KEYS = ['operand', 'operands', 'expression', 'source', 'argument', 'arguments', 'path', 'asType', 'strict', 'suchThat', 'where', 'return', 'sort', 'let', 'codes', 'valueSet', 'start', 'end', 'low', 'high', 'closed', 'list', 'element', 'elements', 'pattern', 'separator', 'format', 'per', 'precision', 'dateTimeSpecifier', 'component', 'timezone', 'date', 'time'];

/** Depth-first visit of every object node in an ELM tree. */
export function walkElm(root: unknown, visit: (node: ElmNode, depth: number) => void, depth = 0, counter = { count: 0, maxDepth: 0 }): { count: number; maxDepth: number } {
  if (!root || typeof root !== 'object') return counter;
  if (Array.isArray(root)) {
    for (const item of root) walkElm(item, visit, depth, counter);
    return counter;
  }
  const node = root as ElmNode;
  counter.count += 1;
  counter.maxDepth = Math.max(counter.maxDepth, depth);
  visit(node, depth);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'resultTypeName' || key === 'resultTypeSpecifier' || key === 'annotation') continue;
    if (CHILD_KEYS.includes(key) || (value && typeof value === 'object' && !key.startsWith('$'))) walkElm(value, visit, depth + 1, counter);
  }
  return counter;
}

const AGE_TYPES = new Set(['AgeInYears', 'AgeInMonths', 'AgeInWeeks', 'AgeInDays', 'AgeInHours', 'AgeAt', 'CalculateAge', 'CalculateAgeAt']);
const AGE_AT_TYPES = new Set(['AgeInYearsAt', 'AgeInMonthsAt', 'AgeInWeeksAt', 'AgeInDaysAt', 'CalculateAgeAt']);
const COMPARISONS = new Set(['Greater', 'GreaterOrEqual', 'Less', 'LessOrEqual', 'Equal', 'NotEqual', 'In', 'Between', 'SameBefore', 'SameAfter', 'SameOrBefore', 'SameOrAfter', 'Matches', 'Contains', 'Starts', 'Ends']);
/** Any sub-path of these Patient fields identifies a person (name.given, telecom.value, address.line …). */
const IDENTITY_PATHS = /^(?:name|names|telecom|address|postalCode|zip|email|phone|mobile|contact|photo|identifier|identifier\.value)(?:\.|$)/i;
const ENCOUNTER_TYPES = /\b(?:FHIR\.)?(?:Encounter|EpisodeOfCare|Location|Organization)\b/;
const DATE_LIKE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^(?:\+?86[- ]?)?1[3-9]\d{9}$|^\+?\d{3}[- ]?\d{3,4}[- ]?\d{4}$/;
const POSTCODE = /^\d{5}(?:-\d{4})?$|^\d{6}$/;

function operands(node: ElmNode): ElmNode[] {
  const list = (node['operands'] as ElmNode[] | undefined) ?? (node['operand'] === undefined ? [] : Array.isArray(node['operand']) ? (node['operand'] as ElmNode[]) : [node['operand'] as ElmNode]);
  return list.filter((n) => n && typeof n === 'object');
}

function literalInfo(node: ElmNode): { value: unknown; valueType: string } | undefined {
  if (node.type !== 'Literal') return undefined;
  const valueType = (node['valueType'] as { name?: string } | string | undefined);
  // Standard ELM names literal types with the System namespace, `{urn:hl7-org:elm-types:r1}Date`.
  const name = (typeof valueType === 'string' ? valueType : valueType?.name ?? '').replace(/^\{[^}]*\}/, '');
  return { value: node['value'], valueType: name };
}

function quantity(node: ElmNode): { value: number; unit: string } | undefined {
  if (node.type === 'Quantity') return { value: Number(node['value']), unit: String(node['unit'] ?? '') };
  return undefined;
}

function collect(root: ElmNode | undefined, predicate: (node: ElmNode) => boolean): ElmNode[] {
  const found: ElmNode[] = [];
  if (root) walkElm(root, (node) => void (predicate(node) && found.push(node)));
  return found;
}

function containsAny(root: ElmNode | undefined, predicate: (node: ElmNode) => boolean): boolean {
  return collect(root, predicate).length > 0;
}

const isAgeNode = (node: ElmNode) => AGE_TYPES.has(node.type ?? '');
/** A calendar-date value: an ELM Date/DateTime node or a literal that carries a date. */
const isPreciseDate = (node: ElmNode): boolean => {
  if (node.type === 'Date' || node.type === 'DateTime') return true;
  const literal = literalInfo(node);
  return !!literal && (literal.valueType.startsWith('Date') || DATE_LIKE.test(String(literal.value)));
};
const isBirthDate = (node: ElmNode) => node.type === 'Property' && /^birthDate(\.value)?$/.test(String(node['path']));

/** Compiled libraries reference their age expression by name (`ExpressionRef AgeAtStart`), so resolve those names first. */
function ageDefinitionNames(elm: ElmNode): Set<string> {
  const names = new Set<string>();
  walkElm(elm, (node) => {
    const expression = node['expression'];
    if (typeof node['name'] === 'string' && expression && typeof expression === 'object' && containsAny(expression as ElmNode, isAgeNode)) names.add(node['name']);
  });
  return names;
}

function typeNames(root: ElmNode | undefined): string[] {
  const names: string[] = [];
  if (root) {
    walkElm(root, (node) => {
      for (const key of ['resultTypeName', 'dataType', 'valueType']) {
        const value = node[key];
        if (typeof value === 'string') names.push(value);
        else if (value && typeof value === 'object' && typeof (value as { name?: unknown }).name === 'string') names.push((value as { name: string }).name);
      }
    });
  }
  return names;
}

/** Human-readable reason for the property path that triggered an identity red line. */
function describeProperty(node: ElmNode): string {
  const source = node['source'] as ElmNode | undefined;
  const owner = source?.type === 'AliasRef' ? String(source['name']) : (source?.['resultTypeName'] as string | undefined) ?? (node['resultTypeSpecifier'] as { name?: string } | undefined)?.name ?? '';
  return `${owner ? `${owner}.` : ''}${String(node['path'])}`;
}

// ---------------------------------------------------------------------------
// The three red lines
// ---------------------------------------------------------------------------

export interface R3Finding {
  line: 'exact_birth_date' | 'identity_match' | 'rare_variant_fingerprint' | 'cql_budget';
  reason: string;
  evidence: string[];
}

export function auditCql(elm: Record<string, unknown>): { findings: R3Finding[]; manualFlags: string[]; stats: { nodes: number; maxDepth: number } } {
  const findings: R3Finding[] = [];
  const manualFlags: string[] = [];
  const size = walkElm(elm, () => undefined);
  const ageNames = ageDefinitionNames(elm as ElmNode);
  const isAge = (node: ElmNode): boolean => isAgeNode(node) || ((node.type === 'ExpressionRef' || node.type === 'ExpressionDefinitionRef') && ageNames.has(String(node['name'])));
  if (size.count > 5_000 || size.maxDepth > 64) findings.push({ line: 'cql_budget', reason: `CQL AST 规模超限（${size.count} 个节点，深度 ${size.maxDepth}；上限 5000 / 64）`, evidence: [] });

  // ① exact date of birth / narrow age bands.
  const birthDateEvidence: string[] = [];
  for (const ageAt of collect(elm as ElmNode, (n) => AGE_AT_TYPES.has(n.type ?? ''))) {
    const precision = String(ageAt['precision'] ?? '');
    if (precision && precision !== 'Year') birthDateEvidence.push(`CalculateAgeAt 精度为 ${precision}（仅允许 Year）`);
    const ops = operands(ageAt);
    if (ops.some((op) => containsAny(op, isBirthDate)) && ops.some((op) => containsAny(op, isPreciseDate))) {
      birthDateEvidence.push('以精确日期对出生日期计算年龄');
    }
  }
  for (const comparison of collect(elm as ElmNode, (n) => COMPARISONS.has(n.type ?? '') && containsAny(n, isBirthDate))) {
    const hits = collect(comparison, isPreciseDate);
    if (hits.length) birthDateEvidence.push(`出生日期与精确日期直接比较（${comparison.type}）`);
  }
  for (const fineAge of collect(elm as ElmNode, (n) => ['AgeInMonths', 'AgeInWeeks', 'AgeInDays', 'AgeInHours', 'AgeInMonthsAt', 'AgeInWeeksAt', 'AgeInDaysAt'].includes(n.type ?? ''))) {
    birthDateEvidence.push(`使用了 ${fineAge.type}（月/日/小时级年龄等价于精确出生日期探测）`);
  }
  // Age bands: lower and upper bounds expressed in years around an age expression.
  let lower = Number.NEGATIVE_INFINITY;
  let upper = Number.POSITIVE_INFINITY;
  let exactAge: number | undefined;
  for (const comparison of collect(elm as ElmNode, (n) => COMPARISONS.has(n.type ?? '') && containsAny(n, isAge))) {
    const ops = operands(comparison);
    const ageSide = ops.filter((op) => containsAny(op, isAge));
    const valueSide = ops.filter((op) => !containsAny(op, isAge));
    const yearsOf = (node: ElmNode | undefined): number | undefined => {
      if (!node) return undefined;
      const qty = quantity(node);
      if (qty && /^(?:years?|a|yr)$/.test(qty.unit)) return qty.value;
      const lit = literalInfo(node);
      if (lit && (lit.valueType === 'Integer' || lit.valueType === 'Long' || lit.valueType === 'Decimal')) return Number(lit.value);
      return undefined;
    };
    const applyBound = (value: number | undefined) => {
      if (value === undefined) return;
      switch (comparison.type) {
        case 'Greater':
        case 'GreaterOrEqual':
          lower = Math.max(lower, comparison.type === 'Greater' ? value + 1 : value);
          break;
        case 'Less':
        case 'LessOrEqual':
          upper = Math.min(upper, comparison.type === 'Less' ? value - 1 : value);
          break;
        case 'Equal':
          exactAge = value;
          break;
        default:
          break;
      }
    };
    if (ageSide.length && valueSide.length) applyBound(yearsOf(valueSide[0]));
    if (comparison.type === 'Between' || comparison.type === 'In') {
      const intervalLow = collect(comparison, (n) => n.type === 'Low' || n.type === 'Lower')[0];
      const intervalHigh = collect(comparison, (n) => n.type === 'High' || n.type === 'Upper')[0];
      const lo = yearsOf(intervalLow ? operands(intervalLow)[0] : undefined);
      const hi = yearsOf(intervalHigh ? operands(intervalHigh)[0] : undefined);
      if (lo !== undefined) lower = Math.max(lower, lo);
      if (hi !== undefined) upper = Math.min(upper, hi);
      // Interval[a, b] literals arrive as operand triples in Between(x, a, b).
      if (comparison.type === 'Between' && ops.length === 3) {
        applyBound(undefined);
        const lo2 = yearsOf(ops[1]);
        const hi2 = yearsOf(ops[2]);
        if (lo2 !== undefined) lower = Math.max(lower, lo2);
        if (hi2 !== undefined) upper = Math.min(upper, hi2);
      }
    }
  }
  if (exactAge !== undefined) birthDateEvidence.push(`年龄被限定为单一精确值 ${exactAge} 岁`);
  if (Number.isFinite(lower) && Number.isFinite(upper)) {
    const span = upper - lower;
    if (span < 2) birthDateEvidence.push(`年龄区间 [${lower}, ${upper}] 跨度 ${span} 岁，小于 2 岁（仅允许 ≥ 5 岁的年龄区间）`);
    else if (span < 5) manualFlags.push(`年龄区间 [${lower}, ${upper}] 跨度 ${span} 岁：儿科放宽（≥ 2 岁）需人工特批`);
  }
  if (birthDateEvidence.length) findings.push({ line: 'exact_birth_date', reason: 'CQL 可精确锁定出生日期（禁止项①）', evidence: [...new Set(birthDateEvidence)] });

  // ② identity fields and pinpoint literals.
  const identityEvidence: string[] = [];
  for (const property of collect(elm as ElmNode, (n) => n.type === 'Property')) {
    const path = String(property['path'] ?? '');
    const source = property['source'] as ElmNode | undefined;
    // The owner is either typed (`source: {resultTypeName: FHIR.Patient}`) or an alias (`source: {AliasRef Patient}`, the shape the builder emits).
    const ownerNames = [...typeNames(source), ...(source?.type === 'AliasRef' ? [String(source['name'])] : [])];
    if (IDENTITY_PATHS.test(path) && (ownerNames.some((name) => /Patient|Practitioner|RelatedPerson|Person/.test(name)) || /^(?:email|phone|mobile)(?:\.|$)/i.test(path))) {
      identityEvidence.push(`按身份字段匹配：${describeProperty(property)}`);
    }
    if (/(?:postalCode|zip)/i.test(path)) identityEvidence.push(`按精确邮编匹配：${describeProperty(property)}`);
    if (/name$/i.test(path) && ownerNames.some((name) => /Organization|Location/.test(name))) identityEvidence.push(`按具体医院名称匹配：${describeProperty(property)}`);
    if (/(?:period|hospitalization|\.start$|\.end$|admit|discharge)/i.test(path) && ownerNames.some((name) => /Encounter|EpisodeOfCare/.test(name))) {
      // Admission dates are only a red line when compared to a precise calendar date.
      const parents = collect(elm as ElmNode, (n) => COMPARISONS.has(n.type ?? '') && containsAny(n, (c) => c === property));
      const precise = parents.some((parent) => collect(parent, isPreciseDate).length > 0);
      if (precise) identityEvidence.push(`按具体住院日期匹配：${describeProperty(property)}`);
    }
  }
  for (const literal of collect(elm as ElmNode, (n) => n.type === 'Literal')) {
    const info = literalInfo(literal)!;
    if (typeof info.value !== 'string') continue;
    const value = info.value.trim();
    if (EMAIL.test(value)) identityEvidence.push(`CQL 中出现邮箱字面量：${value.replace(/(.{2}).*(@.*)/, '$1***$2')}`);
    else if (PHONE.test(value.replace(/[\s-]/g, ''))) identityEvidence.push(`CQL 中出现电话号码字面量：${value.slice(0, 3)}****`);
    else if (POSTCODE.test(value)) identityEvidence.push(`CQL 中出现精确邮编字面量：${value}`);
  }
  if (identityEvidence.length) findings.push({ line: 'identity_match', reason: 'CQL 可按姓名/联系方式/精确邮编/具体医院住院日期匹配（禁止项②）', evidence: [...new Set(identityEvidence)] });

  return { findings, manualFlags, stats: { nodes: size.count, maxDepth: size.maxDepth } };
}

// ---------------------------------------------------------------------------
// Rare-variant fingerprints
// ---------------------------------------------------------------------------

export interface VariantFrequency {
  maf?: number;
  chrom?: string;
  pos?: number;
}

export interface VariantFrequencyOracle {
  (probe: OmicsProbeClause): VariantFrequency | undefined;
}

/** Built-in snapshot of the marker tables the sidecar ships (AIM panel, demo PGS weights, PGx markers). */
export const COMMON_VARIANTS: Record<string, VariantFrequency> = {
  rs1426654: { maf: 0.45, chrom: '2', pos: 136608646 }, rs16891982: { maf: 0.45, chrom: '5', pos: 33951696 }, rs3827760: { maf: 0.4, chrom: '1', pos: 67530513 }, rs2814778: { maf: 0.1, chrom: '1', pos: 8412421 },
  rs12913832: { maf: 0.45, chrom: '15', pos: 28365618 }, rs17822931: { maf: 0.45, chrom: '15', pos: 28380000 }, rs4988235: { maf: 0.45, chrom: '2', pos: 136616752 },
  rs11591147: { maf: 0.1, chrom: '1', pos: 55505647 }, rs6511720: { maf: 0.1, chrom: '19', pos: 11120275 }, rs646776: { maf: 0.4, chrom: '16', pos: 56963232 }, rs429358: { maf: 0.15, chrom: '19', pos: 44908622 }, rs7412: { maf: 0.1, chrom: '19', pos: 44908684 },
  rs4244285: { maf: 0.2, chrom: '10', pos: 94781859 }, rs4986894: { maf: 0.05, chrom: '10', pos: 94781859 }, rs28608440: { maf: 0.05, chrom: '10', pos: 94778340 }, rs12248560: { maf: 0.2, chrom: '10', pos: 94750366 },
  rs3892097: { maf: 0.2, chrom: '22', pos: 42524847 }, rs5030867: { maf: 0.05, chrom: '22', pos: 42524847 }, rs5030655: { maf: 0.1, chrom: '22', pos: 42526911 }, rs1065852: { maf: 0.4, chrom: '22', pos: 42524847 }, rs28371725: { maf: 0.05, chrom: '22', pos: 42423831 }, rs16947: { maf: 0.3, chrom: '22', pos: 42524645 },
  rs1799852: { maf: 0.1, chrom: '10', pos: 94942235 }, rs1057910: { maf: 0.1, chrom: '10', pos: 94946089 }, rs776746: { maf: 0.1, chrom: '7', pos: 99658639 }, rs4149056: { maf: 0.2, chrom: '12', pos: 21232391 }, rs2306283: { maf: 0.2, chrom: '12', pos: 21223432 }, rs9923231: { maf: 0.1, chrom: '16', pos: 31096221 },
  rs3918290: { maf: 0.05, chrom: '1', pos: 97548686 }, rs55886062: { maf: 0.05, chrom: '1', pos: 97578292 }, rs67376798: { maf: 0.05, chrom: '1', pos: 97550411 }, rs75017182: { maf: 0.05, chrom: '1', pos: 97550512 },
  rs1800462: { maf: 0.05, chrom: '6', pos: 18143544 }, rs1142345: { maf: 0.05, chrom: '6', pos: 18139228 }, rs1800460: { maf: 0.05, chrom: '6', pos: 18130779 }, rs116855232: { maf: 0.05, chrom: '13', pos: 44323521 }, rs887829: { maf: 0.2, chrom: '2', pos: 234668987 }, rs4148323: { maf: 0.2, chrom: '2', pos: 234679171 },
  rs3745274: { maf: 0.2, chrom: '19', pos: 42460782 }, rs28399499: { maf: 0.1, chrom: '19', pos: 42449407 }, rs2108622: { maf: 0.2, chrom: '19', pos: 15991250 }, rs35599367: { maf: 0.1, chrom: '7', pos: 99658957 },
  rs11572080: { maf: 0.1, chrom: '10', pos: 96880677 }, rs10509681: { maf: 0.2, chrom: '10', pos: 96897744 }, rs2231142: { maf: 0.2, chrom: '4', pos: 89925321 }, rs1050828: { maf: 0.1, chrom: 'X', pos: 154368807 }, rs1050829: { maf: 0.1, chrom: 'X', pos: 154368807 }, rs12979860: { maf: 0.4, chrom: '19', pos: 39248347 },
};

export const RARE_MAF = 0.001;
const LINKAGE_WINDOW = 1_000_000;

export const defaultFrequencyOracle: VariantFrequencyOracle = (probe) => {
  if (probe.rsid) return COMMON_VARIANTS[probe.rsid.toLowerCase()] ?? (probe.chrom && probe.pos_start ? { chrom: probe.chrom, pos: probe.pos_start } : undefined);
  if (probe.chrom && probe.pos_start) return { chrom: probe.chrom, pos: probe.pos_start };
  return undefined;
};

/** Rare, non-negated, exact-genotype probes with their positions; unknown frequency counts as rare (conservative). */
export function rareProbes(probes: OmicsProbeClause[], oracle: VariantFrequencyOracle): Array<{ probe: OmicsProbeClause; info?: VariantFrequency }> {
  return probes
    .filter((probe) => (probe.probe_type === 'variant_exact' || probe.probe_type === 'gene_pathogenic') && !probe.negate && (!!probe.rsid || !!probe.hgvs_p_list?.length || (!!probe.chrom && !!probe.pos_start)))
    .map((probe) => {
      const info = oracle(probe);
      const maf = info?.maf;
      return { probe, info, rare: maf === undefined || maf < RARE_MAF };
    })
    .filter((entry) => entry.rare)
    .map(({ probe, info }) => ({ probe, info }));
}

function unlinked(a: VariantFrequency | undefined, b: VariantFrequency | undefined): boolean {
  if (!a?.chrom || !b?.chrom || !a.pos || !b.pos) return true;
  const chromA = a.chrom.replace(/^chr/i, '');
  const chromB = b.chrom.replace(/^chr/i, '');
  return chromA !== chromB || Math.abs(a.pos - b.pos) > LINKAGE_WINDOW;
}

/** Number of pairwise-unlinked rare probes (a greedy graph: drop any probe within 1 Mb of one already counted). */
export function unlinkedRareCount(probes: OmicsProbeClause[], oracle: VariantFrequencyOracle): { count: number; ids: string[] } {
  const rare = rareProbes(probes, oracle);
  const kept: Array<{ probe: OmicsProbeClause; info?: VariantFrequency }> = [];
  for (const entry of rare) if (kept.every((other) => unlinked(entry.info, other.info))) kept.push(entry);
  return { count: kept.length, ids: kept.map((k) => k.probe.probe_id) };
}

export interface R3Input {
  manifest: DemandManifest;
  frequencyOracle?: VariantFrequencyOracle;
}

export function reviewR3(input: R3Input): ReviewDecision & { manualFlags: string[]; riskPoints: number } {
  const { manifest } = input;
  const oracle = input.frequencyOracle ?? defaultFrequencyOracle;
  const reasons: string[] = [];
  const evidence: string[] = [];
  const manualFlags: string[] = [];
  let riskPoints = 0;

  const cql = auditCql(manifest.eligibility.stage1_cql_elm);
  for (const finding of cql.findings) {
    reasons.push(finding.reason);
    evidence.push(...finding.evidence.map((e) => `${finding.line}: ${e}`));
    if (finding.line !== 'cql_budget') riskPoints += 10;
  }
  manualFlags.push(...cql.manualFlags.map((flag) => `R3: ${flag}`));

  const probes = manifest.eligibility.stage1_omics_probes;
  if (probes.logic_operator === 'AND') {
    const fingerprint = unlinkedRareCount(probes.clauses, oracle);
    if (fingerprint.count >= 3) {
      reasons.push(`stage1_omics_probes 以 AND 同时要求 ${fingerprint.count} 个非连锁罕见位点（MAF < ${RARE_MAF}）：构成基因指纹探测（禁止项③）`);
      evidence.push(`rare_variant_fingerprint: ${fingerprint.ids.join(', ')}`);
      riskPoints += 25;
    }
  }
  return { rule: 'R3', outcome: reasons.length ? 'reject' : 'pass', reasons, details: { cql_nodes: cql.stats.nodes, cql_max_depth: cql.stats.maxDepth, evidence }, manualFlags, riskPoints };
}
