/**
 * AC-06 (docs/PRD-Master.md): 100 simulated plugin instances — 35 match a test demand, 65 do not —
 * plus 10 that try to vote twice, end to end through Privacy Pass → Prio3 sharding → Leader + Helper
 * aggregation → the privacy gateway. Two aggregator nodes with separate stores talk over real HTTP;
 * the reports come from the real `@divviup/dap` client and the tickets from real blind-RSA issuance.
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MatchBucket } from '@lifemesh/dsh-health-core/contracts';
import { ed25519KeyPairFromSeed, randomBytes, toBase64Url } from '@lifemesh/dsh-health-core/crypto';
import {
  createPrivacyPassTokenRequest,
  decodeAggregatorShare,
  epochIndex,
  generatePrivacyPassIssuerKey,
  histogramVdaf,
  issuePrivacyPassToken,
  laplaceSumAccuracy,
  requestVoteTicket,
  submitAnonymousHistogram,
  type PrivacyPassIssuerDirectory,
  type PrivacyPassIssuerKeyPair,
} from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import { DapAggregator, startAggregatorServer, type AggregatorLogger } from './index.ts';
import { FileAggregatorStore, MemoryAggregatorStore } from './store.ts';
import { OpenDpNoise, PrivacyGateway, TypeScriptLaplaceNoise, type NoiseSource } from './dp.ts';

const EPOCH_SECONDS = 900;
/** 04:00 UTC on 2026-12-20: an epoch boundary, so the first batch is [04:00, 04:15). */
const START = Date.UTC(2026, 11, 20, 4, 0, 0);

/** Noise that adds a known amount, so the released counts can be asserted exactly. */
class FixedNoise implements NoiseSource {
  readonly mechanism = 'ts-discrete-laplace' as const;
  private readonly delta: number;

  constructor(delta: number) {
    this.delta = delta;
  }
  async noise(counts: number[]): Promise<number[]> {
    return counts.map((count) => Math.max(0, count + this.delta));
  }
}

/** A throwaway Privacy Pass issuer: one RSA key per demand epoch, issuing blind signatures in-process. */
class InProcessIssuer {
  private readonly keys = new Map<number, PrivacyPassIssuerKeyPair>();
  now: () => Date = () => new Date();

  async keyFor(epoch: number): Promise<PrivacyPassIssuerKeyPair> {
    let key = this.keys.get(epoch);
    if (!key) {
      key = (await generatePrivacyPassIssuerKey()).pair;
      this.keys.set(epoch, key);
    }
    return key;
  }

  /** Publishes a key for the current epoch and the next one, as a real issuer does ahead of time. */
  async directory(): Promise<PrivacyPassIssuerDirectory> {
    const current = epochIndex(this.now(), EPOCH_SECONDS);
    await this.keyFor(current);
    await this.keyFor(current + 1);
    const epochs = [...this.keys.keys()].sort((a, b) => a - b);
    return {
      'issuer-request-uri': '/v1/privacy-pass/token-request',
      'epoch-seconds': EPOCH_SECONDS,
      'token-keys': await Promise.all(
        epochs.map(async (epoch) => ({ 'token-type': 2 as const, 'token-key': toBase64Url((this.keys.get(epoch)!).publicKeyBytes), 'not-before': epoch * EPOCH_SECONDS, epoch })),
      ),
    };
  }

  /** The issuer's two endpoints, as a `fetch` the Leader and the clients can call. */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/.well-known/private-token-issuer-directory')) return new Response(JSON.stringify(await this.directory()), { headers: { 'content-type': 'application/json' } });
    if (url.pathname.endsWith('/v1/privacy-pass/token-request')) {
      const epoch = Number(new Headers(init?.headers).get('x-lifemesh-epoch'));
      const key = this.keys.get(epoch);
      if (!key) return new Response('no key for this epoch', { status: 404 });
      return new Response(await issuePrivacyPassToken(key, new Uint8Array(init!.body as Uint8Array)), { headers: { 'content-type': 'application/private-token-response' } });
    }
    throw new Error(`unexpected issuer request ${url.pathname}`);
  };
}

