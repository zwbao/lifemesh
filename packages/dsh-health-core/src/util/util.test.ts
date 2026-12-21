import { describe, expect, it } from 'vitest';
import { ACMG_SF_GENES, ANALYTES, analyteByKey, analyteByLoinc, findAnalyte, findWearableMetric, flagAgainstRange, parsePrintedFlag, qualitativeFlag, referenceRangeFor, WEARABLE_METRICS } from './terminology.ts';
import { convertUnit, displayUnit, hba1cIfccToNgsp, hba1cNgspToIfcc, isConvertible, normalizeToSi, ucumUnit, UnitConversionError } from './units.ts';
import { collectReferences, createNumericObservation, createIpsBundle, createPatient, createVariantObservation, interpretationCode, loincOf, observationRange, observationValue, referenceRangeForSex } from './fhir.ts';
import { extractJson } from './json.ts';
import { isPrefixedUuid, isUuid, uuidv7 } from './ids.ts';
import { isInQuietHours, parseQuietHours, toIsoUtc } from './time.ts';

describe('terminology dictionary', () => {
  it('has unique keys and unique verified LOINC codes', () => {
    const keys = ANALYTES.map((a) => a.key);
    const codes = ANALYTES.map((a) => a.loinc).filter((c): c is string => Boolean(c));
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.every((c) => /^\d{1,5}-\d$/.test(c))).toBe(true);
  });

  it('looks up by LOINC and resolves Chinese and English report names', () => {
    expect(analyteByLoinc('4548-4')?.key).toBe('hba1c');
    expect(findAnalyte('谷丙转氨酶（ALT）')?.key).toBe('alt');
    expect(findAnalyte('谷草转氨酶')?.key).toBe('ast');
    expect(findAnalyte('ALT(GPT)')?.key).toBe('alt');
    expect(findAnalyte('肌酐 Cr')?.key).toBe('creat');
    expect(findAnalyte('HbA1c')?.key).toBe('hba1c');
    expect(findAnalyte('糖类抗原19-9（CA19-9）')?.key).toBe('ca199');
    expect(findAnalyte('超敏C反应蛋白')?.key).toBe('hscrp');
    expect(findAnalyte('C-反应蛋白（CRP）')?.key).toBe('crp');
    expect(findAnalyte('铁蛋白')?.key).toBe('ferritin');
    expect(findAnalyte('血清铁')?.key).toBe('iron');
    expect(findAnalyte('TPO-Ab')?.key).toBeUndefined();
    expect(findAnalyte('2345-7')?.key).toBe('glu');
    expect(findAnalyte('白细胞计数 WBC')?.key).toBe('wbc');
    expect(findAnalyte('   ')?.key).toBeUndefined();
  });

  it('prefers the longer term on substring hits', () => {
    expect(findAnalyte('游离前列腺特异性抗原 fPSA')?.key).toBe('psa_free');
    expect(findAnalyte('低密度脂蛋白胆固醇 LDL-C')?.key).toBe('ldl');
    expect(findAnalyte('高密度脂蛋白胆固醇')?.key).toBe('hdl');
  });

  it('maps qualitative and printed flags', () => {
    expect(qualitativeFlag('阳性')).toBe('POS');
    expect(qualitativeFlag('Positive')).toBe('POS');
    expect(qualitativeFlag('阴性')).toBe('NEG');
    expect(qualitativeFlag('未检出')).toBe('NEG');
    expect(qualitativeFlag('±')).toBe('A');
    expect(qualitativeFlag('3.5')).toBeUndefined();
    expect(parsePrintedFlag('↑')).toBe('H');
    expect(parsePrintedFlag('偏低')).toBe('L');
    expect(parsePrintedFlag('H')).toBe('H');
    expect(parsePrintedFlag('>>>')).toBe('HH');
    expect(parsePrintedFlag('正常')).toBe('N');
  });

  it('picks sex-specific ranges', () => {
    const creat = analyteByKey('creat')!;
    expect(referenceRangeFor(creat, 'male')?.low).toBe(57);
    expect(referenceRangeFor(creat, 'female')?.high).toBe(73);
    expect(referenceRangeFor(analyteByKey('alt')!, 'female')?.low).toBe(7);
    expect(flagAgainstRange(2, 3.5, 5.3)).toBe('L');
    expect(flagAgainstRange(6, 3.5, 5.3)).toBe('H');
    expect(flagAgainstRange(4.5, 3.5, 5.3)).toBe('N');
  });

  it('knows the wearable metrics of the DDL', () => {
    const types = WEARABLE_METRICS.map((m) => m.metricType);
    expect(types).toContain('heart_rate');
    expect(types).toContain('blood_glucose_cgm');
    expect(new Set(types).size).toBe(types.length);
    expect(findWearableMetric('resting heart rate')?.metricType).toBe('resting_hr');
    expect(findWearableMetric('深睡')?.metricType).toBe('sleep_stage_deep_min');
    expect(findWearableMetric('nope')).toBeUndefined();
  });

  it('lists the 84 ACMG SF v3.3 genes as separate symbols', () => {
    expect(ACMG_SF_GENES.size).toBe(84);
    for (const gene of ['LDLR', 'APOB', 'PCSK9', 'BRCA1', 'BRCA2', 'TP53', 'KCNQ1', 'RYR1', 'TTN', 'FLNC', 'RPE65', 'TTR', 'SDHAF2', 'PLN', 'ABCD1', 'CYP27A1']) expect(ACMG_SF_GENES.has(gene), gene).toBe(true);
    // Genes that are candidates but not on the list, or drug-gene only, must not be flagged.
    for (const gene of ['CYP2C19', 'HBB', 'CFTR', 'ATM', 'CHEK2', 'APOE']) expect(ACMG_SF_GENES.has(gene), gene).toBe(false);
  });
});

