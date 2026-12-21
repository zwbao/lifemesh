/**
 * Pharmacogenomics knowledge (docs/02 tool 5/7): star-allele definitions for
 * the CPIC/PharmCAT markers the sidecar indexes, diplotype → phenotype
 * calling with CPIC activity scores, and an abridged CPIC guidance table.
 *
 * Everything here is a built-in snapshot for decision support and
 * prioritisation. The output carries the non-SaMD notice; no row is a
 * prescription.
 */

export type FunctionClass = 'normal' | 'decreased' | 'no' | 'increased' | 'uncertain' | 'tag';

export interface MarkerDef {
  rsid: string;
  gene: string;
  allele: string;
  hgvs: string;
  /** Activity value of one copy (CPIC genotype→phenotype tables). `null` for haplotype tags. */
  activity: number | null;
  function: FunctionClass;
}

export const PGX_MARKERS: MarkerDef[] = [
  // CYP2C19
  { rsid: 'rs4244285', gene: 'CYP2C19', allele: '*2', hgvs: 'c.681G>A', activity: 0, function: 'no' },
  { rsid: 'rs4986894', gene: 'CYP2C19', allele: '*3', hgvs: 'c.636G>A', activity: 0, function: 'no' },
  { rsid: 'rs28608440', gene: 'CYP2C19', allele: '*4', hgvs: 'c.1A>G', activity: 0, function: 'no' },
  { rsid: 'rs12248560', gene: 'CYP2C19', allele: '*17', hgvs: 'c.-3402C>T', activity: 1, function: 'increased' },
  // CYP2C9
  { rsid: 'rs1799852', gene: 'CYP2C9', allele: '*2', hgvs: 'c.430C>T (p.Arg144Cys)', activity: 0.5, function: 'decreased' },
  { rsid: 'rs1057910', gene: 'CYP2C9', allele: '*3', hgvs: 'c.1075A>C (p.Ile359Leu)', activity: 0, function: 'no' },
  // CYP2D6 (SNP-detectable alleles only; *5 deletion and *xN duplications need copy-number calling)
  { rsid: 'rs3892097', gene: 'CYP2D6', allele: '*4', hgvs: 'c.506-1G>A', activity: 0, function: 'no' },
  { rsid: 'rs5030867', gene: 'CYP2D6', allele: '*3', hgvs: 'c.2549del', activity: 0, function: 'no' },
  { rsid: 'rs5030655', gene: 'CYP2D6', allele: '*6', hgvs: 'c.1707del', activity: 0, function: 'no' },
  { rsid: 'rs1065852', gene: 'CYP2D6', allele: '*10', hgvs: 'c.100C>T (p.Pro34Ser)', activity: 0.25, function: 'decreased' },
  { rsid: 'rs28371725', gene: 'CYP2D6', allele: '*41', hgvs: 'c.2988G>A', activity: 0.5, function: 'decreased' },
  { rsid: 'rs16947', gene: 'CYP2D6', allele: '*2', hgvs: 'c.2850C>T (p.Arg296Cys)', activity: 0.5, function: 'tag' },
  { rsid: 'rs1135840', gene: 'CYP2D6', allele: '*2', hgvs: 'c.4180G>C (p.Ser486Thr)', activity: 0.5, function: 'tag' },
  // VKORC1 / CYP4F2
  { rsid: 'rs9923231', gene: 'VKORC1', allele: '-1639A', hgvs: 'c.-1639G>A', activity: 0.5, function: 'decreased' },
  { rsid: 'rs2108622', gene: 'CYP4F2', allele: '*3', hgvs: 'c.1297A>G (p.Val433Met)', activity: null, function: 'uncertain' },
  // CYP3A5 / CYP3A4 / CYP2B6 / CYP2C8
  { rsid: 'rs776746', gene: 'CYP3A5', allele: '*3', hgvs: 'c.6986A>G', activity: 0, function: 'no' },
  { rsid: 'rs35599367', gene: 'CYP3A4', allele: '*22', hgvs: 'c.15389+1G>A', activity: 0.25, function: 'decreased' },
  { rsid: 'rs3745274', gene: 'CYP2B6', allele: '*6', hgvs: 'c.516G>T (p.Gln172His)', activity: 0.3, function: 'decreased' },
  { rsid: 'rs11572080', gene: 'CYP2C8', allele: '*2', hgvs: 'c.805A>T (p.Ile269Phe)', activity: 0.5, function: 'decreased' },
  { rsid: 'rs10509681', gene: 'CYP2C8', allele: '*3', hgvs: 'c.696A>G (p.Arg232Gly)', activity: 0, function: 'no' },
  // SLCO1B1
  { rsid: 'rs4149056', gene: 'SLCO1B1', allele: '*5', hgvs: 'c.521T>C (p.Val174Ala)', activity: 0.5, function: 'decreased' },
  { rsid: 'rs2306283', gene: 'SLCO1B1', allele: '*2', hgvs: 'c.388A>G (p.Asn130Asp)', activity: 1.5, function: 'increased' },
  // TPMT / NUDT15
  { rsid: 'rs1800462', gene: 'TPMT', allele: '*2', hgvs: 'c.238G>C (p.Ala80Pro)', activity: 0.5, function: 'decreased' },
  { rsid: 'rs1800460', gene: 'TPMT', allele: '*3B', hgvs: 'c.460G>A (p.Ala154Thr)', activity: 0.5, function: 'decreased' },
  { rsid: 'rs1142345', gene: 'TPMT', allele: '*3C', hgvs: 'c.719A>G (p.Trp240Cys)', activity: 0, function: 'no' },
  { rsid: 'rs116855232', gene: 'NUDT15', allele: '*3', hgvs: 'c.415C>T (p.Arg139Cys)', activity: 0, function: 'no' },
  // DPYD
  { rsid: 'rs3918290', gene: 'DPYD', allele: '*2A', hgvs: 'c.1905+1G>A', activity: 0, function: 'no' },
  { rsid: 'rs55886062', gene: 'DPYD', allele: '*13', hgvs: 'c.1679T>G (p.Ile560Ser)', activity: 0, function: 'no' },
  { rsid: 'rs75017182', gene: 'DPYD', allele: 'HapB3', hgvs: 'c.1129-5923C>G', activity: 0, function: 'no' },
  { rsid: 'rs67376798', gene: 'DPYD', allele: 'c.2846A>T', hgvs: 'c.2846A>T (p.Asp949Val)', activity: 0.5, function: 'decreased' },
  // UGT1A1 / ABCG2 / G6PD
  { rsid: 'rs887829', gene: 'UGT1A1', allele: '*28', hgvs: 'c.-41_40dup (TA7)', activity: 0.5, function: 'decreased' },
  { rsid: 'rs2231142', gene: 'ABCG2', allele: 'Q141K', hgvs: 'c.421C>A (p.Gln141Lys)', activity: null, function: 'decreased' },
  { rsid: 'rs1050828', gene: 'G6PD', allele: 'Mediterranean', hgvs: 'c.563C>T (p.Ser188Phe)', activity: 0, function: 'no' },
  { rsid: 'rs1050829', gene: 'G6PD', allele: 'Union', hgvs: 'c.202G>A (p.Val68Met)', activity: 0, function: 'no' },
];

