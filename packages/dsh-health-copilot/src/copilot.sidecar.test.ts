/**
 * Copilot against the real Python sidecar: Presidio detection through the
 * firewall and `deidentifyBundle`, and the IPS one-pager rendered to a PDF.
 * Needs the sidecar venv; set LIFEMESH_SIDECAR_PYTHON to run.
 */
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { SidecarManager } from '@lifemesh/dsh-health-core/sidecar';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { PrivacyFirewall } from './firewall/service.ts';
import { describeMetric } from '@lifemesh/dsh-health-core/util';
import { historyReceipt } from './tools/history.ts';
import { createCopilotTools } from './tools/index.ts';

const PYTHON = process.env.LIFEMESH_SIDECAR_PYTHON;
const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

describe.skipIf(!PYTHON)('copilot sidecar integration', () => {
  let root: string;
  let paths: ReturnType<typeof dataPaths>;
  let vault: VaultService;
  let manager: SidecarManager;
  let omics: OmicsService;
  let firewall: PrivacyFirewall;
  let profileId: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-copilot-sidecar-'));
    paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    profileId = (await vault.createProfile({ displayName: '张三', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true })).profileId;
    manager = new SidecarManager({ paths, python: PYTHON!, idleShutdownMs: 0, logger: quiet as never });
    omics = new OmicsService(vault, manager, paths);
    firewall = new PrivacyFirewall({
      logger: quiet,
      sidecar: manager,
      classify: (s) => ({ ...s, local: false, reason: 'test' }),
      knownTerms: async () => ({ PERSON: ['张三'] }),
    });
  }, 180_000);

  afterAll(async () => {
    await omics?.dispose();
    await manager?.shutdown();
    await vault?.lock();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('runs Presidio through the firewall: Chinese identifiers become consistent placeholders', async () => {
    const text = '我叫张三，电话 13812345678，身份证 110101198005121234，2026-01-18 就诊于北京协和医院，李四医生开的华法林。病历号：Z2026001234';
    const result = await firewall.redactText('sess-pii', text);
    expect(result.degraded).toBe(false);
    expect(result.redactedText).toBe('我叫[PATIENT_01]，电话 [CONTACT_01]，身份证 [ID_01]，2026-01-18 就诊于[HOSPITAL_01]，[DOCTOR_01]医生开的华法林。病历号：[MRN_01]');
    expect(result.entityCount).toBe(6);
    expect(result.entityTypesDetected).toEqual(expect.arrayContaining(['KNOWN_PERSON', 'PHONE_NUMBER', 'CN_ID', 'HOSPITAL', 'DOCTOR', 'MEDICAL_RECORD_NUMBER']));
    expect(result.spans.map((s) => s.source)).toContain('presidio');
    expect(firewall.restoreForSession('sess-pii', result.redactedText)).toBe(text);
    // Clinical content survives untouched.
    const labs = await firewall.redactText('sess-pii', '葡萄糖 6.4 mmol/L（参考 3.9–6.1），糖化血红蛋白 7.0%，建议内分泌科随访。');
    expect(labs.redactedText).toBe('葡萄糖 6.4 mmol/L（参考 3.9–6.1），糖化血红蛋白 7.0%，建议内分泌科随访。');
    expect(labs.entityCount).toBe(0);
    // Raw sequence is withheld regardless of what Presidio thinks.
    const seq = await firewall.redactText('sess-pii', `我的序列：${'ACGT'.repeat(30)}，看看有没有问题`);
    expect(seq.redactedText).not.toMatch(/ACGTACGT/);
    expect(seq.redactedText).toMatch(/GENOMIC_SEQUENCE_WITHHELD/);
    // Locking the vault zeroes the books.
    expect(firewall.stats().activeSessionMaps).toBe(1);
    firewall.library.zeroizeAll();
    expect(firewall.stats().activeSessionMaps).toBe(0);
    expect(firewall.restoreForSession('sess-pii', '[PATIENT_01]')).toBe('[PATIENT_01]');
  });

  it('keeps computed medians distinct from counts while still redacting contact information', async () => {
    const rows = Array.from({ length: 112 }, (_, i) => ({
      recordedAt: new Date(Date.UTC(2024, 0, 1 + i)).toISOString(),
      sourceDevice: 'private-watch', unit: 'kcal', windowSeconds: 600,
      valueNum: [311.12, 332.422, 339.718, 330.937][Math.floor(i / 28)]!,
    }));
    const measure = describeMetric('active_kcal', rows, { zone: 'UTC' }, '2024-04-21', '2024-04-22');
    const summary = historyReceipt({
      format: 'lifemesh.history.v1', zone: 'UTC', grouping: 'segments', allChannels: false,
      measures: [measure], pairs: [], requestedIndex: true, indexEvent: { month: '2024-04', codes: ['2345-7'] },
      labs: { series: 0, days: 0, months: [], latestOnly: [], changes: [] },
    }, 'wearables');
    const receipt = await firewall.redactText('energy-sample', summary + '\n联系电话 13812345678');
    expect(receipt.degraded).toBe(false);
    const lines = receipt.redactedText.split('\n');
    for (const tag of ['[C]', '[E]']) {
      const line = lines.find(s => s.startsWith(tag) && s.includes('kcal'));
      expect(line).toContain('330.937（28 个有效日）');
      expect(line).toContain('339.718（28 个有效日）');
    }
    expect(receipt.redactedText).toContain('332.422（28 个有效日）');
    expect(receipt.redactedText).toContain('[CONTACT_');
    expect(receipt.redactedText).not.toMatch(/private-watch|13812345678/);
    firewall.library.zeroizeAll();
  });

  it('de-identifies a FHIR bundle for delivery (identifiers removed, dates shifted, free text scrubbed)', async () => {
    const resources = [
      { resourceType: 'Patient', id: 'pat-1', name: [{ text: '张三' }], telecom: [{ system: 'phone', value: '13812345678' }], birthDate: '1980-05-12', gender: 'male', address: [{ line: ['朝阳区建国门外大街1号'], city: '北京市', state: '北京' }] },
      { resourceType: 'Observation', id: 'obs-1', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '2345-7' }], text: '葡萄糖' }, subject: { reference: 'Patient/pat-1' }, effectiveDateTime: '2026-01-18T07:32:00Z', valueQuantity: { value: 6.4, unit: 'mmol/L' }, note: [{ text: '患者张三在北京协和医院复查，李四医生建议随访。' }] },
      { resourceType: 'Condition', id: 'con-1', subject: { reference: 'Patient/pat-1' }, onsetDateTime: '2024-03-01', code: { text: '2型糖尿病' } },
    ];
    const result = await firewall.deidentifyBundle(profileId, resources, { dateShiftDays: 17, studyPseudonym: 'STUDY-0001' });
    const json = JSON.stringify(result.resources);
    expect(json, json).not.toMatch(/张三|13812345678|建国门|北京协和医院|李四/);
    expect(result.removedIdentifierCount).toBeGreaterThan(0);
    expect(result.replacedFreeTextSpans.length).toBeGreaterThan(0);
    const patient = result.resources[0]!;
    expect(patient.id).toBe('Patient-01');
    expect(patient.address).toEqual([{ state: '北京' }]);
    expect(patient.birthDate).toBe('1980');
    expect(result.resources[1]!.subject).toEqual({ reference: 'Patient/STUDY-0001' });
    expect(result.resources[1]!.effectiveDateTime).toBe('2026-02-04T07:32:00.000Z');
    expect((result.resources[1]!.note as Array<{ text: string }>)[0]!.text).toBe('患者<PERSON>在<HOSPITAL>复查，<DOCTOR>医生建议随访。');
    expect(result.resources[2]!.onsetDateTime).toBe('2024-03-18');
    expect(resources[0]!.id).toBe('pat-1'); // input untouched
  });

  it('renders the IPS summary to a printable PDF in the review directory', async () => {
    const att = (await vault.createAttestation(profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual' })).attestationId;
    const subject = { reference: `Patient/${String(vault.patientResource(profileId)?.id)}` };
    await vault.upsertFhirResource(profileId, { resourceType: 'Condition', id: 'c1', clinicalStatus: { coding: [{ code: 'active' }] }, verificationStatus: { coding: [{ code: 'confirmed' }] }, code: { text: '2型糖尿病' }, subject, onsetDateTime: '2024-03-01' }, att, 'Tier3');
    await vault.upsertFhirResource(profileId, { resourceType: 'MedicationStatement', id: 'm1', status: 'active', medicationCodeableConcept: { text: '二甲双胍' }, subject, dosage: [{ text: '0.5g bid' }] }, att, 'Tier3');
    await vault.upsertFhirResource(profileId, { resourceType: 'Observation', id: 'o1', status: 'final', category: [{ coding: [{ code: 'laboratory' }] }], code: { coding: [{ system: 'http://loinc.org', code: '2345-7', display: '葡萄糖 Glucose' }], text: '葡萄糖 Glucose' }, subject, effectiveDateTime: '2026-01-18T07:32:00Z', valueQuantity: { value: 6.4, unit: 'mmol/L' }, interpretation: [{ coding: [{ code: 'H' }] }] }, att, 'Tier3');
    const ctx = new Context();
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(ToolRuntime);
    for (const tool of createCopilotTools({ vault, omics, sidecar: manager, firewall, reviewDir: paths.review, logger: quiet })) ctx.tools.register(tool);
    const result = (await ctx.tools.execute({ callId: 'c1' as never, name: 'health_generate_ips_summary', arguments: { profile_id: profileId, language: 'bilingual', chief_complaint: '血糖控制咨询', passcode: 'clinic-visit' }, signal: new AbortController().signal })) as unknown as { isError: boolean; error?: Error; value: { pdf: { path: string; pages: number; sha256: string; encrypted: boolean }; markdown: string } };
    expect(result.isError, result.error?.message).toBe(false);
    expect(result.value.markdown).toMatch(/二甲双胍 0\.5g bid/);
    expect(result.value.markdown).toMatch(/葡萄糖 Glucose：6\.4 mmol\/L H/);
    expect(result.value.pdf).toMatchObject({ pages: 1, encrypted: true });
    expect(result.value.pdf.path.startsWith(await realpath(paths.review)), `${result.value.pdf.path} vs ${paths.review}`).toBe(true);
    const bytes = await readFile(result.value.pdf.path);
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(((await stat(result.value.pdf.path)).mode & 0o777).toString(8)).toBe('600');
    expect(JSON.stringify(result.value)).not.toContain('clinic-visit');
    const audit = await vault.listAuditEvents(100, profileId);
    expect(audit.some((e) => e.eventType === 'COPILOT_TOOL' && (e.payload as Record<string, unknown>).tool === 'health_generate_ips_summary')).toBe(true);
  }, 180_000);
});
