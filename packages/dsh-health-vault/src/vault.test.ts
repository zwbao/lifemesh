import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { createNumericObservation, createPatient } from '@lifemesh/dsh-health-core/util';
import { KeyRing, generateRecoveryMnemonic, mvkFromMnemonic } from '@lifemesh/dsh-health-core/crypto';
import type { WearableSampleInput } from '@lifemesh/dsh-health-core/contracts';
import { memorySecretStore } from './keychain.ts';
import { exportBackup, latestManifest, openBackupTarget } from './backup.ts';
import type { VaultDatabase } from './database.ts';
import type { VaultMeta } from './meta.ts';
import { VaultError, VaultService } from './service.ts';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lifemesh-vault-'));
  dirs.push(dir);
  return dir;
}

const PASS = 'correct horse battery staple';
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

async function freshVault(options: { autoLockMinutes?: number; secretStore?: ReturnType<typeof memorySecretStore> } = {}): Promise<{ vault: VaultService; root: string }> {
  const root = await tempRoot();
  const paths = dataPaths(path.join(root, 'data'));
  await ensureDataDirs(paths);
  const vault = new VaultService({ paths, autoLockMinutes: options.autoLockMinutes ?? 0, secretStore: options.secretStore ?? memorySecretStore(), logger: silent });
  return { vault, root };
}

/** An unlocked vault with one profile ("本人"), mnemonic challenge passed. */
async function unlockedVault(options: { autoLockMinutes?: number } = {}): Promise<{ vault: VaultService; root: string; profileId: string; mnemonic: string; attestationId: string }> {
  const { vault, root } = await freshVault(options);
  const init = await vault.init(PASS);
  await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
  const profile = await vault.createProfile({ displayName: '本人', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true });
  const attestationId = (await vault.createAttestation(profile.profileId, { tier: 'Tier2', verificationMethod: 'pdf_ca_digital_signature', issuerName: '协和医院' })).attestationId;
  return { vault, root, profileId: profile.profileId, mnemonic: init.mnemonic24Words, attestationId };
}

function glucose(mgDl: number, when: string, id: string) {
  return createNumericObservation({ id, loincCode: '2345-7', loincDisplay: 'Glucose SerPl-mCnc', subject: { reference: 'Patient/x' }, effectiveDateTime: when, value: mgDl, unit: 'mg/dL', refLow: 70, refHigh: 110 });
}