export const PGX_RSID_SET: ReadonlySet<string> = new Set(PGX_MARKERS.map((m) => m.rsid));

export interface VariantLike {
  rsid?: string;
  genotype: string;
  geneSymbol?: string;
}

export interface FeatureLike {
  featureDomain: string;
  featureId: string;
  categoricalValue?: string;
  metadata?: Record<string, unknown>;
}

export type PhenotypeCategory = 'PM' | 'IM' | 'NM' | 'RM' | 'UM' | 'EM' | 'poor' | 'intermediate' | 'normal' | 'increased' | 'deficient' | 'variant' | 'positive' | 'negative' | 'unknown';

export interface GeneCall {
  gene: string;
  /** Alleles with copy counts, e.g. `*1/*2`. */
  diplotype: string;
  phenotype: string;
  category: PhenotypeCategory;
  activityScore: number | null;
  evidence: string[];
  /** False when only part of the defining markers could be checked (no CNV calling, missing coverage). */
  complete: boolean;
  limitations: string[];
}

type Genotypes = Map<string, { genotype: string; datasetId?: string }>;

function copiesOf(genotypes: Genotypes, marker: MarkerDef): number {
  const call = genotypes.get(marker.rsid);
  if (!call) return 0;
  const gt = call.genotype.replace(/\|/g, '/').split('/').filter((a) => a && a !== '.' && a !== '0');
  return gt.length; // non-reference allele copies: 0/0 → 0, 0/1 → 1, 1/1 → 2
}

function setDiplotype(call: GeneCall, counts: Array<[string, number]>): void {
  const { diplotype, overflow } = alleleString(counts);
  call.diplotype = diplotype;
  if (overflow) call.limitations.push('more than two allele copies at the typed markers — phase unknown; diplotype approximate');
}

function baseCall(gene: string): GeneCall {
  return { gene, diplotype: '*1/*1', phenotype: 'not assessed', category: 'unknown', activityScore: null, evidence: [], complete: false, limitations: [] };
}

function alleleString(counts: Array<[string, number]>): { diplotype: string; overflow: boolean } {
  const alleles: string[] = [];
  for (const [allele, count] of counts) for (let i = 0; i < count; i++) alleles.push(allele);
  const overflow = alleles.length > 2;
  // Lower allele number first, as in CPIC diplotype notation (*1/*2, *2/*17).
  alleles.sort((a, b) => Number(a.replace(/^\*/, '')) - Number(b.replace(/^\*/, '')));
  if (alleles.length === 0) alleles.push('*1', '*1');
  else if (alleles.length === 1) alleles.push('*1');
  else if (alleles.length > 2) alleles.length = 2;
  return { diplotype: alleles.join('/'), overflow };
}

