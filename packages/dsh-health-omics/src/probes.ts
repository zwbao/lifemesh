/**
 * Deterministic omics probes (docs/03 §3 `stage1_omics_probes`, §4.1 step 2).
 *
 * Each clause is answered PASS / FAIL / INDETERMINATE from the local encrypted
 * store only. Missing data is INDETERMINATE, never a silent FAIL: a vault that
 * simply has no test for a gene must not be treated as "does not carry it".
 */
import type { IndexedVariantRecord, OmicsDatasetRecord, QuantitativeFeatureRecord } from '@lifemesh/dsh-health-core/contracts';

export type ProbeOutcome = 'PASS' | 'FAIL' | 'INDETERMINATE';
export type ProbeType =
  | 'modality_exists'
  | 'variant_exact'
  | 'gene_pathogenic'
  | 'region_coverage'
  | 'quantitative_feature_range'
  | 'pgx_phenotype'
  | 'hla_allele';

export interface ProbeClause {
  probe_id: string;
  probe_type: ProbeType;
  modality?: string;
  min_coverage_x?: number;
  reference_genome?: string;
  chrom?: string;
  pos_start?: number;
  pos_end?: number;
  gene_symbol?: string;
  rsid?: string;
  hgvs_p_list?: string[];
  feature_domain?: string;
  feature_id?: string;
  min_value?: number;
  max_value?: number;
  allowed_categories?: string[];
  negate?: boolean;
}

export interface ProbeSpec {
  logic_operator: 'AND' | 'OR';
  clauses: ProbeClause[];
}

export interface ProbeClauseEvidence {
  probe_id: string;
  probe_type: ProbeType;
  outcome: ProbeOutcome;
  reason: string;
  matches?: Array<Record<string, unknown>>;
}

export interface ProbeDependencies {
  datasets(profileId: string, modality?: string): Promise<OmicsDatasetRecord[]>;
  /** Index lookup (`omics_variants_index`): milliseconds, GRCh38 coordinates. */
  indexedVariants(query: { profileId: string; genes?: string[]; rsids?: string[]; regions?: string[] }): Promise<IndexedVariantRecord[]>;
  features(profileId: string, domain?: string, featureIds?: string[]): Promise<QuantitativeFeatureRecord[]>;
  /** Slice the encrypted raw file when a site is not in the index. Returns undefined when no dataset covers the region. */
  sliceVariants(profileId: string, regions: string[]): Promise<Array<{ chrom: string; pos: number; ref: string; alt: string; genotype: string; readDepth?: number; rsid?: string }> | undefined>;
}

const PATHOGENIC = new Set(['pathogenic', 'likely_pathogenic', 'pathogenic/likely_pathogenic']);
export const MAX_PROBE_VARIANTS = 50;

export function isPathogenic(clnsig: string | undefined): boolean {
  return !!clnsig && PATHOGENIC.has(clnsig.trim().toLowerCase().replaceAll(' ', '_'));
}

export function isReferenceGenotype(genotype: string | undefined): boolean {
  return !!genotype && /^0([/|]0)?$/.test(genotype);
}

export function isNoCall(genotype: string | undefined): boolean {
  // Only complete haploid or diploid calls for a single ALT can be interpreted here.
  return !genotype || !/^[01]([/|][01])?$/.test(genotype);
}

export function parseRegion(region: string) {
  const match = /^(?:chr)?([1-9]|1\d|2[0-2]|X|Y|MT?):(\d+)(?:-(\d+))?$/i.exec(region);
  if (!match) return undefined;
  const chrom = 'chr' + match[1]!.toUpperCase().replace('MT', 'M');
  const start = Number(match[2]), end = Number(match[3] ?? match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end >= 2 ** 31) return undefined;
  return { chrom, start, end, region: chrom + ':' + start + '-' + end };
}