describe('vault lifecycle', () => {
  it('initialises with a 24-word mnemonic and a 3-word challenge', async () => {
    const { vault, root } = await freshVault();
    expect(vault.status).toBe('uninitialized');
    await expect(vault.init('short')).rejects.toMatchObject({ code: 'weak_passphrase' });
    const init = await vault.init(PASS);
    expect(init.mnemonic24Words.split(' ')).toHaveLength(24);
    expect(init.challengePositions).toHaveLength(3);
    expect(vault.status).toBe('unlocked');
    expect(vault.statusDetail().mnemonicChallengePending).toBe(true);
    // Profiles wait until the user has proved they wrote the words down.
    await expect(vault.createProfile({ displayName: 'x', relationship: 'self', biologicalSex: 'unknown', defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true })).rejects.toMatchObject({ code: 'mnemonic_challenge_pending' });
    const words = init.mnemonic24Words.split(' ');
    const wrong = await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => (words[pos] === 'abandon' ? 'ability' : 'abandon')));
    expect(wrong.ok).toBe(false);
    expect(wrong.wrongPositions).toEqual(init.challengePositions);
    expect((await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => words[pos]!))).ok).toBe(true);
    const meta = JSON.parse(await readFile(path.join(root, 'data', 'vault.meta.json'), 'utf8')) as Record<string, unknown>;
    expect(meta.kdf).toMatchObject({ algorithm: 'argon2id', memory_kib: 65536, iterations: 3, parallelism: 4 });
    expect(JSON.stringify(meta)).not.toContain(words[0]);
  });

  it('locks, refuses reads while locked, and unlocks again with the passphrase', async () => {
    const { vault, profileId } = await unlockedVault();
    let locked = 0;
    let unlocked = 0;
    vault.on('lock', () => locked++);
    vault.on('unlock', () => unlocked++);
    await vault.lock();
    expect(vault.status).toBe('locked');
    expect(locked).toBe(1);
    await expect(vault.listProfiles()).rejects.toMatchObject({ code: 'vault_locked' });
    await expect(vault.unlock('not the passphrase')).rejects.toMatchObject({ code: 'wrong_passphrase' });
    await vault.unlock(PASS);
    expect(vault.status).toBe('unlocked');
    expect(unlocked).toBe(1);
    expect((await vault.listProfiles()).map((p) => p.profileId)).toEqual([profileId]);
  });

  it('recovers from the mnemonic and lets the user set a new passphrase', async () => {
    const { vault, mnemonic } = await unlockedVault();
    await vault.lock();
    await expect(vault.unlockWithMnemonic('abandon '.repeat(24).trim())).rejects.toMatchObject({ name: 'VaultError' });
    await vault.unlockWithMnemonic(mnemonic);
    expect(vault.statusDetail().passphraseResetRequired).toBe(true);
    await vault.reauthenticate(mnemonic).catch(() => undefined);
    await vault.unlockWithMnemonic(mnemonic, 'a brand new passphrase');
    await vault.lock();
    await vault.unlock('a brand new passphrase');
    expect(vault.isUnlocked()).toBe(true);
    expect(vault.statusDetail().passphraseResetRequired).toBe(false);
  });

  it('reveals the mnemonic only after a fresh passphrase check', async () => {
    const { vault, mnemonic } = await unlockedVault();
    await expect(vault.revealMnemonic(PASS)).resolves.toBe(mnemonic);
    await vault.lock();
    await vault.unlock(PASS);
    expect(() => vault.assertSensitiveAuth()).toThrow(VaultError);
    await expect(vault.reauthenticate('wrong')).rejects.toMatchObject({ code: 'wrong_passphrase' });
  });

  it('passive work after an await cannot keep the vault open, while concurrent active work renews it', async () => {
    const {vault}=await unlockedVault({autoLockMinutes:0.03});
    const sleep=(ms:number)=>new Promise<void>(done=>setTimeout(done,ms));
    const timer=setInterval(()=>void vault.passive(async()=>{
      await Promise.resolve();
      if(vault.isUnlocked())await vault.listProfiles();
    }),100);
    try {
      await sleep(1100);
      await vault.listProfiles();
      await sleep(1050);
      expect(vault.isUnlocked()).toBe(true);
      await sleep(1200);
      expect(vault.isUnlocked()).toBe(false);
    } finally{ clearInterval(timer); }
  }, 15_000);

  it('re-locks after the idle period', async () => {
    const { vault } = await unlockedVault({ autoLockMinutes: 0.03 });
    expect(vault.statusDetail().secondsUntilLock).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 2300));
    expect(vault.status).toBe('locked');
  }, 10_000);

  it('uses the OS keychain for passphrase-less unlock when enabled', async () => {
    const store = memorySecretStore();
    const { vault } = await freshVault({ secretStore: store });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    expect(vault.keychainUnlockEnabled()).toBe(false);
    await vault.lock();
    await expect(vault.unlock()).rejects.toMatchObject({ code: 'keychain_empty' });
    await vault.unlock(PASS);
    await expect(vault.enableKeychainUnlock('wrong')).rejects.toMatchObject({ code: 'wrong_passphrase' });
    await vault.enableKeychainUnlock(PASS);
    expect(store.value).toBeTruthy();
    await vault.lock();
    await vault.unlock();
    expect(vault.isUnlocked()).toBe(true);
    await vault.disableKeychainUnlock();
    expect(store.value).toBeUndefined();
    await vault.lock();
    await expect(vault.unlock()).rejects.toMatchObject({ code: 'keychain_empty' });
  });

  it('changes the passphrase without touching the data', async () => {
    const { vault, profileId, attestationId } = await unlockedVault();
    const subject = { reference: `Patient/${vault.patientResource(profileId)!.id}` };
    await vault.upsertFhirResource(profileId, { ...glucose(90, '2026-01-01T00:00:00Z', 'g1'), subject }, attestationId, 'Tier2');
    await expect(vault.changePassphrase(PASS, 'no')).rejects.toMatchObject({ code: 'weak_passphrase' });
    await vault.changePassphrase(PASS, 'another long passphrase');
    await vault.lock();
    await expect(vault.unlock(PASS)).rejects.toMatchObject({ code: 'wrong_passphrase' });
    await vault.unlock('another long passphrase');
    expect(await vault.countFhirResources(profileId, ['Observation'])).toBe(1);
  });
});

