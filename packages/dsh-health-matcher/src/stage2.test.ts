import { describe, expect, it, vi } from 'vitest';
import { attributeEvidence, buildPrompt, compactResource, extractJsonObject, lexicalFallback, quoteSupport, retrieveContext, runStage2, tokens, type ContextSource, type ContextVault } from './stage2.ts';

const res_1: ContextSource = { resourceUid: 'res_0193a81c_4b20_7e10_8c11_a490d112b009', resourceType: 'Condition', provenanceTier: 'Tier1', effectiveDate: '2026-04-12', text: 'Condition [2026-04-12]: 2026-04-12 肺活检病理提示肺腺癌，二代测序检出 EGFR 19号外显子缺失突变 · (active)' };
const res_2: ContextSource = { resourceUid: 'res_2', resourceType: 'Observation', provenanceTier: 'Tier1', effectiveDate: '2026-11-02', text: 'Observation [2026-11-02]: HbA1c = 7.1 %' };
const res_3: ContextSource = { resourceUid: 'res_3', resourceType: 'Observation', provenanceTier: 'Tier2', effectiveDate: '2026-10-30', text: 'Observation [2026-10-30]: Creatinine = 78 umol/L' };
const sources = [res_1, res_2, res_3];

const criteria = [
  { criterion_id: 'inc_01', type: 'inclusion' as const, text: 'EGFR exon 19 deletion or L858R mutation confirmed by NGS', weight: 1, mandatory: true },
  { criterion_id: 'inc_02', type: 'inclusion' as const, text: 'HbA1c ≥ 6.5% within the last 6 months', weight: 1, mandatory: true },
  { criterion_id: 'inc_03', type: 'inclusion' as const, text: 'No uncontrolled brain metastases on a recent contrast MRI', weight: 1, mandatory: true },
  { criterion_id: 'exc_01', type: 'exclusion' as const, text: 'Prior EGFR inhibitor therapy', weight: 0.5, mandatory: true },
];

