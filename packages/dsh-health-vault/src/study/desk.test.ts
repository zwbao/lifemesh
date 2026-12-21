/** Exercise the public desk against a fresh encrypted vault, offline, with synthetic records only. */
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StudyStop, type LocalReport, type StudyPlan, type StudyTask } from '@lifemesh/dsh-health-core/contracts';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { createNumericObservation } from '@lifemesh/dsh-health-core/util';
import { memorySecretStore } from '../keychain.ts';
import { VaultError, VaultService } from '../service.ts';

const pass = 'synthetic desk test';
const lab: StudyPlan = { v: 1, steps: [{ op: 'input', domain: 'lab', key: '1751-7' }, { op: 'describe', of: 0 }] };
const inspect = { v: 1, inspect: true } as const;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const receipt = (task: StudyTask, report: LocalReport) => ({
  kind: report.kind, destination: 'local', purpose: 'personal_review', version: 1, requested: digest(task), proof: digest(report),
});
let vault: VaultService, root: string, profile: string;

function open() {
  return new VaultService({ paths: dataPaths(root), autoLockMinutes: 0, secretStore: memorySecretStore(), catalog: { autoUpdate: false } });
}
async function addProfile(displayName: string) {
  const p = await vault.createProfile({ displayName, relationship: 'other', biologicalSex: 'unknown',
    defaultReferenceGenome: 'GRCh38', allowAnonymousCount: false, allowDemandMatching: false });
  return p.profileId;
}
async function addLab(profileId: string, day: number, value: number) {
  const att = await vault.createAttestation(profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual', issuerName: 'Synthetic Lab' });
  const obs = createNumericObservation({ id: 'alb-' + day, loincCode: '1751-7', loincDisplay: 'Albumin', value, unit: 'g/L',
    effectiveDateTime: '2024-03-0' + day + 'T12:00:00Z', subject: { reference: 'Patient/' + vault.patientResource(profileId)!.id } });
  await vault.upsertFhirResource(profileId, obs, att.attestationId, 'Tier3');
}
function propose(task: StudyTask = lab, session = 'test') {
  const proof = vault.studies.propose(session, task);
  const pending = vault.studies.pending(profile)!;
  expect(proof).toMatch(/^[A-F0-9]{8}$/);
  expect(pending).toMatchObject({ task, proof });
  return pending;
}
const audit = async () => (await vault.listAuditEvents(100)).filter(e => e.eventType.startsWith('LOCAL_STUDY'));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  root = await mkdtemp(join(tmpdir(), 'lifemesh-study-'));
  vault = open();
  await ensureDataDirs(vault.paths);
  const init = await vault.init(pass);
  await vault.confirmMnemonicChallenge(init.challengePositions.map(i => init.mnemonic24Words.split(' ')[i]!));
  profile = await addProfile('A');
  await addLab(profile, 1, 42.125);
});
afterEach(async () => {
  vi.useRealTimers();
  await vault.lock();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('LocalStudies in an encrypted vault', () => {
  it('requires a fresh passphrase, approves an immutable plan once and grants no general authority', async () => {
    const desk = vault.studies;
    const task = structuredClone(lab);
    const preview = propose(task);
    task.steps.length = 0;
    if ('steps' in preview.task) preview.task.steps.length = 0;
    expect(desk.pending(profile)?.task).toEqual(lab);
    await expect(desk.run(profile, preview.id, 'incorrect passphrase')).rejects.toMatchObject({ code: 'permission' });
    expect(() => desk.retain(profile, preview.id)).toThrow('expired');
    expect(await audit()).toEqual([]);
    const run = desk.run(profile, preview.id, pass);
    await expect(desk.run(profile, preview.id, pass)).rejects.toMatchObject({ code: 'permission' });
    const report = await run;
    expect(report).toMatchObject({ kind: 'calculation', data: { plan: lab, result: { matched: 1, values: { mean: 42.125 } } } });
    expect(desk.pending(profile)).toBeUndefined();
    await expect(desk.run(profile, preview.id, pass)).rejects.toMatchObject({ code: 'expired' });
    expect(desk.methods(profile)).toEqual([]);
    expect(() => vault.assertSensitiveAuth()).toThrow(VaultError);
    expect(await vault.listConsentGrants()).toEqual([]);
    expect((await audit()).map(e => e.payload)).toEqual([receipt(lab, report)]);
  });

  it('rejects stale approvals during replacement, dismissal or expiry, including a late save', async () => {
    const desk = vault.studies;
    const first = propose();
    const replaced = desk.run(profile, first.id, pass);
    const second = propose(inspect);
    await expect(desk.run(profile, second.id, pass)).rejects.toMatchObject({ code: 'permission' });
    await expect(replaced).rejects.toMatchObject({ code: 'expired' });
    const dismissed = desk.run(profile, second.id, pass);
    desk.dismiss(profile, second.id);
    await expect(dismissed).rejects.toMatchObject({ code: 'expired' });
    const third = propose();
    const timedOut = desk.run(profile, third.id, pass);
    vi.setSystemTime(third.expires);
    await expect(timedOut).rejects.toMatchObject({ code: 'expired' });
    expect(desk.pending(profile)).toBeUndefined();
    expect(await audit()).toEqual([]);
    const last = propose();
    await desk.run(profile, last.id, pass);
    vi.setSystemTime(last.expires);
    expect(() => desk.retain(profile, last.id)).toThrow('expired');
  });

  it.each(['lock', 'switch profiles'])('invalidates pending work and unsaved receipts across %s and return', async action => {
    const other = await addProfile('B');
    const desk = vault.studies;
    const done = propose();
    await desk.run(profile, done.id, pass);
    propose(lab, 'waiting');
    const request = propose(inspect);
    const interrupted = expect(desk.run(profile, request.id, pass)).rejects.toBeInstanceOf(StudyStop);
    if (action === 'lock') {
      await vault.lock();
      expect(() => desk.pending(profile)).toThrow(VaultError);
      expect(() => desk.methods(profile)).toThrow(VaultError);
      await vault.unlock(pass);
    } else {
      vault.setActiveProfileId(other);
      expect(() => desk.pending(profile)).toThrow(VaultError);
      expect(desk.pending(other)).toBeUndefined();
      vault.setActiveProfileId(profile);
    }
    await interrupted;
    expect(desk.pending(profile)).toBeUndefined();
    expect(() => desk.retain(profile, done.id)).toThrow('expired');
    await expect(desk.run(profile, request.id, pass)).rejects.toMatchObject({ code: 'expired' });
    expect(await audit()).toHaveLength(1);
  });

  it('persists only the approved method, recalculates on reuse and revokes an in-flight reuse on deletion', async () => {
    const { id } = propose();
    const first = await vault.studies.run(profile, id, pass);
    vault.studies.retain(profile, id);
    expect(() => vault.studies.retain(profile, id)).toThrow('expired');
    const method = digest(lab);
    propose(inspect);
    await vault.lock();
    vault = open();
    await vault.unlock(pass);
    const desk = vault.studies;
    expect(desk.pending(profile)).toBeUndefined();
    expect(desk.methods(profile)).toEqual([{ id: method, task: lab }]);
    desk.reuse(profile, method);
    const next = desk.pending(profile)!;
    expect(next.id).not.toBe(id);
    await vault.reauthenticate(pass);
    vi.setSystemTime(Date.now() + 60_000);
    const remaining = vault.statusDetail().sensitiveAuthSecondsLeft;
    expect(remaining).toBeGreaterThan(0);
    await expect(desk.run(profile, next.id, 'incorrect passphrase')).rejects.toMatchObject({ code: 'permission' });
    expect(await desk.run(profile, next.id, pass)).toEqual(first);
    expect(vault.statusDetail().sensitiveAuthSecondsLeft).toBe(remaining);
    desk.retain(profile, next.id);
    expect(desk.methods(profile)).toHaveLength(1);
    await addLab(profile, 2, 46.125);
    desk.reuse(profile, method);
    const changed = await desk.run(profile, desk.pending(profile)!.id, pass);
    expect(changed).toMatchObject({ kind: 'calculation', data: { plan: lab, result: { matched: 2, values: { mean: 44.125 } } } });
    if (changed.kind === 'calculation' && first.kind === 'calculation') {
      expect(changed.data.inputs[0]!.fingerprint).not.toBe(first.data.inputs[0]!.fingerprint);
    }
    desk.reuse(profile, method);
    const revoked = desk.run(profile, desk.pending(profile)!.id, pass);
    desk.forget(profile, method);
    await expect(revoked).rejects.toMatchObject({ code: 'expired' });
    expect(desk.pending(profile)).toBeUndefined();
    expect(() => desk.reuse(profile, method)).toThrow('expired');
    await vault.lock();
    vault = open();
    await vault.unlock(pass);
    expect(vault.studies.methods(profile)).toEqual([]);
    const events = await audit();
    expect(events.map(e => e.eventType)).toEqual(['LOCAL_STUDY', 'LOCAL_STUDY_SAVE', 'LOCAL_STUDY', 'LOCAL_STUDY', 'LOCAL_STUDY_REMOVE']);
    expect(events.map(e => e.payload)).toEqual([receipt(lab, first), { method }, receipt(lab, first), receipt(lab, changed), { method }]);
    expect((await vault.verifyAuditChain()).ok).toBe(true);
  });

  it('isolates identical saved methods and their source records by profile', async () => {
    const other = await addProfile('B');
    await addLab(other, 1, 55.25);
    const desk = vault.studies;
    const { id } = propose();
    await desk.run(profile, id, pass);
    desk.retain(profile, id);
    const method = desk.methods(profile)[0]!.id;
    vault.setActiveProfileId(other);
    expect(() => desk.methods(profile)).toThrow(VaultError);
    expect(() => desk.reuse(other, method)).toThrow('expired');
    desk.propose('test', lab);
    const otherId = desk.pending(other)!.id;
    expect(await desk.run(other, otherId, pass)).toMatchObject({ data: { result: { matched: 1, values: { mean: 55.25 } } } });
    desk.retain(other, otherId);
    desk.forget(other, method);
    vault.setActiveProfileId(profile);
    expect(desk.methods(profile)).toEqual([{ id: method, task: lab }]);
  });

  it('inspects counts only and calculates from committed wearable evidence within the requested range', async () => {
    const desk = vault.studies;
    const sourceSha256 = 'a'.repeat(64), reader = 'csv/2';
    const { blobId } = await vault.insertBlobManifest({ profileId: profile, originalFilename: 'synthetic.csv',
      mimeType: 'text/csv', category: 'wearable_export', cipherSuite: 'XChaCha20-Poly1305', plaintextSha256: sourceSha256,
      plaintextSizeBytes: 120, encryptedRelPath: 'aa/test.lmenc', chunkSizeBytes: 4096, totalChunks: 1, backupTier: 'local_only' });
    const { jobId } = await vault.createIngestionJob({ profileId: profile, blobId, pipelineType: 'wearable_csv' });
    await vault.updateIngestionJob(jobId, { status: 'parsing' });
    await vault.insertWearableSamples(profile, [71.25, 73.25, 99.25].map((valueNum, i) => ({
      metricType: 'heart_rate', recordedAt: '2024-03-0' + (i + 1) + 'T00:00:00Z', valueNum, unit: '/min', sourceDevice: i < 2 ? 'A' : 'B',
      evidence: [{ recordIndex: i + 1, columnIndex: 2, timePrecision: 'second', utcOffset: 'Z', deviceKnown: true }],
    })), { source: { blobId, jobId, reader, sourceSha256 } });
    const input = { op: 'input', domain: 'wearable', key: 'heart_rate' } as const;
    const all: StudyPlan = { v: 1, steps: [input, { op: 'describe', of: 0 }] };
    await expect(desk.run(profile, propose(all).id, pass)).rejects.toMatchObject({ code: 'insufficient' });
    await vault.updateIngestionJob(jobId, { status: 'committed', pendingReview: { reader, sourceSha256 } });
    const { id } = propose(inspect);
    const summary = await desk.run(profile, id, pass);
    expect(summary).toMatchObject({ kind: 'inspection', data: { fields: expect.arrayContaining([
      expect.objectContaining({ domain: 'lab', key: '1751-7', count: 1, groups: 1 }),
      expect.objectContaining({ domain: 'wearable', key: 'heart_rate', count: 3, groups: 2, firstDay: '2024-03-01', lastDay: '2024-03-03' }),
    ]) } });
    expect(JSON.stringify(summary)).not.toMatch(/42\.125|71\.25|73\.25|99\.25|synthetic\.csv/);
    expect(() => desk.retain(profile, id)).toThrow('expired');
    await expect(desk.run(profile, propose(all).id, pass)).rejects.toMatchObject({ code: 'ambiguous' });
    const range = propose({ v: 1, steps: [input, { op: 'range', of: 0, from: '2024-03-01', until: '2024-03-03' }, { op: 'describe', of: 1 }] });
    const report = await desk.run(profile, range.id, pass);
    expect(report).toMatchObject({ data: { result: { matched: 2, unit: '/min', values: { mean: 72.25 } } } });
    expect((await audit()).map(e => e.payload)).toEqual([receipt(inspect, summary), receipt(range.task, report)]);
  });
});