describe('unit conversion', () => {
  it('implements the PRD coefficients', () => {
    expect(convertUnit(100, 'mg/dL', 'mmol/L', { molarMass: 180.182 })).toBeCloseTo(100 / 18.0182, 6);
    const tc = analyteByKey('tc')!;
    expect(convertUnit(200, 'mg/dL', 'mmol/L', { molarMass: tc.molarMass })).toBeCloseTo(200 / 38.67, 6);
    const creat = analyteByKey('creat')!;
    expect(convertUnit(1, 'mg/dL', 'umol/L', { molarMass: creat.molarMass })).toBeCloseTo(88.4, 3);
    expect(convertUnit(88.4, 'umol/L', 'mg/dL', { molarMass: 113.12 })).toBeCloseTo(1, 3);
  });

  it('normalises report spellings and UCUM forms', () => {
    expect(ucumUnit('mg/dl')).toBe('mg/dL');
    expect(ucumUnit('μmol/L')).toBe('umol/L');
    expect(ucumUnit('µg/dL')).toBe('ug/dL');
    expect(displayUnit('10*9/L')).toBe('×10⁹/L');
    expect(displayUnit('Cel')).toBe('°C');
    expect(convertUnit(4.5, '×10^9/L', '10*9/L')).toBe(4.5);
    expect(convertUnit(1, '万/ul', '10*9/L')).toBeCloseTo(10, 6);
    expect(convertUnit(150, '万/μl', '10*12/L')).toBeCloseTo(1.5, 6);
    expect(convertUnit(4.2, 'K/uL', '/uL')).toBeCloseTo(4200, 6);
    expect(convertUnit(13.5, 'g/dL', 'g/L')).toBeCloseTo(135, 6);
    expect(convertUnit(40, '%', '1')).toBeCloseTo(0.4, 6);
    expect(convertUnit(98.6, '°F', 'Cel')).toBeCloseTo(37, 5);
    expect(convertUnit(154, 'lb', 'kg')).toBeCloseTo(69.85, 2);
    expect(convertUnit(300, 'kJ', 'kcal')).toBeCloseTo(71.7, 1);
    expect(convertUnit(1, 'mIU/mL', 'IU/L')).toBeCloseTo(1, 6);
    expect(convertUnit(1, 'u[IU]/mL', 'm[IU]/L')).toBeCloseTo(1, 6);
    expect(convertUnit(60, 'U/L', 'ukat/L')).toBeCloseTo(1, 3);
  });

  it('uses the analyte molar mass and IU overrides', () => {
    const creat = analyteByKey('creat')!;
    const insulin = analyteByKey('insulin')!;
    expect(convertUnit(1.2, 'mg/dL', creat.siUnit, { analyte: creat })).toBeCloseTo(106.08, 2);
    expect(convertUnit(10, 'u[IU]/mL', 'pmol/L', { analyte: insulin })).toBeCloseTo(69.45, 3);
    expect(normalizeToSi(6.5, '%', analyteByKey('hba1c_ifcc')!)).toBeCloseTo(hba1cNgspToIfcc(6.5), 6);
    expect(normalizeToSi(48, 'mmol/mol', analyteByKey('hba1c')!)).toBeCloseTo(hba1cIfccToNgsp(48), 6);
    expect(normalizeToSi(90, 'mg/dL', analyteByKey('glu')!)).toBeCloseTo(90 / 18.0182, 6);
    expect(normalizeToSi(5, 'mmol/L', analyteByKey('glu')!)).toBe(5);
  });

  it('refuses non-physical conversions', () => {
    expect(() => convertUnit(5, 'mmol/L', 'mg/dL')).toThrow(UnitConversionError);
    expect(() => convertUnit(5, 'g/L', 'mmol/L')).toThrow(/molar mass/);
    expect(() => convertUnit(5, 'mmol/L', '10*9/L')).toThrow(/incompatible/);
    expect(() => convertUnit(37, 'Cel', 'g/L')).toThrow(/temperature/);
    expect(() => convertUnit(5, 'furlongs', 'm')).toThrow(/unrecognised/);
    expect(isConvertible('mg/dL', 'mmol/L', { molarMass: 180.182 })).toBe(true);
    expect(isConvertible('mg/dL', 'mmol/L')).toBe(false);
  });
});