describe('Stage 2 context', () => {
  it('compacts a resource to its clinical line and never leaks identifiers', () => {
    const condition = compactResource({ resourceType: 'Condition', id: 'cond-77', subject: { reference: 'Patient/pat-1' }, code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'C34.9' }], text: 'Lung adenocarcinoma' }, clinicalStatus: { text: 'active' }, onsetDateTime: '2026-04-12', note: [{ text: 'Dr. Zhang at City Hospital' }] });
    expect(condition).toBe('Condition [2026-04-12]: Lung adenocarcinoma · C34.9 (hl7.org/fhir/sid/icd-10) (active)');
    expect(condition).not.toContain('Zhang');
    const observation = compactResource({ resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '4548-4', display: 'Hemoglobin A1c' }] }, valueQuantity: { value: 7.1, unit: '%' }, effectiveDateTime: '2026-11-02' });
    expect(observation).toBe('Observation [2026-11-02]: Hemoglobin A1c · 4548-4 (loinc.org) = 7.1 %');
    expect(compactResource({ resourceType: 'Patient', id: 'p', name: [{ text: 'Zhang Wei' }], gender: 'female', birthDate: '1979' })).toBe('Patient: sex female, born 1979');
    expect(compactResource({ resourceType: 'Condition', code: { text: 'x'.repeat(2000) } })).toHaveLength(700);
    expect(compactResource({ resourceType: 'Observation', code: { text: 'Panel' }, component: [{ code: { text: 'Sodium' }, valueQuantity: { value: 140, unit: 'mmol/L' } }] })).toBe('Observation: Panel = Sodium=140 mmol/L');
  });

  it('tokenises English words and Chinese bigrams and grades quotes', () => {
    expect([...tokens('EGFR exon 19 deletion')]).toEqual(['egfr', 'exon', '19', 'deletion']);
    expect([...tokens('肺腺癌')]).toEqual(['肺腺', '腺癌']);
    expect([...tokens('年龄')]).toEqual(['年龄']);
    expect(quoteSupport('二代测序检出 EGFR 19号外显子缺失突变', res_1.text)).toBe('verbatim');
    expect(quoteSupport('EGFR 19号外显子缺失突变', res_1.text)).toBe('verbatim');
    expect(quoteSupport('NGS 测序检出 EGFR 19号外显子缺失突变', res_1.text)).toBe('fuzzy');
    expect(quoteSupport('NGS detected EGFR exon 19 deletion mutation', res_1.text)).toBe('none');
    expect(quoteSupport('brain metastases were found on MRI', res_1.text)).toBe('none');
    expect(quoteSupport('ok', res_1.text)).toBe('none');
  });

  it('extracts a JSON object from bare, fenced or prose-wrapped answers', () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(extractJsonObject('Here it is:\n```json\n{"a": [1, {"b": "}"}]}\n```\nDone.')).toEqual({ a: [1, { b: '}' }] });
    expect(extractJsonObject('Sure! {"criteria_evaluations": [{"criterion_id": "inc_01"}]} hope that helps')).toEqual({ criteria_evaluations: [{ criterion_id: 'inc_01' }] });
    expect(extractJsonObject('not json at all')).toBeUndefined();
    expect(extractJsonObject('{"broken": ')).toBeUndefined();
  });

  it('recalls, per criterion, the extracts that answer it, seeded with Stage 1 evidence', async () => {
    const vault: ContextVault = {
      async hybridSearch(_profileId, query) {
        if (/HbA1c/i.test(query)) return [{ resourceUid: 'res_2', score: 0.8, snippet: '' }];
        if (/EGFR/.test(query)) return [{ resourceUid: 'res_1', score: 0.9, snippet: '' }];
        return [];
      },
      listFhirJson: () => [
        { resourceUid: 'res_p', resource: { resourceType: 'Patient', gender: 'female', birthDate: '1979' }, tier: 'Tier3' },
        { resourceUid: 'res_1', resource: { resourceType: 'Condition', code: { text: 'Lung adenocarcinoma with EGFR exon 19 deletion' }, onsetDateTime: '2026-04-12' }, tier: 'Tier1' },
        { resourceUid: 'res_2', resource: { resourceType: 'Observation', code: { text: 'HbA1c' }, valueQuantity: { value: 7.1, unit: '%' }, effectiveDateTime: '2026-11-02' }, tier: 'Tier1' },
        { resourceUid: 'res_3', resource: { resourceType: 'Observation', code: { text: 'Creatinine' }, valueQuantity: { value: 78, unit: 'umol/L' }, effectiveDateTime: '2026-10-30' }, tier: 'Tier2' },
      ],
    };
    const found = await retrieveContext(vault, 'prf', criteria, [{ statement: 'LabInRange_4548_4', label: 'HbA1c 7.1 %', resourceUids: ['res_2'] }]);
    expect(found.map((source) => source.resourceUid)).toEqual(['res_2', 'res_1']);
    expect(found.some((source) => source.resourceType === 'Patient')).toBe(false);
    expect(found[0]).toMatchObject({ provenanceTier: 'Tier1', effectiveDate: '2026-11-02' });
    // Caps are honoured.
    expect((await retrieveContext(vault, 'prf', criteria, [], { maxSources: 1 })).length).toBe(1);
    expect((await retrieveContext(vault, 'prf', criteria, [], { maxChars: 100 })).length).toBe(1);
    // Never trigger an embedding backend, including when it is configured.
    const broken: ContextVault = { ...vault, hybridSearch: vi.fn(async () => Promise.reject(new Error('no embedder'))) };
    expect((await retrieveContext(broken, 'prf', [criteria[1]!], [])).map((source) => source.resourceUid)).toContain('res_2');
    expect(broken.hybridSearch).not.toHaveBeenCalled();
  });
});

