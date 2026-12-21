import { describe, expect, it } from 'vitest';
import { allergyWarnings, interactionsBetween, normalizeDrug } from './ddi.ts';
import { callPhenotypes, guidanceFor, PGX_MARKERS, warfarinDose } from './pgx.ts';

describe('drug normalisation', () => {
  it('maps brands, generics, Chinese names and dose noise to one ingredient', () => {
    for (const text of ['二甲双胍 0.5g bid', '格华止', 'Metformin 500mg', 'metformin hydrochloride']) {
      expect(normalizeDrug(text).key, text).toBe('metformin');
    }
    expect(normalizeDrug('立普妥').key).toBe('atorvastatin');
    expect(normalizeDrug('波立维 75mg').key).toBe('clopidogrel');
    expect(normalizeDrug('拜阿司匹灵').key).toBe('aspirin');
    expect(normalizeDrug('洛赛克').key).toBe('omeprazole');
    expect(normalizeDrug('捷诺达').components).toEqual(['sitagliptin', 'metformin']);
    expect(normalizeDrug('复方新诺明').key).toBe('trimethoprim-sulfamethoxazole');
    expect(normalizeDrug('葡萄柚汁').key).toBe('grapefruit');
    expect(normalizeDrug('维生素 C').key).toBeUndefined();
    expect(normalizeDrug('annual checkup').key).toBeUndefined();
  });
});

describe('drug–drug interactions', () => {
  it('finds severe interactions in either order and ranks by severity', () => {
    const warfarinAspirin = interactionsBetween('warfarin', 'aspirin');
    expect(warfarinAspirin[0]).toMatchObject({ severity: 'major' });
    expect(interactionsBetween('aspirin', 'warfarin')).toEqual(warfarinAspirin);
    expect(interactionsBetween('sildenafil', 'isosorbide-mononitrate')[0]!.severity).toBe('contraindicated');
    expect(interactionsBetween('clarithromycin', 'simvastatin')[0]!.severity).toBe('major');
    expect(interactionsBetween('omeprazole', 'clopidogrel')[0]!.severity).toBe('major');
    expect(interactionsBetween('lisinopril', 'spironolactone')[0]!.severity).toBe('major');
    expect(interactionsBetween('tramadol', 'sertraline')[0]!.severity).toBe('major');
    expect(interactionsBetween('valproate', 'lamotrigine')[0]!.severity).toBe('major');
    expect(interactionsBetween('azithromycin', 'simvastatin')).toEqual([]);
    expect(interactionsBetween('metformin', 'amlodipine')).toEqual([]);
    expect(interactionsBetween('metformin', 'metformin')).toEqual([]);
  });
});

describe('allergy cross-check', () => {
  it('flags the same ingredient, the same class and penicillin→cephalosporin cross-reactivity', () => {
    const warnings = allergyWarnings([normalizeDrug('阿莫西林'), normalizeDrug('头孢克肟'), normalizeDrug('布洛芬'), normalizeDrug('氨氯地平')], [{ text: '青霉素', reaction: '皮疹' }, { text: '磺胺类', reaction: '' }]);
    expect(warnings.find((w) => w.candidate === '阿莫西林')).toMatchObject({ basis: 'same class', severity: 'moderate' });
    expect(warnings.find((w) => w.candidate === '头孢克肟')).toMatchObject({ basis: 'possible cross-reactivity', severity: 'low' });
    expect(warnings.some((w) => w.candidate === '氨氯地平')).toBe(false);
    const exact = allergyWarnings([normalizeDrug('阿司匹林')], [{ text: 'aspirin' }]);
    expect(exact[0]).toMatchObject({ basis: 'same ingredient', severity: 'high' });
  });
});