export function inRegion(chrom: string, pos: number, region: NonNullable<ReturnType<typeof parseRegion>>) {
  return parseRegion(chrom + ':' + pos)?.chrom === region.chrom && pos >= region.start && pos <= region.end;
}

export function verifiedIndex(dataset: OmicsDatasetRecord) {
  return dataset.indexedStatus === 'ready' && dataset.referenceGenome === 'GRCh38' &&
    dataset.qcMetrics?.source_genome === 'GRCh38' && dataset.qcMetrics.sample_count === 1 &&
    dataset.qcMetrics.liftover_applied === false;
}

function flip(outcome: ProbeOutcome, negate: boolean | undefined): ProbeOutcome {
  if (!negate || outcome === 'INDETERMINATE') return outcome;
  return outcome === 'PASS' ? 'FAIL' : 'PASS';
}

/** Validate the shape of a probe spec coming from a signed Demand Manifest. */
export function validateProbeSpec(spec: unknown): string[] {
  const issues: string[] = [];
  if (!spec || typeof spec !== 'object') return ['stage1_omics_probes must be an object'];
  const s = spec as Partial<ProbeSpec>;
  if (s.logic_operator !== 'AND' && s.logic_operator !== 'OR') issues.push('logic_operator must be AND or OR');
  if (!Array.isArray(s.clauses) || !s.clauses.length) issues.push('clauses must be a nonempty array');
  else {
    s.clauses.forEach((clause, i) => {
      if (!clause || typeof clause !== 'object') return issues.push(`clauses[${i}] must be an object`);
      if (typeof clause.negate !== 'undefined' && typeof clause.negate !== 'boolean') issues.push('negate must be boolean');
      for (const key of ['modality','chrom','gene_symbol','rsid','feature_domain','feature_id'] as const) {
        if (clause[key] !== undefined && (typeof clause[key] !== 'string' || !clause[key]!.trim())) issues.push('invalid ' + key);
      }
      for (const list of [clause.allowed_categories,clause.hgvs_p_list]) {
        if (list !== undefined && (!Array.isArray(list) || !list.length || list.some((v) => typeof v !== 'string' || !v.trim()))) issues.push('invalid probe categories');
      }
      if (clause.min_coverage_x !== undefined && (!Number.isFinite(clause.min_coverage_x) || clause.min_coverage_x < 0)) issues.push('invalid min_coverage_x');
      if (clause.chrom !== undefined || clause.pos_start !== undefined || clause.pos_end !== undefined) {
        if (!Number.isSafeInteger(clause.pos_start) || (clause.pos_end !== undefined && !Number.isSafeInteger(clause.pos_end)) ||
            !parseRegion(clause.chrom + ':' + clause.pos_start + '-' + (clause.pos_end ?? clause.pos_start))) issues.push('invalid probe region');
      }
      if (typeof clause.probe_id !== 'string' || !clause.probe_id.trim()) issues.push(`clauses[${i}].probe_id is required`);
      const types: ProbeType[] = ['modality_exists', 'variant_exact', 'gene_pathogenic', 'region_coverage', 'quantitative_feature_range', 'pgx_phenotype', 'hla_allele'];
      if (!types.includes(clause.probe_type)) issues.push(`clauses[${i}].probe_type "${String(clause.probe_type)}" is not one of ${types.join(', ')}`);
      if (clause.reference_genome !== undefined && clause.reference_genome !== 'GRCh38') issues.push(`clauses[${i}]: probes must use GRCh38 coordinates`);
    });
  }
  return issues;
}

