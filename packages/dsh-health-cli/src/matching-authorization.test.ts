/** Actual CLI dispatch and the local research preferences route, with disposable synthetic profiles. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { MatcherService, memoryMatcherStore } from '@lifemesh/dsh-health-matcher/service';
import { buildUiRoutes } from '../../dsh-health-ui/src/facade.ts';
import { runCli } from './commands/index.ts';
import { resolveProfile, type RunContext } from './commands/context.ts';
import { memoryIo } from './io.ts';

describe('research preferences and profile selection', () => {
  const pass = 'synthetic-local-test-only';
  const offline = vi.fn(async () => { throw new Error('unexpected external access'); });
  let root: string;
  let vault: VaultService;
  let matcher: MatcherService;
  const context = (io: ReturnType<typeof memoryIo>): RunContext => ({
    io, tty: io.interactive, yes: false, json: false, interrupt: () => () => {},
    services: { vault, matcher } as RunContext['services'],
  });
  const run = async (argv: string[], secrets?: string[]) => {
    const io = memoryIo({ interactive: !!secrets, secrets, answers: [true] });
    const code = await runCli(context(io), argv);
    expect(JSON.stringify([io.stdout, io.stderr])).not.toContain(pass);
    return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'lm-profile-policy-'));
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore() });
    const init = await vault.init(pass);
    await vault.confirmMnemonicChallenge(init.challengePositions.map(i => init.mnemonic24Words.split(' ')[i]!));
    matcher = new MatcherService({ vault, paths, omics: {} as never, store: memoryMatcherStore(), relayUrl: 'https://test.invalid', witnessUrls: [], fetchImpl: offline });
  });

  afterEach(async () => {
    await matcher?.dispose();
    await vault?.lock();
    if (root) await rm(root, { recursive: true });
    expect(offline).not.toHaveBeenCalled();
  });

  it('defaults both flags off and requires a separate fresh interactive approval for each expansion', async () => {
    const created = await run(['--json', 'profile', 'create', 'Primary']);
    expect(JSON.parse(created.out)).toMatchObject({ allowDemandMatching: false, allowAnonymousCount: false });
    const id = vault.getActiveProfileId();
    const change = ['profile', 'update', id];
    await vault.reauthenticate(pass);
    expect((await run([...change, '--matching', 'on', '--yes'])).code).not.toBe(0);
    expect((await run([...change, '--counting', 'on'], [pass])).code).not.toBe(0);
    expect((await run([...change, '--matching', 'on'], [pass])).code).toBe(0);
    expect(await vault.getProfile(id)).toMatchObject({ allowDemandMatching: true, allowAnonymousCount: false });
    expect((await run([...change, '--counting', 'on', '--yes'])).code).not.toBe(0);
    expect((await run([...change, '--counting', 'on'], [pass])).code).toBe(0);
    expect(await vault.getProfile(id)).toMatchObject({ allowDemandMatching: true, allowAnonymousCount: true });
    expect((await run([...change, '--matching', 'off'])).code).toBe(0);
    expect(await vault.getProfile(id)).toMatchObject({ allowDemandMatching: false, allowAnonymousCount: false });
    await expect(vault.updateProfile(id, { allowDemandMatching: 'false' as never })).rejects.toThrow();
  });

  it('never guesses who self or an ambiguous name refers to, and disallows all-profile matching', async () => {
    const ctx = context(memoryIo());
    const profile = { displayName: 'Common', relationship: 'self', biologicalSex: 'unknown', defaultReferenceGenome: 'GRCh38' } as const;
    const first = await vault.createProfile(profile as never);
    expect(first).toMatchObject({ allowDemandMatching: false, allowAnonymousCount: false });
    const second = await vault.createProfile({ ...profile, relationship: 'child', allowDemandMatching: true, allowAnonymousCount: false });
    vault.setActiveProfileId(second.profileId);
    expect((await resolveProfile(ctx, 'self')).profileId).toBe(first.profileId);
    expect((await resolveProfile(ctx, undefined)).profileId).toBe(second.profileId);
    await expect(resolveProfile(ctx, 'Common')).rejects.toThrow(/unique/);
    await vault.updateProfile(second.profileId, { relationship: 'self' });
    await expect(resolveProfile(ctx, 'self')).rejects.toThrow(/unique/);
    expect((await run(['match', 'run', '--profile', 'all'])).code).toBe(2);
    expect((await run(['match', 'run', '--profile', first.profileId])).code).not.toBe(0);
    const batch = vi.spyOn(matcher, 'evaluatePendingBatch');
    await vault.writePolicy({ policy_version: '1.0', global_defaults: { sync_enabled: true } }, pass);
    expect((await run(['match', 'run'])).code).toBe(7);
    expect(batch).toHaveBeenCalledExactlyOnceWith(second.profileId, { force: false });
  });

  it('does not accept an old reauthentication window or --yes to overwrite a policy', async () => {
    const file = path.join(root, 'proposed.yaml');
    await writeFile(file, 'policy_version: "1.0"\nglobal_defaults:\n  sync_enabled: true\n');
    const command = ['policy', 'set', file, '--yes'];
    await vault.reauthenticate(pass);
    expect((await run(command)).code).not.toBe(0);
    expect((await run(command, [])).code).not.toBe(0);
    expect((await vault.readPolicy()).global_defaults?.sync_enabled).toBe(false);
    const applied = await run(command, [pass]);
    expect(applied.code).toBe(0);
    expect(applied.err).toContain('sync_enabled: true');
    const printed = await run(['policy', 'print', '--json']);
    expect(JSON.parse(printed.out).yaml).toContain('participate_in_anonymous_counting: false');
  });

  it('requires local approval when enabling research through the UI, and allows immediate opt-out', async () => {
    const routes = buildUiRoutes({ vault, dataDir: root, appVersion: 'local' });
    const post = async (suffix: string, body: Record<string, unknown>, remote = false) => {
      const route = routes.find(r => r.path === '/api/lifemesh/ui/profiles' + suffix)!;
      return route.handler({
        method: 'POST', body, query: new URLSearchParams(), request: { socket: { remoteAddress: remote ? '192.0.2.1' : '127.0.0.1' } },
        headers: new Headers({ host: 'localhost', origin: 'http://localhost', 'sec-fetch-site': 'same-origin' }),
      } as never);
    };
    const profile = { display_name: 'Primary', relationship: 'self', biological_sex: 'unknown' };
    await expect(post('', { ...profile, allow_demand_matching: true })).rejects.toMatchObject({ code: 'passphrase_required' });
    await post('', profile);
    const id = vault.getActiveProfileId();
    const request = { profile_id: id, allow_demand_matching: true, allow_anonymous_count: false };
    await expect(post('/update', { ...request, confirmed: true })).rejects.toMatchObject({ code: 'passphrase_required' });
    await expect(post('/update', { ...request, passphrase: pass }, true)).rejects.toMatchObject({ code: 'local_request_required' });
    await post('/update', { ...request, passphrase: pass });
    await expect(post('/update', { ...request, allow_anonymous_count: true })).rejects.toMatchObject({ code: 'passphrase_required' });
    await post('/update', { profile_id: id, allow_demand_matching: false });
    expect(await vault.getProfile(id)).toMatchObject({ allowDemandMatching: false, allowAnonymousCount: false });
  });
});