describe('Stage 2 evidence attribution', () => {
  const modelOutput = {
    criteria_evaluations: [
      { criterion_id: 'inc_01', verdict: 'MET', confidence: 0.96, evidence_resource_uids: [res_1.resourceUid], evidence_quote: '二代测序检出 EGFR 19号外显子缺失突变', missing_action_hint: null },
      { criterion_id: 'inc_02', verdict: 'MET', confidence: 0.9, evidence_resource_uids: ['res_2'], evidence_quote: 'HbA1c = 7.1 %', missing_action_hint: null },
      { criterion_id: 'inc_03', verdict: 'UNKNOWN_MISSING_TEST', confidence: 0.88, evidence_resource_uids: [], evidence_quote: '本地档案中缺少近 30 天内的脑部增强 MRI 报告。', missing_action_hint: '需确认近 30 天内无未控制的脑转移症状或近期脑部 MRI 阴性' },
      { criterion_id: 'exc_01', verdict: 'NOT_MET', confidence: 0.85, evidence_resource_uids: [], evidence_quote: '档案中没有 EGFR 抑制剂用药记录。', missing_action_hint: null },
    ],
  };

  it('accepts judgments that the cited extracts back', () => {
    const { evaluations, warnings } = attributeEvidence(criteria, modelOutput, sources);
    expect(warnings).toEqual([expect.stringContaining('exc_01')]);
    expect(evaluations[3]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', evidenceResourceUids: [] });
    expect(evaluations[0]).toEqual({ criterionId: 'inc_01', verdict: 'MET', confidence: 0.96, evidenceResourceUids: [res_1.resourceUid], evidenceQuote: '二代测序检出 EGFR 19号外显子缺失突变' });
    expect(evaluations[2]).toMatchObject({ verdict: 'UNKNOWN_MISSING_TEST', missingActionHint: expect.stringContaining('脑部 MRI') });
  });

  it('downgrades a MET with unknown ids, a fabricated quote, or no support at all', () => {
    const invented = attributeEvidence(criteria, { criteria_evaluations: [{ criterion_id: 'inc_01', verdict: 'MET', confidence: 0.99, evidence_resource_uids: ['res_does_not_exist'], evidence_quote: 'EGFR L858R' }] }, sources);
    expect(invented.evaluations[0]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0.5, evidenceResourceUids: [] });
    expect(invented.warnings.join(' ')).toContain('不在上下文中的资源 id');
    expect(invented.warnings.join(' ')).toContain('没有可引用的证据');

    const fabricated = attributeEvidence(criteria, { criteria_evaluations: [{ criterion_id: 'inc_01', verdict: 'MET', confidence: 0.99, evidence_resource_uids: [res_2.resourceUid], evidence_quote: 'NGS confirmed EGFR L858R in the lung biopsy' }] }, sources);
    expect(fabricated.evaluations[0]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0.5, missingActionHint: expect.stringContaining('核实') });
    expect(fabricated.warnings.join(' ')).toContain('引用不在所引记录中');

    // A paraphrased quote can aid lookup but cannot attest to a verdict.
    const fuzzy = attributeEvidence(criteria, { criteria_evaluations: [{ criterion_id: 'inc_01', verdict: 'MET', confidence: 0.99, evidence_resource_uids: [res_1.resourceUid], evidence_quote: 'NGS detected EGFR 19号外显子缺失突变' }] }, sources);
    expect(fuzzy.evaluations[0]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0.5 });

    // An unsupported NOT_MET cannot reach the hard bar.
    const unsupported = attributeEvidence(criteria, { criteria_evaluations: [{ criterion_id: 'inc_01', verdict: 'NOT_MET', confidence: 0.99, evidence_resource_uids: [res_2.resourceUid], evidence_quote: 'the biopsy was benign' }] }, sources);
    expect(unsupported.evaluations[0]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0.5 });
    // Absence of documentation is not proof of a negative.
    const absence = attributeEvidence(criteria, { criteria_evaluations: [{ criterion_id: 'exc_01', verdict: 'NOT_MET', confidence: 0.95, evidence_resource_uids: [], evidence_quote: '档案中没有 EGFR 抑制剂用药记录。' }] }, sources);
    expect(absence.evaluations[3]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0.5 });
    expect(absence.warnings.some((warning) => warning.includes('exc_01'))).toBe(true);
  });

  it('fills in what the model left out and ignores what it invented', () => {
    const { evaluations, warnings } = attributeEvidence(criteria, { criteria_evaluations: [
      { criterion_id: 'inc_02', verdict: 'met', confidence: 1.7, evidence_resource_uids: ['res_2'], evidence_quote: 'HbA1c = 7.1 %' },
      { criterion_id: 'inc_03', verdict: 'UNKNOWN_MISSING_TEST', confidence: 0.7 },
      { criterion_id: 'exc_01', verdict: 'PROBABLY_NOT', confidence: 0.7 },
      { criterion_id: 'inc_99', verdict: 'MET', confidence: 1 },
    ] }, sources);
    expect(evaluations[0]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0.3, missingActionHint: expect.stringContaining('模型未返回') });
    expect(evaluations[1]).toMatchObject({ verdict: 'MET', confidence: 1 });
    expect(evaluations[2]).toMatchObject({ verdict: 'UNKNOWN_MISSING_TEST', missingActionHint: '需补充：No uncontrolled brain metastases on a recent contrast MRI 所需的检查或报告' });
    expect(evaluations[3]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0.7 });
    expect(warnings.some((warning) => warning.includes('inc_99'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('PROBABLY_NOT'))).toBe(true);
  });
});