async function evaluateClause(profileId: string, clause: ProbeClause, deps: ProbeDependencies): Promise<ProbeClauseEvidence> {
  const base = { probe_id: clause.probe_id, probe_type: clause.probe_type };
  const unknown = (reason: string): ProbeClauseEvidence => ({ ...base, outcome: 'INDETERMINATE', reason });
  const result = (pass: boolean, reason: string, matches: Array<Record<string, unknown>>): ProbeClauseEvidence =>
    ({ ...base, outcome: flip(pass ? 'PASS' : 'FAIL', clause.negate), reason, matches });
  if (clause.probe_type === 'region_coverage') return unknown('Dataset mean depth cannot establish coverage across a region');
  if (clause.probe_type === 'quantitative_feature_range') return unknown('The probe does not specify a comparable unit, method and sampling context');
  const datasets = (await deps.datasets(profileId, clause.modality)).filter((d) => d.profileId === profileId &&
    d.indexedStatus === 'ready' && (!clause.modality || d.omicsModality === clause.modality) &&
    (!clause.reference_genome || d.referenceGenome === clause.reference_genome));
  if (!datasets.length) return unknown('No matching ready dataset for this profile');
  if (clause.probe_type === 'modality_exists') {
    if (!clause.modality) return unknown('No modality specified');
    if (clause.min_coverage_x === undefined) return result(true, 'Dataset present', [{ datasetId: datasets[0]!.datasetId }]);
    const measured = datasets.filter((d) => Number.isFinite(d.meanCoverageX) && d.meanCoverageX! >= 0 && !d.qcMetrics?.coverage_note);
    const best = measured.sort((a,b) => b.meanCoverageX! - a.meanCoverageX!)[0];
    if (!best || (best.meanCoverageX! < clause.min_coverage_x && measured.length < datasets.length)) return unknown('Dataset coverage is incomplete');
    return result(best.meanCoverageX! >= clause.min_coverage_x, 'Measured dataset mean coverage', [{ datasetId: best.datasetId, meanCoverageX: best.meanCoverageX }]);
  }
  if (clause.probe_type === 'pgx_phenotype' || clause.probe_type === 'hla_allele') {
    const domain = clause.probe_type === 'pgx_phenotype' ? 'pgx_star_allele' : 'hla_type';
    const gene = (clause.feature_id ?? clause.gene_symbol)?.toUpperCase();
    if (!gene || !clause.allowed_categories?.length || (clause.feature_domain && clause.feature_domain !== domain)) return unknown('Missing or incompatible feature constraints');
    const features = (await deps.features(profileId, domain, [gene])).filter((f) => f.profileId === profileId &&
      datasets.some((d) => d.datasetId === f.datasetId) && f.featureDomain === domain && f.featureId.toUpperCase() === gene &&
      f.metadata?.source !== 'autoresearch');
    const categories = new Set(features.map((f) => f.categoricalValue?.trim().toUpperCase()));
    const [category] = categories;
    if (!category || categories.size !== 1 || ['UNKNOWN','INDETERMINATE','N/A','.'].includes(category)) return unknown('No unambiguous recorded category');
    const tokens = category.split('/').map((t) => t.startsWith(gene + '*') ? t.slice(gene.length) : t);
    if (tokens.some((t) => !t || t === '.')) return unknown('Incomplete category');
    const hit = clause.allowed_categories.some((c) => category === c.toUpperCase() || tokens.includes(c.toUpperCase()));
    return result(hit, 'Exact recorded category or allele comparison', [{ featureId: gene, categoricalValue: category }]);
  }
  const verified = datasets.filter(verifiedIndex);
  if (verified.length !== 1 || datasets.some((d) => d.tiledbArrayUri && !verifiedIndex(d))) return unknown('One unambiguous verified single-sample GRCh38 index is required');
  const geneProbe = clause.probe_type === 'gene_pathogenic';
  const gene = clause.gene_symbol?.toUpperCase();
  const region = clause.chrom ? parseRegion(clause.chrom + ':' + clause.pos_start + '-' + (clause.pos_end ?? clause.pos_start)) : undefined;
  if (geneProbe ? !gene : (!clause.rsid && !region)) return unknown('Missing genomic identifier');
  const rows = await deps.indexedVariants({ profileId, ...(gene ? { genes: [gene] } : {}),
    ...(clause.rsid ? { rsids: [clause.rsid] } : {}), ...(region ? { regions: [region.region] } : {}) });
  if (rows.length > MAX_PROBE_VARIANTS) return unknown('Variant selection exceeds the evidence limit');
  let candidates = rows.filter((v) => v.profileId === profileId && v.referenceGenome === 'GRCh38' &&
    verified.some((d) => d.datasetId === v.datasetId));
  if (!candidates.length && region && !gene && !clause.hgvs_p_list && !clause.modality) {
    const extra = await deps.sliceVariants(profileId, [region.region]);
    if (extra && extra.length > MAX_PROBE_VARIANTS) return unknown('Variant selection exceeds the evidence limit');
    candidates = (extra ?? []).map((v) => ({ ...v, profileId, variantUid: '', datasetId: '', updatedAt: '',
      referenceGenome: 'GRCh38', refAllele: v.ref, altAllele: v.alt }));
  }
  candidates = candidates.filter((v) => (!region || inRegion(v.chrom, v.pos, region)) &&
    (!clause.rsid || v.rsid === clause.rsid) && (!gene || v.geneSymbol?.toUpperCase() === gene) &&
    (!clause.hgvs_p_list || (!!v.hgvsP && clause.hgvs_p_list.includes(v.hgvsP))));
  if (!candidates.length || candidates.some((v) => isNoCall(v.genotype) || !v.altAllele || v.altAllele.includes(',') ||
      (clause.min_coverage_x !== undefined && (!Number.isSafeInteger(v.readDepth) || v.readDepth! < clause.min_coverage_x)))) {
    return unknown('No complete matching genotype with the requested depth');
  }
  const loci = new Map<string, string>();
  for (const v of candidates) {
    const key = [parseRegion(v.chrom + ':' + v.pos)?.chrom, v.pos, v.refAllele, v.altAllele].join(':');
    const dosage = v.genotype.split(/[/|]/).sort().join('/');
    if (loci.has(key) && loci.get(key) !== dosage) return unknown('Conflicting genotype observations');
    loci.set(key, dosage);
  }
  if (geneProbe) {
    const pathogenic = candidates.filter((v) => isPathogenic(v.clinvarClnsig) && !isReferenceGenotype(v.genotype));
    if (!pathogenic.length) return unknown('A partial index cannot establish absence of pathogenic variants');
    return result(true, 'Recorded pathogenic or likely pathogenic annotation', pathogenic.slice(0, 3).map((v) =>
      ({ hgvsP: v.hgvsP ?? null, clinvarClnsig: v.clinvarClnsig, genotype: v.genotype })));
  }
  if (loci.size !== 1) return unknown('Selection does not identify a single variant');
  const v = candidates[0]!;
  return result(!isReferenceGenotype(v.genotype), 'Complete matching genotype', [{ chrom: v.chrom, pos: v.pos,
    ref: v.refAllele, alt: v.altAllele, genotype: v.genotype, readDepth: v.readDepth ?? null }]);
}

/** Evaluate every clause and combine them with the manifest's logic operator. */
export async function evaluateProbes(profileId: string, spec: ProbeSpec, deps: ProbeDependencies): Promise<{ verdict: ProbeOutcome; clauses: ProbeClauseEvidence[] }> {
  if (validateProbeSpec(spec).length) return { verdict: 'INDETERMINATE', clauses: [] };
  const clauses: ProbeClauseEvidence[] = [];
  for (const clause of spec.clauses) clauses.push(await evaluateClause(profileId, clause, deps));
  const outcomes = clauses.map((c) => c.outcome);
  const verdict: ProbeOutcome = spec.logic_operator === 'OR' ? (outcomes.includes('PASS') ? 'PASS' : outcomes.includes('INDETERMINATE') ? 'INDETERMINATE' : 'FAIL') : (outcomes.includes('FAIL') ? 'FAIL' : outcomes.includes('INDETERMINATE') ? 'INDETERMINATE' : 'PASS');
  return { verdict, clauses };
}