describe('the DAP aggregators, end to end (AC-06)', () => {
  let clock = new Date(START + 60_000);
  const now = () => clock;
  const issuer = new InProcessIssuer();
  issuer.now = now;
  const logger: AggregatorLogger = { info() {}, warn() {}, error() {} };
  const closers: Array<() => Promise<void>> = [];
  let leader: DapAggregator;
  let helper: DapAggregator;
  let leaderUrl: string;
  let helperUrl: string;
  const ADMIN = 'operator-token';
  const PEER = 'leader-helper-shared-token';
  let taskId: string;
  let leaderStore: MemoryAggregatorStore;

  beforeAll(async () => {
    leaderStore = new MemoryAggregatorStore();
    helper = new DapAggregator({ role: 'helper', store: new MemoryAggregatorStore(), adminToken: ADMIN, peerToken: PEER, fetchImpl: fetch, now, logger });
    const helperServer = await startAggregatorServer(helper, { port: 0 });
    closers.push(helperServer.close);
    helperUrl = helperServer.url;
    leader = new DapAggregator({
      role: 'leader',
      store: leaderStore,
      adminToken: ADMIN,
      peerToken: PEER,
      helperUrl,
      issuerDirectoryUrl: 'https://issuer.example/.well-known/private-token-issuer-directory',
      // The gateway shares the Leader's store, as it does on a node, so the ε ledger lives with the task.
      gateway: new PrivacyGateway(leaderStore, new FixedNoise(1), { now, annualEpsilon: 18_000 }),
      // The Leader reaches the Helper over HTTP and the issuer in-process.
      fetchImpl: (input, init) => (String(input).startsWith('https://issuer.example') ? issuer.fetch(input, init) : fetch(input, init)),
      epochSeconds: EPOCH_SECONDS,
      now,
      logger,
    });
    const leaderServer = await startAggregatorServer(leader, { port: 0 });
    closers.push(leaderServer.close);
    leaderUrl = leaderServer.url;
  }, 60_000);

  afterAll(async () => {
    for (const close of closers.reverse()) await close();
  });

  /** One counting device: its own key, a ticket for the current epoch, and one report. */
  async function deviceVotes(bucket: MatchBucket): Promise<string> {
    const device = ed25519KeyPairFromSeed(randomBytes(32));
    const ticket = await requestVoteTicket({
      issuerUrl: 'https://issuer.example',
      deviceSeed: device.seed,
      devicePublicKey: device.publicKeyBytes,
      declaration: { profile_active: true, best_provenance_tier: 'Tier2', attested_resources: 10, client: 'dsh-health-privacy', client_version: '1.0.0' },
      fetchImpl: issuer.fetch,
      now: clock,
    });
    await submitAnonymousHistogram({ taskId, leaderUrl, helperUrl, authorization: ticket.token.authorization, bucket, timePrecisionSeconds: EPOCH_SECONDS, timestamp: clock, fetchImpl: fetch });
    return ticket.token.authorization;
  }

  /** A report in the exact wire format, PUT to the Leader with whatever ticket the caller hands over. */
  async function vote(task: string, bucket: MatchBucket, authorization: string): Promise<Response> {
    let body: Uint8Array | undefined;
    await submitAnonymousHistogram({
      taskId: task,
      leaderUrl,
      helperUrl,
      authorization: 'PrivateToken token="placeholder"',
      bucket,
      timePrecisionSeconds: EPOCH_SECONDS,
      timestamp: clock,
      // Key configuration goes to the real aggregators; the upload is captured and replayed by hand below.
      fetchImpl: async (input, init) => {
        if ((init?.method ?? '').toUpperCase() === 'PUT') {
          body = new Uint8Array(init!.body as Uint8Array);
          return new Response(null, { status: 200 });
        }
        return fetch(input, init);
      },
    });
    return fetch(`${leaderUrl}/tasks/${task}/reports`, { method: 'PUT', headers: { 'content-type': 'application/dap-report', authorization }, body: body! });
  }

  /** A well-formed ticket signed by a key the Leader has never heard of: a forged vote. */
  async function forgedTicket(): Promise<string> {
    const rogue = (await generatePrivacyPassIssuerKey()).pair;
    const request = await createPrivacyPassTokenRequest(rogue.publicKeyBytes);
    const token = await request.finalize(await issuePrivacyPassToken(rogue, request.requestBytes));
    return token.authorization;
  }

  async function ticket(): Promise<string> {
    const device = ed25519KeyPairFromSeed(randomBytes(32));
    const issued = await requestVoteTicket({
      issuerUrl: 'https://issuer.example',
      deviceSeed: device.seed,
      devicePublicKey: device.publicKeyBytes,
      declaration: { profile_active: true, best_provenance_tier: 'Tier2', attested_resources: 10, client: 'dsh-health-privacy', client_version: '1.0.0' },
      fetchImpl: issuer.fetch,
      now: clock,
    });
    return issued.token.authorization;
  }

  it('registers a counting task on the Leader and, through it, on the Helper', async () => {
    taskId = toBase64Url(randomBytes(32));
    const register = () =>
      fetch(`${leaderUrl}/internal/tasks`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ task_id: taskId, demand_id: 'dmd_2026_onco_egfr_0091', org_id: 'did:key:org1' }) });
    const response = await register();
    expect(response.status).toBe(201);
    const record = (await response.json()) as { taskId: string; verifyKey: string; timePrecisionSeconds: number };
    expect(record).toMatchObject({ taskId, timePrecisionSeconds: EPOCH_SECONDS });
    expect((await helper.store.state()).tasks.map((task) => [task.taskId, task.verifyKey, task.demandId])).toEqual([[taskId, record.verifyKey, 'dmd_2026_onco_egfr_0091']]);
    // Registering again is harmless, and the Helper's operator API is closed without the token.
    expect((await register()).status).toBe(201);
    expect((await helper.store.state()).tasks).toHaveLength(1);
    const refused = await fetch(`${helperUrl}/internal/tasks`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { type: string }).type).toBe('urn:ietf:params:dap:error:unauthorized');
  });

  it('counts 100 anonymous reports once each, refuses the 10 double voters, and releases the cohort as an interval', async () => {
    for (let index = 0; index < 100; index++) await deviceVotes(index < 35 ? 1 : 5);
    expect((await leader.store.state()).leaderReports).toHaveLength(100);

    // Ten more devices try to inflate the count. Each may cast one honest vote — five then replay
    // their ticket on a fresh report, five present a ticket no key signed. Every second vote is refused.
    const outcomes: Array<[number, number]> = [];
    for (let index = 0; index < 10; index++) {
      const authorization = await ticket();
      const first = (await vote(taskId, 1, authorization)).status;
      const second = index < 5 ? (await vote(taskId, 1, authorization)).status : (await vote(taskId, 1, await forgedTicket())).status;
      outcomes.push([first, second]);
    }
    // A ticket that is not even well formed is a bad request, not an authenticated one.
    expect((await vote(taskId, 1, 'PrivateToken token="AAAA"')).status).toBe(400);
    expect(outcomes).toEqual([
      ...Array.from({ length: 5 }, () => [201, 429] as [number, number]),
      ...Array.from({ length: 5 }, () => [201, 401] as [number, number]),
    ]);
    expect((await leader.store.state()).leaderReports).toHaveLength(110);

    // The batch window closes: the Leader runs both aggregators and releases through the gateway.
    clock = new Date(START + EPOCH_SECONDS * 1000 + 30_000);
    expect(await leader.processDueBatches()).toEqual({ aggregated: 1, collected: 1 });
    const released = await leader.latestCollection(taskId);
    expect(released!.batchTime).toBe(START / 1000);
    // 35 honest Tier-2 matches + the 10 single votes the double voters were allowed = 45; 65 padding reports.
    expect(released!.release.noisyCounts).toEqual([1, 46, 1, 1, 1, 66]);
    const cohort = released!.estimate.estimated_cohort;
    if (cohort.status !== 'ok') throw new Error('a cohort of 48 must be shown');
    const highWidth = laplaceSumAccuracy(2, 3);
    expect(cohort.high_match_total_range).toEqual([48 - highWidth, 48 + highWidth]);
    expect(cohort.by_provenance_tier).toEqual({ tier1_verified_range: [0, 7], tier2_corroborated_range: [40, 52], tier3_self_reported_range: [0, 7] });
    const partialWidth = laplaceSumAccuracy(2, 2);
    expect(cohort.partial_match_actionable_range).toEqual([Math.max(0, 2 - partialWidth), 2 + partialWidth]);
    expect(released!.estimate).toMatchObject({ demand_id: 'dmd_2026_onco_egfr_0091', privacy_guarantee: { protocol: 'IETF-DAP-Prio3+Laplace', epsilon: 0.5, k_threshold: 20 } });

    // Every accepted report passed the proof: nothing was rejected.
    expect((await leader.store.state()).batches[0]).toMatchObject({ count: 110, rejected: 0 });
    expect((await helper.store.state()).batches[0]).toMatchObject({ count: 110, rejected: 0 });
  }, 180_000);

  it('keeps no individual record on either side once the batch is folded in', async () => {
    const leaderSnapshot = await leader.store.state();
    const helperSnapshot = await helper.store.state();
    expect(leaderSnapshot.leaderReports).toEqual([]);
    expect(helperSnapshot.helperPrepared).toEqual([]);
    // The Leader remembers ticket nonces only — they name neither a device nor a bucket.
    expect(leaderSnapshot.spentNonces).toHaveLength(110);
    expect(new Set(leaderSnapshot.spentNonces.map((entry) => entry.nonce)).size).toBe(110);

    // Either aggregate share on its own is a random vector; the counts exist only when both are added.
    const vdaf = histogramVdaf();
    const alone = (share: string): number[] => vdaf.unshard(null, [decodeAggregatorShare(vdaf, Buffer.from(share, 'base64url'))], 110) as number[];
    const leaderAlone = alone(leaderSnapshot.batches[0]!.aggregateShare);
    const helperAlone = alone(helperSnapshot.batches[0]!.aggregateShare);
    for (const share of [leaderAlone, helperAlone]) {
      expect(share.some((value) => value === 45 || value === 65)).toBe(false);
      expect(share.some((value) => value > 1_000_000)).toBe(true);
    }
    const serialized = JSON.stringify([leaderSnapshot, helperSnapshot]);
    expect(serialized).not.toContain('bucket');
    expect(serialized).not.toContain('best_provenance_tier');
    expect(serialized).not.toContain('device');

    // Collecting the same batch again returns the same release: no new noise, no new ε.
    const before = leaderSnapshot.ledger;
    expect(await leader.collect(taskId, leaderSnapshot.batches[0]!.batchTime)).toEqual(await leader.latestCollection(taskId));
    expect((await leader.store.state()).ledger).toEqual(before);
    expect(before).toEqual([{ cluster: 'did:key:org1', year: 2026, spent: 0.5, releases: 1 }]);
  });

  it('hides a cohort under k and charges the ε ledger per organisation', async () => {
    taskId = toBase64Url(randomBytes(32));
    await leader.registerTask({ taskId, demandId: 'dmd_small', orgId: 'did:key:org2', timePrecisionSeconds: EPOCH_SECONDS });
    // The next epoch: the issuer rolls its key, and the clients follow the directory.
    clock = new Date(START + EPOCH_SECONDS * 1000 + 60_000);
    for (let index = 0; index < 12; index++) await deviceVotes(1);
    clock = new Date(START + 2 * EPOCH_SECONDS * 1000 + 30_000);
    expect(await leader.processDueBatches()).toEqual({ aggregated: 1, collected: 1 });
    const hidden = await leader.latestCollection(taskId);
    expect(hidden!.release.noisyCounts).toEqual([1, 13, 1, 1, 1, 1]);
    expect(hidden!.estimate.estimated_cohort).toEqual({ status: 'below_k_threshold', display: '< 20 (受 k-匿名隐私保护)' });
    expect((await leader.store.state()).ledger).toEqual([
      { cluster: 'did:key:org1', year: 2026, spent: 0.5, releases: 1 },
      { cluster: 'did:key:org2', year: 2026, spent: 0.5, releases: 1 },
    ]);
    // A ticket from the previous epoch is refused once the grace window has passed.
    // Ten minutes into the following epoch the two-minute grace for the previous epoch's tickets is over.
    clock = new Date(START + 3 * EPOCH_SECONDS * 1000 + 10 * 60_000);
    const staleDevice = ed25519KeyPairFromSeed(new Uint8Array(32).fill(7));
    const stale = await requestVoteTicket({
      issuerUrl: 'https://issuer.example',
      deviceSeed: staleDevice.seed,
      devicePublicKey: staleDevice.publicKeyBytes,
      declaration: { profile_active: true, best_provenance_tier: 'Tier1', attested_resources: 1, client: 'test', client_version: '' },
      fetchImpl: issuer.fetch,
      now: new Date(START + 2 * EPOCH_SECONDS * 1000 + 60_000),
    });
    const response = await vote(taskId, 1, stale.token.authorization);
    expect(response.status).toBe(401);
    expect(((await response.json()) as { detail: string }).detail).toContain('demand epoch');
  }, 180_000);

  it('refuses to release once an annual budget is spent', async () => {
    const strict = new PrivacyGateway(new MemoryAggregatorStore(), new TypeScriptLaplaceNoise(), { annualEpsilon: 0.5, now });
    await strict.release({ demandId: 'd', cluster: 'org', batchTime: START / 1000, counts: [1, 2, 3, 4, 5, 6] });
    await expect(strict.release({ demandId: 'd', cluster: 'org', batchTime: START / 1000 + 900, counts: [1, 2, 3, 4, 5, 6] })).rejects.toThrow(/annual privacy budget exhausted for cluster org in 2026/);
    // Another organisation is another cluster, and the ledger is persisted with the node.
    await strict.release({ demandId: 'd', cluster: 'other-org', batchTime: START / 1000, counts: [1, 2, 3, 4, 5, 6] });
    expect(strict.annualEpsilon).toBe(0.5);
  });

  it('refuses a Helper aggregate-share request for the wrong number of reports or the wrong token', async () => {
    const snapshot = await helper.store.state();
    const batch = snapshot.batches[0]!;
    const collector = { config_id: 0, kem: 0x0020, kdf: 0x0001, aead: 0x0003, public_key: toBase64Url(randomBytes(32)) };
    const call = (report_count: number, token = PEER) =>
      fetch(`${helperUrl}/tasks/${batch.taskId}/aggregate_shares`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ batch_time: batch.batchTime, report_count, collector }) });
    expect(((await (await call(batch.count + 1)).json()) as { type: string }).type).toBe('urn:ietf:params:dap:error:batchQueriedTooManyReports');
    expect(((await (await call(batch.count - 1)).json()) as { type: string }).type).toBe('urn:ietf:params:dap:error:batchQueriedTooFewReports');
    expect((await call(batch.count, 'nope')).status).toBe(401);
    expect((await fetch(`${leaderUrl}/tasks/${taskId}/aggregate_shares`, { method: 'PUT', headers: { authorization: `Bearer ${PEER}`, 'content-type': 'application/json' }, body: '{}' })).status).toBe(400);
  });

  it('draws the noise with OpenDP when the sidecar Python has it', async () => {
    const python = process.env['LIFEMESH_SIDECAR_PYTHON'];
    if (!python) return;
    const openDp = new OpenDpNoise(python);
    if (!(await openDp.available())) return;
    const draws = await openDp.noise([35, 0, 65], 0.5);
    expect(draws).toHaveLength(3);
    for (const [index, count] of [35, 0, 65].entries()) expect(Math.abs(draws[index]! - count)).toBeLessThan(30);
    const gateway = new PrivacyGateway(new MemoryAggregatorStore(), openDp, { now });
    const { release, estimate } = await gateway.release({ demandId: 'dmd_opendp', cluster: 'org', batchTime: START / 1000, counts: [40, 80, 15, 110, 120, 900] });
    expect(release.mechanism).toBe('opendp-discrete-laplace');
    expect(release.scale).toBe(2);
    expect(release.sigma).toBeCloseTo(2.83, 1);
    expect(estimate.privacy_guarantee.protocol).toBe('IETF-DAP-Prio3+OpenDP');
    await expect(new OpenDpNoise('/nonexistent/python').available()).resolves.toBe(false);
  }, 120_000);

  it('persists a node in one owner-only file', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lm-dap-'));
    try {
      const file = path.join(root, 'node', 'aggregator.json');
      const store = new FileAggregatorStore(file);
      const node = new DapAggregator({ role: 'helper', store, adminToken: 'a', peerToken: 'p', now });
      await node.init();
      await node.registerTask({ taskId: toBase64Url(randomBytes(32)), demandId: 'dmd_f', orgId: 'org' });
      const reloaded = new DapAggregator({ role: 'helper', store, adminToken: 'a', peerToken: 'p', now });
      await reloaded.init();
      expect(reloaded.hpkeConfigList()).toEqual(node.hpkeConfigList());
      expect((await store.state()).tasks).toHaveLength(1);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(file, 'utf8')).version).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
