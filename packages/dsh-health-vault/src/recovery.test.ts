import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { KeyRing } from '@lifemesh/dsh-health-core/crypto';
import { latestManifest, openBackupTarget, restoreBackup } from './backup.ts';
import { memorySecretStore } from './keychain.ts';
import { readVaultMeta } from './meta.ts';
import { VaultService } from './service.ts';

const pass = 'synthetic passphrase 01';
const next = 'synthetic passphrase 02';
const roots: string[] = [];
const instances: VaultService[] = [];

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'lifemesh-recovery-'));
  roots.push(root);
  const paths = dataPaths(path.join(root, 'data'));
  await ensureDataDirs(paths);
  const store = memorySecretStore();
  const open = () => {
    const vault = new VaultService({ paths, secretStore: store });
    instances.push(vault);
    return vault;
  };
  return { paths, root, store, open, vault: open() };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const vault of instances.splice(0)) await vault.lock();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('local vault setup and recovery', () => {
  it('creates one private self profile, without rendering a phrase, accessing the OS or using a remote embedding', async () => {
    const { paths, store, open } = await fixture();
    const calls = (['available', 'get', 'set', 'delete'] as const).map(method => vi.spyOn(store, method));
    const request = vi.fn(() => { throw new Error('unexpected outbound request'); });
    vi.stubGlobal('fetch', request);
    const vault = new VaultService({ paths, secretStore: store, embedding: { endpoint: 'https://example.invalid', model: 'offline-test' } });
    instances.push(vault);
    await expect(vault.initLocal('short')).rejects.toMatchObject({ code: 'weak_passphrase' });
    expect(vault.status).toBe('uninitialized');
    const profile = await vault.initLocal(pass);
    expect(profile).toEqual({
      profileId: expect.any(String), displayName: '本人', relationship: 'self', biologicalSex: 'unknown',
      defaultReferenceGenome: 'GRCh38', allowDemandMatching: false, allowAnonymousCount: false,
    });
    expect(vault.statusDetail()).toMatchObject({
      status: 'unlocked', activeProfileId: profile.profileId, mnemonicChallengePending: false,
      keychainUnlockEnabled: false, passphraseResetRequired: false, sensitiveAuthSecondsLeft: 0,
    });
    expect(vault.statusDetail()).not.toHaveProperty('mnemonicChallengePositions');
    expect(await vault.confirmMnemonicChallenge([])).toEqual({ ok: false, wrongPositions: [] });
    expect(await vault.listProfiles()).toEqual([profile]);
    expect(vault.patientResource(profile.profileId)).toMatchObject({ resourceType: 'Patient', active: true });
    const events = (await vault.listAuditEvents(20)).map(event => event.eventType);
    expect(events).toContain('MNEMONIC_CHALLENGE_DEFERRED');
    expect(events).not.toContain('MNEMONIC_CHALLENGE_PASSED');
    expect(events).not.toContain('MNEMONIC_REVEALED');
    expect(events).not.toContain('REAUTHENTICATED');
    expect(await readVaultMeta(paths.vaultMeta)).toMatchObject({
      active_profile_id: profile.profileId, mnemonic_challenge_confirmed: false, mnemonic_challenge_deferred: true,
      wrapped_entropy: { ciphertext: expect.any(String) },
    });
    const descriptor = await readFile(paths.vaultMeta, 'utf8');
    expect(descriptor).not.toContain(pass);
    expect(descriptor).not.toContain(Buffer.from(vault.keys.mvk).toString('base64'));
    expect(descriptor).not.toContain(Buffer.from(vault.keys.mvk).toString('hex'));
    await vault.lock();
    expect((await readFile(paths.vaultDb)).includes('本人')).toBe(false);
    const again = open();
    await expect(again.unlock()).rejects.toMatchObject({ code: 'keychain_empty' });
    await expect(again.unlock('wrong password')).rejects.toMatchObject({ code: 'wrong_passphrase' });
    await again.unlock(pass);
    expect(again.statusDetail()).toMatchObject({ mnemonicChallengePending: false, activeProfileId: profile.profileId });
    expect(await again.listProfiles()).toEqual([profile]);
    expect(request).not.toHaveBeenCalled();
    for (const spy of calls) expect(spy).not.toHaveBeenCalled();
  });

  it('retains optional passphrase-gated recovery, reset and encrypted backup restore to a new directory', async () => {
    const { vault, root, paths, open } = await fixture();
    const profile = await vault.initLocal(pass);
    await expect(vault.revealMnemonic('wrong password')).rejects.toMatchObject({ code: 'wrong_passphrase' });
    expect(vault.statusDetail().sensitiveAuthSecondsLeft).toBe(0);
    const words = await vault.revealMnemonic(pass);
    expect(words.split(' ')).toHaveLength(24);
    expect(await readFile(paths.vaultMeta, 'utf8')).not.toContain(words);
    expect(JSON.stringify(await vault.listAuditEvents(20))).not.toContain(words);
    const backupDir = path.join(root, '家人 备份');
    const target = pathToFileURL(backupDir).href;
    const { snapshotSha256 } = await vault.exportEncryptedBackup(target);
    expect(await readdir(backupDir)).toContain('manifests');
    await vault.lock();
    await expect(vault.unlockWithMnemonic(words, 'weak')).rejects.toMatchObject({ code: 'weak_passphrase' });
    expect(vault.status).toBe('locked');
    await vault.unlockWithMnemonic(words);
    expect(vault.statusDetail()).toMatchObject({ mnemonicChallengePending: false, passphraseResetRequired: true });
    await vault.resetPassphrase(next);
    await vault.lock();
    const reopened = open();
    await expect(reopened.unlock(pass)).rejects.toMatchObject({ code: 'wrong_passphrase' });
    await reopened.unlock(next);
    expect(await reopened.revealMnemonic(next)).toBe(words);
    const destination = await fixture();
    await destination.vault.restoreFromMnemonic(words, target + '/manifests/' + snapshotSha256 + '.lmenc');
    expect(destination.vault.statusDetail()).toMatchObject({ passphraseResetRequired: true, keychainUnlockEnabled: false, mnemonicChallengePending: false, mnemonicChallengeDeferred: true });
    await destination.vault.resetPassphrase(next);
    expect(await destination.vault.listProfiles()).toEqual([profile]);
    expect((await destination.vault.verifyAuditChain()).ok).toBe(true);
    await destination.vault.lock();
    const fresh = destination.open();
    await expect(fresh.unlock(pass)).rejects.toMatchObject({ code: 'wrong_passphrase' });
    await fresh.unlock(next);
    expect(await fresh.listProfiles()).toEqual([profile]);
    expect(await readdir(destination.paths.tmp)).toEqual([]);
  });

  it('requires a fresh scoped password to postpone a legacy check after a lock and restart', async () => {
    const { vault, open, paths } = await fixture();
    const legacy = await vault.init(pass);
    await vault.lock();
    expect(vault.statusDetail()).not.toHaveProperty('mnemonicChallengePositions');
    const reopened = open();
    await reopened.unlock(pass);
    const before = await readFile(paths.vaultMeta);
    expect(reopened.statusDetail().mnemonicChallengePending).toBe(true);
    await expect(reopened.deferMnemonicChallenge('incorrect')).rejects.toMatchObject({ code: 'wrong_passphrase' });
    expect(await readFile(paths.vaultMeta)).toEqual(before);
    expect(await reopened.listProfiles()).toHaveLength(0);
    const interrupted = reopened.deferMnemonicChallenge(pass);
    await reopened.lock();
    await expect(interrupted).rejects.toMatchObject({ code: 'profile_changed' });
    expect(await readFile(paths.vaultMeta)).toEqual(before);
    await reopened.unlock(pass);
    await reopened.deferMnemonicChallenge(pass);
    expect(reopened.statusDetail()).toMatchObject({ mnemonicChallengePending: false, sensitiveAuthSecondsLeft: 0 });
    expect(() => reopened.assertSensitiveAuth()).toThrow();
    expect(await reopened.listProfiles()).toEqual([expect.objectContaining({ relationship: 'self', allowDemandMatching: false, allowAnonymousCount: false })]);
    await expect(reopened.deferMnemonicChallenge(pass)).rejects.toMatchObject({ code: 'challenge_unavailable' });
    expect(await readVaultMeta(paths.vaultMeta)).toMatchObject({ mnemonic_challenge_confirmed: false, mnemonic_challenge_deferred: true });
    await reopened.lock();
    const final = open();
    await final.unlock(pass);
    expect(final.statusDetail().mnemonicChallengePending).toBe(false);
    expect(await final.listProfiles()).toHaveLength(1);
    expect(await final.revealMnemonic(pass)).toBe(legacy.mnemonic24Words);
  });

  it('does not defer a legacy check if the encrypted recovery material is damaged', async () => {
    const { vault, open, paths } = await fixture();
    await vault.init(pass);
    await vault.lock();
    const meta = (await readVaultMeta(paths.vaultMeta))!;
    meta.wrapped_entropy.ciphertext = '00'.repeat(48);
    await writeFile(paths.vaultMeta, JSON.stringify(meta));
    const reopened = open();
    await reopened.unlock(pass);
    await expect(reopened.deferMnemonicChallenge(pass)).rejects.toMatchObject({ code: 'vault_incomplete' });
    expect(await readVaultMeta(paths.vaultMeta)).toEqual(meta);
    expect(await reopened.listProfiles()).toHaveLength(0);
    expect(reopened.statusDetail().mnemonicChallengePending).toBe(true);
  });
});