describe('profiles & FHIR storage', () => {
  it('keeps local self-reports out of FHIR and wearable indexes, checks ownership, locking and concurrent edits',async()=>{
    const {vault,profileId}=await unlockedVault();
    const first=vault.changePersonalSheet(profileId,{kind:'create',labels:['test A','test B']})!;
    const edit={kind:'save' as const,id:first.id,version:first.version,day:'2026-01-02',values:[null,0]};
    const saved=vault.changePersonalSheet(profileId,edit)!;
    expect(vault.personalSheets(profileId)[0]).not.toHaveProperty('days');
    expect(()=>vault.changePersonalSheet(profileId,edit)).toThrow();
    expect(await vault.countFhirResources(profileId,['Observation'])).toBe(0);
    expect(await vault.wearableInventory(profileId)).toEqual([]);
    await vault.lock();
    expect(()=>vault.personalSheet(profileId,first.id)).toThrow();
    await vault.unlock(PASS);
    expect(vault.personalSheet(profileId,first.id)?.days[edit.day]).toEqual([null,0]);
    const other=await vault.createProfile({displayName:'另一位',relationship:'parent',biologicalSex:'unknown',
      defaultReferenceGenome:'GRCh38',allowDemandMatching:false,allowAnonymousCount:false});
    vault.setActiveProfileId(other.profileId);
    expect(()=>vault.personalSheet(profileId,first.id)).toThrow();
    expect(vault.personalSheet(other.profileId,first.id)).toBeUndefined();
    expect(()=>vault.changePersonalSheet(other.profileId,{...edit,version:saved.version})).toThrow();
    vault.setActiveProfileId(profileId);
    const update={kind:'extend' as const,id:saved.id,version:saved.version};
    expect(()=>vault.changePersonalSheet(profileId,{...update,labels:['TEST A']})).toThrow();
    const extended=vault.changePersonalSheet(profileId,{...update,labels:['new 1','new 2']})!;
    expect(extended.days[edit.day]).toEqual([null,0,null,null]);
    expect(()=>vault.changePersonalSheet(profileId,{...edit,version:saved.version})).toThrow();
    const removed=vault.changePersonalSheet(profileId,{kind:'remove',day:edit.day,id:saved.id,version:extended.version})!;
    expect(removed.days).toEqual({});
    vault.changePersonalSheet(profileId,{kind:'delete',id:saved.id,version:removed.version});
    expect(vault.personalSheets(profileId)).toEqual([]);
  });
  it('keeps indexes by source and profile and cascades deletion',async()=>{
    const {vault,profileId}=await unlockedVault();
    const b=await vault.insertBlobManifest({profileId,originalFilename:'samples.xml',mimeType:'application/xml',
      category:'wearable_export',cipherSuite:'XChaCha20-Poly1305',plaintextSha256:'c'.repeat(64),plaintextSizeBytes:1024,
      encryptedRelPath:'cc/'+ 'c'.repeat(64)+'.lmenc',chunkSizeBytes:4194304,totalChunks:1,backupTier:'nas_only'});
    expect(vault.readSleepIndex(profileId,b.blobId)).toBeUndefined();
    const records=[{start:12,end:1536,source:'test device',staged:true}];
    expect(()=>vault.writeSleepIndex('other',b.blobId,records)).toThrow();
    vault.writeSleepIndex(profileId,b.blobId,records);
    expect(vault.readSleepIndex('other',b.blobId)).toBeUndefined();
    const data=vault.readSleepIndex(profileId,b.blobId);
    expect(data).toMatchObject([{start:12,end:1536,staged:true}]);
    expect(JSON.stringify(data)).not.toContain('test device');
    await vault.deleteBlobManifest(b.blobId);
    expect(vault.hasSleepIndex(profileId,b.blobId)).toBe(false);
  });

  it('keeps a single ephemeral local query, never crossing profiles, stale clears or a lock',async()=>{
    const {vault,profileId}=await unlockedVault();
    const other=await vault.createProfile({ displayName:'另一位',relationship:'parent',biologicalSex:'unknown',
      defaultReferenceGenome:'GRCh38',allowDemandMatching:false,allowAnonymousCount:false });
    const prepare=()=>vault.prepareLocalRows(profileId,{order:'highest',limit:3,metrics:['resting_hr'],
      periods:[{from:'2026-03-01',to:'2026-03-31'}]});
    vault.setActiveProfileId(profileId);
    prepare();
    const first=vault.pendingLocalRows(profileId)!;
    first.plan.metrics.pop();
    expect(vault.pendingLocalRows(profileId)?.plan.metrics).toEqual(['resting_hr']);
    expect(vault.pendingLocalRows(other.profileId)).toBeUndefined();
    prepare();
    vault.clearLocalRows(profileId,first.id);
    expect(vault.pendingLocalRows(profileId)).toBeDefined();
    vault.setActiveProfileId(other.profileId);
    expect(prepare).toThrow();
    vault.setActiveProfileId(profileId);
    expect(vault.pendingLocalRows(profileId)).toBeUndefined();
    prepare();
    await vault.lock();
    await vault.unlock(PASS);
    expect(vault.pendingLocalRows(profileId)).toBeUndefined();
  });

  it('gives every profile its own Patient and isolates subjects', async () => {
    const { vault, profileId } = await unlockedVault();
    const father = await vault.createProfile({ displayName: '父亲', relationship: 'parent', biologicalSex: 'male', defaultReferenceGenome: 'GRCh37', allowDemandMatching: false, allowAnonymousCount: false });
    expect(father.defaultReferenceGenome).toBe('GRCh37');
    expect((await vault.listProfiles()).map((p) => p.displayName)).toEqual(['本人', '父亲']);
    const patient = vault.patientResource(profileId)!;
    expect(patient.resourceType).toBe('Patient');
    expect(patient.gender).toBe('male');
    expect(patient.birthDate).toBe('1980');
    const other = createPatient({ id: 'stranger', gender: 'female' });
    const observation = { ...glucose(100, '2026-02-01T00:00:00Z', 'g-foreign'), subject: { reference: `Patient/${other.id}` } };
    await expect(vault.upsertFhirResource(profileId, observation, (await vault.createAttestation(profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual' })).attestationId, 'Tier3')).rejects.toMatchObject({ code: 'subject_mismatch' });
    vault.setActiveProfileId(father.profileId);
    expect(vault.getActiveProfileId()).toBe(father.profileId);
    expect(vault.patientResource(father.profileId)?.id).not.toBe(patient.id);
    await vault.lock();
    await vault.unlock(PASS);
    expect(vault.getActiveProfileId()).toBe(father.profileId);
  });

  it('validates resources and keeps an append-only version trail', async () => {
    const { vault, profileId, attestationId } = await unlockedVault();
    const patientId = vault.patientResource(profileId)!.id!;
    const subject = { reference: `Patient/${patientId}` };
    await expect(vault.upsertFhirResource(profileId, { resourceType: 'Observation', status: 'final' }, attestationId, 'Tier3')).rejects.toMatchObject({ code: 'invalid_fhir' });
    await expect(vault.upsertFhirResource(profileId, { resourceType: 'CarePlan', id: 'x' }, attestationId, 'Tier3')).rejects.toMatchObject({ code: 'invalid_fhir' });
    await expect(vault.upsertFhirResource(profileId, { resourceType: 'Observation', id: 'bad id!', status: 'final', code: { text: 'x' }, subject }, attestationId, 'Tier3')).rejects.toMatchObject({ code: 'invalid_fhir' });
    // obs-7: a component may not repeat the Observation code when both carry a value
    await expect(
      vault.upsertFhirResource(
        profileId,
        {
          resourceType: 'Observation',
          id: 'obs-7',
          status: 'final',
          code: { coding: [{ system: 'http://loinc.org', code: '2345-7' }] },
          subject,
          valueQuantity: { value: 5 },
          component: [{ code: { coding: [{ system: 'http://loinc.org', code: '2345-7' }] }, valueQuantity: { value: 5 } }],
        },
        attestationId,
        'Tier3',
      ),
    ).rejects.toMatchObject(/obs-7/);

    const first = await vault.upsertFhirResource(profileId, { ...glucose(90, '2026-03-01T00:00:00Z', 'g-1'), subject }, attestationId, 'Tier2');
    // identical JSON → same row, no new version
    expect(await vault.upsertFhirResource(profileId, { ...glucose(90, '2026-03-01T00:00:00Z', 'g-1'), subject }, attestationId, 'Tier2')).toBe(first);
    await expect(vault.createAttestation(profileId, { tier: 'Tier1', verificationMethod: 'self_reported_manual' }))
      .rejects.toMatchObject({ code:'provenance_mismatch' });
    await expect(vault.upsertFhirResource(profileId, { ...glucose(95, '2026-03-01T00:00:00Z', 'g-1'), status: 'corrected', subject }, attestationId, 'Tier1'))
      .rejects.toThrow(/provenance tier/);
    expect((await vault.getFhirResource(first))?.provenanceTier).toBe('Tier2');
    const signed = await vault.createAttestation(profileId, { tier:'Tier1', verificationMethod:'pdf_ca_digital_signature', issuerName:'协和医院' });
    const second = await vault.upsertFhirResource(profileId, { ...glucose(95, '2026-03-01T00:00:00Z', 'g-1'), status: 'corrected', subject }, signed.attestationId, 'Tier1');
    expect(second).not.toBe(first);
    expect(await vault.countFhirResources(profileId, ['Observation'])).toBe(1);
    expect((await vault.queryFhirResources({ profileId, resourceTypes: ['Observation'], minProvenanceTier: 'Tier1' }))[0]?.resourceUid).toBe(second);
    expect(await vault.queryFhirResources({ profileId, resourceTypes: ['Observation'], minProvenanceTier: 'Tier1' })).toHaveLength(1);
    expect(await vault.getFhirResource(first)).toBeUndefined();
    expect(await vault.highestProvenanceTier(profileId)).toBe('Tier1');
    await vault.deleteFhirResource(second);
    expect(await vault.countFhirResources(profileId, ['Observation'])).toBe(0);
  });

  it('never stitches the upper and lower limits of different printed intervals', async () => {
    const { vault,profileId,attestationId }=await unlockedVault();
    for (const [day,min,max] of [[1,3.9,6.1],[2,3.8,6.3]] as const) {
      const source=createNumericObservation({id:'range-'+day,loincCode:'2345-7',loincDisplay:'Glucose',subject:{reference:'Patient/'+vault.patientResource(profileId)!.id},
        effectiveDateTime:'2026-02-0'+day+'T00:00:00Z',value:5,unit:'mmol/L'});
      await vault.upsertFhirResource(profileId,{...source,referenceRange:[{low:{value:min,unit:'mmol/L'},high:{value:max,unit:'mmol/L'}}]},attestationId,'Tier2');
      const [s]=await vault.queryLabsTrend({profileId});
      expect(s?.referenceSource).toBe(day===1?'printed':'varying');
      if (day===2) {
        expect(s?.refRangeLow).toBeUndefined();
        expect(s?.refRangeHigh).toBeUndefined();
        expect(s?.points.map(p=>[p.refRangeLow,p.refRangeHigh])).toEqual([[3.9,6.1],[3.8,6.3]]);
      }
    }
  });

  it('keeps incompatible values out of slopes and finds LOINC after a local coding', async () => {
    const { vault, profileId, attestationId } = await unlockedVault();
    for (const [day, unit] of [[1, 'mg/dL'], [2, 'mg/dL'], [3, 's']] as const) {
      const observation = createNumericObservation({
        id: 'unit-' + day, loincCode: '2345-7', loincDisplay: 'Glucose', subject: { reference: 'Patient/' + vault.patientResource(profileId)!.id },
        effectiveDateTime: '2026-01-0' + day + 'T00:00:00Z', value: 100 + day, unit,
      });
      const concept = observation.code as { coding: Array<{ system: string; code: string }> };
      concept.coding.unshift({ system: 'urn:local', code: 'LOCAL' });
      await vault.upsertFhirResource(profileId, observation, attestationId, 'Tier2');
    }
    const series = await vault.queryLabsTrend({ profileId, loincCodes: ['2345-7'] });
    expect(series).toHaveLength(2);
    expect(series.find(s => s.unitUcum !== 's')?.points).toHaveLength(2);
    const seconds = series.find(s => s.unitUcum === 's')!;
    expect(seconds.points[0]?.valueNumeric).toBe(103);
    expect(seconds.unitUnverified).toBe(true);
    expect(seconds.refRangeLow).toBeUndefined();
    expect(seconds.slopePerYear).toBeUndefined();
    await vault.lock();
  });

  it('normalises lab values to SI units and derives flags and ranges', async () => {
    const { vault, profileId, attestationId } = await unlockedVault();
    const subject = { reference: `Patient/${vault.patientResource(profileId)!.id}` };
    const creatinine = createNumericObservation({ id: 'cr', loincCode: '2160-0', loincDisplay: 'Creatinine SerPl-mCnc', subject, effectiveDateTime: '2026-01-05T00:00:00Z', value: 1.3, unit: 'mg/dL', refLow: 0.7, refHigh: 1.3 });
    const hba1cNgsp = createNumericObservation({ id: 'a1c-1', loincCode: '4548-4', loincDisplay: 'HbA1c/Hemoglobin', subject, effectiveDateTime: '2025-06-01T00:00:00Z', value: 6.8, unit: '%' });
    const hba1cIfcc = createNumericObservation({ id: 'a1c-2', loincCode: '59261-8', loincDisplay: 'Hemoglobin A1c/Hemoglobin.total in Blood', subject, effectiveDateTime: '2026-06-01T00:00:00Z', value: 50, unit: 'mmol/mol' });
    const positive = { resourceType: 'Observation', id: 'hbsag', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '5195-3', display: 'Hepatitis B virus surface Ag' }] }, subject, effectiveDateTime: '2026-01-05T00:00:00Z', valueString: '阳性' };
    for (const resource of [creatinine, hba1cNgsp, hba1cIfcc, positive]) await vault.upsertFhirResource(profileId, resource, attestationId, 'Tier2');

    const creatinineSeries = (await vault.queryLabsTrend({ profileId, loincCodes: ['2160-0'] }))[0]!;
    expect(creatinineSeries.unitUcum).toBe('umol/L');
    expect(creatinineSeries.points[0]?.valueNumeric).toBeCloseTo(114.9, 0);
    expect(creatinineSeries.points[0]?.refRangeLow).toBeCloseTo(61.9, 0);
    expect(creatinineSeries.points[0]?.interpretationFlag).toBe('N');

    const a1c = (await vault.queryLabsTrend({ profileId, loincCodes: ['4548-4'] }))[0]!;
    expect(a1c.points).toHaveLength(1);
    expect(a1c.unitUcum).toBe('%');
    expect(a1c.points[0]?.valueNumeric).toBe(6.8);
    expect(a1c.slopePerYear).toBeUndefined();
    const ifcc = await vault.queryLabsTrend({ profileId, loincCodes: ['59261-8'] });
    expect(ifcc).toHaveLength(1);
    expect(ifcc[0]).toMatchObject({ unitUcum: 'mmol/mol', points: [{ valueNumeric: 50 }] });
    expect(a1c.refRangeLow).toBe(4);

    const byName = await vault.queryLabsTrend({ profileId, analyteNames: ['肌酐'] });
    expect(byName[0]?.loincCode).toBe('2160-0');

    const hb = await vault.queryLabsTrend({ profileId, loincCodes: ['5195-3'] });
    expect(hb).toHaveLength(0);
    const stored = await vault.queryFhirResources({ profileId, codes: ['5195-3'] });
    expect(stored[0]?.fhirJson.valueString).toBe('阳性');
  });

  it('finds Chinese and English text with hybrid search', async () => {
    const { vault, profileId, attestationId } = await unlockedVault();
    const subject = { reference: `Patient/${vault.patientResource(profileId)!.id}` };
    const note = (id: string, text: string) => ({ resourceType: 'Condition', id, subject, clinicalStatus: { text: 'active' }, verificationStatus: { text: 'confirmed' }, code: { text }, onsetDateTime: '2025-01-01T00:00:00Z', note: [{ text }] });
    await vault.upsertFhirResource(profileId, note('c1', '2型糖尿病'), attestationId, 'Tier2');
    await vault.upsertFhirResource(profileId, note('c2', 'Essential hypertension'), attestationId, 'Tier2');
    await vault.upsertFhirResource(profileId, note('c3', 'Hyperthyroidism'), attestationId, 'Tier2');
    const zh = await vault.hybridSearch(profileId, '糖尿病', 5);
    expect(zh[0]?.resourceUid).toBe((await vault.queryFhirResources({ profileId, codes: undefined })).find((r) => r.fhirJson.id === 'c1')?.resourceUid);
    const en = await vault.hybridSearch(profileId, 'hypertension', 5);
    expect(en[0]?.snippet).toMatch(/hypertension/i);
    expect((await vault.hybridSearch(profileId, 'hyperthy', 5))[0]?.snippet.toLowerCase()).toContain('hyperthyroidism');
  });
});

describe('wearables, omics, audit, policy, backup', () => {
  it('stores wearable samples in canonical units and aggregates them', async () => {
    const { vault, profileId } = await unlockedVault();
    const samples: WearableSampleInput[] = Array.from({ length: 1440 }, (_, i) => ({ metricType: 'heart_rate' as const, recordedAt: `2026-05-01T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`, valueNum: 60 + (i % 40), unit: 'bpm', sourceDevice: 'apple_watch_ultra2' }));
    samples.push({ metricType: 'blood_glucose_cgm', recordedAt: '2026-05-01T00:05:00Z', valueNum: 126, unit: 'mg/dL', sourceDevice: 'dexcom_g7' });
    samples.push({ metricType: 'body_weight_kg', recordedAt: '2026-05-01T07:00:00Z', valueNum: 154, unit: 'lb', sourceDevice: 'scale' });
    expect(await vault.insertWearableSamples(profileId, samples)).toBe(1442);
    const cgm = await vault.queryWearableSeries({ profileId, metricType: 'blood_glucose_cgm' });
    expect(cgm[0]?.unit).toBe('mmol/L');
    expect(cgm[0]?.valueNum).toBeCloseTo(7, 1);
    expect((await vault.queryWearableSeries({ profileId, metricType: 'body_weight_kg' }))[0]?.valueNum).toBeCloseTo(69.85, 1);
    const daily = (await vault.queryWearables({ profileId, metrics: ['heart_rate'], granularity: 'daily' }))[0]!;
    expect(daily.count).toBe(1440);
    expect(daily.bucketStart).toBe('2026-05-01T00:00:00.000Z');
    expect(daily.mean).toBeCloseTo(79.5, 0);
    expect(daily.missingRate).toBe(0);
    expect(daily.p50).toBeGreaterThan(daily.p10);
    expect((await vault.queryWearables({ profileId, metrics: ['heart_rate'], granularity: 'hourly' })).at(-1)?.count).toBe(60);
    await expect(vault.insertWearableSamples(profileId, [{ metricType: 'nope' as never, recordedAt: '2026-05-01T00:00:00Z', valueNum: 1, unit: 'x', sourceDevice: 'd' }])).rejects.toMatchObject({ code: 'unknown_metric' });
  });

  it('catalogues omics datasets, high-value variants and quantitative features', async () => {
    const { vault, profileId, attestationId } = await unlockedVault();
    const blob = await vault.insertBlobManifest({ profileId, originalFilename: 'wgs.vcf.gz', mimeType: 'application/gzip', category: 'omics_raw', cipherSuite: 'XChaCha20-Poly1305', plaintextSha256: 'a'.repeat(64), plaintextSizeBytes: 1024, encryptedRelPath: `aa/${'a'.repeat(64)}.lmenc`, chunkSizeBytes: 4194304, totalChunks: 1, backupTier: 'nas_only' });
    const dataset = await vault.insertOmicsDataset({ profileId, omicsModality: 'wgs', sampleType: 'whole_blood', rawFileFormat: 'VCF.GZ', primaryBlobId: blob.blobId, attestationId, provenanceTier: 'Tier1', referenceGenome: 'GRCh38', meanCoverageX: 32.1 });
    expect(dataset.indexedStatus).toBe('pending');
    await vault.updateOmicsDataset(dataset.datasetId, { indexedStatus: 'ready', tiledbArrayUri: `tiledb/${profileId}/variants.tdb` });
    expect((await vault.getOmicsDataset(dataset.datasetId))?.indexedStatus).toBe('ready');
    await vault.upsertVariantsIndex([
      { profileId, datasetId: dataset.datasetId, referenceGenome: 'GRCh38', chrom: 'chr16', pos: 285086, refAllele: 'C', altAllele: 'T', genotype: '0/1', readDepth: 37, alleleBalance: 0.49, rsid: 'rs121434568', geneSymbol: 'PKP2', hgvsC: 'c.397C>T', hgvsP: 'p.Arg133Trp', consequence: 'missense_variant', clinvarClnsig: 'Pathogenic', clinvarReviewStars: 2, clinvarVersionDate: '2026-10-01', pgxGeneFlag: false },
      { profileId, datasetId: dataset.datasetId, referenceGenome: 'GRCh38', chrom: 'chr16', pos: 285086, refAllele: 'C', altAllele: 'T', genotype: '0/1', geneSymbol: 'PKP2', clinvarClnsig: 'Pathogenic', clinvarReviewStars: 3, clinvarVersionDate: '2026-12-01' },
      { profileId, datasetId: dataset.datasetId, referenceGenome: 'GRCh38', chrom: 'chr10', pos: 94781940, refAllele: 'C', altAllele: 'T', genotype: '1/1', geneSymbol: 'CYP2C19', rsid: 'rs4986894', pgxGeneFlag: true },
    ]);
    const byGene = await vault.queryVariantsIndex({ profileId, genes: ['pkp2'] });
    expect(byGene).toHaveLength(1);
    expect(byGene[0]?.clinvarReviewStars).toBe(3);
    expect(byGene[0]?.hgvsP).toBe('p.Arg133Trp');
    expect(await vault.queryVariantsIndex({ profileId, rsids: ['rs4986894'] })).toHaveLength(1);
    expect(await vault.queryVariantsIndex({ profileId, regions: ['chr10:94781900-94782000'] })).toHaveLength(1);
    expect(await vault.queryVariantsIndex({ profileId, clinvarOnly: true })).toHaveLength(1);
    await vault.upsertQuantitativeFeatures([{ profileId, datasetId: dataset.datasetId, featureDomain: 'pgs_score', featureId: 'PGS000018', featureLabel: 'Type 2 diabetes', numericValue: 1.42, unitOrScale: 'z_score' }]);
    await vault.upsertQuantitativeFeatures([{ profileId, datasetId: dataset.datasetId, featureDomain: 'pgx_star_allele', featureId: 'CYP2C19', featureLabel: 'CYP2C19', categoricalValue: '*1/*2', unitOrScale: 'diplotype' }]);
    expect((await vault.queryQuantitativeFeatures(profileId, 'pgs_score'))[0]?.numericValue).toBe(1.42);
    expect((await vault.queryQuantitativeFeatures(profileId))[1]?.featureDomain).toBe('pgx_star_allele');
    expect(await vault.listBlobs(profileId, 'omics_raw')).toHaveLength(1);
  });

  it('chains audit events and detects tampering', async () => {
    const { vault, profileId } = await unlockedVault();
    await vault.appendAuditEvent('PII_REDACTED', 'copilot', { entities: 3 }, profileId);
    const events = await vault.listAuditEvents(100);
    expect(events.length).toBeGreaterThan(3);
    expect(events[0]?.prevEventHash).toBe('0'.repeat(64));
    expect((await vault.verifyAuditChain()).ok).toBe(true);
    await vault.insertVoucher({ profileId, amountUsdCents: 1250, status: 'unclaimed', tokenCiphertext: 'sealed' });
    await vault.updateVoucher((await vault.listVouchers(profileId))[0]!.voucherId, { status: 'ready' });
    expect(await vault.voucherBalance(profileId)).toMatchObject({ readyCents: 1250 });
    // Tamper with an event's payload behind the API's back.
    const db = (vault as unknown as { db: () => { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db();
    db.prepare("UPDATE audit_event_log SET payload_json = '{\"entities\":9999}' WHERE event_type = 'PII_REDACTED'").run();
    const check = await vault.verifyAuditChain();
    expect(check.ok).toBe(false);
    expect(check.firstBrokenSeq).toBe(events.find((e) => e.eventType === 'PII_REDACTED')?.seqId);
  });

  it('starts offline and requires a fresh passphrase to persist a validated policy', async () => {
    const { vault, root } = await unlockedVault();
    const policy = await vault.readPolicy();
    expect(policy.global_defaults).toMatchObject({ sync_interval_minutes: 360, min_org_trust_grade: 'A', quiet_hours_local: '22:30-08:00', blocked_omics_export_modes: ['full_raw_omics_explicit'] });
    policy.global_defaults!.blocked_org_ids = ['did:example:bad'];
    expect(policy.global_defaults).toMatchObject({ sync_enabled: false, participate_in_anonymous_counting: false });
    await vault.reauthenticate(PASS);
    await expect(vault.writePolicy(policy)).rejects.toMatchObject({ code: 'sensitive_reauth_required' });
    await expect(vault.writePolicy({ ...policy, policy_version: 'unknown' }, PASS)).rejects.toThrow(/invalid policy/);
    await vault.writePolicy(policy, PASS);
    const text = await readFile(path.join(root, 'data', 'policy.yaml'), 'utf8');
    expect(text).toContain('did:example:bad');
    expect((await vault.readPolicy()).global_defaults?.blocked_org_ids).toEqual(['did:example:bad']);
  });

  it('backs up encrypted blocks and restores on a fresh device from the mnemonic', async () => {
    const { vault, root, profileId, attestationId, mnemonic } = await unlockedVault();
    const subject = { reference: `Patient/${vault.patientResource(profileId)!.id}` };
    const marker = 'TOPSECRET-MARKER-7f3a';
    await vault.upsertFhirResource(profileId, { resourceType: 'Condition', id: 'c9', subject, clinicalStatus: { text: 'active' }, verificationStatus: { text: 'confirmed' }, code: { text: marker }, note: [{ text: marker }] }, attestationId, 'Tier2');
    const blobRel = `bb/${'b'.repeat(64)}.lmenc`;
    await mkdir(path.join(root, 'data', 'blobs', 'bb'), { recursive: true });
    await writeFile(path.join(root, 'data', 'blobs', blobRel), 'encrypted-bytes-'.repeat(1000));
    await vault.insertBlobManifest({ profileId, originalFilename: 'report.pdf', mimeType: 'application/pdf', category: 'clinical_pdf', cipherSuite: 'XChaCha20-Poly1305', plaintextSha256: 'b'.repeat(64), plaintextSizeBytes: 'encrypted-bytes-'.repeat(1000).length, encryptedRelPath: blobRel, chunkSizeBytes: 4194304, totalChunks: 1, backupTier: 'cloud_auto' });
    await vault.reauthenticate(PASS);
    const target = path.join(root, 'backup-target');
    const first = await vault.exportEncryptedBackup(`file://${target}`);
    expect(first.snapshotSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.uploadedChunks).toBeGreaterThan(0);
    // The second run re-sends only the database blocks (their content changed: the first run's own audit record); the blob block is content-addressed and skipped.
    const second = await vault.exportEncryptedBackup(`file://${target}`);
    expect(second.uploadedChunks).toBeGreaterThan(0);
    expect(second.uploadedChunks).toBeLessThan(first.uploadedChunks);
    expect(second.snapshotSha256).not.toBe(first.snapshotSha256);
    expect(await latestManifest(openBackupTarget(`file://${target}`), (vault as unknown as { keyRing: KeyRing }).keyRing)).toMatchObject({ snapshot_sha256: second.snapshotSha256 });
    // Nothing on the target is readable without the key: not the manifest, not the blocks.
    const manifestFile = await readFile(path.join(target, 'manifests', 'latest.lmenc'));
    expect(manifestFile.includes('snapshot_sha256')).toBe(false);
    expect(manifestFile.subarray(0, 2).toString('latin1') === '{"').toBe(false);
    await expect(latestManifest(openBackupTarget(`file://${target}`), new KeyRing(mvkFromMnemonic(generateRecoveryMnemonic().mnemonic).mvk))).resolves.toBeUndefined();
    // The target never holds plaintext.
    const blockFiles = await walk(path.join(target, 'chunks'));
    expect(blockFiles.length).toBeGreaterThan(0);
    for (const file of blockFiles) expect((await readFile(file)).includes(marker)).toBe(false);
    await vault.lock();
    expect((await readFile(path.join(root, 'data', 'vault.db'))).includes(marker)).toBe(false);

    // New device: same words, nothing else.
    const device2 = path.join(root, 'device2');
    const paths2 = dataPaths(device2);
    await ensureDataDirs(paths2);
    const restored = new VaultService({ paths: paths2, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: silent });
    await expect(restored.restoreFromMnemonic('abandon '.repeat(24).trim(), `file://${target}`)).rejects.toMatchObject({ name: 'VaultError' });
    await restored.restoreFromMnemonic(mnemonic, `file://${target}`);
    expect(restored.isUnlocked()).toBe(true);
    expect(restored.statusDetail().passphraseResetRequired).toBe(true);
    const found = await restored.queryFhirResources({ profileId, resourceTypes: ['Condition'] });
    expect(found.map((r) => r.fhirJson.id)).toContain('c9');
    expect((await restored.verifyAuditChain()).ok).toBe(true);
    expect((await readFile(path.join(device2, 'blobs', 'bb', `${'b'.repeat(64)}.lmenc`), 'utf8')).length).toBe('encrypted-bytes-'.repeat(1000).length);
    // The restored vault.db is encrypted under the same key and never holds plaintext.
    expect((await readFile(path.join(device2, 'vault.db'))).includes(marker)).toBe(false);
    expect((await readFile(path.join(device2, 'vault.db'))).subarray(0, 15).toString('latin1')).not.toBe('SQLite format 3');
    expect(await readdir(path.join(device2, 'tmp')).catch(() => [] as string[])).toEqual([]);
  });

  it('uploads only the blocks the target does not already hold', async () => {
    const { vault, root } = await unlockedVault();
    const target = openBackupTarget(`file://${path.join(root, 'dedup-target')}`);
    const snapshotPath = path.join(root, 'tmp', 'snapshot.db');
    const db = (vault as unknown as { db: () => VaultDatabase }).db();
    const keys = (vault as unknown as { keyRing: KeyRing }).keyRing;
    const meta = (vault as unknown as { meta: VaultMeta }).meta;
    const first = await exportBackup(db, keys, target, meta, snapshotPath, { includeBlobs: false });
    expect(first.uploadedChunks).toBe(first.manifest.chunks.length);
    const unchanged = await exportBackup(db, keys, target, meta, snapshotPath, { includeBlobs: false });
    expect(unchanged.uploadedChunks).toBe(0);
    expect(unchanged.manifest.chunks).toEqual(first.manifest.chunks);
    for (const chunk of first.manifest.chunks) expect(chunk.blake3).toMatch(/^[0-9a-f]{64}$/);
    // A small write moves one block; the rest of the snapshot stays on the target.
    const profileId = vault.getActiveProfileId()!;
    const attestationId = (await vault.createAttestation(profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual' })).attestationId;
    await vault.upsertFhirResource(profileId, createPatient({ id: 'p2', name: [{ text: '第二档案' }] }), attestationId, 'Tier3');
    const changed = await exportBackup(db, keys, target, meta, snapshotPath, { includeBlobs: false });
    expect(changed.uploadedChunks).toBeGreaterThan(0);
    expect(changed.uploadedChunks).toBeLessThan(first.uploadedChunks + changed.manifest.chunks.length);
    expect(await walk(path.join(root, 'dedup-target', 'chunks', 'db'))).toHaveLength(first.manifest.chunks.length + changed.uploadedChunks);
  });

  it('keeps the database unreadable without the key', async () => {
    const { vault, root, profileId, attestationId } = await unlockedVault();
    await vault.upsertFhirResource(profileId, { resourceType: 'Condition', id: 'c', subject: { reference: `Patient/${vault.patientResource(profileId)!.id}` }, clinicalStatus: { text: 'active' }, verificationStatus: { text: 'confirmed' }, code: { text: 'PLAINTEXT-NEEDLE-42' } }, attestationId, 'Tier2');
    await vault.lock();
    const bytes = await readFile(path.join(root, 'data', 'vault.db'));
    expect(bytes.subarray(0, 16).toString('latin1')).not.toBe('SQLite format 3\0');
    expect(bytes.includes('PLAINTEXT-NEEDLE-42')).toBe(false);
    expect(bytes.includes('Condition')).toBe(false);
  });
});

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}
