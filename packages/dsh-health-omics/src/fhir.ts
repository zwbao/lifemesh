/**
 * FHIR R4 Genomics Observations for variants (docs/01 §3, docs/PRD-Master §7 AC-02): one Observation per
 * variant, shaped after the HL7 Genomics Reporting IG `variant` profile — LOINC 69548-6 as the code, the
 * reference sequence, the allele start and end, the reference and alternate allele, the allelic state and the
 * read depth as components, the HGVS genomic expression as the value.
 *
 * Pure: it builds the resources from what the slice or the index already holds, so it never touches the vault.
 */
import type { FhirResource } from '@lifemesh/dsh-health-core/util';

/** What a slice (`OmicsSliceVariant`) or an index row (`IndexedVariantRecord`) carries about one call. */
export interface VariantCall {
  chrom: string;
  pos: number;
  ref: string;
  alt: string;
  genotype: string;
  readDepth?: number;
  rsid?: string;
  geneSymbol?: string;
  hgvsP?: string;
  hgvsC?: string;
  clinvarClnsig?: string;
}

export interface VariantObservationOptions {
  /** The FHIR Patient the profile owns; the Observation points at it. */
  patientId?: string;
  /** The dataset the call came from, recorded as an identifier. */
  datasetId?: string;
  profileId?: string;
  /** Only a verified reference build can identify a reference sequence accession. */
  referenceGenome?: 'GRCh37' | 'GRCh38' | 'T2T-CHM13';
  issued?: string;
}

/** GRCh38 chromosome accessions (NC_…), for HGVS `NC_000007.14:g.55141850T>G`. */
const GRCH38_ACCESSION: Record<string, string> = {
  '1': 'NC_000001.11', '2': 'NC_000002.12', '3': 'NC_000003.12', '4': 'NC_000004.12', '5': 'NC_000005.10', '6': 'NC_000006.12', '7': 'NC_000007.14', '8': 'NC_000008.11', '9': 'NC_000009.12', '10': 'NC_000010.11',
  '11': 'NC_000011.10', '12': 'NC_000012.12', '13': 'NC_000013.11', '14': 'NC_000014.9', '15': 'NC_000015.10', '16': 'NC_000016.10', '17': 'NC_000017.11', '18': 'NC_000018.10', '19': 'NC_000019.10', '20': 'NC_000020.11',
  '21': 'NC_000021.9', '22': 'NC_000022.11', X: 'NC_000023.11', Y: 'NC_000024.10', MT: 'NC_012920.1', M: 'NC_012920.1',
};

/** LOINC answers for the allelic state. */
const ALLELIC_STATE: Record<string, [string, string]> = {
  '0/1': ['LA6706-1', 'Heterozygous'],
  '1/1': ['LA6705-3', 'Homozygous'],
  '1/0': ['LA6706-1', 'Heterozygous'],
  '0/0': ['LA6704-6', 'Wild type'],
};

/** LOINC answers for the ClinVar clinical significance. */
const CLNSIG: Record<string, [string, string]> = {
  pathogenic: ['LA6668-3', 'Pathogenic'],
  'likely pathogenic': ['LA26332-9', 'Likely pathogenic'],
  benign: ['LA6675-8', 'Benign'],
  'likely benign': ['LA26331-1', 'Likely benign'],
  'uncertain significance': ['LA26333-7', 'Uncertain significance'],
  conflicting: ['LA26334-5', 'Conflicting interpretations of pathogenicity'],
};

const LOINC = 'http://loinc.org';
const coding = (code: string, display: string, system = LOINC): Record<string, string> => ({ system, code, display });
const component = (code: string, display: string, value: Record<string, unknown>): Record<string, unknown> => ({ code: { coding: [coding(code, display)] }, ...value });

/** The chromosome as the sidecar and htslib name it (`7`, `chr7`, `CHR7`) → `7`. */
export function chromosomeOf(chrom: string): string {
  const name = chrom.replace(/^chr/i, '').toUpperCase();
  return name === 'M' ? 'MT' : name;
}

function simpleSubstitution(pos: number, ref: string, alt: string) {
  return Number.isSafeInteger(pos) && pos > 0 && /^[ACGT]$/.test(ref) && /^[ACGT]$/.test(alt) && ref !== alt;
}

/** `chr7:g.55141850T>G` — the readable genomic HGVS. */
export function genomicHgvs(chrom: string, pos: number, ref: string, alt: string): string {
  if (!simpleSubstitution(pos, ref, alt)) return [chrom, pos, ref, alt].join(':');
  return `chr${chromosomeOf(chrom)}:g.${pos}${ref}>${alt}`;
}

/** A stable id for the call: `<profile>:<build>:<chrom>:<pos>:<ref>:<alt>` lower-cased, as the index writes it. */
export function variantUid(profileId: string, chrom: string, pos: number, ref: string, alt: string, referenceGenome = 'GRCh38'): string {
  return `${profileId}:${referenceGenome.toLowerCase()}:${chromosomeOf(chrom).toLowerCase()}:${pos}:${ref.toLowerCase()}:${alt.toLowerCase()}`;
}

function clinsigOf(clinsig: string | undefined): [string, string] | undefined {
  if (!clinsig) return undefined;
  const text = clinsig.trim().toLowerCase().replaceAll('_', ' ');
  return Object.hasOwn(CLNSIG, text) ? CLNSIG[text] : undefined;
}

