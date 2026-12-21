import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { signCatalog } from '@lifemesh/dsh-health-core/catalog';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, SignJWT, exportJWK, type JWK } from 'jose';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { detectHintType, listZipEntries, readZipEntry } from './hint.ts';
import { parseAppleHealthExport } from './apple-health.ts';
import { parseDelimited, parseWearableCsv } from './wearable-csv.ts';
import { AUTO_COMMIT_GATE, buildObservationDraft, confidenceGate, createLlmExtractor, findReportDate, parseLabValue, parseReferenceRange, ruleBasedExtractor } from './structured-extract.ts';
import { assessDocumentStructure, assessProvenance } from './provenance.ts';
import { verifySequencingManifest, verifySmartHealthCard } from './shc.ts';
import { IngestService } from './service.ts';

const PASS = 'correct-horse-battery-staple';

describe('lab value and range parsing', () => {
  it('parses numbers, comparators, printed flags and qualitative results', () => {
    expect(parseLabValue('6.4')).toEqual({ kind: 'number', value: 6.4 });
    expect(parseLabValue('<0.5')).toEqual({ kind: 'number', value: 0.5, comparator: '<' });
    expect(parseLabValue('≥ 10')).toMatchObject({ kind: 'number', value: 10, comparator: '>=' });
    expect(parseLabValue('125 ↑')).toMatchObject({ kind: 'number', value: 125, flag: 'H' });
    expect(parseLabValue('3.9 L')).toMatchObject({ kind: 'number', value: 3.9, flag: 'L' });
    expect(parseLabValue('1,234.00')).toMatchObject({ kind: 'number', value: 1234 });
    expect(parseLabValue('1,234')).toEqual({ kind: 'unknown', text: '1,234' });
    expect(parseLabValue('5,60')).toEqual({ kind: 'number', value: 5.6 });
    expect(parseLabValue('＞2.1')).toEqual({ kind: 'number', value: 2.1, comparator: '>' });
    expect(parseLabValue('＜＝7,4')).toEqual({ kind: 'number', value: 7.4, comparator: '<=' });
    expect(parseLabValue('阴性')).toEqual({ kind: 'qualitative', text: '阴性' });
    expect(parseLabValue('阳性')).toMatchObject({ kind: 'qualitative', text: '阳性', flag: 'POS' });
    expect(parseLabValue('positive')).toMatchObject({ kind: 'qualitative', flag: 'POS' });
    expect(parseLabValue('-')).toEqual({ kind: 'unknown' });
    expect(parseLabValue('abc')).toEqual({ kind: 'unknown' });
  });

  it('parses reference ranges in the spellings hospitals use', () => {
    expect(parseReferenceRange('3.9-6.1')).toEqual({ low: 3.9, high: 6.1 });
    expect(parseReferenceRange('3.9~6.1')).toEqual({ low: 3.9, high: 6.1 });
    expect(parseReferenceRange('4.0～6.0')).toEqual({ low: 4, high: 6 });
    expect(parseReferenceRange('0.5 - 1.5 mg/dL')).toEqual({ low: 0.5, high: 1.5, unit: 'mg/dL' });
    expect(parseReferenceRange('<5.2')).toEqual({ high: 5.2, text: '<5.2' });
    expect(parseReferenceRange('≤ 5.2 mmol/L')).toEqual({ high: 5.2, unit: 'mmol/L' });
    expect(parseReferenceRange('6.4')).toBeUndefined();
    expect(findReportDate('采样时间：2026-01-18 07:32 报告单号 2026011800123')).toEqual({ date: '2026-01-18', confidence: 0.98 });
    expect(findReportDate('Collected: 2026/01/18 07:32:11')?.date).toBe('2026-01-18');
    expect(findReportDate('Collected: 2026/01/18 07:32:11.125-02:00')?.date).toBe('2026-01-18T09:32:11.125Z');
    expect(findReportDate('报告日期：2026-01-18 07:32')).toBeUndefined();
    expect(findReportDate('no date here')).toBeUndefined();
    expect(findReportDate('采样时间: 2026-01-\nGlucose 6.4 mmol/L')).toBeUndefined();
    expect(findReportDate('Collected: 2025-02-29')).toBeUndefined();
  });
});

