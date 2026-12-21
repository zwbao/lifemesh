import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime, quietLogger, startRelayServer, type RelayRuntime } from '@lifemesh/blind-relay';
import { didKeyFromEd25519, ed25519KeyPairFromSeed, fromBase64Url, generateHpkeKeyPair, hpkePublicKeyToBase64Url, openDrop, sealDrop, toBase64Url } from '@lifemesh/dsh-health-core/crypto';
import { compileTrial } from './compile.ts';
import type { CtGovStudy } from './ctgov.ts';
import { FakeRegistry, fixture } from './test-registry.ts';
import { TrialMirrorWorker, type MirrorWorkerConfig } from './worker.ts';

const sad = fixture<CtGovStudy>('NCT07931703.json');
const gallbladder = fixture<CtGovStudy>('NCT07222527.json');
const stopped = fixture<CtGovStudy>('NCT03827486.json');

const NOW = new Date('2026-12-20T10:00:00Z');
const mirror = (seedByte: number) => {
  const seedBytes = new Uint8Array(32).fill(seedByte);
  const pair = ed25519KeyPairFromSeed(seedBytes);
  return { did: didKeyFromEd25519(pair.publicKeyBytes), seed: toBase64Url(seedBytes) };
};
const IDENTITY = mirror(7);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