describe('recoverable state and overwrite protection', () => {
  it.each([
    ['missing_metadata', 'delete metadata'],
    ['missing_database', 'delete database'],
    ['missing_database', 'empty database'],
    ['invalid_metadata', 'corrupt metadata'],
  ] as const)('keeps original files intact on %s (%s)', async (issue, action) => {
    const { vault, paths, open, root } = await fixture();
    const profile = await vault.initLocal(pass);
    const words = await vault.revealMnemonic(pass);
    const target = pathToFileURL(path.join(root, 'backup')).href;
    await vault.exportEncryptedBackup(target);
    await vault.lock();
    // A running host may have cached a healthy state before a file was moved.
    expect(vault.status).toBe('locked');
    const db = await readFile(paths.vaultDb);
    const meta = await readFile(paths.vaultMeta);
    if (action === 'delete metadata') await rm(paths.vaultMeta);
    if (action === 'delete database') await rm(paths.vaultDb);
    if (action === 'empty database') await writeFile(paths.vaultDb, '');
    if (action === 'corrupt metadata') await writeFile(paths.vaultMeta, '{');
    const listing = await readdir(paths.root);
    const restarted = open();
    for (const instance of [vault, restarted]) {
      expect(instance.statusDetail()).toMatchObject({ status: 'locked', recoveryIssue: issue, keychainUnlockEnabled: false });
      await expect(instance.init(pass)).rejects.toMatchObject({ code: 'vault_incomplete' });
      await expect(instance.initLocal(next)).rejects.toMatchObject({ code: 'vault_incomplete' });
      await expect(instance.unlock(pass)).rejects.toMatchObject({ code: 'vault_incomplete' });
      await expect(instance.unlockWithMnemonic(words)).rejects.toMatchObject({ code: 'vault_incomplete' });
      await expect(instance.restoreFromMnemonic(words, target)).rejects.toMatchObject({ code: 'vault_incomplete' });
    }
    expect(await readdir(paths.root)).toEqual(listing);
    if (action !== 'delete database') expect((await readFile(paths.vaultDb)).equals(action === 'empty database' ? Buffer.alloc(0) : db)).toBe(true);
    if (action !== 'delete metadata') expect((await readFile(paths.vaultMeta)).equals(action === 'corrupt metadata' ? Buffer.from('{') : meta)).toBe(true);
    // Restoring the original files should suffice without restarting the host.
    await writeFile(paths.vaultMeta, meta);
    await writeFile(paths.vaultDb, db);
    expect(restarted.statusDetail()).not.toHaveProperty('recoveryIssue');
    await restarted.unlock(pass);
    expect(await restarted.listProfiles()).toEqual([profile]);
  });

  it('keeps journal remnants intact instead of treating the directory as unused', async () => {
    const { paths, vault } = await fixture();
    expect(vault.status).toBe('uninitialized');
    await writeFile(paths.vaultDb + '-wal', 'simulated journal');
    await expect(vault.initLocal(pass)).rejects.toMatchObject({ code: 'vault_incomplete' });
    expect(await readFile(paths.vaultDb + '-wal', 'utf8')).toBe('simulated journal');
    expect(await readVaultMeta(paths.vaultMeta)).toBeUndefined();
  });

  it('allows only one initializer across separate hosts and leaves a usable database', async () => {
    const { vault, open } = await fixture();
    const other = open();
    expect([vault.status, other.status]).toEqual(['uninitialized', 'uninitialized']);
    const settled = await Promise.allSettled([vault.initLocal(pass), other.initLocal(next)]);
    expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const loser = settled.find(result => result.status === 'rejected');
    expect(loser?.reason).toMatchObject({ code: 'vault_exists' });
    const first = settled[0]!.status === 'fulfilled';
    await (first ? vault : other).lock();
    const reopened = open();
    await expect(reopened.unlock(first ? next : pass)).rejects.toMatchObject({ code: 'wrong_passphrase' });
    await reopened.unlock(first ? pass : next);
    expect(await reopened.listProfiles()).toHaveLength(1);
    expect((await reopened.verifyAuditChain()).ok).toBe(true);
  });

  it('blocks a stale session from overwriting changed legacy metadata', async () => {
    const { vault, paths } = await fixture();
    await vault.init(pass);
    await writeFile(paths.vaultMeta, '{');
    await expect(vault.deferMnemonicChallenge(pass)).rejects.toMatchObject({ code: 'vault_incomplete' });
    expect(await readFile(paths.vaultMeta, 'utf8')).toBe('{');
    expect(await vault.listProfiles()).toHaveLength(0);
    expect(vault.statusDetail().mnemonicChallengePending).toBe(true);
  });
});