describe('Stage 2 end to end', () => {
  const scripted = (text: string) => ({ complete: vi.fn(async () => ({ text, usageTokens: 1234 })) });
  const good = JSON.stringify({
    criteria_evaluations: [
      { criterion_id: 'inc_01', verdict: 'MET', confidence: 0.96, evidence_resource_uids: [res_1.resourceUid], evidence_quote: 'EGFR 19号外显子缺失突变', missing_action_hint: null },
      { criterion_id: 'inc_02', verdict: 'MET', confidence: 0.91, evidence_resource_uids: [res_2.resourceUid], evidence_quote: 'HbA1c = 7.1 %', missing_action_hint: null },
      { criterion_id: 'inc_03', verdict: 'UNKNOWN_MISSING_TEST', confidence: 0.88, evidence_resource_uids: [], evidence_quote: '本地档案中缺少近 30 天内的脑部增强 MRI 报告。', missing_action_hint: '需确认近 30 天内无未控制的脑转移症状或近期脑部 MRI 阴性' },
      { criterion_id: 'exc_01', verdict: 'NOT_MET', confidence: 0.85, evidence_resource_uids: [], evidence_quote: '档案中没有 EGFR 抑制剂用药记录。', missing_action_hint: null },
    ],
  });

  it('builds a prompt that carries only the compacts', () => {
    const prompt = buildPrompt(criteria, sources, { title: 'EGFR cohort', summary: 'A study.' });
    expect(prompt).toContain('[inc_01] inclusion (mandatory): EGFR exon 19 deletion');
    expect(prompt).toContain('[res_2] Observation · Tier1 · 2026-11-02');
    expect(prompt).toContain('HbA1c = 7.1 %');
    expect(prompt).toContain('Answer with the JSON object only.');
  });

  it('never calls a configured model, including on retry', async () => {
    const model = scripted(good);
    for (let i = 0; i < 2; i++) {
      const result = await runStage2({ criteria, sources, model });
      expect(result).toMatchObject({ modelUsed: false, tokensUsed: 0, score: { status: 'UNDETERMINED', score: null } });
      expect(result.evaluations.every(row => row.verdict === 'UNKNOWN_AMBIGUOUS')).toBe(true);
    }
    expect(model.complete).not.toHaveBeenCalled();
  });

  it('refuses a NO_MATCH built on a quote the record does not contain', async () => {
    const forged = JSON.stringify({ criteria_evaluations: [
      { criterion_id: 'inc_01', verdict: 'NOT_MET', confidence: 0.99, evidence_resource_uids: [res_2.resourceUid], evidence_quote: 'biopsy was benign, no mutation', missing_action_hint: null },
      { criterion_id: 'inc_02', verdict: 'MET', confidence: 0.9, evidence_resource_uids: [res_2.resourceUid], evidence_quote: 'HbA1c = 7.1 %', missing_action_hint: null },
      { criterion_id: 'inc_03', verdict: 'MET', confidence: 0.9, evidence_resource_uids: [res_1.resourceUid], evidence_quote: 'no brain metastases anywhere', missing_action_hint: null },
      { criterion_id: 'exc_01', verdict: 'NOT_MET', confidence: 0.9, evidence_resource_uids: [], evidence_quote: '', missing_action_hint: null },
    ] });
    const result = attributeEvidence(criteria, JSON.parse(forged), sources);
    expect(result.evaluations.map(row => row.verdict)).toEqual(['UNKNOWN_AMBIGUOUS', 'MET', 'UNKNOWN_AMBIGUOUS', 'UNKNOWN_AMBIGUOUS']);
    expect(result.warnings.length).toBe(3);
    expect(quoteSupport('HbA1c = 71 %', res_2.text)).not.toBe('verbatim');
  });

  it('does not infer eligibility from hints or service failure', async () => {
    const hints = [{ statement: 'LabInRange_4548_4', label: 'HbA1c 7.1 % in range', resourceUids: ['res_2'] }];
    const failure = { complete: vi.fn(async () => Promise.reject(new Error('provider detail'))) };
    for (const model of [undefined, failure, scripted('garbage')]) {
      const result = await runStage2({ criteria, sources, hints, model });
      expect(result.evaluations).toHaveLength(criteria.length);
      expect(result.evaluations.every(row => row.verdict === 'UNKNOWN_AMBIGUOUS')).toBe(true);
      expect(result.score).toMatchObject({ status: 'UNDETERMINED', score: null });
      expect(JSON.stringify(result)).not.toContain('provider detail');
      if (model) expect(model.complete).not.toHaveBeenCalled();
    }
  });

  it('does not confirm exclusions, inclusions or empty criterion sets', async () => {
    const evaluations = lexicalFallback(criteria, sources, []);
    expect(evaluations[0]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0, evidenceResourceUids: [] });
    expect(evaluations[3]).toMatchObject({ verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0 });
    const missing = await runStage2({ criteria: [], sources });
    expect(missing.warnings).toEqual(['需求没有 Stage 2 条款']);
    expect(missing.score.status).toBe('UNDETERMINED');
    for (const malformed of [undefined, {}, [null, { criterion_id: '  ' }]]) {
      expect(await runStage2({ criteria: malformed as never, sources })).toEqual(missing);
    }
  });
});