function scorePhenotype(gene: string, score: number, hasIncreasedAllele: boolean): { phenotype: string; category: PhenotypeCategory } {
  if (gene === 'CYP2D6') {
    if (score === 0) return { phenotype: 'Poor Metabolizer', category: 'PM' };
    if (score < 2) return { phenotype: 'Intermediate Metabolizer', category: 'IM' };
    if (score === 2) return { phenotype: 'Normal Metabolizer', category: 'NM' };
    if (score <= 3) return { phenotype: 'Rapid Metabolizer', category: 'RM' };
    return { phenotype: 'Ultrarapid Metabolizer', category: 'UM' };
  }
  // CYP2C19 / CYP2C9 / CYP2B6 / CYP2C8: 0 → PM, <2 → IM, 2 → NM, *17/*2 (increased) makes a rapid/extensive metabolizer.
  if (gene === 'CYP2C19') {
    if (score === 0) return { phenotype: 'Poor Metabolizer', category: 'PM' };
    if (score < 2) return { phenotype: 'Intermediate Metabolizer', category: 'IM' };
    if (hasIncreasedAllele) return { phenotype: 'Rapid Metabolizer', category: 'RM' };
    return { phenotype: 'Normal Metabolizer', category: 'NM' };
  }
  if (gene === 'CYP2C9') {
    if (score === 0) return { phenotype: 'Poor Metabolizer', category: 'PM' };
    if (score < 2) return { phenotype: 'Intermediate Metabolizer', category: 'IM' };
    return { phenotype: 'Normal Metabolizer', category: 'NM' };
  }
  if (score === 0) return { phenotype: 'Poor Metabolizer', category: 'PM' };
  if (score < 2) return { phenotype: 'Intermediate Metabolizer', category: 'IM' };
  return { phenotype: 'Normal Metabolizer', category: 'NM' };
}

/**
 * Call phenotypes from the profile's indexed variants (GRCh38, dbSNP rsIDs)
 * and, for HLA and other non-SNP traits, from stored quantitative features.
 *
 * A VCF lists variant sites only, so a marker without a row means "homozygous
 * reference" when the profile has an indexed variant dataset — that inference
 * is flagged in `limitations`; without any variant data nothing is inferred.
 */