// One registry for the whole file: the worker searches it and the relay's R1 rule looks records up in it.
const registry = new FakeRegistry();
let dir: string;
let runtime: RelayRuntime;
let relay: { url: string; close: () => Promise<void> };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lifemesh-mirror-'));
  // No R1 lookup cache: tests change what the registry answers for the same NCT id.
  runtime = await createRuntime({ autoKyb: true, autoPublish: true, logger: quietLogger, now: () => NOW, registry: { fetchImpl: registry.fetch, ctgovBaseUrl: registry.baseUrl, cacheTtlMs: 0 } });
  relay = await startRelayServer(runtime, { port: 0 });
});
afterAll(async () => {
  await relay.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
beforeEach(() => registry.reset());

let counter = 0;
function makeWorker(name: string, overrides: Partial<MirrorWorkerConfig> = {}): TrialMirrorWorker {
  return new TrialMirrorWorker({
    relayUrl: relay.url,
    identity: IDENTITY,
    orgName: 'LifeMesh Public Trial Mirror',
    kybTrustGrade: 'B',
    ctgov: { baseUrl: registry.baseUrl, fetchImpl: registry.fetch, pageDelayMs: 0 },
    statePath: join(dir, `${name}-${++counter}.json`),
    now: () => NOW,
    ...overrides,
  });
}

/** A copy of the fixture with a new `LastUpdatePostDate` (and optionally a new status), as the registry would publish a revision. */
function revised(study: CtGovStudy, date: string, status?: { overallStatus: string; whyStopped?: string }): CtGovStudy {
  const copy = structuredClone(study);
  copy.protocolSection.statusModule.lastUpdatePostDateStruct = { date, type: 'ACTUAL' };
  if (status) Object.assign(copy.protocolSection.statusModule, status);
  return copy;
}

const stateOnDisk = async (worker: TrialMirrorWorker): Promise<unknown> => JSON.parse(await readFile(worker.state.file, 'utf8'));

describe('TrialMirrorWorker', () => {
  it('rejects an identity whose did does not belong to the seed', () => {
    expect(() => makeWorker('bad', { identity: { did: mirror(8).did, seed: IDENTITY.seed } })).toThrow(/does not match the seed/);
    expect(() => makeWorker('bad', { identity: { did: 'did:web:mirror.example.org', seed: IDENTITY.seed } })).toThrow(/Ed25519 did:key/);
  });

  it('publishes a recruiting trial, then updates and revokes it as the registry record changes', async () => {
    registry.set(sad);
    const worker = makeWorker('lifecycle');

    const run1 = await worker.runOnce({ since: '2026-12-13' });
    expect(run1).toMatchObject({ window: { from: '2026-12-13', to: '2026-12-20' }, pages: 1, totalCount: 1, scanned: 1, published: ['NCT07931703'], updated: [], revoked: [], unchanged: 0, skipped: [], rejected: [], kyb: { status: 'verified', ephemeralHpkeKey: true } });
    expect(run1.finishedAt).toBe(NOW.toISOString());
    const v1 = worker.state.tracked('NCT07931703')!;
    expect(v1.demandId).toMatch(/^dmd_2026_nct07931703_[0-9a-f]{8}$/);
    expect(v1).toMatchObject({ lastUpdatePostDate: '2026-12-18', status: 'RECRUITING', publishedAt: NOW.toISOString() });
    expect(worker.state.lastSync).toBe('2026-12-20');
    // The incremental search asked for exactly that window, and the relay's R1 rule looked the record up live.
    expect(new URL(registry.requests[0]!, registry.baseUrl).searchParams.get('filter.advanced')).toBe('AREA[LastUpdatePostDate]RANGE[2026-12-13,MAX]');
    expect(registry.requests.some((r) => r.startsWith('/api/v2/studies/NCT07931703?fields=protocolSection.identificationModule'))).toBe(true);
    // It went through the ordinary review: published, in the transparency log, platform-signed and served to matchers.
    const published = await runtime.store.submissions.getByDemandId(v1.demandId);
    expect(published?.status).toBe('published');
    expect(published?.leaf_index).toBe(0);
    expect(published?.signed_manifest?.crypto.platform_ed25519_signature).not.toBe('');
    expect(published?.signed_manifest?.publisher.org_type).toBe('public_trial_mirror');
    const served = await fetch(`${relay.url}/v1/demands/${v1.demandId}`);
    expect(served.status).toBe(200);
    expect(((await served.json()) as { manifest: { publisher: { org_id: string; registry_id: string } } }).manifest.publisher).toMatchObject({ org_id: IDENTITY.did, registry_id: 'NCT07931703' });
    expect(await runtime.store.orgs.get(IDENTITY.did)).toMatchObject({ org_name: 'LifeMesh Public Trial Mirror', org_type: 'public_trial_mirror', kyb_trust_grade: 'B', status: 'verified' });
    // The state file is what a restart would resume from.
    expect(await stateOnDisk(worker)).toEqual({ version: 1, lastSync: '2026-12-20', studies: { NCT07931703: { demandId: v1.demandId, lastUpdatePostDate: '2026-12-18', status: 'RECRUITING', publishedAt: NOW.toISOString() } } });

    // Same window again: nothing is re-submitted for a record that did not change.
    const run2 = await worker.runOnce({ since: '2026-12-18' });
    expect(run2).toMatchObject({ scanned: 1, unchanged: 1, published: [], updated: [], revoked: [], rejected: [] });
    expect(worker.state.tracked('NCT07931703')?.demandId).toBe(v1.demandId);

    // The registry posts a revision: a new demand id, and the previous one is revoked.
    registry.set(revised(sad, '2026-12-19'));
    const run3 = await worker.runOnce({ since: '2026-12-19' });
    expect(run3).toMatchObject({ scanned: 1, published: [], updated: ['NCT07931703'], revoked: ['NCT07931703'], unchanged: 0, rejected: [] });
    const v2 = worker.state.tracked('NCT07931703')!;
    expect(v2.demandId).toMatch(/^dmd_2026_nct07931703_[0-9a-f]{8}$/);
    expect(v2.demandId).not.toBe(v1.demandId);
    expect(v2.lastUpdatePostDate).toBe('2026-12-19');
    expect((await runtime.store.submissions.getByDemandId(v1.demandId))?.status).toBe('revoked');
    expect((await runtime.store.submissions.getByDemandId(v2.demandId))?.status).toBe('published');
    const sync = (await (await fetch(`${relay.url}/v1/demands/sync`)).json()) as { revoked_demand_ids: string[]; items: Array<{ demand_id: string }> };
    expect(sync.revoked_demand_ids).toEqual([v1.demandId]);
    expect(sync.items.map((item) => item.demand_id)).toContain(v2.demandId);
    expect((await fetch(`${relay.url}/v1/demands/${v1.demandId}`)).status).toBe(404);

    // The trial stops recruiting: the demand disappears and the state forgets it.
    registry.set(revised(sad, '2026-12-20', { overallStatus: 'TERMINATED', whyStopped: 'Sponsor decision' }));
    const run4 = await worker.runOnce({ since: '2026-12-20' });
    expect(run4).toMatchObject({ scanned: 1, published: [], updated: [], revoked: ['NCT07931703'], unchanged: 0, rejected: [] });
    expect(worker.state.tracked('NCT07931703')).toBeUndefined();
    expect((await runtime.store.submissions.getByDemandId(v2.demandId))?.status).toBe('revoked');
    expect(await stateOnDisk(worker)).toEqual({ version: 1, lastSync: '2026-12-20', studies: {} });

    // An empty window is a clean no-op.
    const run5 = await worker.runOnce({ since: '2026-12-21' });
    expect(run5).toMatchObject({ window: { from: '2026-12-21', to: '2026-12-20' }, pages: 1, totalCount: 0, scanned: 0, unchanged: 0 });
  });

  it('re-attaches to what an earlier run already published (state file lost) instead of duplicating or rejecting it', async () => {
    registry.set(revised(sad, '2026-09-01'));
    const hpke = await generateHpkeKeyPair();
    const keys = { hpkePrivateKey: toBase64Url(hpke.privateKeyRaw) };
    const first = makeWorker('replay-first', keys);
    expect((await first.runOnce({ since: '2026-09-01' })).published).toEqual(['NCT07931703']);
    const demandId = first.state.tracked('NCT07931703')!.demandId;
    const treeSize = runtime.tlog.size;
    const leaves = await runtime.store.tlog.leaves();

    // A second deployment with no state file compiles the same record to the same manifest: the relay answers with
    // the published record, the log gains no leaf, and the new worker tracks the existing demand id.
    const second = makeWorker('replay-second', keys);
    const replay = await second.runOnce({ since: '2026-09-01' });
    expect(replay).toMatchObject({ scanned: 1, published: [], updated: [], revoked: [], rejected: [], reconciled: ['NCT07931703'] });
    expect(second.state.tracked('NCT07931703')!.demandId).toBe(demandId);
    expect(runtime.tlog.size).toBe(treeSize);
    expect(await runtime.store.tlog.leaves()).toEqual(leaves);
    expect((await runtime.store.submissions.getByDemandId(demandId))?.status).toBe('published');
    // Once re-attached, the ordinary unchanged path takes over.
    expect((await second.runOnce({ since: '2026-09-01' })).unchanged).toBe(1);

    // The same id with different content (here: another HPKE key) is not a replay: R1 still rejects it.
    const third = makeWorker('replay-third');
    const clash = await third.runOnce({ since: '2026-09-01' });
    expect(clash).toMatchObject({ published: [], reconciled: [], rejected: [{ nctId: 'NCT07931703', demandId, reason: expect.stringMatching(/已存在/) }] });
    expect(third.state.tracked('NCT07931703')).toBeUndefined();
  });

  it('skips stopped trials it never published and never leaves a stale version behind', async () => {
    registry.set(stopped);
    const worker = makeWorker('stale');
    const run1 = await worker.runOnce({ since: '2026-12-13' });
    expect(run1).toMatchObject({ scanned: 1, revoked: [], published: [], skipped: [{ nctId: 'NCT03827486', reason: 'status TERMINATED is not open for recruitment' }] });
    expect(worker.state.current.studies).toEqual({});
    registry.studies.delete('NCT03827486');

    // The relay's R1 rule looks the trial up live; a record the registry no longer serves is rejected and never tracked.
    // (Revision dates of their own: the relay store is shared with the other tests, and a demand id is derived from the date.)
    registry.set(revised(sad, '2026-11-10'));
    registry.lookupMisses.add('NCT07931703');
    const run2 = await worker.runOnce({ since: '2026-11-01' });
    expect(run2.rejected).toEqual([{ nctId: 'NCT07931703', demandId: expect.stringMatching(/^dmd_2026_nct07931703_[0-9a-f]{8}$/), reason: expect.stringContaining('不存在于 ClinicalTrials.gov') }]);
    expect(worker.state.tracked('NCT07931703')).toBeUndefined();

    // Tracked once the registry serves it again …
    registry.lookupMisses.clear();
    const run3 = await worker.runOnce({ since: '2026-11-01' });
    expect(run3.published).toEqual(['NCT07931703']);
    const v1 = worker.state.tracked('NCT07931703')!.demandId;

    // … revoked when the newer version cannot even be compiled …
    const broken = revised(sad, '2026-11-11');
    delete (broken.protocolSection.identificationModule as { briefTitle?: string }).briefTitle;
    registry.set(broken);
    const run4 = await worker.runOnce({ since: '2026-11-11' });
    expect(run4).toMatchObject({ updated: [], revoked: ['NCT07931703'] });
    expect(run4.skipped).toEqual([{ nctId: 'NCT07931703', reason: expect.stringMatching(/^record cannot be compiled: /) }]);
    expect(worker.state.tracked('NCT07931703')).toBeUndefined();
    expect((await runtime.store.submissions.getByDemandId(v1))?.status).toBe('revoked');

    // … and likewise when the relay rejects the newer version.
    registry.set(revised(sad, '2026-11-12'));
    registry.lookupMisses.add('NCT07931703');
    const run5 = await worker.runOnce({ since: '2026-11-12' });
    expect(run5).toMatchObject({ published: [], updated: [], reconciled: [], revoked: [] });
    expect(run5.rejected).toHaveLength(1);
    expect(worker.state.tracked('NCT07931703')).toBeUndefined();
  });

  it('with compiler=relay takes stage 2 and the probes from the relay, falling back to the local analyser when it fails', async () => {
    const record = revised(sad, '2026-08-01');
    registry.set(record);
    let compilerDown = true;
    const calls: string[] = [];
    // Sits between the worker and the real relay: can break the compiler route, or edit what it answers.
    const recording: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(new URL(url).pathname);
      if (url.endsWith('/v1/portal/demands/compile-cql')) {
        if (compilerDown) return new Response('compiler unavailable', { status: 503 });
        const answer = (await (await fetch(input, init)).json()) as { stage2_llm_criteria: Array<{ weight: number }>; stage1_omics_probes: { clauses: unknown[] } };
        for (const criterion of answer.stage2_llm_criteria) criterion.weight = 0.5;
        return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return fetch(input, init);
    };
    const events: Array<[string, Record<string, unknown>]> = [];
    const degraded = makeWorker('compiler-down', { compiler: 'relay', relayFetch: recording, logger: (event, fields) => events.push([event, fields]) });
    expect((await degraded.runOnce({ since: '2026-08-01' })).published).toEqual(['NCT07931703']);
    expect(calls).toContain('/v1/portal/demands/compile-cql');
    expect(events).toContainEqual(['relay_compiler_unavailable', { status: 503 }]);

    compilerDown = false;
    const relayCompiled = makeWorker('compiler-relay', { compiler: 'relay', relayFetch: recording });
    const identity = await relayCompiled.identity();
    // A different HPKE key gives the revision a demand the relay has not seen; bump the record so the id is new as well.
    registry.set(revised(record, '2026-08-02'));
    expect((await relayCompiled.runOnce({ since: '2026-08-01' })).published).toEqual(['NCT07931703']);
    const published = await runtime.store.submissions.getByDemandId(relayCompiled.state.tracked('NCT07931703')!.demandId);
    const criteria = published?.manifest.eligibility.stage2_llm_criteria ?? [];
    expect(criteria.length).toBeGreaterThan(15);
    expect(criteria.every((criterion) => criterion.weight === 0.5)).toBe(true);
    // Everything the relay compiler does not supply (stage 1, provenance, sites) still comes from the record.
    expect(published?.manifest.publisher).toEqual(compileTrial(revised(record, '2026-08-02'), identity).manifest.publisher);
    expect(published?.manifest.eligibility.stage1_cql_elm).toEqual(compileTrial(revised(record, '2026-08-02'), identity).manifest.eligibility.stage1_cql_elm);
    // The default stays local: no compiler call at all.
    calls.length = 0;
    registry.set(revised(record, '2026-08-03'));
    expect((await makeWorker('compiler-local').runOnce({ since: '2026-08-03' })).published).toEqual(['NCT07931703']);
    expect(calls).not.toContain('/v1/portal/demands/compile-cql');
  });

  it('dry run: compiles and reports, but signs nothing, sends nothing and writes no state', async () => {
    registry.set(sad);
    registry.set(gallbladder);
    const worker = makeWorker('dry', { dryRun: true });
    const run = await worker.runOnce({ since: '2026-12-18' });
    expect(run).toMatchObject({ scanned: 2, revoked: [], unchanged: 0, skipped: [], rejected: [], kyb: { status: 'skipped (dry run)', ephemeralHpkeKey: true } });
    expect([...run.published].sort()).toEqual(['NCT07222527', 'NCT07931703']);
    expect(worker.state.current).toEqual({ version: 1, studies: {} });
    expect(worker.state.lastSync).toBeUndefined();
    await expect(readFile(worker.state.file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    // Only the search was made: no KYB, no submission, so the relay never asked the registry for a live lookup.
    expect(registry.requests).toHaveLength(1);
    expect(registry.requests[0]!.startsWith('/api/v2/studies?')).toBe(true);
  });

  it('publishes under the configured HPKE key, so a drop sealed to the manifest can be opened with the stored private key', async () => {
    registry.set(sad);
    const hpke = await generateHpkeKeyPair();
    registry.set(revised(sad, '2026-10-01'));
    const worker = makeWorker('hpke', { hpkePrivateKey: toBase64Url(hpke.privateKeyRaw) });
    const identity = await worker.identity();
    expect(identity).toMatchObject({ orgId: IDENTITY.did, orgName: 'LifeMesh Public Trial Mirror', kybTrustGrade: 'B', hpkePublicKey: hpkePublicKeyToBase64Url(hpke.publicKeyRaw) });
    const run = await worker.runOnce({ since: '2026-10-01' });
    expect(run.kyb).toEqual({ status: 'verified', ephemeralHpkeKey: false });
    const published = await runtime.store.submissions.getByDemandId(worker.state.tracked('NCT07931703')!.demandId);
    const key = published?.manifest.crypto.recipient_hpke_x25519_pubkey;
    expect(key).toBe(identity.hpkePublicKey);
    expect((await runtime.store.orgs.get(IDENTITY.did))?.hpke_x25519_pubkey).toBe(identity.hpkePublicKey);
    const sealed = await sealDrop(new TextEncoder().encode('de-identified bundle'), fromBase64Url(key!), { demandId: published!.demand_id, dropId: 'drp_mirror_1', returnChannelPubkey: 'pk', ttlExpiresAt: '2026-12-22T10:00:00Z' });
    expect(dec((await openDrop(sealed.envelope, sealed.chunks, hpke.privateKeyRaw)).plaintext)).toBe('de-identified bundle');
    await expect(makeWorker('hpke', { hpkePrivateKey: toBase64Url(new Uint8Array(16)) }).identity()).rejects.toThrow(/32-byte X25519/);
  });

  it('generates a fresh ephemeral key per process when none is configured and says so', async () => {
    registry.set(sad);
    const events: Array<[string, Record<string, unknown>]> = [];
    const first = makeWorker('ephemeral-a', { logger: (event, fields) => events.push([event, fields]) });
    registry.set(revised(sad, '2026-10-02'));
    const second = makeWorker('ephemeral-b');
    const [a, b] = await Promise.all([first.identity(), second.identity()]);
    expect(a.hpkePublicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b.hpkePublicKey).not.toBe(a.hpkePublicKey);
    expect((await first.identity()).hpkePublicKey).toBe(a.hpkePublicKey);
    const run = await first.runOnce({ since: '2026-10-02' });
    expect(run.kyb.ephemeralHpkeKey).toBe(true);
    expect(events.map(([event]) => event)).toEqual(['ephemeral_hpke_key', 'published', 'run']);
    expect(events[0]![1].note).toMatch(/cannot be read after a restart/);
  });

  it('start() runs once immediately and stop() waits for a run in flight', async () => {
    registry.set(gallbladder);
    const worker = makeWorker('schedule');
    const stop = worker.start(3_600_000);
    await stop();
    expect(worker.state.tracked('NCT07222527')).toMatchObject({ status: 'RECRUITING' });
    await stop(); // idempotent
  });

  it('a relay that has not verified the mirror leaves everything rejected and untracked', async () => {
    registry.set(sad);
    const strict = await createRuntime({ autoKyb: false, autoPublish: false, logger: quietLogger, now: () => NOW, registry: { fetchImpl: registry.fetch, ctgovBaseUrl: registry.baseUrl } });
    const strictRelay = await startRelayServer(strict, { port: 0 });
    try {
      const worker = makeWorker('strict', { relayUrl: strictRelay.url });
      const run = await worker.runOnce({ since: '2026-12-18' });
      expect(run.kyb).toEqual({ status: 'pending', ephemeralHpkeKey: true });
      expect(run.rejected).toHaveLength(1);
      expect(run.rejected[0]!.reason).toMatch(/HTTP 403/);
      expect(worker.state.tracked('NCT07931703')).toBeUndefined();
      expect((await strict.store.orgs.get(IDENTITY.did))?.status).toBe('pending');
    } finally {
      await strictRelay.close();
    }
  });
});