describe('rule-based structured extraction', () => {
  const report = {
    text: ['北京协和医院 检验报告单', '姓名: 张三  性别: 男  报告单号: 2026012000123  采样时间: 2026-01-18 07:32', '葡萄糖 6.4 mmol/L ↑ (3.9-6.1)', '诊断: 2型糖尿病', '用药: 二甲双胍 0.5g bid'].join('\n'),
    tables: [{ page: 1, index: 0, rows: [
      ['项目', '结果', '单位', '参考范围', '提示'],
      ['葡萄糖 GLU', '6.4', 'mmol/L', '3.9-6.1', '↑'],
      ['糖化血红蛋白 HbA1c', '50', 'mmol/mol', '20-41 mmol/mol', ''],
      ['肌酐 Cr', '1.3', 'mg/dL', '0.7-1.3', ''],
      ['白细胞 WBC', '阴性', '', '3.5-9.5', ''],
      ['钾 K', '640', 'mmol/L', '3.5-5.2', ''],
      ['总胆固醇 CHOL', '215', 'mg/dL', '<5.2 mmol/L', ''],
    ] }],
  };

  it('normalises units, maps LOINC, flags outliers and keeps low-confidence drafts for review', async () => {
    const drafts = await ruleBasedExtractor({ ...report, blocks: [], patientId: 'pat-1', lang: 'zh' });
    const byName = Object.fromEntries(drafts.map((d) => [d.label, d]));
    expect(Object.keys(byName).length).toBeGreaterThanOrEqual(7);
    const glucose = byName['葡萄糖 Glucose (serum/plasma)']!;
    expect(glucose.fhirJson['code']).toMatchObject({ coding: [{ code: '2345-7' }] });
    expect(glucose.fhirJson['valueQuantity']).toMatchObject({ value: 6.4, unit: 'mmol/L' });
    expect(glucose.autoCommit).toBe(true);
    const a1c = byName['糖化血红蛋白 Hemoglobin A1c (NGSP)']!;
    // A generic label and an incompatible unit do not certify a reporting method.
    expect(a1c.fhirJson['valueQuantity']).toMatchObject({ value: 50, unit: 'mmol/mol' });
    expect(a1c.fhirJson['referenceRange']).toMatchObject([{ low: { value: 20 }, high: { value: 41 } }]);
    expect(a1c.autoCommit).toBe(false);
    expect(a1c.flaggedFields.some(field => field.path === 'valueQuantity.unit')).toBe(true);
    const creatinine = byName['肌酐 Creatinine']!;
    expect(creatinine.fhirJson['valueQuantity']).toMatchObject({ value: expect.closeTo(114.9, 0), unit: 'umol/L' }); // ×88.4
    // Potassium 640 mmol/L is > 5× the reference high: an OCR misread, never auto-committed.
    const potassium = byName['钾 Potassium']!;
    expect(potassium.autoCommit).toBe(false);
    expect(potassium.flaggedFields.map((f) => f.reason).join()).toMatch(/OCR misread/);
    // A printed reference unit that differs from the result unit (215 mg/dL vs "<5.2 mmol/L") converts the range, not the outlier gate.
    const cholesterol = byName['总胆固醇 Total cholesterol']!;
    expect(cholesterol.fhirJson['valueQuantity']).toMatchObject({ value: expect.closeTo(5.56, 2), unit: 'mmol/L' });
    expect(cholesterol.autoCommit).toBe(true);
    expect(byName['诊断: 2型糖尿病']!.autoCommit).toBe(false);
    expect(byName['用药: 二甲双胍 0.5g bid']!.autoCommit).toBe(false);
    const { autoCommit, needsReview } = confidenceGate(drafts);
    expect(autoCommit.every((d) => d.flaggedFields.length === 0)).toBe(true);
    expect(needsReview).toHaveLength(5); // Including the unresolved reporting method.
    expect(needsReview.some(d => d.fhirJson['valueString'] === '阴性')).toBe(true);
    // This report has a local day but no UTC offset.
    expect(glucose.fhirJson['effectiveDateTime']).toBe('2026-01-18');
    expect(drafts.every((d) => d.id.match(/^[A-Za-z0-9\-.]{1,64}$/))).toBe(true);
  });

  it('never lets a model-only draft past the gate and merges model output with rules', async () => {
    const extractor = createLlmExtractor({
      complete: async () => JSON.stringify([
        { resourceType: 'Observation', name: '葡萄糖 GLU', value: 6.4, unit: 'mmol/L', effectiveDateTime: '2026-01-18T07:32:00Z', confidence: 1 },
        { resourceType: 'Observation', name: '尿酸 UA', value: 482, unit: 'umol/L', effectiveDateTime: '2026-01-18T07:32:00Z', referenceLow: 208, referenceHigh: 428, confidence: 0.99 },
        { resourceType: 'Observation', name: 'some unknown analyte', value: 1, unit: 'U/L', confidence: 1 },
      ]),
    });
    const drafts = await extractor({ text: '采样时间: 2026-01-18 07:32', tables: [{ page: 1, index: 0, rows: [['项目', '结果', '单位', '参考范围'], ['葡萄糖 GLU', '6.4', 'mmol/L', '3.9-6.1']] }], blocks: [], patientId: 'pat-1' });
    const uric = drafts.find((d) => d.label === '尿酸 Uric acid')!;
    expect(uric.fhirJson['valueQuantity']).toMatchObject({ value: 482, unit: 'umol/L' });
    expect(uric.autoCommit).toBe(false); // model confidence is capped below the gate
    expect(drafts.filter((d) => d.label.includes('Glucose'))).toHaveLength(1); // not duplicated
    expect(drafts.find((d) => d.fhirJson['code'] && (d.fhirJson['code'] as { text?: string }).text === 'some unknown analyte')).toBeTruthy();
  });

  it('dates without a printed report date never auto-commit', () => {
    const n = buildObservationDraft({ patientId: 'p', nameText: '葡萄糖', value: { kind: 'number', value: 6 }, unit: 'mmol/L', dateConfidence: 0.5, confidences: { code: 0.98, value: 1, unit: 1 } });
    expect(n.flaggedFields.some((f) => f.path === 'effectiveDateTime' && f.confidence < AUTO_COMMIT_GATE)).toBe(true);
    expect(n.resource.effectiveDateTime).toBeUndefined();
  });

  it('keeps row precision, strict bounds and missing evidence separate from document defaults', async () => {
    const drafts = await ruleBasedExtractor({
      patientId: 'p', blocks: [], defaultDate: '2026-06-30T12:00:00Z', text: 'Collected: 2026-06-01',
      tables: [{ page: 1, index: 0, rows: [
        ['Test', 'Result', 'Unit', 'Reference', 'Collected'],
        ['Glucose', '6.1', 'mmol/L', '<6.1', '2026-06-02T03:00:00+05:30'],
        ['Glucose', '6.1', 'mmol/L', '≤6.1', '2026-06-02 11:00:00'],
        ['Glucose', '6.1', '', '6.1-2.2', ''],
        ['Glucose', '<6.1', 'mmol/L', '3-6.1', '2026-06-03'],
      ] }],
    });
    expect(drafts).toHaveLength(4);
    expect(drafts[0]!.fhirJson).toMatchObject({ effectiveDateTime: '2026-06-01T21:30:00.000Z', referenceRange: [{ text: '<6.1 mmol/L' }] });
    expect(drafts[0]!.fhirJson.interpretation).toBeUndefined();
    expect(drafts[1]!.fhirJson).toMatchObject({ effectiveDateTime: '2026-06-02', referenceRange: [{ high: { value: 6.1 } }] });
    expect(drafts[2]!.fhirJson.effectiveDateTime).toBeUndefined();
    expect(drafts[2]!.flaggedFields.map(f => f.path)).toEqual(expect.arrayContaining(['effectiveDateTime', 'referenceRange', 'valueQuantity.unit']));
    expect(drafts[2]!.autoCommit).toBe(false);
    expect(drafts[3]!.fhirJson.valueQuantity).toMatchObject({ comparator: '<' });
    expect(drafts[3]!.fhirJson.interpretation).toBeUndefined();
  });
});

