import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildElmLibrary, type ConditionSpec, type LabSpec } from '@lifemesh/dsh-health-core/util';
import { CqlEngine, ELM_LIMITS, elmBudget, evaluateClinical, partialDateBounds, type FhirBundle } from './cql.ts';
import { runStage1, type Stage1Input } from './stage1.ts';

/**
 * The ELM the relay compiles, executed by the real `cql-execution` + `cql-exec-fhir` engine inside the
 * fused worker. Fixed "now" so the age arithmetic is exact: born 1979-06-15, evaluated on 2026-12-20.
 */
const NOW = new Date(2026, 11, 20, 9, 30);
const ICD10 = 'http://hl7.org/fhir/sid/icd-10';
const SNOMED = 'http://snomed.info/sct';
const LOINC = 'http://loinc.org';

interface BundleSpec {
  patient?: Record<string, unknown> | null;
  conditions?: Array<{ code?: [string, string]; text?: string; display?: string }>;
  observations?: Array<{ loinc: string; value?: number; unit?: string; valueString?: string }>;
}

function bundle(spec: BundleSpec): FhirBundle {
  const patient = spec.patient === null ? [] : [{ resource: { resourceType: 'Patient', id: 'p1', gender: 'female', birthDate: '1979-06-15', ...spec.patient } }];
  const conditions = (spec.conditions ?? []).map((condition, index) => ({
    resource: {
      resourceType: 'Condition',
      id: `c${index}`,
      clinicalStatus: { text: 'active' },
      code: {
        ...(condition.code ? { coding: [{ system: condition.code[0], code: condition.code[1], ...(condition.display ? { display: condition.display } : {}) }] } : {}),
        ...(condition.text ? { text: condition.text } : {}),
      },
    },
  }));
  const observations = (spec.observations ?? []).map((observation, index) => ({
    resource: {
      resourceType: 'Observation',
      id: `o${index}`,
      status: 'final',
      code: { coding: [{ system: LOINC, code: observation.loinc }], text: `lab ${observation.loinc}` },
      ...(observation.value !== undefined ? { valueQuantity: { value: observation.value, unit: observation.unit ?? '%' } } : {}),
      ...(observation.valueString ? { valueString: observation.valueString } : {}),
    },
  }));
  return { resourceType: 'Bundle', type: 'collection', entry: [...patient, ...conditions, ...observations] };
}

const T2DM: ConditionSpec = { system: ICD10, code: 'E11.9', display: 'Type 2 diabetes mellitus' };
const HBA1C: LabSpec = { loinc: '4548-4', min: 6.5, max: 10, unit: '%' };
const base = { id: 't', conditions: [T2DM], ageMinYears: 18, ageMaxYears: 60, sex: 'female' as const, labs: [HBA1C] };
const matching = bundle({ conditions: [{ code: [ICD10, 'E11.9'], text: 'T2DM' }], observations: [{ loinc: '4548-4', value: 7.1 }] });

let engine: CqlEngine;
const evaluate = (spec: Parameters<typeof buildElmLibrary>[0], data: FhirBundle) => evaluateClinical(buildElmLibrary(spec), data, { engine, now: NOW });
const byName = (result: Awaited<ReturnType<typeof evaluate>>, name: string) => result.statements.find((s) => s.name === name)!;