export function callPhenotypes(variants: VariantLike[], features: FeatureLike[] = [], options: { assumeReferenceWhenAbsent?: boolean } = {}): GeneCall[] {
  const assumeReference = options.assumeReferenceWhenAbsent ?? variants.length > 0;
  const genotypes: Genotypes = new Map();
  for (const variant of variants) {
    if (variant.rsid && PGX_RSID_SET.has(variant.rsid) && !genotypes.has(variant.rsid)) genotypes.set(variant.rsid, { genotype: variant.genotype });
  }
  const genes = [...new Set(PGX_MARKERS.map((m) => m.gene))];
  const calls: GeneCall[] = [];

  for (const gene of genes) {
    const markers = PGX_MARKERS.filter((m) => m.gene === gene);
    const seen = markers.filter((m) => genotypes.has(m.rsid));
    const call = baseCall(gene);
    call.evidence = seen.map((m) => `${m.rsid} ${genotypes.get(m.rsid)!.genotype} (${m.allele})`);
    call.complete = seen.length > 0;
    if (!seen.length) {
      if (!assumeReference) {
        call.phenotype = 'no genotype data';
        calls.push(call);
        continue;
      }
      call.limitations.push('no call at the typed markers — inferred homozygous reference; confirm coverage');
    }
    const counts: Array<[string, number]> = [];
    let score = 2;
    let increased = false;
    if (gene === 'CYP2D6') call.limitations.push('copy-number variants (*5 deletion, *xN duplications) are not called from SNP data');

    if (gene === 'TPMT' || gene === 'NUDT15') {
      for (const marker of seen) {
        const copies = copiesOf(genotypes, marker);
        if (copies) {
          counts.push([marker.allele, copies]);
          score -= copies * (1 - marker.activity!);
        }
      }
      call.activityScore = Math.round(score * 100) / 100;
      setDiplotype(call, counts);
      call.category = score <= 0 ? 'poor' : score < 2 ? 'intermediate' : 'normal';
      call.phenotype = call.category === 'poor' ? 'Poor Function' : call.category === 'intermediate' ? 'Intermediate Function' : 'Normal Function';
      calls.push(call);
      continue;
    }
    if (gene === 'DPYD') {
      let noFunction = 0;
      let decreased = 0;
      for (const marker of seen) {
        const copies = copiesOf(genotypes, marker);
        if (!copies) continue;
        counts.push([marker.allele, copies]);
        if (marker.function === 'no') noFunction += copies;
        else if (marker.function === 'decreased') decreased += copies;
      }
      setDiplotype(call, counts);
      call.category = noFunction + decreased === 0 ? 'normal' : noFunction >= 1 || decreased >= 2 ? 'intermediate' : 'normal';
      call.phenotype = noFunction + decreased === 0 ? 'Normal Function (no variant detected)' : `Intermediate Function — ${noFunction} no-function, ${decreased} decreased-function allele(s)`;
      calls.push(call);
      continue;
    }
    if (gene === 'G6PD') {
      let affected = 0;
      for (const marker of seen) {
        const copies = copiesOf(genotypes, marker);
        if (copies) {
          counts.push([marker.allele, copies]);
          affected += copies;
        }
      }
      if (counts.length) setDiplotype(call, counts); else call.diplotype = 'reference';
      call.category = affected ? 'deficient' : 'normal';
      call.phenotype = affected ? `G6PD deficient / variant (${counts.map(([a, c]) => `${a}×${c}`).join(', ')})` : 'No variant detected at the typed markers';
      call.limitations.push('X-linked: hemizygous males, homozygous/heterozygous females; an enzymatic assay confirms');
      calls.push(call);
      continue;
    }

    // Activity-score genes (CYP2C19, CYP2D6, CYP2C9, CYP3A5, SLCO1B1, VKORC1, …).
    const alleleCounts = new Map<string, number>();
    for (const marker of markers) {
      const copies = copiesOf(genotypes, marker);
      if (!copies) continue;
      if (marker.function === 'tag') {
        // *2 needs both tags: count it once, with the smaller copy number of the pair.
        const partners = markers.filter((m) => m.allele === marker.allele && m.function === 'tag');
        const partnerCopies = Math.min(...partners.map((p) => copiesOf(genotypes, p)));
        if (partnerCopies > 0 && marker === partners[0]) alleleCounts.set(marker.allele, partnerCopies);
        continue;
      }
      alleleCounts.set(marker.allele, (alleleCounts.get(marker.allele) ?? 0) + copies);
    }
    let named = 0;
    let total = 0;
    for (const [allele, copies] of alleleCounts) {
      const definition = markers.find((m) => m.allele === allele)!;
      total += copies * (definition.activity ?? 1);
      named += copies;
      if (definition.function === 'increased') increased = true;
    }
    total += Math.max(0, 2 - named);
    call.activityScore = Math.round(total * 100) / 100;
    setDiplotype(call, [...alleleCounts.entries()]);
    if (gene === 'CYP3A5') {
      const expresserCopies = 2 - (alleleCounts.get('*3') ?? 0);
      call.category = expresserCopies === 2 ? 'EM' : expresserCopies === 1 ? 'IM' : 'PM';
      call.phenotype = call.category === 'EM' ? 'Extensive Metabolizer (expresser)' : call.category === 'IM' ? 'Intermediate Metabolizer (expresser)' : 'Poor Metabolizer (non-expresser)';
    } else if (gene === 'SLCO1B1') {
      call.category = total <= 0.5 ? 'poor' : total < 2 ? 'intermediate' : total > 2 ? 'increased' : 'normal';
      call.phenotype = `${call.category[0]!.toUpperCase()}${call.category.slice(1)} Function`;
    } else if (gene === 'VKORC1') {
      const a = alleleCounts.get('-1639A') ?? 0;
      call.category = 'normal';
      call.phenotype = a === 0 ? '-1639G/G (normal expression)' : a === 1 ? '-1639G/A (intermediate expression)' : '-1639A/A (decreased expression)';
    } else if (gene === 'UGT1A1' || gene === 'ABCG2' || gene === 'CYP4F2' || gene === 'CYP3A4' || gene === 'CYP2C8' || gene === 'CYP2B6') {
      call.category = total === 0 ? 'poor' : total < 2 ? 'intermediate' : 'normal';
      call.phenotype = total === 2 ? 'No variant detected at the typed markers' : `${call.category === 'poor' ? 'Poor' : 'Intermediate'} Function`;
    } else {
      const scored = scorePhenotype(gene, total, increased);
      call.category = scored.category;
      call.phenotype = `${scored.phenotype}${gene === 'CYP2C19' && increased ? ' — *17 increased allele present' : ''}`;
    }
    calls.push(call);
  }

  // HLA and other non-SNP traits come from typed features (e.g. a `hla_type` dataset).
  for (const feature of features) {
    if (feature.featureDomain !== 'hla_type' && feature.featureDomain !== 'pgx_star_allele') continue;
    const gene = String(feature.metadata?.gene ?? feature.featureId.split('*')[0] ?? '');
    const value = feature.categoricalValue ?? '';
    if (!/^HLA-[AB]/.test(gene)) continue;
    calls.push({ gene, diplotype: value, phenotype: value, category: 'positive', activityScore: null, evidence: [`${feature.featureDomain}:${feature.featureId}=${value}`], complete: true, limitations: [] });
  }
  return calls;
}

// ---------------------------------------------------------------------------
// Abridged CPIC guidance (classification per CPIC: Strong / Moderate / Optional).
// ---------------------------------------------------------------------------

export interface PgxGuidanceRow {
  drug: string;
  gene: string;
  /** Category codes or diplotype substrings this row applies to. */
  when: string[];
  classification: 'Strong' | 'Moderate' | 'Optional';
  recommendation: string;
  fdaLabel: boolean;
  source: string;
}