describe('wearable parsers', () => {
  it('maps Apple Health records to canonical units and drops implausible or duplicated ones', () => {
    const xml = Buffer.from(`<?xml version="1.0"?>
<HealthData locale="zh_CN">
<ExportDate value="2026-01-20 10:00:00 +0800"/>
<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Apple Watch" sourceVersion="10.2" unit="count/min" startDate="2026-01-19 08:00:00 +0800" endDate="2026-01-19 08:00:00 +0800" value="72"/>
<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Apple Watch" unit="count/min" startDate="2026-01-19 08:01:00 +0800" endDate="2026-01-19 08:01:00 +0800" value="999"/>
<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Apple Watch" unit="count/min" startDate="2026-01-19 08:00:00 +0800" endDate="2026-01-19 08:00:00 +0800" value="72"/>
<Record type="HKQuantityTypeIdentifierBodyMass" sourceName="Withings" unit="kg" startDate="2026-01-19 07:00:00 +0800" endDate="2026-01-19 07:00:00 +0800" value="70.5"/>
<Record type="HKQuantityTypeIdentifierBloodGlucose" sourceName="Dexcom" unit="mg/dL" startDate="2026-01-19 09:00:00 +0800" endDate="2026-01-19 09:00:00 +0800" value="126"/>
<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Apple Watch" startDate="2026-01-18 23:30:00 +0800" endDate="2026-01-19 00:30:00 +0800" value="HKCategoryValueSleepAnalysisDeepSleep"/>
<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Apple Watch" startDate="2026-01-19 00:30:00 +0800" endDate="2026-01-19 01:00:00 +0800" value="HKCategoryValueSleepAnalysisAsleepCore"/>
<Record type="HKQuantityTypeIdentifierStepCount" sourceName="iPhone" unit="count" startDate="2026-01-19 08:00:00 +0800" endDate="2026-01-19 08:10:00 +0800" value="800"/>
</HealthData>`);
    const result = parseAppleHealthExport(xml, { now: new Date('2026-01-20T02:00:00Z') });
    const hr = result.samples.filter((s) => s.metricType === 'heart_rate');
    expect(hr).toHaveLength(1);
    expect(hr[0]).toMatchObject({ valueNum: 72, unit: '/min', sourceDevice: 'Apple Watch', recordedAt: '2026-01-19T00:00:00.000Z' });
    expect(result.samples.find((s) => s.metricType === 'blood_glucose_cgm')).toMatchObject({ valueNum: expect.closeTo(7, 1), unit: 'mmol/L' });
    expect(result.samples.find((s) => s.metricType === 'sleep_stage_deep_min')).toMatchObject({ valueNum: 60, unit: 'min', windowSeconds: 3600 });
    expect(result.samples.find((s) => s.metricType === 'steps')).toMatchObject({ valueNum: 800, unit: '{steps}' });
    expect(result.qc.plausible).toBe(true);
    expect(result.qc.perMetric['heart_rate']).toMatchObject({ kept: 1, dropped: 2 });
    // Timestamps in the future fail the plausibility check.
    const future = parseAppleHealthExport(Buffer.from('<HealthData><Record type="HKQuantityTypeIdentifierHeartRate" sourceName="x" unit="count/min" startDate="2099-01-19 08:00:00 +0800" endDate="2099-01-19 08:00:00 +0800" value="72"/></HealthData>'), { now: new Date('2026-01-20T02:00:00Z') });
    expect(future.qc.plausible).toBe(false);
    expect(future.qc.reasons.join()).toMatch(/future/);
  });

  it('reads wide and long CSV exports', () => {
    const wide = parseDelimited('Date,Heart Rate (bpm),HRV RMSSD (ms),SpO2 (%),Weight (lb)\n2026-01-19 08:00:00Z,72,48,98,154\n2026-01-19 08:05:00Z,75,52,97,154');
    const parsed = parseWearableCsv(wide.map((r) => r.join(',')).join('\n'));
    expect(parsed.detectedLayout).toBe('wide');
    expect(parsed.samples.map((s) => s.metricType)).toEqual(['heart_rate', 'hrv_rmssd', 'spo2', 'body_weight_kg', 'heart_rate', 'hrv_rmssd', 'spo2', 'body_weight_kg']);
    expect(parsed.samples.find((s) => s.metricType === 'body_weight_kg')!.valueNum).toBeCloseTo(69.9, 0);
    const long = parseWearableCsv('timestamp,metric,value,unit\n2026-01-19 08:00:00Z,cgm,126,mg/dL\n2026-01-19 08:05:00Z,cgm,130,mg/dL', { sourceDevice: 'dexcom' });
    expect(long.detectedLayout).toBe('long');
    expect(long.samples[0]).toMatchObject({ metricType: 'blood_glucose_cgm', valueNum: expect.closeTo(7, 1), unit: 'mmol/L', sourceDevice: 'dexcom' });
    expect(parseWearableCsv('a,b\n1,2').qc.plausible).toBe(false);
  });

  it('never interprets extra numeric channels or partially parsed values as existing metrics', () => {
    const wide = parseWearableCsv('timestamp,Heart Rate (bpm),Heart Rate confidence\n2026-04-05T07:00:00Z,72,99\n2026-04-05T07:01:00Z,73extra,98');
    expect(wide.samples.map(p => p.valueNum)).toEqual([72]);
    expect(wide.qc.hasUnmapped).toBe(true);
    const long = parseWearableCsv('timestamp,metric,value,unit\n2026-04-05T07:00:00Z,heart_rate,72,bpm\n2026-04-05T07:01:00Z,heart_rate_confidence,99,bpm');
    expect(long.samples.map(p => p.valueNum)).toEqual([72]);
    expect(long.qc.hasUnmapped).toBe(true);
  });

  it('detects hint types and reads a ZIP without extracting to disk', async () => {
    expect(detectHintType('lab.pdf', Buffer.from('%PDF-1.7'))).toBe('pdf');
    expect(detectHintType('photo.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image');
    expect(detectHintType('genome.vcf.gz')).toBe('vcf');
    expect(detectHintType('export.xml', Buffer.from('<HealthData><Record type="x">'))).toBe('apple_health');
    expect(detectHintType('hr.csv', Buffer.from('Date,Heart Rate\n'))).toBe('wearable');
    expect(detectHintType('notes.txt')).toBe('auto');
    // Build a minimal ZIP (stored + deflate entries) with the system zip tool if present.
    const root = await mkdtemp(path.join(os.tmpdir(), 'lm-zip-'));
    try {
      await writeFile(path.join(root, 'export.xml'), '<HealthData><Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Apple Watch" unit="count/min" startDate="2026-01-19 08:00:00 +0800" endDate="2026-01-19 08:00:00 +0800" value="72"/></HealthData>');
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      await promisify(execFile)('zip', ['-q', 'export.zip', 'export.xml'], { cwd: root });
      const bytes = await (await import('node:fs/promises')).readFile(path.join(root, 'export.zip'));
      expect(detectHintType('apple_health_export.zip', bytes)).toBe('apple_health');
      const entries = listZipEntries(new Uint8Array(bytes));
      expect(entries.map((e) => e.name)).toEqual(['export.xml']);
      expect(readZipEntry(new Uint8Array(bytes), entries[0]!).toString()).toContain('HKQuantityTypeIdentifierHeartRate');
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('provenance tiers', () => {
  it('ranks documents by structural evidence and never inflates the tier', async () => {
    expect(assessDocumentStructure('北京协和医院 检验报告单 报告单号: 2026012000123 参考范围 采样时间', 1).corroborated).toBe(true);
    expect(assessDocumentStructure('我的血糖大概是 6.4', 1).corroborated).toBe(false);
    const tier2 = await assessProvenance({ hintType: 'image', mimeType: 'image/jpeg', ocr: { text: '某某医院 检验科 报告单号 123456 参考范围: 3.9-6.1', pages: 1, blocks: [] } });
    expect(tier2.tier).toBe('Tier2');
    expect(tier2.method).toBe('original_scan_corroborated');
    expect(tier2.reasons.length).toBeGreaterThanOrEqual(2);
    const tier3 = await assessProvenance({ hintType: 'image', mimeType: 'image/jpeg', ocr: { text: '今天感觉不错，血压 120/80', pages: 1, blocks: [] } });
    expect(tier3.tier).toBe('Tier3');
    // A CA-signed PDF is Tier 1 only when the chain is trusted and the digest intact.
    const signed = await assessProvenance({ hintType: 'pdf', mimeType: 'application/pdf', ocr: { text: 'x 医院', pages: 1, blocks: [] }, sidecar: { call: async () => ({ signed: true, valid: true, signatureCount: 1, digestMatches: true, chainTrusted: true, signerCn: '某医院', issuerCn: 'CFCA' }) } as never, range: { url: 'http://127.0.0.1:1/b', token: 't' } });
    expect(signed.tier).toBe('Tier1');
    expect(signed.method).toBe('pdf_ca_digital_signature');
    const tampered = await assessProvenance({ hintType: 'pdf', mimeType: 'application/pdf', ocr: { text: 'x 医院 报告单号 1234 参考范围', pages: 1, blocks: [] }, sidecar: { call: async () => ({ signed: true, valid: false, signatureCount: 1, digestMatches: false, chainTrusted: true, reason: 'document changed after signing' }) } as never, range: { url: 'http://127.0.0.1:1/b', token: 't' } });
    expect(tampered.tier).toBe('Tier2');
  });
});

describe('verifiable credentials (Tier 1)', () => {
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  let publicJwk: JWK;
  const issuer = 'https://issuer.invalid';
  const pinned = () => ({ trust: { issuer, publicKey: publicJwk } });

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    privateKey = pair.privateKey;
    publicJwk = await exportJWK(pair.publicKey);
  });

  async function card(payload: Record<string, unknown>, key = privateKey): Promise<string> {
    // SMART Health Cards embed the signing public key in the JWS header.
    const jws = await new SignJWT(payload).setProtectedHeader({ alg: 'ES256', jwk: publicJwk }).setIssuer(payload['iss'] as string).sign(key);
    // Numeric mode: each pair of digits = character code + 45 of a JWS character.
    let digits = '';
    for (let i = 0; i < jws.length; i++) digits += String(jws.charCodeAt(i) - 45).padStart(2, '0');
    return `shc:/${digits}`;
  }

  it('accepts a valid SMART Health Card and rejects tampering or a foreign issuer', async () => {
    const vc = { iss: issuer, vc: { type: ['https://smarthealth.cards#health-card'], issuer: issuer, credentialSubject: { fhirBundle: { resourceType: 'Bundle', type: 'collection', entry: [{ resource: { resourceType: 'Observation', status: 'final', code: { text: 'SARS-CoV-2 IgG' } } }] } } } };
    const signed = await card(vc);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ keys: [publicJwk] }));
    expect((await verifySmartHealthCard(signed, { fetch })).ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    const valid = await verifySmartHealthCard(signed, pinned());
    expect(valid.ok).toBe(true);
    expect(valid.resourceCount).toBe(1);
    expect(valid.issuer).toBe(issuer);
    expect(valid.jwkThumbprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const tampered = await card({ ...vc, vc: { ...vc.vc, credentialSubject: { fhirBundle: { entry: [{ resource: { resourceType: 'Observation', code: { text: 'negative' } } }] } } } }, (await generateKeyPair('ES256')).privateKey);
    expect((await verifySmartHealthCard(tampered, pinned())).ok).toBe(false);
    expect((await verifySmartHealthCard(await card({ ...vc, iss: 'https://elsewhere.invalid' }), pinned())).ok).toBe(false);
    expect((await verifySmartHealthCard(await card({ ...vc, vc: { ...vc.vc, issuer: 'https://elsewhere.invalid' } }), pinned())).ok).toBe(false);
    expect((await verifySmartHealthCard('shc:/12345')).ok).toBe(false);
    expect((await verifySmartHealthCard('not a card')).reasons[0]).toMatch(/not a SMART Health Card/);
    const plain = await verifySmartHealthCard(JSON.stringify(vc));
    expect(plain.ok).toBe(false);
  });

  it('accepts a sequencing manifest only when it lists the file digest', async () => {
    const sha = 'a'.repeat(64);
    const good = await new SignJWT({ iss: issuer, lab: { name: 'Novogene' }, files: [{ name: 'sample.vcf.gz', sha256: sha }] }).setProtectedHeader({ alg: 'ES256' }).setIssuer(issuer).sign(privateKey);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ keys: [publicJwk] }));
    expect((await verifySequencingManifest(good, sha, { fetch })).ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(await verifySequencingManifest(good, sha, pinned())).toMatchObject({ ok: true, issuerName: 'Novogene' });
    expect((await verifySequencingManifest(good, 'b'.repeat(64), pinned())).ok).toBe(false);
    const otherKey = await new SignJWT({ iss: 'https://evil.example', files: [{ sha256: sha }] }).setProtectedHeader({ alg: 'ES256' }).setIssuer('https://evil.example').sign((await generateKeyPair('ES256')).privateKey);
    expect((await verifySequencingManifest(otherKey, sha, pinned())).ok).toBe(false);
  });
});

describe('ingestion pipeline against the vault', () => {
  let root: string;
  let vault: VaultService;
  let omics: OmicsService;
  let ingest: IngestService;
  let profileId: string;
  const patientId = () => vault.patientResource(profileId)!.id as string;
  let ocrReply: Record<string, unknown> = { text: '', tables: [], blocks: [], pages: 1, engine: 'embedded-text' };
  const sidecar = {
    call: async (method: string) => {
      if (method === 'ocr.parse_medical_document') return ocrReply;
      throw new Error(`unexpected sidecar call ${method}`);
    },
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-ingest-'));
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: { debug() {}, info() {}, warn() {}, error() {} } as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    const profile = await vault.createProfile({ displayName: '本人', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true });
    profileId = profile.profileId;
    omics = new OmicsService(vault, sidecar as never, paths);
    ingest = new IngestService(vault, omics, sidecar as never);
  });
  afterEach(async () => {
    // Profile setup can fail before the omics service exists. Still close
    // the synthetic vault and remove its scratch directory in that case.
    try {
      await omics?.dispose();
    } finally {
      try { await vault?.lock(); }
      finally { if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
    }
  });

  it('recovers an extra sensor channel without adding it to native consent or changing native readings', async () => {
    const fixture = (file: string) => readFile(new URL('../../../examples/measurements/' + file, import.meta.url));
    const csv = path.join(root, 'watch.csv');
    await writeFile(csv, await fixture('mixed.csv'));
    expect(await ingest.ingestLocalPath(profileId,csv)).toMatchObject({status:'committed',catalogCopy:'retained'});
    expect(vault.measurements.query({profileId})).toMatchObject({totalSources:1, totalSeries:0});
    await vault.lock();
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const release = await signCatalog(JSON.parse((await fixture('catalog.json')).toString()), privateKey);
    vault = new VaultService({paths:dataPaths(root), autoLockMinutes:0, secretStore:memorySecretStore(),
      now: () => new Date('2026-09-01T00:00:00Z'), catalog:{channel:'pilot', publicKey:publicKey.export({format:'jwk'}).x,
        url:'https://fixture.invalid/catalog.jws', autoUpdate:false, fetchImpl: async () => new Response(release)}});
    await vault.unlock(PASS);
    await vault.measurements.checkForUpdates();
    const query = vault.measurements.query({profileId});
    expect(query.series).toHaveLength(1);
    expect(query.series[0]?.points.map(p=>p.value)).toEqual([82,84]);
    const native = async () => (await vault.queryWearableSeries({profileId, metricType:'heart_rate'})).map(p=>p.valueNum);
    expect(await native()).toEqual([72,74]);
    expect(vault.measurements.remove(profileId,query.sources[0]!.sourceId)).toBe(true);
    expect(await native()).toEqual([72,74]);
    expect(vault.measurements.query({profileId}).totalSeries).toBe(0);
  });

  it('keeps unknown tables local, deduplicates and refuses a wrong type or oversized catalog import', async () => {
    const table = path.join(root, 'new.tsv');
    await writeFile(table, 'at\tQZ_A\tunit\n2026-04-03\t5\tmg/dL\n');
    const result = await ingest.ingestLocalPath(profileId, table);
    expect(result.status).toBe('queued');
    expect(await ingest.ingestLocalPath(profileId, table, 'measurement_table')).toMatchObject({ duplicate: true, jobId: result.jobId });
    const wrong = path.join(root, 'sample.pdf');
    await writeFile(wrong, '%PDF');
    await expect(ingest.ingestLocalPath(profileId, wrong, 'measurement_table')).rejects.toMatchObject({ code: 'not_a_table' });
    await writeFile(table, Buffer.alloc(4 * 1024 * 1024 + 1));
    await expect(ingest.ingestLocalPath(profileId, table)).rejects.toMatchObject({ code: 'table_too_large' });
    const summary = vault.measurements.query({profileId});
    expect(summary.sources).toHaveLength(1);
    expect(summary.sources[0]).toMatchObject({filename: 'new.tsv',status: 'waiting'});
  });

  it('runs the document state machine end to end: Tier 2 provenance, auto-commit, review queue, dedup', async () => {
    ocrReply = {
      engine: 'embedded-text',
      pages: 1,
      text: '北京协和医院 检验报告单\n姓名: 张三  报告单号: 2026012000123  采样时间: 2026-01-18 07:32\n诊断: 2型糖尿病\n用药: 二甲双胍 0.5g bid',
      blocks: [],
      tables: [{ page: 1, index: 0, rows: [['项目', '结果', '单位', '参考范围', '提示'], ['葡萄糖 GLU', '6.4', 'mmol/L', '3.9-6.1', '↑'], ['肌酐 Cr', '1.3', 'mg/dL', '0.7-1.3', ''], ['钾 K', '640', 'mmol/L', '3.5-5.2', '']] }],
    };
    const pdf = path.join(root, 'report.pdf');
    await writeFile(pdf, '%PDF-1.7\n%moch-up\n');
    const result = await ingest.ingestLocalPath(profileId, pdf, 'pdf');
    expect(result.status).toBe('awaiting_user_review');
    const job = (await ingest.getJob(result.jobId))!;
    expect(job.status).toBe('awaiting_user_review');
    const pending = job.pendingReview as unknown as { drafts: Array<{ id: string; label: string; autoCommit: boolean; flaggedFields: unknown[]; fhirJson: Record<string, unknown> }>; provenanceTier: string; autoCommitted: number; reviewWindowSeconds: number };
    expect(pending.provenanceTier).toBe('Tier2');
    expect(pending.reviewWindowSeconds).toBe(5);
    expect(pending.autoCommitted).toBe(2);
    expect(pending.drafts.map((d) => d.label).sort()).toEqual(['诊断: 2型糖尿病', '用药: 二甲双胍 0.5g bid', '钾 Potassium'].sort());
    expect(pending.drafts.find((d) => d.label === '钾 Potassium')!.fhirJson['valueQuantity']).toMatchObject({ value: 640 });
    // The two confident rows are already in the vault, SI-normalised.
    const trends = await vault.queryLabsTrend({ profileId, loincCodes: ['2345-7', '2160-0'] });
    expect(trends.map((t) => t.key).sort()).toEqual(['creat', 'glu']);
    expect(trends.flatMap(t=>t.points).every(p=>!('localJobId' in p))).toBe(true);
    const linked=await vault.queryLabsTrend({profileId,loincCodes:['2345-7','2160-0'],includeSource:true});
    expect(linked.flatMap(t=>t.points.map(p=>p.localJobId))).toEqual([job.jobId,job.jobId]);
    expect(trends.find((t) => t.key === 'creat')!.points[0]!.valueNumeric).toBeCloseTo(114.9, 0);
    // 5-second review: the user corrects potassium and confirms the diagnosis, leaves out the medication.
    const potassium = pending.drafts.find((d) => d.label === '钾 Potassium')!;
    const diagnosis = pending.drafts.find((d) => d.label.startsWith('诊断'))!;
    const confirmed = await ingest.commitPendingReview(result.jobId, [
      { id: potassium.id, fhirJson: { ...potassium.fhirJson, valueQuantity: { value: 4.4, unit: 'mmol/L', system: 'http://unitsofmeasure.org', code: 'mmol/L' } } },
      { id: diagnosis.id },
    ]);
    expect(confirmed).toHaveLength(2);
    expect((await ingest.getJob(result.jobId))!.status).toBe('committed');
    expect((await vault.listAuditEvents(100, profileId)).some((e) => e.eventType === 'INGEST_COMMIT' && (e.payload as Record<string, unknown>)['pipeline'] === 'pdf_ocr_fhir')).toBe(true);
    const potassiumSeries = await vault.queryLabsTrend({ profileId, loincCodes: ['2823-3'] });
    expect(potassiumSeries[0]!.points[0]!.valueNumeric).toBe(4.4);
    expect(await vault.countFhirResources(profileId, ['MedicationStatement'])).toBe(0);
    expect((await vault.queryFhirResources({ profileId, resourceTypes: ['Condition'] }))[0]!.provenanceTier).toBe('Tier2');
    // Re-importing the same file is a no-op (file-level dedup).
    const again = await ingest.ingestLocalPath(profileId, pdf, 'pdf');
    expect(again.duplicateOfBlobId).toBe(job.blobId);
    expect(await vault.countFhirResources(profileId, ['Observation'])).toBe(3);
    // Metric-level dedup: the same glucose at the same minute in a second report does not duplicate the series.
    ocrReply = { ...ocrReply, text: '北京协和医院 检验报告单 报告单号: 2026012000456 采样时间: 2026-01-18 07:32 复印件', tables: [{ page: 1, index: 0, rows: [['项目', '结果', '单位'], ['葡萄糖 GLU', '6.4', 'mmol/L']] }] };
    const copy = path.join(root, 'report-copy.pdf');
    await writeFile(copy, '%PDF-1.7\n%another-document\n');
    const second = await ingest.ingestLocalPath(profileId, copy, 'pdf');
    expect(second.status).toBe('committed');
    expect((await vault.queryLabsTrend({ profileId, loincCodes: ['2345-7'] }))[0]!.points).toHaveLength(1);
  });

  it('imports wearable exports as Tier 3 and validates continuity', async () => {
    const csv = path.join(root, 'hr.csv');
    await writeFile(csv, 'Date,Heart Rate (bpm),HRV RMSSD (ms)\n2026-01-19 08:00:00Z,72,48\n2026-01-19 08:05:00Z,75,52\n2026-01-19 08:10:00Z,900,10\n');
    const result = await ingest.ingestLocalPath(profileId, csv);
    expect(result.status).toBe('committed');
    const series = await vault.queryWearableSeries({ profileId, metricType: 'heart_rate' });
    expect(series.map((s) => s.valueNum)).toEqual([72, 75]);
    const audit = (await vault.listAuditEvents(100, profileId)).find((e) => e.eventType === 'INGEST_COMMIT' && (e.payload as Record<string, unknown>)['pipeline'] === 'wearable_csv')!;
    expect(audit.payload).toMatchObject({ samples: 5, plausible: true });
    const bad = path.join(root, 'empty.csv');
    await writeFile(bad, 'a,b\n1,2\n');
    const failed = await ingest.ingestLocalPath(profileId, bad, 'wearable');
    const job = (await ingest.getJob(failed.jobId))!;
    expect(job.status).toBe('failed');
    expect(job.errorMessage).toMatch(/no wearable samples/);
  });

  it('withdraws conflicting Apple samples across imports and preserves the receipt after reopening', async () => {
    const xml = path.join(root, 'export.xml');
    const record = (value: number, end: string) =>
      `<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="test" device="a" unit="count/min" startDate="2025-01-02 01:23:00 +0100" endDate="2025-01-02 01:23:${end} +0100" value="${value}"/>`;
    await writeFile(xml, '<HealthData>' + record(72, '04') + '</HealthData>');
    expect((await ingest.ingestLocalPath(profileId, xml, 'apple_health')).status).toBe('committed');
    const query = () => vault.queryWearableSeries({ profileId, metricType: 'heart_rate' });
    expect(await query()).toHaveLength(1);
    await writeFile(xml, '<HealthData>' + record(72, '05') + record(73, '04') + record(73, '04') + '</HealthData>');
    expect((await ingest.ingestLocalPath(profileId, xml, 'apple_health')).status).toBe('committed');
    expect((await ingest.ingestLocalPath(profileId, xml, 'apple_health')).duplicate).toBe(true);
    await vault.lock();
    await vault.unlock(PASS);
    expect(await query()).toEqual([]);
    const facts = await vault.importFacts(profileId);
    expect(facts.wearables).toMatchObject({ stored: 0, latestAppleImport: {
      records: 3, added: 0, merged: 0, duplicates: 1, conflicted: 2, withdrawn: 1,
    } });
  });

  it('reconciles the independent sleep cache and permits exports with only unstaged sleep', async () => {
    const xml = path.join(root, 'export.xml');
    const sleep = (start: string, end: string, stage = 'AsleepDeep') =>
      `<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="sensor" startDate="2025-01-02 ${start}:00 +0100" endDate="2025-01-02 ${end}:00 +0100" value="HKCategoryValueSleepAnalysis${stage}"/>`;
    const unchanged = sleep('02:00', '02:20', 'AsleepUnspecified');
    for (const xmlBody of [unchanged, sleep('01:00', '01:15'), sleep('01:00', '01:35') + unchanged]) {
      await writeFile(xml, '<HealthData>' + xmlBody + '</HealthData>');
      expect((await ingest.ingestLocalPath(profileId, xml, 'apple_health')).status).toBe('committed');
    }
    expect(await ingest.appleSleepIntervals(profileId)).toMatchObject([{
      staged: false, start: Date.parse('2025-01-02T01:00Z'), end: Date.parse('2025-01-02T01:20Z'),
    }]);
    expect(await vault.queryWearableSeries({ profileId, metricType: 'sleep_stage_deep_min' })).toEqual([]);
  });

  it('imports a SMART on FHIR patient as Tier 1 through a loopback PKCE flow', async () => {
    const observations = [
      { resourceType: 'Observation', id: 'a1', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '2345-7' }], text: 'Glucose' }, subject: { reference: 'Patient/server-1' }, effectiveDateTime: '2026-01-05T08:00:00Z', valueQuantity: { value: 5.4, unit: 'mmol/L' } },
      { resourceType: 'Condition', id: 'c1', subject: { reference: 'Patient/server-1' }, clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Essential hypertension' } },
    ];
    let seenAuthorize: URL | undefined;
    const fhir = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/fhir/.well-known/smart-configuration') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ authorization_endpoint: `http://127.0.0.1:${port}/authorize`, token_endpoint: `http://127.0.0.1:${port}/token` }));
      if (url.pathname === '/authorize') {
        seenAuthorize = url;
        const redirect = new URL(url.searchParams.get('redirect_uri')!);
        // The browser would follow this redirect; here we simulate it against the client's loopback listener.
        setImmediate(() => void fetch(`${redirect.origin}/callback?code=abc123&state=${encodeURIComponent(url.searchParams.get('state')!)}`).catch(() => undefined));
        return void res.writeHead(204).end();
      }
      if (url.pathname === '/token') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'secret-token-value', token_type: 'Bearer', patient: 'server-1', expires_in: 3600 }));
      if (url.pathname === '/fhir/Observation') return void res.writeHead(200, { 'content-type': 'application/fhir+json' }).end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry: [{ resource: observations[0] }] }));
      if (url.pathname === '/fhir/Condition') return void res.writeHead(200, { 'content-type': 'application/fhir+json' }).end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry: [{ resource: observations[1] }] }));
      res.writeHead(404).end();
    });
    const port = await new Promise<number>((resolve) => fhir.listen(0, '127.0.0.1', () => resolve((fhir.address() as AddressInfo).port)));
    try {
      // The "browser" visits the authorisation URL, which the fake server answers by redirecting to the client's loopback listener.
      const origin = `http://127.0.0.1:${port}`;
      const service = new IngestService(vault, omics, sidecar as never, {
        smartGrant: { profileId, session: vault.localSession, issuer: origin + '/fhir', patientId: 'server-1',
          authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token' },
        openBrowser: (url) => void fetch(url, { redirect: 'error' }).catch(() => undefined),
      });
      const imported = await service.syncSmartOnFhirProvider(profileId, `http://127.0.0.1:${port}/fhir`);
      expect(imported.importedCount).toBe(2);
      expect(seenAuthorize?.searchParams.get('code_challenge_method')).toBe('S256');
      expect(seenAuthorize?.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const stored = await vault.queryFhirResources({ profileId, resourceTypes: ['Observation', 'Condition'] });
      expect(stored.map((r) => r.provenanceTier)).toEqual(['Tier1', 'Tier1']);
      expect(stored.every((r) => (r.fhirJson['subject'] as { reference: string }).reference === `Patient/${patientId()}`)).toBe(true);
      const att = (await vault.listAuditEvents(100, profileId)).find((e) => e.eventType === 'INGEST_COMMIT')!;
      expect(att.payload).toMatchObject({ pipeline: 'smart_on_fhir', imported: 2 });
      // The token itself never reaches the audit log or the attestation proof.
      expect(JSON.stringify(att.payload)).not.toContain('secret-token-value');
    } finally {
      await new Promise<void>((resolve) => fhir.close(() => resolve()));
    }
  });
});