describe('pharmacogenomic phenotype calling', () => {
  const v = (rsid: string, genotype: string) => ({ rsid, genotype });

  it('derives CPIC phenotypes from star-allele markers and infers reference elsewhere', () => {
    const calls = callPhenotypes([v('rs4244285', '0/1'), v('rs12248560', '0/1'), v('rs3892097', '0/1'), v('rs1065852', '0/1'), v('rs776746', '0/1')]);
    const cyp2c19 = calls.find((c) => c.gene === 'CYP2C19')!;
    expect(cyp2c19.diplotype).toBe('*2/*17');
    expect(cyp2c19.category).toBe('IM');
    // Three allele copies cannot be phased from unphased data: flagged, not hidden.
    expect(callPhenotypes([v('rs4244285', '0/1'), v('rs12248560', '1/1')]).find((c) => c.gene === 'CYP2C19')!.limitations.join()).toMatch(/phase unknown/);
    const cyp2d6 = calls.find((c) => c.gene === 'CYP2D6')!;
    expect(cyp2d6.diplotype).toBe('*4/*10');
    expect(cyp2d6.category).toBe('IM');
    expect(cyp2d6.activityScore).toBe(0.25);
    expect(calls.find((c) => c.gene === 'CYP3A5')!.category).toBe('IM');
    const cyp2c9 = calls.find((c) => c.gene === 'CYP2C9')!;
    expect(cyp2c9.diplotype).toBe('*1/*1');
    expect(cyp2c9.limitations.join()).toMatch(/inferred homozygous reference/);
    expect(callPhenotypes([]).every((c) => c.phenotype === 'no genotype data')).toBe(true);
  });

  it('handles homozygous, poor-metaboliser and haplotype-tag calls', () => {
    expect(callPhenotypes([v('rs4244285', '1/1')]).find((c) => c.gene === 'CYP2C19')!.category).toBe('PM');
    expect(callPhenotypes([v('rs4244285', '0/0')]).find((c) => c.gene === 'CYP2C19')!.category).toBe('NM');
    expect(callPhenotypes([v('rs16947', '0/1'), v('rs1135840', '0/1'), v('rs3892097', '0/1')]).find((c) => c.gene === 'CYP2D6')!.diplotype).toBe('*2/*4');
    expect(callPhenotypes([v('rs1800460', '0/1')]).find((c) => c.gene === 'TPMT')!.category).toBe('intermediate');
    expect(callPhenotypes([v('rs116855232', '1/1')]).find((c) => c.gene === 'NUDT15')!.category).toBe('poor');
    expect(callPhenotypes([v('rs3918290', '0/1')]).find((c) => c.gene === 'DPYD')!.category).toBe('intermediate');
    expect(callPhenotypes([v('rs3918290', '1/1')]).find((c) => c.gene === 'DPYD')!.category).toBe('intermediate');
    expect(callPhenotypes([v('rs1050828', '1/1')]).find((c) => c.gene === 'G6PD')!.category).toBe('deficient');
    expect(callPhenotypes([v('rs1050828', '0/1')]).find((c) => c.gene === 'G6PD')!.category).toBe('deficient');
    expect(callPhenotypes([v('rs9923231', '0/1')]).find((c) => c.gene === 'VKORC1')!.phenotype).toBe('-1639G/A (intermediate expression)');
  });

  it('applies CPIC guidance and the warfarin dose table', () => {
    const poor2c19 = callPhenotypes([v('rs4244285', '1/1')]);
    const clopidogrel = guidanceFor('clopidogrel', poor2c19);
    expect(clopidogrel).toHaveLength(1);
    expect(clopidogrel[0]).toMatchObject({ classification: 'Strong', highRisk: true, fdaLabel: true });
    expect(guidanceFor('clopidogrel', callPhenotypes([v('rs4244285', '0/0')]))).toEqual([]);
    const poor2d6 = callPhenotypes([v('rs3892097', '1/1')]);
    expect(guidanceFor('codeine', poor2d6)[0]).toMatchObject({ classification: 'Strong', highRisk: true });
    expect(guidanceFor('codeine', callPhenotypes([]))).toEqual([]);
    const warfarinGenes = callPhenotypes([v('rs1799852', '0/1'), v('rs9923231', '0/1')]);
    expect(warfarinDose(warfarinGenes.find((c) => c.gene === 'CYP2C9'), warfarinGenes.find((c) => c.gene === 'VKORC1'))).toBe('3–4 mg');
    expect(warfarinDose(warfarinGenes.find((c) => c.gene === 'CYP3A5'), undefined)).toBeUndefined();
    // HLA alleles typed as features
    const hla = callPhenotypes([v('rs4244285', '0/0')], [{ featureDomain: 'hla_type', featureId: 'HLA-B', categoricalValue: 'HLA-B*15:02 positive', metadata: { gene: 'HLA-B' } }]);
    expect(guidanceFor('carbamazepine', hla)[0]).toMatchObject({ classification: 'Strong', highRisk: true });
  });

  it('keeps marker definitions unique', () => {
    const rsids = PGX_MARKERS.map((m) => `${m.gene}:${m.rsid}`);
    expect(new Set(rsids).size).toBe(rsids.length);
  });
});