/** One FHIR Genomics Observation. */
export function variantObservation(call: VariantCall, options: VariantObservationOptions = {}): FhirResource {
  const chrom = chromosomeOf(call.chrom);
  const build = options.referenceGenome ?? 'unknown';
  const accession = build === 'GRCh38' && simpleSubstitution(call.pos, call.ref, call.alt) && chrom !== 'MT' ? GRCH38_ACCESSION[chrom] : undefined;
  const hgvs = genomicHgvs(call.chrom, call.pos, call.ref, call.alt);
  const end = call.pos + Math.max(call.ref.length, 1) - 1;
  const gt = call.genotype.replace(/\|/g, '/');
  const state = !call.alt.includes(',') && Object.hasOwn(ALLELIC_STATE, gt) ? ALLELIC_STATE[gt] : undefined;
  const clinsig = state && gt !== '0/0' ? clinsigOf(call.clinvarClnsig) : undefined;
  const id = options.profileId ? variantUid(options.profileId, call.chrom, call.pos, call.ref, call.alt, build) : hgvs;
  const resource: Record<string, unknown> = {
    resourceType: 'Observation',
    id,
    meta: { profile: ['http://hl7.org/fhir/uv/genomics-reporting/StructureDefinition/variant'] },
    status: state && build !== 'unknown' ? 'final' : 'unknown',
    category: [{ coding: [coding('laboratory', 'Laboratory', 'http://terminology.hl7.org/CodeSystem/observation-category')] }],
    code: { coding: [coding('69548-6', 'Genetic variant assessment')], text: call.geneSymbol ? `${call.geneSymbol} variant` : 'Genetic variant assessment' },
    ...(options.patientId ? { subject: { reference: `Patient/${options.patientId}` } } : {}),
    ...(options.issued ? { issued: options.issued } : {}),
    ...(options.datasetId ? { identifier: [{ system: 'urn:lifemesh:dataset', value: options.datasetId }] } : {}),
    valueCodeableConcept: {
      coding: [...(accession ? [{ system: 'http://varnomen.hgvs.org', code: `${accession}:g.${call.pos}${call.ref}>${call.alt}` }] : []), ...(call.rsid ? [{ system: 'http://www.ncbi.nlm.nih.gov/projects/SNP', code: call.rsid }] : [])],
      text: hgvs,
    },
    component: [
      component('48013-7', 'Genomic reference sequence ID', { valueCodeableConcept: { coding: [{ system: 'http://hl7.org/fhir/genomic-sequence', code: chrom }], text: `chr${chrom} (${build})` } }),
      component('81254-5', 'Genomic allele start-end', { valueRange: end === call.pos ? { low: { value: call.pos, unit: 'bp', system: 'http://unitsofmeasure.org', code: 'bp' } } : { low: { value: call.pos, unit: 'bp', system: 'http://unitsofmeasure.org', code: 'bp' }, high: { value: end, unit: 'bp', system: 'http://unitsofmeasure.org', code: 'bp' } } }),
      component('69547-8', 'Genetic variant ref allele id', { valueCodeableConcept: { text: call.ref } }),
      component('81258-6', 'Genetic variant alt allele id', { valueCodeableConcept: { text: call.alt } }),
      ...(call.genotype ? [component('53034-5', 'Allelic state', { valueCodeableConcept: { ...(state ? { coding: [coding(...state)] } : {}), text: call.genotype } })] : []),
      ...(Number.isSafeInteger(call.readDepth) && call.readDepth! >= 0 ? [component('82167-3', 'Genomic variant read depth', { valueQuantity: { value: call.readDepth, unit: 'reads', system: 'http://unitsofmeasure.org', code: '{reads}' } })] : []),
      ...(call.geneSymbol ? [component('48018-6', 'Gene studied', { valueCodeableConcept: { coding: [{ system: 'http://www.genenames.org', code: call.geneSymbol.toUpperCase(), display: call.geneSymbol.toUpperCase() }], text: call.geneSymbol.toUpperCase() } })] : []),
      ...(call.hgvsP ? [component('48005-3', 'Amino acid change', { valueCodeableConcept: { text: call.hgvsP } })] : []),
      ...(call.hgvsC ? [component('48004-6', 'DNA change (c.HGVS)', { valueCodeableConcept: { text: call.hgvsC } })] : []),
    ],
  };
  if (!clinsig && call.clinvarClnsig) resource.note = [{ text: call.clinvarClnsig }];
  if (clinsig) resource.interpretation = [{ coding: [coding(clinsig[0], clinsig[1])] }];
  return resource as FhirResource;
}

/** Every call as an Observation, in the order given. */
export function variantObservations(calls: readonly VariantCall[], options: VariantObservationOptions = {}): FhirResource[] {
  return calls.map((call) => variantObservation(call, options));
}

/** The Observations wrapped in a FHIR Bundle (`document` of type `collection`). */
export function variantObservationBundle(calls: readonly VariantCall[], options: VariantObservationOptions = {}): FhirResource {
  const observations = variantObservations(calls, options);
  return {
    resourceType: 'Bundle',
    type: 'collection',
    timestamp: options.issued ?? new Date().toISOString(),
    total: observations.length,
    entry: observations.map((resource) => ({ resource })),
  } as unknown as FhirResource;
}