describe('FHIR builders', () => {
  it('builds a numeric observation with range and derived flag', () => {
    const obs = createNumericObservation({
      loincCode: '2345-7',
      loincDisplay: 'Glucose SerPl-mCnc',
      subject: { reference: 'Patient/p1' },
      effectiveDateTime: '2026-03-05T07:30:00.000Z',
      value: 8.1,
      unit: 'mmol/L',
      refLow: 3.9,
      refHigh: 6.1,
    });
    expect(obs.resourceType).toBe('Observation');
    expect(obs.status).toBe('final');
    expect(obs.category).toEqual([{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory', display: 'laboratory' }] }]);
    expect(loincOf(obs.code as never)).toBe('2345-7');
    expect(observationValue(obs)).toMatchObject({ value: 8.1, unit: 'mmol/L' });
    expect(observationValue(obs).code).toBe('mmol/L');
    expect(observationRange(obs)).toMatchObject({ low: 3.9, high: 6.1, unit: 'mmol/L' });
    expect(interpretationCode(obs)).toBe('H');
    expect(JSON.stringify(obs)).not.toContain('undefined');
  });

  it('prefers a sex-matched reference range', () => {
    const obs = createNumericObservation({ loincCode: '718-7', loincDisplay: 'Hgb', subject: { reference: 'Patient/p1' }, effectiveDateTime: '2026-01-01T00:00:00Z', value: 131, unit: 'g/L', refLow: 130, refHigh: 175, refAppliesTo: 'Male', interpretation: undefined });
    expect(referenceRangeForSex(obs, 'female')).toBeUndefined();
    expect(referenceRangeForSex(obs)).toBeUndefined();
    expect(referenceRangeForSex(obs, 'male')?.high).toBe(175);
  });

  it('builds a variant observation with the Genomics Reporting components', () => {
    const variant = createVariantObservation({
      subject: { reference: 'Patient/p1' },
      effectiveDateTime: '2026-02-01T00:00:00Z',
      referenceSequence: 'NC_000010.11',
      start: 94781940,
      end: 94781940,
      refAllele: 'C',
      altAllele: 'T',
      geneSymbol: 'CYP2C19',
      dnaChange: 'c.681G>A',
      zygosity: 'heterozygous',
    });
    const codes = (variant.component as Array<{ code: { coding: Array<{ code: string }> } }>).map((c) => c.code.coding[0]!.code);
    expect(codes).toEqual(expect.arrayContaining(['48013-7', '81254-5', '69547-8', '48004-6', '48018-6', '53034-5', '48002-0', '92822-6']));
    expect(observationValue(variant, '81254-5')?.value).toBe(94781940);
    expect(JSON.stringify(variant)).not.toContain('undefined');
  });

  it('builds an IPS bundle whose sections resolve to bundle entries', () => {
    const patient = createPatient({ gender: 'male', birthDate: '1980-05-01', name: [{ family: 'Zhang', given: ['San'] }] });
    const condition = { resourceType: 'Condition', clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] }, code: { coding: [{ system: 'http://snomed.info/sct', code: '44054006', display: 'Type 2 diabetes mellitus' }] }, subject: { reference: 'Patient/x' } };
    const bundle = createIpsBundle(patient, [
      { title: 'Problem list', code: '11450-4', entries: [{ resource: condition }] },
      { title: 'Allergies', code: '48765-2', entries: [], emptyReason: 'nil-known' },
    ]);
    const entries = bundle.entry as Array<{ fullUrl?: string; resource: { resourceType: string; id?: string; section?: Array<{ entry?: Array<{ reference: string }>; emptyReason?: string }> } }>;
    expect(bundle.type).toBe('document');
    expect(entries[0]!.resource.resourceType).toBe('Composition');
    const composition = entries[0]!.resource;
    expect(composition.section![0]!.entry![0]!.reference).toBe(entries.find((e) => e.resource.resourceType === 'Condition')!.fullUrl);
    expect(composition.section![1]!.entry).toBeUndefined();
    expect(composition.section![1]!.emptyReason).toBe('nil-known');
    const fullUrls = new Set(entries.map((e) => e.fullUrl));
    for (const ref of collectReferences(composition)) expect(fullUrls.has(ref) || ref.startsWith('Device/')).toBe(true);
    expect(entries[1]!.resource.resourceType).toBe('Patient');
    expect(entries.some((e) => e.resource.resourceType === 'Device')).toBe(true);
  });
});

describe('small helpers', () => {
  it('extracts JSON from prose and fences', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Sure:\n```json\n{"a":[1,2]}\n```\ndone')).toEqual({ a: [1, 2] });
    expect(extractJson('result {"a":{"b":"}"}} tail')).toEqual({ a: { b: '}' } });
    expect(extractJson('nothing here')).toBeUndefined();
  });

  it('generates time-ordered UUIDv7 and prefixed ids', () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(a < b).toBe(true);
    expect(isUuid(a)).toBe(true);
    expect(a.split('-')[2]).toMatch(/^7[0-9a-f]{3}$/);
    expect(isPrefixedUuid('gnt_019b3f20_8c11_7a90_b12e_91204c81a002', 'gnt')).toBe(true);
    expect(isPrefixedUuid('gnt_019b3f20_8c11_7a90_b12e_91204c81a002', 'drp')).toBe(false);
  });

  it('parses report dates and quiet hours', () => {
    expect(toIsoUtc('2026/03/05')).toMatch(/^2026-03-0[45]T/);
    expect(toIsoUtc('2026年3月5日 14:30')).toMatch(/^2026-03-05T/);
    expect(toIsoUtc('2026-03-05T14:30:00+08:00')).toBe('2026-03-05T06:30:00.000Z');
    expect(toIsoUtc('n/a')).toBeUndefined();
    expect(parseQuietHours('23:00-07:00')).toEqual({ startMinutes: 1380, endMinutes: 420 });
    expect(isInQuietHours('23:00-07:00', new Date('2026-01-01T23:30:00'))).toBe(true);
    expect(isInQuietHours('09:00-17:00', new Date('2026-01-01T12:00:00'))).toBe(true);
    expect(isInQuietHours('09:00-17:00', new Date('2026-01-01T18:00:00'))).toBe(false);
  });
});