export const CPIC_GUIDANCE: PgxGuidanceRow[] = [
  { drug: 'clopidogrel', gene: 'CYP2C19', when: ['PM'], classification: 'Strong', recommendation: 'Avoid clopidogrel; use prasugrel or ticagrelor if not contraindicated.', fdaLabel: true, source: 'CPIC 2022 clopidogrel guideline; FDA label (CYP2C19 poor metabolizers)' },
  { drug: 'clopidogrel', gene: 'CYP2C19', when: ['RM', '*17'], classification: 'Moderate', recommendation: 'If *17 is present, prefer prasugrel or ticagrelor if not contraindicated; if clopidogrel is used, monitor platelet function where available.', fdaLabel: false, source: 'CPIC 2022 clopidogrel guideline' },
  { drug: 'clopidogrel', gene: 'CYP2C19', when: ['IM'], classification: 'Moderate', recommendation: 'Clopidogrel may be used at the standard dose; assure efficacy depends on the exact diplotype (a *17 carrier falls under the rapid-metabolizer row).', fdaLabel: false, source: 'CPIC 2022 clopidogrel guideline' },
  { drug: 'citalopram', gene: 'CYP2C19', when: ['PM'], classification: 'Strong', recommendation: 'Reduce the maximum dose by 50% (citalopram 20 mg/day).', fdaLabel: true, source: 'CPIC 2015 SSRIs guideline; FDA label' },
  { drug: 'escitalopram', gene: 'CYP2C19', when: ['PM'], classification: 'Strong', recommendation: 'Reduce the maximum dose by 50% (escitalopram 10 mg/day).', fdaLabel: true, source: 'CPIC 2015 SSRIs guideline; FDA label' },
  { drug: 'sertraline', gene: 'CYP2C19', when: ['PM'], classification: 'Strong', recommendation: 'Reduce the maximum dose by 50% (sertraline 50 mg/day) or choose an alternative not dependent on CYP2C19.', fdaLabel: false, source: 'CPIC 2015 SSRIs guideline' },
  { drug: 'citalopram', gene: 'CYP2C19', when: ['IM'], classification: 'Moderate', recommendation: 'Consider a 25% lower maximum dose and titrate to response.', fdaLabel: false, source: 'CPIC 2015 SSRIs guideline' },
  { drug: 'escitalopram', gene: 'CYP2C19', when: ['IM'], classification: 'Moderate', recommendation: 'Consider a 25% lower maximum dose and titrate to response.', fdaLabel: false, source: 'CPIC 2015 SSRIs guideline' },
  { drug: 'sertraline', gene: 'CYP2C19', when: ['IM'], classification: 'Moderate', recommendation: 'Consider a 25% lower maximum dose and titrate to response.', fdaLabel: false, source: 'CPIC 2015 SSRIs guideline' },
  { drug: 'voriconazole', gene: 'CYP2C19', when: ['PM', 'UM', 'RM'], classification: 'Strong', recommendation: 'Avoid voriconazole; choose an alternative antifungal.', fdaLabel: true, source: 'CPIC 2023 voriconazole guideline; FDA label' },
  { drug: 'omeprazole', gene: 'CYP2C19', when: ['RM', 'UM'], classification: 'Optional', recommendation: 'Consider increasing the dose if the response is inadequate.', fdaLabel: false, source: 'CPIC 2017 PPIs guideline' },
  { drug: 'pantoprazole', gene: 'CYP2C19', when: ['RM', 'UM'], classification: 'Optional', recommendation: 'Consider increasing the dose if the response is inadequate.', fdaLabel: false, source: 'CPIC 2017 PPIs guideline' },
  { drug: 'lansoprazole', gene: 'CYP2C19', when: ['RM', 'UM'], classification: 'Optional', recommendation: 'Consider increasing the dose if the response is inadequate.', fdaLabel: false, source: 'CPIC 2017 PPIs guideline' },
  { drug: 'codeine', gene: 'CYP2D6', when: ['PM'], classification: 'Strong', recommendation: 'Avoid codeine; use morphine or a non-opioid analgesic instead.', fdaLabel: true, source: 'CPIC 2021 codeine/tramadol guideline; FDA label' },
  { drug: 'codeine', gene: 'CYP2D6', when: ['IM'], classification: 'Strong', recommendation: 'Avoid codeine because of the high likelihood of inadequate analgesia; if used, titrate cautiously.', fdaLabel: false, source: 'CPIC 2021 codeine/tramadol guideline' },
  { drug: 'codeine', gene: 'CYP2D6', when: ['UM'], classification: 'Strong', recommendation: 'Avoid codeine because of the risk of morphine toxicity.', fdaLabel: true, source: 'CPIC 2021 guideline; FDA label' },
  { drug: 'tramadol', gene: 'CYP2D6', when: ['PM', 'UM'], classification: 'Moderate', recommendation: 'Avoid tramadol if possible; use an alternative not dependent on CYP2D6.', fdaLabel: false, source: 'CPIC 2021 codeine/tramadol guideline' },
  { drug: 'tramadol', gene: 'CYP2D6', when: ['IM'], classification: 'Moderate', recommendation: 'Consider an alternative; if tramadol is used, titrate cautiously and monitor.', fdaLabel: false, source: 'CPIC 2021 guideline' },
  { drug: 'tamoxifen', gene: 'CYP2D6', when: ['PM'], classification: 'Strong', recommendation: 'Avoid tamoxifen; for postmenopausal patients prefer an aromatase inhibitor, or use a higher tamoxifen dose with monitoring under specialist care.', fdaLabel: false, source: 'CPIC 2018 tamoxifen guideline' },
  { drug: 'tamoxifen', gene: 'CYP2D6', when: ['IM'], classification: 'Moderate', recommendation: 'Consider an alternative (aromatase inhibitor) or a higher tamoxifen dose under specialist care.', fdaLabel: false, source: 'CPIC 2018 tamoxifen guideline' },
  { drug: 'fluoxetine', gene: 'CYP2D6', when: ['PM'], classification: 'Moderate', recommendation: 'Consider an alternative or a 50% lower starting dose; titrate to response.', fdaLabel: false, source: 'CPIC 2016 antidepressants guideline' },
  { drug: 'paroxetine', gene: 'CYP2D6', when: ['PM'], classification: 'Moderate', recommendation: 'Consider an alternative or a 50% lower starting dose; titrate to response.', fdaLabel: false, source: 'CPIC 2016 antidepressants guideline' },
  { drug: 'vortioxetine', gene: 'CYP2D6', when: ['PM'], classification: 'Moderate', recommendation: 'Consider an alternative or a 50% lower starting dose; titrate to response.', fdaLabel: false, source: 'CPIC 2016 antidepressants guideline' },
  { drug: 'aripiprazole', gene: 'CYP2D6', when: ['PM'], classification: 'Strong', recommendation: 'Reduce the dose by 50% (or 75% if also a CYP3A4 inhibitor is used); titrate to response.', fdaLabel: true, source: 'CPIC 2021 aripiprazole guideline; FDA label' },
  { drug: 'aripiprazole', gene: 'CYP2D6', when: ['IM'], classification: 'Strong', recommendation: 'Reduce the dose by 25%; titrate to response.', fdaLabel: true, source: 'CPIC 2021 aripiprazole guideline' },
  { drug: 'nortriptyline', gene: 'CYP2D6', when: ['PM'], classification: 'Strong', recommendation: 'Reduce the dose by 50%; titrate to response.', fdaLabel: false, source: 'CPIC 2016 antidepressants guideline' },
  { drug: 'amitriptyline', gene: 'CYP2D6', when: ['PM'], classification: 'Strong', recommendation: 'Reduce the dose by 50%; titrate to response.', fdaLabel: false, source: 'CPIC 2016 antidepressants guideline' },
  { drug: 'nortriptyline', gene: 'CYP2D6', when: ['IM'], classification: 'Moderate', recommendation: 'Consider a 25% lower dose; titrate to response.', fdaLabel: false, source: 'CPIC 2016 guideline' },
  { drug: 'atomoxetine', gene: 'CYP2D6', when: ['PM'], classification: 'Moderate', recommendation: 'Start at a lower dose (50%) or choose an alternative; titrate to response.', fdaLabel: true, source: 'CPIC 2019 atomoxetine guideline; FDA label' },
  { drug: 'tolterodine', gene: 'CYP2D6', when: ['PM'], classification: 'Moderate', recommendation: 'Reduce the dose (e.g. 1 mg twice daily) or choose an alternative.', fdaLabel: false, source: 'CPIC 2018 tolterodine guideline' },
  { drug: 'tetrabenazine', gene: 'CYP2D6', when: ['PM', 'IM'], classification: 'Strong', recommendation: 'Avoid tetrabenazine; reduce deutetrabenazine / valbenazine dose substantially.', fdaLabel: true, source: 'CPIC 2019 VMAT2 inhibitors guideline; FDA label' },
  { drug: 'tacrolimus', gene: 'CYP3A5', when: ['EM', 'IM'], classification: 'Strong', recommendation: 'Increase the starting dose 1.5–2× and titrate with therapeutic drug monitoring.', fdaLabel: true, source: 'CPIC 2015 tacrolimus guideline; FDA label' },
  { drug: 'simvastatin', gene: 'SLCO1B1', when: ['decreased', 'intermediate', 'poor', '*5'], classification: 'Strong', recommendation: 'Prescribe a lower dose (≤ 20 mg/day) or an alternative statin (rosuvastatin, pravastatin); poor function: lowest dose or alternative; watch for myopathy.', fdaLabel: true, source: 'CPIC 2022 SLCO1B1/ACE guideline; FDA label (40 mg cap for SLCO1B1 variants)' },
  { drug: 'azathioprine', gene: 'TPMT', when: ['intermediate'], classification: 'Strong', recommendation: 'Reduce the dose to 30–80% of normal and titrate; NUDT15 intermediate/poor: likewise. Poor function: reduce to 10% daily or dose thrice weekly, or choose an alternative.', fdaLabel: true, source: 'CPIC 2019 thiopurines guideline; FDA label' },
  { drug: 'azathioprine', gene: 'TPMT', when: ['poor'], classification: 'Strong', recommendation: 'Reduce the daily dose to about 10% or dose three times weekly, or choose an alternative.', fdaLabel: true, source: 'CPIC 2019 thiopurines guideline; FDA label' },
  { drug: 'azathioprine', gene: 'NUDT15', when: ['intermediate'], classification: 'Strong', recommendation: 'Reduce the dose to 30–80% of normal and titrate.', fdaLabel: false, source: 'CPIC 2019 thiopurines guideline' },
  { drug: 'azathioprine', gene: 'NUDT15', when: ['poor'], classification: 'Strong', recommendation: 'Reduce the daily dose to about 10% or dose three times weekly, or choose an alternative.', fdaLabel: false, source: 'CPIC 2019 thiopurines guideline' },
  { drug: 'mercaptopurine', gene: 'TPMT', when: ['intermediate'], classification: 'Strong', recommendation: 'Reduce the dose to 30–80% of normal and titrate.', fdaLabel: true, source: 'CPIC 2019 thiopurines guideline; FDA label' },
  { drug: 'mercaptopurine', gene: 'TPMT', when: ['poor'], classification: 'Strong', recommendation: 'Reduce the daily dose to about 10% or dose three times weekly, or choose an alternative.', fdaLabel: true, source: 'CPIC 2019 thiopurines guideline; FDA label' },
  { drug: 'mercaptopurine', gene: 'NUDT15', when: ['intermediate', 'poor'], classification: 'Strong', recommendation: 'Intermediate: reduce to 30–80% and titrate. Poor: about 10% daily or thrice weekly, or an alternative.', fdaLabel: false, source: 'CPIC 2019 thiopurines guideline' },
  { drug: 'fluorouracil', gene: 'DPYD', when: ['poor'], classification: 'Strong', recommendation: 'Avoid fluorouracil and capecitabine (contraindicated per FDA label).', fdaLabel: true, source: 'CPIC 2018/2023 DPYD guideline; FDA label' },
  { drug: 'fluorouracil', gene: 'DPYD', when: ['intermediate'], classification: 'Strong', recommendation: 'Reduce the starting dose by 50% at the beginning of cycle 1 and titrate; homozygous decreased function (c.2846A>T/c.2846A>T): 50% reduction (Moderate).', fdaLabel: true, source: 'CPIC 2018 DPYD guideline; FDA label' },
  { drug: 'capecitabine', gene: 'DPYD', when: ['poor', 'intermediate'], classification: 'Strong', recommendation: 'Poor: avoid (contraindicated). Intermediate: 50% starting-dose reduction with titration.', fdaLabel: true, source: 'CPIC 2018 DPYD guideline; FDA label' },
  { drug: 'carbamazepine', gene: 'HLA-B', when: ['*15:02', 'positive'], classification: 'Strong', recommendation: 'Avoid carbamazepine if HLA-B*15:02 positive (SJS/TEN risk); use an alternative antiepileptic.', fdaLabel: true, source: 'CPIC 2018 HLA-B*15:02/carbamazepine; FDA label' },
  { drug: 'phenytoin', gene: 'HLA-B', when: ['*15:02', 'positive'], classification: 'Moderate', recommendation: 'If HLA-B*15:02 positive, consider an alternative antiepileptic; avoid fosphenytoin and phenytoin if possible.', fdaLabel: false, source: 'CPIC 2018 HLA-B*15:02 guideline' },
  { drug: 'fosphenytoin', gene: 'HLA-B', when: ['*15:02', 'positive'], classification: 'Moderate', recommendation: 'If HLA-B*15:02 positive, consider an alternative antiepileptic.', fdaLabel: false, source: 'CPIC 2018 HLA-B*15:02 guideline' },
  { drug: 'allopurinol', gene: 'HLA-B', when: ['*58:01', 'positive'], classification: 'Strong', recommendation: 'Avoid allopurinol if HLA-B*58:01 positive (SJS/TEN risk).', fdaLabel: true, source: 'CPIC 2018 HLA-B*58:01/allopurinol; FDA label' },
  { drug: 'abacavir', gene: 'HLA-B', when: ['*57:01', 'positive'], classification: 'Strong', recommendation: 'Avoid abacavir if HLA-B*57:01 positive (hypersensitivity).', fdaLabel: true, source: 'CPIC 2018 HLA-B*57:01/abacavir; FDA label' },
  { drug: 'dapsone', gene: 'HLA-B', when: ['*13:01', 'positive'], classification: 'Moderate', recommendation: 'If HLA-B*13:01 positive, avoid dapsone or use with great caution (hypersensitivity syndrome).', fdaLabel: false, source: 'CPIC 2018 HLA-B*13:01 guideline' },
  { drug: 'rasburicase', gene: 'G6PD', when: ['deficient', 'variant'], classification: 'Strong', recommendation: 'Avoid rasburicase (contraindicated: haemolysis and methaemoglobinaemia).', fdaLabel: true, source: 'CPIC 2022 G6PD guideline; FDA label' },
  { drug: 'dapsone', gene: 'G6PD', when: ['deficient', 'variant'], classification: 'Moderate', recommendation: 'Avoid dapsone or use only with G6PD enzyme testing and monitoring.', fdaLabel: false, source: 'CPIC 2022 G6PD guideline' },
  { drug: 'nitrofurantoin', gene: 'G6PD', when: ['deficient'], classification: 'Optional', recommendation: 'Consider an alternative or monitor for haemolysis.', fdaLabel: false, source: 'CPIC 2022 G6PD guideline' },
  { drug: 'primaquine', gene: 'G6PD', when: ['deficient', 'variant'], classification: 'Moderate', recommendation: 'Avoid the standard 14-day course; use only with G6PD testing and adapted regimens.', fdaLabel: false, source: 'CPIC 2022 G6PD guideline' },
  { drug: 'efavirenz', gene: 'CYP2B6', when: ['poor', '*6/*6'], classification: 'Moderate', recommendation: 'Reduce the dose to 400 mg daily; 600 mg is standard for *1/*1 and *1/*6.', fdaLabel: false, source: 'CPIC 2019 efavirenz guideline' },
  { drug: 'atazanavir', gene: 'UGT1A1', when: ['*28/*28', 'intermediate', 'poor'], classification: 'Moderate', recommendation: 'Consider an alternative or a lower dose (hyperbilirubinaemia); monitor.', fdaLabel: false, source: 'CPIC 2022 atazanavir guideline' },
  { drug: 'irinotecan', gene: 'UGT1A1', when: ['*28/*28', 'poor'], classification: 'Optional', recommendation: 'Consider a lower starting dose or an alternative in *28/*28.', fdaLabel: false, source: 'CPIC 2022 UGT1A1/irinotecan (abridged)' },
  { drug: 'rosuvastatin', gene: 'ABCG2', when: ['Q141K', 'poor', 'intermediate'], classification: 'Optional', recommendation: 'Consider a lower starting dose (Q141K decreases transport).', fdaLabel: false, source: 'CPIC 2022 SLCO1B1/ACE/ABCG2 statin guidance (abridged)' },
  { drug: 'paclitaxel', gene: 'CYP2C8', when: ['poor', 'intermediate'], classification: 'Optional', recommendation: '*2/*3 carriers have lower paclitaxel clearance; monitor neuropathy and adjust to response.', fdaLabel: false, source: 'CPIC 2021 paclitaxel guideline (abridged)' },
  { drug: 'ivacaftor', gene: 'CFTR', when: ['gating'], classification: 'Strong', recommendation: 'Ivacaftor is indicated for CFTR gating mutations such as G551D; confirm with the CF centre and genotype.', fdaLabel: true, source: 'CPIC 2022 CFTR guideline; FDA label' },
];

