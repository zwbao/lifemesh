/**
 * The FHIR R4 Genomics Observation mapping (docs/PRD-Master §7 AC-02): the shape a clinician's system
 * reads — the Genomics Reporting `variant` profile, LOINC codes, HGVS, allelic state — from what a slice or
 * the index holds, and nothing it does not (no sample name, no machine path).
 */
import { describe, expect, it } from 'vitest';
import { chromosomeOf, genomicHgvs, variantObservation, variantObservationBundle, variantObservations, variantUid } from './fhir.ts';

describe('FHIR Genomics Observations', () => {
  it('names chromosomes and builds HGVS the way htslib and varnomen do', () => {
    expect(chromosomeOf('chr7')).toBe('7');
    expect(chromosomeOf('CHRX')).toBe('X');
    expect(chromosomeOf('M')).toBe('MT');
    expect(genomicHgvs('chr7', 55141850, 'T', 'G')).toBe('chr7:g.55141850T>G');
    expect(genomicHgvs('7', 55191800, 'C', 'T')).toBe('chr7:g.55191800C>T');
    expect(variantUid('prf_1', 'chr7', 55141850, 'T', 'G')).toBe('prf_1:grch38:7:55141850:t:g');
  });

  it('maps a heterozygous SNV to the variant profile with every component spelled out', () => {
    const observation = variantObservation({ chrom: 'chr7', pos: 55141850, ref: 'T', alt: 'G', genotype: '0/1', readDepth: 34 }, { referenceGenome: 'GRCh38', patientId: 'pat-1', profileId: 'prf_1', datasetId: 'dts_1' });
    expect(observation).toMatchObject({
      resourceType: 'Observation',
      id: 'prf_1:grch38:7:55141850:t:g',
      status: 'final',
      meta: { profile: ['http://hl7.org/fhir/uv/genomics-reporting/StructureDefinition/variant'] },
      subject: { reference: 'Patient/pat-1' },
      identifier: [{ system: 'urn:lifemesh:dataset', value: 'dts_1' }],
      code: { coding: [{ system: 'http://loinc.org', code: '69548-6' }] },
      valueCodeableConcept: { text: 'chr7:g.55141850T>G', coding: expect.arrayContaining([{ system: 'http://varnomen.hgvs.org', code: 'NC_000007.14:g.55141850T>G' }]) },
    });
    const components = (observation.component as Array<{ code: { coding: Array<{ code: string }> }; valueCodeableConcept?: { coding?: Array<{ code?: string }>; text?: string }; valueRange?: { low: { value: number }; high?: { value: number } }; valueQuantity?: { value: number } }>).map((component) => [
      component.code.coding[0]!.code,
      component.valueCodeableConcept?.coding?.[0]?.code ?? component.valueCodeableConcept?.text ?? component.valueRange?.high?.value ?? component.valueRange?.low.value ?? component.valueQuantity?.value,
    ]);
    expect(components).toEqual([
      ['48013-7', '7'],
      ['81254-5', 55141850],
      ['69547-8', 'T'],
      ['81258-6', 'G'],
      ['53034-5', 'LA6706-1'],
      ['82167-3', 34],
    ]);
    expect(observation).not.toHaveProperty('interpretation');
    expect(JSON.stringify(observation)).not.toMatch(/Zhang|\/Users\//);
  });

  it('spells out deletions, homozygous calls, genes, protein change and ClinVar significance', () => {
    const observation = variantObservation({ chrom: '7', pos: 55141865, ref: 'GATTACA', alt: 'G', genotype: '1|1', readDepth: 22, rsid: 'rs121434568', geneSymbol: 'EGFR', hgvsP: 'p.Glu746_Ala750del', clinvarClnsig: 'Likely_pathogenic' }, { referenceGenome: 'GRCh38' });
    const components = (observation.component as Array<{ code: { coding: Array<{ code: string }> }; valueCodeableConcept?: { coding?: Array<{ code?: string }>; text?: string }; valueRange?: { low: { value: number }; high?: { value: number } } }>);
    const range = components.find((component) => component.code.coding[0]!.code === '81254-5')!.valueRange!;
    expect([range.low.value, range.high?.value]).toEqual([55141865, 55141871]);
    expect(components.find((component) => component.code.coding[0]!.code === '53034-5')!.valueCodeableConcept?.coding?.[0]?.code).toBe('LA6705-3');
    expect(components.find((component) => component.code.coding[0]!.code === '48018-6')!.valueCodeableConcept?.text).toBe('EGFR');
    expect(components.find((component) => component.code.coding[0]!.code === '48005-3')!.valueCodeableConcept?.text).toBe('p.Glu746_Ala750del');
    expect(observation.interpretation).toEqual([{ coding: [{ system: 'http://loinc.org', code: 'LA26332-9', display: 'Likely pathogenic' }] }]);
    expect((observation.valueCodeableConcept as { coding: unknown[] }).coding).toEqual(expect.arrayContaining([expect.objectContaining({ system: 'http://www.ncbi.nlm.nih.gov/projects/SNP', code: 'rs121434568' })]));
  });

  it('preserves incomplete genotypes and complex alleles without inferred states, build or substitution codes', () => {
    const result = variantObservation({ chrom: '7', pos: 42, ref: 'ACT', alt: 'A', genotype: './1', clinvarClnsig: 'Conflicting_interpretations_of_pathogenicity' });
    expect(result).toMatchObject({ status: 'unknown', note: [{ text: 'Conflicting_interpretations_of_pathogenicity' }] });
    expect(result).not.toHaveProperty('interpretation');
    expect(JSON.stringify(result)).toContain('./1');
    expect(JSON.stringify(result)).not.toMatch(/GRCh38|LA6706|:g[.]|varnomen/);
    const reference = variantObservation({ chrom: '7', pos: 42, ref: 'A', alt: 'G', genotype: '0/0', clinvarClnsig: 'Pathogenic' });
    expect(reference).not.toHaveProperty('interpretation');
  });

  it('wraps every call in a collection Bundle', () => {
    const calls = [
      { chrom: 'chr7', pos: 55141850, ref: 'T', alt: 'G', genotype: '0/1', readDepth: 34 },
      { chrom: 'chr7', pos: 55191800, ref: 'C', alt: 'T', genotype: '0/0', readDepth: 30 },
    ];
    expect(variantObservations(calls)).toHaveLength(2);
    const bundle = variantObservationBundle(calls, { patientId: 'pat-1', issued: '2026-12-20T00:00:00Z' }) as { resourceType: string; type: string; total: number; entry: Array<{ resource: { resourceType: string } }> };
    expect(bundle).toMatchObject({ resourceType: 'Bundle', type: 'collection', total: 2, timestamp: '2026-12-20T00:00:00Z' });
    expect(bundle.entry.map((entry) => entry.resource.resourceType)).toEqual(['Observation', 'Observation']);
  });
});