describe('backup restore boundaries', () => {
  it('keeps the operation private, cleans failed verification and honours an existing attachment', async () => {
    const { vault, root } = await fixture();
    await vault.initLocal(pass);
    await vault.reauthenticate(pass);
    const uri = pathToFileURL(path.join(root, 'backup')).href;
    await vault.exportEncryptedBackup(uri);
    const { paths } = await fixture();
    const dataDir = { dbPath: paths.vaultDb, blobsDir: paths.blobs, workDir: paths.tmp };
    const keys = new KeyRing(vault.keys.mvk);
    try {
      const target = openBackupTarget(uri);
      const manifest = (await latestManifest(target, keys))!;
      let checked = false;
      await expect(restoreBackup(target, manifest, keys, dataDir, async staged => {
        if (process.platform !== 'win32') {
          expect((await stat(path.dirname(staged))).mode & 0o777).toBe(0o700);
          expect((await stat(staged)).mode & 0o777).toBe(0o600);
        }
        expect((await readFile(staged)).includes('SQLite format 3')).toBe(false);
        checked = true;
        throw new Error('simulated verification failure');
      })).rejects.toThrow('simulated verification failure');
      expect(checked).toBe(true);
      expect(await readdir(paths.tmp)).toEqual([]);
      const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
      const blob = { blob_id: 'fixture', rel_path: 'original.lmenc', sha256: emptyHash, bytes: 0, chunks: [] };
      const original = path.join(paths.blobs, blob.rel_path);
      await writeFile(original, 'keep intact');
      await expect(restoreBackup(target, { ...manifest, blobs: [blob] }, keys, dataDir, async () => {})).rejects.toThrow('different file');
      expect(await readFile(original, 'utf8')).toBe('keep intact');
      await expect(restoreBackup(target, { ...manifest, blobs: [{ ...blob, rel_path: '../outside.lmenc' }] }, keys, dataDir, async () => {})).rejects.toThrow('invalid recovery file path');
      expect(await readdir(paths.root)).not.toContain('outside.lmenc');
      expect(await readdir(paths.tmp)).toEqual([]);
      expect(await readdir(paths.root)).not.toContain('vault.db');
    } finally {
      keys.destroy();
    }
  });

  it('refuses a mismatched database even if the descriptor matches the backup and leaves live journals alone', async () => {
    const source = await fixture();
    const destination = await fixture();
    const profile = await source.vault.initLocal(pass);
    const words = await source.vault.revealMnemonic(pass);
    const uri = pathToFileURL(path.join(source.root, 'backup')).href;
    await source.vault.exportEncryptedBackup(uri);
    await source.vault.lock();
    await destination.vault.initLocal(next);
    await destination.vault.lock();
    const prior = await readFile(destination.paths.vaultDb);
    await writeFile(destination.paths.vaultMeta, await readFile(source.paths.vaultMeta));
    await expect(destination.vault.restoreFromMnemonic(words, uri)).rejects.toMatchObject({ code: 'key_mismatch' });
    expect((await readFile(destination.paths.vaultDb)).equals(prior)).toBe(true);
    const wal = source.paths.vaultDb + '-wal';
    await writeFile(wal, 'simulated active WAL');
    await expect(source.vault.restoreFromMnemonic(words, uri)).rejects.toThrow('in use');
    expect(await readFile(wal, 'utf8')).toBe('simulated active WAL');
    await rm(wal);
    await source.vault.restoreFromMnemonic(words, uri);
    expect(await source.vault.listProfiles()).toEqual([profile]);
    expect(await readdir(source.paths.tmp)).toEqual([]);
  });

  it('does not create or replace a vault when the optional legacy keychain item is missing or mismatched', async () => {
    const { vault, store, open, paths } = await fixture();
    const init = await vault.init(pass);
    await vault.confirmMnemonicChallenge(init.challengePositions.map(pos => init.mnemonic24Words.split(' ')[pos]!));
    await vault.enableKeychainUnlock(pass);
    await vault.lock();
    const meta = await readFile(paths.vaultMeta);
    const db = await readFile(paths.vaultDb);
    const again = open();
    for (const value of [undefined, Buffer.alloc(32).toString('base64')]) {
      store.value = value;
      await expect(again.unlock()).rejects.toMatchObject({ code: 'keychain_empty' });
      await expect(again.initLocal(next)).rejects.toMatchObject({ code: 'vault_exists' });
      expect(store.value).toBe(value);
      expect((await readFile(paths.vaultMeta)).equals(meta)).toBe(true);
      expect((await readFile(paths.vaultDb)).equals(db)).toBe(true);
    }
    await again.unlock(pass);
    expect(await again.revealMnemonic(pass)).toBe(init.mnemonic24Words);
  });
});