/** Warfarin: CYP2C9 metabolizer status × VKORC1 −1639 genotype → expected daily dose range (CPIC 2017). */
export function warfarinDose(cyp2c9: GeneCall | undefined, vkorc1: GeneCall | undefined): string | undefined {
  if (!cyp2c9 || cyp2c9.category === 'unknown' || !vkorc1 || !vkorc1.phenotype.includes('-1639')) return undefined;
  const row: Partial<Record<PhenotypeCategory, Record<string, string>>> = {
    PM: { 'G/G': '0.5–2 mg', 'G/A': '0.5–2 mg', 'A/A': '0.5–2 mg' },
    IM: { 'G/G': '3–4 mg', 'G/A': '3–4 mg', 'A/A': '2–3 mg' },
    NM: { 'G/G': '5–7 mg', 'G/A': '5–7 mg', 'A/A': '3–4 mg' },
  };
  const genotype = (vkorc1.phenotype.match(/-1639(G\/G|G\/A|A\/A)/) ?? [])[1];
  if (!genotype || !(cyp2c9.category in row)) return undefined;
  return row[cyp2c9.category]?.[genotype];
}

/** Apply the guidance table to a drug and the profile's genotype calls. */
export function guidanceFor(drug: string, calls: GeneCall[]): Array<{ gene: string; phenotype: string; category: string; classification: string; recommendation: string; fdaLabel: boolean; source: string; highRisk: boolean }> {
  const out: Array<{ gene: string; phenotype: string; category: string; classification: string; recommendation: string; fdaLabel: boolean; source: string; highRisk: boolean }> = [];
  for (const row of CPIC_GUIDANCE.filter((r) => r.drug === drug)) {
    const call = calls.find((c) => c.gene === row.gene);
    if (!call || call.category === 'unknown') continue;
    const hit = row.when.some((w) => (w.startsWith('*') ? call.diplotype.includes(w) || call.phenotype.includes(w) : w === call.category || call.phenotype.includes(w)));
    if (!hit) continue;
    out.push({ gene: row.gene, phenotype: call.phenotype, category: call.category, classification: row.classification, recommendation: row.recommendation, fdaLabel: row.fdaLabel, source: row.source, highRisk: row.classification === 'Strong' && /avoid|contraindicated/i.test(row.recommendation) });
  }
  return out;
}