describe('Stage 1 CQL on the real engine', () => {
  beforeAll(async () => {
    engine = new CqlEngine();
    await engine.warm();
  }, 30_000);
  afterAll(async () => {
    await engine.dispose();
  });

  it('leaves conflicting demographics and untrusted measurements undetermined without mutating the patient', async () => {
    const patient = Object.freeze({ resourceType: 'Patient', id: 'p1', birthDate: '1940-06-15', gender: 'male' });
    const subject = { reference: 'Patient/p1' };
    const observation = { ...matching.entry[2]!.resource, subject, valueQuantity: { value: 11, unit: '%' } };
    const input: Stage1Input = {
      profile: { profileId: 'prf_test', biologicalSex: 'female', birthYear: 1979 },
      engine, now: NOW, bestTier: 'Tier1',
      manifest: { min_provenance_tier: 'Tier2', eligibility: { stage1_cql_elm: buildElmLibrary({ ...base, conditions: [] }) } } as never,
      omics: { evaluateOmicsProbes: async () => { throw new Error('no probes'); } },
      data: { patient, resources: [
        { resourceUid: 'anchor', resource: patient, tier: 'Tier1' },
        { resourceUid: 'other', resource: { ...observation, subject: { reference: 'Patient/p2' } }, tier: 'Tier1' },
        { resourceUid: 'low', resource: observation, tier: 'Tier3' },
        { resourceUid: 'limit', resource: { ...observation, valueQuantity: { ...observation.valueQuantity, comparator: '<' } }, tier: 'Tier1' },
      ] },
    };
    const checked = await runStage1(input);
    expect(checked.verdict).toBe('INDETERMINATE');
    for (const name of ['InAgeBand', 'MatchesSex', 'LabInRange_4548_4']) expect(byName(checked.clinical!, name).tri).toBe('INDETERMINATE');
    expect(patient).toMatchObject({ birthDate: '1940-06-15', gender: 'male' });
    input.data.resources.push({ resourceUid: 'verified', resource: observation, tier: 'Tier2' });
    expect(await runStage1(input)).toMatchObject({ verdict: 'FAIL', pruneReason: 'clinical_fail' });
    input.data.resources.push({ resourceUid: 'duplicate', resource: patient, tier: 'Tier1' });
    expect(await runStage1(input)).toMatchObject({ verdict: 'INDETERMINATE', pruneReason: 'unavailable' });
  });

  it('size-checks a library before running it', () => {
    expect(elmBudget(buildElmLibrary(base)).nodes).toBeGreaterThan(20);
    const wide = { library: { statements: { def: [{ name: 'X', context: 'Patient', expression: { type: 'And', operand: Array.from({ length: 6000 }, () => ({ type: 'Literal', valueType: '{urn:hl7-org:elm-types:r1}Boolean', value: 'true' })) } }] } } };
    expect(elmBudget(wide).nodes).toBeGreaterThan(ELM_LIMITS.nodes);
    const deep = (depth: number): Record<string, unknown> => (depth === 0 ? { type: 'Literal', valueType: '{urn:hl7-org:elm-types:r1}Boolean', value: 'true' } : { type: 'Not', operand: [deep(depth - 1)] });
    expect(elmBudget({ library: { statements: { def: [{ name: 'Y', context: 'Patient', expression: deep(80) }] } } }).maxDepth).toBeGreaterThan(ELM_LIMITS.maxDepth);
  });

  it('passes a profile that satisfies age, sex, condition and lab range, and names the evidence', async () => {
    const result = await evaluate(base, matching);
    expect(result.verdict).toBe('PASS');
    expect(result.ageYears).toBe(47);
    expect(result.statements.map((s) => [s.name, s.tri])).toEqual([
      ['InAgeBand', 'PASS'],
      ['MatchesSex', 'PASS'],
      ['HasIncludedCondition', 'PASS'],
      ['LabInRange_4548_4', 'PASS'],
    ]);
    expect(byName(result, 'HasIncludedCondition').matchedEntries).toEqual([1]);
    expect(byName(result, 'LabInRange_4548_4').matchedEntries).toEqual([2]);
    expect(result.durationMs).toBeLessThan(500);
  });

  it('fails on hard age, sex and lab constraints but keeps an undocumented condition open', async () => {
    const age = await evaluate(base, bundle({ patient: { birthDate: '1960-01-01' }, conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(age.verdict).toBe('FAIL');
    expect(age.ageYears).toBe(66);
    expect(byName(age, 'InAgeBand')).toMatchObject({ tri: 'FAIL' });

    const sex = await evaluate(base, bundle({ patient: { gender: 'male' }, conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(byName(sex, 'MatchesSex').tri).toBe('FAIL');

    const other = await evaluate(base, bundle({ conditions: [{ code: [ICD10, 'J45.909'], text: 'Asthma' }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(other.verdict).toBe('INDETERMINATE');
    expect(byName(other, 'HasIncludedCondition')).toMatchObject({ tri: 'INDETERMINATE', reason: expect.stringContaining('1 条 Condition，无一匹配 E11.9') });

    const high = await evaluate(base, bundle({ conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 11.2 }] }));
    expect(high.verdict).toBe('FAIL');
    expect(byName(high, 'LabInRange_4548_4')).toMatchObject({ tri: 'FAIL', reason: expect.stringContaining('11.2%') });
  });

  it('is INDETERMINATE, not a mismatch, when the record simply lacks the data', async () => {
    const noConditions = await evaluate(base, bundle({ observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(noConditions.verdict).toBe('INDETERMINATE');
    expect(byName(noConditions, 'HasIncludedCondition').reason).toBe('档案中没有 Condition 记录');

    const noLab = await evaluate(base, bundle({ conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '2345-7', value: 5 }] }));
    expect(noLab.verdict).toBe('INDETERMINATE');
    expect(byName(noLab, 'LabInRange_4548_4').reason).toBe('未记录化验 4548-4');

    const otherUnit = await evaluate(base, bundle({ conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 71, unit: 'mmol/mol' }] }));
    expect(byName(otherUnit, 'LabInRange_4548_4').reason).toContain('单位（mmol/mol）与需求（%）不同');

    const qualitative = await evaluate(base, bundle({ conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', valueString: 'high' }] }));
    expect(byName(qualitative, 'LabInRange_4548_4').reason).toBe('化验 4548-4 没有定量结果');

    const noBirthDate = await evaluate(base, bundle({ patient: { birthDate: undefined }, conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(byName(noBirthDate, 'InAgeBand')).toMatchObject({ tri: 'INDETERMINATE', value: null, reason: '档案缺少出生日期，无法计算年龄' });
    expect(noBirthDate.ageYears).toBeNull();
  });

  it('treats a satisfied exclusion as a hard FAIL', async () => {
    const spec = { ...base, excludeConditions: [{ system: SNOMED, code: '419099009', display: 'Dead (finding)' }], absentLabs: ['2160-0'] };
    const excluded = await evaluate(spec, bundle({ conditions: [{ code: [ICD10, 'E11.9'] }, { code: [SNOMED, '419099009'] }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(excluded.verdict).toBe('FAIL');
    expect(byName(excluded, 'HasExcludedCondition')).toMatchObject({ role: 'exclusion', tri: 'FAIL', value: true, reason: '命中排除条件' });

    const contraindicated = await evaluate(spec, bundle({ conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 7 }, { loinc: '2160-0', value: 3 }] }));
    expect(byName(contraindicated, 'HasLab_2160_0')).toMatchObject({ role: 'exclusion', tri: 'FAIL', value: true });

    const clean = await evaluate(spec, matching);
    expect(clean.verdict).toBe('PASS');
    // Nothing in the record shows the excluded condition or the contraindicating lab: both requirements are met.
    expect(byName(clean, 'HasExcludedCondition')).toMatchObject({ role: 'exclusion', tri: 'PASS', value: false });
    expect(byName(clean, 'HasLab_2160_0')).toMatchObject({ role: 'exclusion', tri: 'PASS' });
  });

  it('matches free-text conditions on the recorded wording, case-insensitively', async () => {
    const spec = { id: 't', conditions: [{ system: SNOMED, code: '', text: 'EGFR exon 19 deletion' }], labs: [HBA1C] };
    const hit = await evaluate(spec, bundle({ conditions: [{ text: 'Lung adenocarcinoma with EGFR Exon 19 Deletion (NGS)' }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(hit.verdict).toBe('PASS');
    const miss = await evaluate(spec, bundle({ conditions: [{ text: 'EGFR L858R' }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(byName(miss, 'HasIncludedCondition')).toMatchObject({ tri: 'INDETERMINATE', reason: expect.stringContaining('egfr exon 19 deletion') });
  });

  it('answers any of several coded conditions, not only the first one', async () => {
    const spec = { id: 't', conditions: [T2DM, { system: ICD10, code: 'E11.65', display: 'T2DM with hyperglycemia' }], labs: [HBA1C] };
    const second = await evaluate(spec, bundle({ conditions: [{ code: [ICD10, 'E11.65'] }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(second.verdict).toBe('PASS');
    expect(byName(second, 'HasIncludedCondition').matchedEntries).toEqual([1]);
  });

  it('brackets a birth date known only to the year', async () => {
    expect(partialDateBounds('1979')).toEqual({ earliest: '1979-01-01', latest: '1979-12-31' });
    expect(partialDateBounds('1979-02')).toEqual({ earliest: '1979-02-01', latest: '1979-02-28' });
    expect(partialDateBounds('1979-02-15')).toBeUndefined();

    const inside = await evaluate(base, bundle({ patient: { birthDate: '1979' }, conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(inside.verdict).toBe('PASS');
    expect(inside.ageYears).toBeNull();
    const upper = await evaluate({ ...base, ageMaxYears: 46 }, bundle({ patient: { birthDate: '1979' }, conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(upper.verdict).toBe('INDETERMINATE');
    expect(upper.ageYears).toBeNull();
    expect(byName(upper, 'InAgeBand')).toMatchObject({ tri: 'INDETERMINATE', value: null });

    const straddling = await evaluate({ ...base, ageMinYears: 47 }, bundle({ patient: { birthDate: '1979' }, conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(straddling.verdict).toBe('INDETERMINATE');
    expect(straddling.error).toContain('出生日期只精确到年份，年龄正好落在区间边界');

    const outside = await evaluate({ ...base, ageMinYears: 50 }, bundle({ patient: { birthDate: '1979' }, conditions: [{ code: [ICD10, 'E11.9'] }], observations: [{ loinc: '4548-4', value: 7 }] }));
    expect(outside.verdict).toBe('FAIL');
  });

  it('runs a library that does not follow the builder naming: every public boolean is a requirement', async () => {
    const elm = {
      library: {
        identifier: { id: 'Other', version: '1' },
        usings: { def: [{ localIdentifier: 'System', uri: 'urn:hl7-org:elm-types:r1' }, { localIdentifier: 'FHIR', uri: 'http://hl7.org/fhir', version: '4.0.1' }] },
        statements: {
          def: [
            { name: 'Patient', context: 'Patient', expression: { type: 'SingletonFrom', operand: { type: 'Retrieve', dataType: '{http://hl7.org/fhir}Patient', templateId: 'http://hl7.org/fhir/StructureDefinition/Patient' } } },
            { name: 'IsAdult', context: 'Patient', accessLevel: 'Public', expression: { type: 'GreaterOrEqual', operand: [{ type: 'CalculateAgeAt', precision: 'Year', operand: [{ type: 'ToDate', operand: [{ type: 'Property', path: 'birthDate.value', source: { type: 'AliasRef', name: 'Patient' } }] }, { type: 'Today' }] }, { type: 'Literal', valueType: '{urn:hl7-org:elm-types:r1}Integer', value: '18' }] } },
          ],
        },
      },
    };
    const adult = await evaluateClinical(elm, bundle({}), { engine, now: NOW });
    expect(adult.verdict).toBe('PASS');
    const child = await evaluateClinical(elm, bundle({ patient: { birthDate: '2015-03-03' } }), { engine, now: NOW });
    expect(child.verdict).toBe('FAIL');
  });

  it('blows the fuse on a runaway library and keeps working afterwards', async () => {
    const heavy = {
      library: {
        identifier: { id: 'Heavy', version: '1' },
        usings: { def: [{ localIdentifier: 'System', uri: 'urn:hl7-org:elm-types:r1' }, { localIdentifier: 'FHIR', uri: 'http://hl7.org/fhir', version: '4.0.1' }] },
        statements: {
          def: [
            { name: 'Patient', context: 'Patient', expression: { type: 'SingletonFrom', operand: { type: 'Retrieve', dataType: '{http://hl7.org/fhir}Patient' } } },
            ...Array.from({ length: 400 }, (_, index) => ({
              name: `Count${index}`,
              context: 'Patient',
              accessLevel: 'Public',
              expression: {
                type: 'GreaterOrEqual',
                operand: [
                  { type: 'Count', source: { type: 'Query', source: [{ alias: 'O', expression: { type: 'Retrieve', dataType: '{http://hl7.org/fhir}Observation' } }] } },
                  { type: 'Literal', valueType: '{urn:hl7-org:elm-types:r1}Integer', value: '0' },
                ],
              },
            })),
          ],
        },
      },
    };
    const big = bundle({ observations: Array.from({ length: 4000 }, (_, index) => ({ loinc: `L${index % 50}-${index}`, value: index })) });
    const result = await evaluateClinical(heavy, big, { engine: new CqlEngine(150), now: NOW });
    expect(result.verdict).toBe('INDETERMINATE');
    expect(result.error).toContain('exceeded 150 ms');
    expect(result).toMatchObject({ timedOut: true, unavailable: true });
    expect(result.durationMs).toBeGreaterThanOrEqual(140);
    // The shared engine was never touched; a fresh one after a blown fuse still answers.
    const fresh = new CqlEngine(150);
    await fresh.warm();
    expect((await evaluateClinical(heavy, big, { engine: fresh, now: NOW })).error).toContain('exceeded 150 ms');
    // Reuse the engine whose worker was just terminated. Its old exit event
    // must not cancel the replacement or reset another profile mid-query.
    await fresh.warm();
    const cases = [matching, bundle({}), matching, bundle({})];
    const results = await Promise.all(cases.map(b => evaluateClinical(buildElmLibrary(base), b, {engine:fresh, now:NOW})));
    expect(results.map(r => r.verdict)).toEqual(['PASS','INDETERMINATE','PASS','INDETERMINATE']);
    expect(results.every(r => !r.unavailable)).toBe(true);
    expect((await evaluate(base, matching)).verdict).toBe('PASS');
    await fresh.dispose();
  }, 60_000);

  it('fails closed on a library the engine cannot run', async () => {
    const broken = { library: { identifier: { id: 'Broken', version: '1' }, statements: { def: [{ name: 'X', context: 'Patient', expression: { type: 'Teleport', operand: [] } }] } } };
    const result = await evaluateClinical(broken, bundle({}), { engine, now: NOW });
    expect(result.verdict).toBe('INDETERMINATE');
    expect(result.error).toBeTruthy();
    expect((await evaluateClinical(undefined, bundle({}), { engine, now: NOW })).error).toContain('no stage1_cql_elm');
    expect((await evaluateClinical({ library: { statements: { def: [{ name: 'X', context: 'Patient', expression: { type: 'Not', operand: [{ type: 'Literal', valueType: '{urn:hl7-org:elm-types:r1}Boolean', value: 'true' }] } }] } } }, bundle({}), { engine, now: NOW })).verdict).toBe('INDETERMINATE');
  });

  it('refuses a library whose codes cite a code system it never defines', async () => {
    // The record holds the condition, but with no code system the engine compares every code as unequal: a silent miss.
    const elm = buildElmLibrary(base) as { library: { codeSystems?: unknown } };
    const { codeSystems: _dropped, ...withoutSystems } = elm.library;
    const result = await evaluateClinical({ library: withoutSystems }, matching, { engine, now: NOW });
    expect(result.verdict).toBe('INDETERMINATE');
    expect(result.error).toContain('ICD10');
    expect(result.statements).toEqual([]);
  });

  it('evaluates a hundred demands in well under the two-second budget', async () => {
    const started = performance.now();
    let passes = 0;
    for (let index = 0; index < 100; index += 1) {
      const spec = { ...base, id: `d${index}`, ageMinYears: 18 + (index % 5), labs: [{ ...HBA1C, min: 6 + (index % 3) * 0.5 }] };
      if ((await evaluate(spec, matching)).verdict === 'PASS') passes += 1;
    }
    const total = performance.now() - started;
    expect(passes).toBe(100);
    expect(total).toBeLessThan(2000);
  }, 60_000);
});
