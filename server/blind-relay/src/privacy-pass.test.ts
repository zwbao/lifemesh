/**
 * The relay as the anonymous counting line's front door (docs/03 §5.3, docs/05 §4.2): the RFC 9578
 * issuer directory and token endpoint, the DAP upload proxy, and the feasibility route that reads
 * what the DAP Leader released.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ed25519KeyPairFromSeed, fromBase64Url, randomBytes, toBase64Url, toHex } from '@lifemesh/dsh-health-core/crypto';
import {
  PRIVACY_PASS_DIRECTORY_PATH,
  createPrivacyPassTokenRequest,
  importPrivacyPassIssuerKey,
  privacyPassKeyId,
  serializeLiveness,
  signLiveness,
  verifyPrivacyPassToken,
  type LivenessDeclaration,
  type PrivacyPassIssuerDirectory,
} from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import { buildApp, createRuntime, startRelayServer, type RelayRuntime } from './index.ts';
import { demand, envelopeOf, makeOrg, portal, registerOrg } from './test-helpers.ts';
import type { RelayStore } from './store/types.ts';

const EPOCH_SECONDS = 900;
const quiet = { info() {}, warn() {}, error() {} };
type Device = ReturnType<typeof ed25519KeyPairFromSeed>;
type KeyRecord = Awaited<ReturnType<RelayStore['privacyPass']['keys']>>[number];

/** The stored JWK pair of one epoch, as a WebCrypto key pair. */
const keyOf = async (record: KeyRecord) => importPrivacyPassIssuerKey({ privateKey: JSON.parse(record.private_jwk), publicKey: JSON.parse(record.public_jwk) });

describe('the Privacy Pass issuer on the relay', () => {
  /** 30 seconds into an epoch, so the grace window after the next boundary can be observed. */
  let clock = new Date(Date.UTC(2026, 11, 20, 4, 0, 30));
  let runtime: RelayRuntime;
  let store: RelayStore;
  let url: string;
  const closers: Array<() => Promise<void>> = [];
  const currentEpoch = () => Math.floor(clock.getTime() / 1000 / EPOCH_SECONDS);

  /** One device's signed request for a ticket, exactly as `requestVoteTicket` sends it. */
  async function ask(device: Device, options: { declaration?: Partial<LivenessDeclaration>; epoch?: number; origin?: string; signature?: Uint8Array; body?: Uint8Array; contentType?: string } = {}): Promise<{ response: Response; blindSignature: Uint8Array }> {
    const epoch = options.epoch ?? currentEpoch();
    let body = options.body;
    if (!body) {
      const directory = (await (await fetch(`${url}${PRIVACY_PASS_DIRECTORY_PATH}`)).json()) as PrivacyPassIssuerDirectory;
      const entry = directory['token-keys'].find((candidate) => candidate.epoch === epoch);
      if (!entry) throw new Error(`no key for epoch ${epoch}`);
      body = (await createPrivacyPassTokenRequest(fromBase64Url(entry['token-key']))).requestBytes;
    }
    const declaration = serializeLiveness({ profile_active: true, best_provenance_tier: 'Tier2', attested_resources: 12, client: 'dsh-health-privacy', client_version: '1.0.0', ...options.declaration });
    const response = await fetch(`${url}/v1/privacy-pass/token-request`, {
      method: 'POST',
      headers: {
        'content-type': options.contentType ?? 'application/private-token-request',
        'x-lifemesh-device-key': toBase64Url(device.publicKeyBytes),
        'x-lifemesh-epoch': String(epoch),
        'x-lifemesh-liveness': declaration,
        'x-lifemesh-device-signature': toBase64Url(options.signature ?? signLiveness(device.seed, epoch, body, declaration)),
        ...(options.origin ? { 'x-forwarded-for': options.origin } : {}),
      },
      body,
    });
    const blindSignature = response.ok ? new Uint8Array(await response.arrayBuffer()) : new Uint8Array();
    return { response, blindSignature };
  }

  /** A ticket from the issuer, through the same three steps a device performs. */
  async function ticketFor(device: Device): Promise<ReturnType<typeof requestToken>> {
    const directory = (await (await fetch(`${url}${PRIVACY_PASS_DIRECTORY_PATH}`)).json()) as PrivacyPassIssuerDirectory;
    const entry = directory['token-keys'].find((candidate) => candidate.epoch === currentEpoch())!;
    return requestToken(device, entry);
  }

  async function requestToken(device: Device, entry: PrivacyPassIssuerDirectory['token-keys'][number]) {
    const request = await createPrivacyPassTokenRequest(fromBase64Url(entry['token-key']));
    const declaration = serializeLiveness({ profile_active: true, best_provenance_tier: 'Tier1', attested_resources: 3, client: 'test', client_version: '' });
    const response = await fetch(`${url}/v1/privacy-pass/token-request`, {
      method: 'POST',
      headers: {
        'content-type': 'application/private-token-request',
        'x-lifemesh-device-key': toBase64Url(device.publicKeyBytes),
        'x-lifemesh-epoch': String(entry.epoch),
        'x-lifemesh-liveness': declaration,
        'x-lifemesh-device-signature': toBase64Url(signLiveness(device.seed, entry.epoch, request.requestBytes, declaration)),
      },
      body: request.requestBytes,
    });
    if (!response.ok) throw new Error(`token request failed: ${response.status}`);
    return request.finalize(new Uint8Array(await response.arrayBuffer()));
  }

  beforeAll(async () => {
    runtime = await createRuntime({ autoKyb: true, autoPublish: true, publicBaseUrl: 'http://relay.test', logger: quiet as never, now: () => clock, privacyPass: { epochSeconds: EPOCH_SECONDS, maxPerOriginPerEpoch: 1_000 } });
    store = runtime.store;
    const started = await startRelayServer(runtime, { port: 0 });
    url = started.url;
    closers.push(started.close);
  }, 60_000);

  afterAll(async () => {
    for (const close of closers.reverse()) await close();
    await runtime.close();
  });

  it('publishes a directory with a distinct key for the previous, current and next demand epoch', async () => {
    const response = await fetch(`${url}${PRIVACY_PASS_DIRECTORY_PATH}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const directory = (await response.json()) as PrivacyPassIssuerDirectory;
    const current = currentEpoch();
    expect(directory['issuer-request-uri']).toBe('http://relay.test/v1/privacy-pass/token-request');
    expect(directory['epoch-seconds']).toBe(EPOCH_SECONDS);
    expect(directory['token-keys'].map((entry) => entry.epoch).sort((a, b) => a - b)).toEqual([current - 1, current, current + 1]);
    expect(directory['token-keys'].every((entry) => entry['token-type'] === 2 && entry['not-before'] === entry.epoch * EPOCH_SECONDS)).toBe(true);
    expect(new Set(directory['token-keys'].map((entry) => entry['token-key'])).size).toBe(3);
    // Keys live in the store: a restarted issuer signs with the same keys.
    const stored = await store.privacyPass.keys();
    expect(stored.map((record) => record.epoch).sort((a, b) => a - b)).toEqual([current - 1, current, current + 1]);
    const restarted = await createRuntime({ autoKyb: true, autoPublish: true, publicBaseUrl: 'http://relay.test', logger: quiet as never, now: () => clock }, { store });
    expect((await restarted.privacyPass.directory())['token-keys']).toEqual(directory['token-keys']);
    await restarted.close();
  }, 60_000);

  it('issues a ticket that verifies under the published epoch key, and is bound to that epoch', async () => {
    const device = ed25519KeyPairFromSeed(randomBytes(32));
    const token = await ticketFor(device);
    const record = (await store.privacyPass.keys()).find((entry) => entry.epoch === currentEpoch())!;
    const issuerKey = await keyOf(record);
    expect(token.keyId).toBe(toHex(privacyPassKeyId(issuerKey.publicKeyBytes)));
    expect(await verifyPrivacyPassToken(issuerKey.publicKey, token)).toBe(true);
    const otherEpoch = (await store.privacyPass.keys()).find((entry) => entry.epoch === currentEpoch() + 1)!;
    expect(await verifyPrivacyPassToken((await keyOf(otherEpoch)).publicKey, token)).toBe(false);
  }, 60_000);

  it('issues one ticket per device per epoch, and only to a live, signed request', async () => {
    const device = ed25519KeyPairFromSeed(randomBytes(32));
    const first = await ask(device);
    expect(first.response.status).toBe(200);
    expect(first.response.headers.get('content-type')).toBe('application/private-token-response');
    expect(first.blindSignature).toHaveLength(256);

    // The same device in the same epoch is refused: one ticket is all it gets.
    const again = await ask(device);
    expect(again.response.status).toBe(429);
    expect(((await again.response.json()) as { error: { code: string } }).error.code).toBe('ticket_limit');

    // A signature that covers something else, an inactive profile, a long-gone epoch, a malformed body, a wrong media type.
    const other = ed25519KeyPairFromSeed(randomBytes(32));
    expect((await ask(other, { signature: signLiveness(randomBytes(32), currentEpoch(), new Uint8Array(259), 'x') })).response.status).toBe(401);
    expect((await ask(other, { declaration: { profile_active: false } })).response.status).toBe(403);
    expect((await ask(other, { epoch: currentEpoch() - 5, body: new Uint8Array(259) })).response.status).toBe(400);
    expect((await ask(other, { body: new Uint8Array(10) })).response.status).toBe(400);
    expect((await ask(other, { contentType: 'text/plain' })).response.status).toBe(415);
    // None of those refusals spent the device's one ticket.
    expect((await ask(other)).response.status).toBe(200);
    expect((await ask(other)).response.status).toBe(429);

    // Ten racing requests from one device: exactly one ticket.
    const racer = ed25519KeyPairFromSeed(randomBytes(32));
    const races = await Promise.all(Array.from({ length: 10 }, () => ask(racer)));
    expect(races.filter((race) => race.response.status === 200)).toHaveLength(1);
    expect(races.filter((race) => race.response.status === 429)).toHaveLength(9);
  }, 180_000);

  it('caps each network origin per epoch', async () => {
    // Its own relay with a small per-origin budget, so the other tests' traffic does not count.
    const capped = await createRuntime({ autoKyb: true, autoPublish: true, publicBaseUrl: 'http://relay.test', logger: quiet as never, now: () => clock, privacyPass: { epochSeconds: EPOCH_SECONDS, maxPerOriginPerEpoch: 3 } });
    const started = await startRelayServer(capped, { port: 0 });
    const cappedUrl = started.url;
    const epoch = currentEpoch();
    const directory = (await (await fetch(`${cappedUrl}${PRIVACY_PASS_DIRECTORY_PATH}`)).json()) as PrivacyPassIssuerDirectory;
    const entry = directory['token-keys'].find((candidate) => candidate.epoch === epoch)!;
    const issue = async (origin: string): Promise<number> => {
      const device = ed25519KeyPairFromSeed(randomBytes(32));
      const request = await createPrivacyPassTokenRequest(fromBase64Url(entry['token-key']));
      const declaration = serializeLiveness({ profile_active: true, best_provenance_tier: 'Tier3', attested_resources: 1, client: 'test', client_version: '' });
      const response = await fetch(`${cappedUrl}/v1/privacy-pass/token-request`, {
        method: 'POST',
        headers: { 'content-type': 'application/private-token-request', 'x-lifemesh-device-key': toBase64Url(device.publicKeyBytes), 'x-lifemesh-epoch': String(epoch), 'x-lifemesh-liveness': declaration, 'x-lifemesh-device-signature': toBase64Url(signLiveness(device.seed, epoch, request.requestBytes, declaration)), 'x-forwarded-for': origin },
        body: request.requestBytes,
      });
      return response.status;
    };
    const statuses: number[] = [];
    for (let index = 0; index < 5; index++) statuses.push(await issue('203.0.113.9'));
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect(await capped.store.privacyPass.countOrigin(epoch, '203.0.113.9')).toBe(3);
    // Another origin is another budget.
    expect(await issue('198.51.100.4')).toBe(200);
    expect(await capped.store.privacyPass.countOrigin(epoch, '198.51.100.4')).toBe(1);
    await started.close();
    await capped.close();
  }, 180_000);

  it('rolls to the next epoch with a new key, honouring the previous one briefly', async () => {
    const device = ed25519KeyPairFromSeed(randomBytes(32));
    expect((await ask(device)).response.status).toBe(200);
    const before = await store.privacyPass.keys();
    // Half a minute into the next epoch: inside the two-minute grace for the previous one.
    clock = new Date(clock.getTime() + EPOCH_SECONDS * 1000 + 30_000);
    // A new epoch: the same device may ask again, and the directory has rolled.
    const second = await ask(device);
    expect(second.response.status).toBe(200);
    expect((await store.privacyPass.keys()).length).toBe(before.length + 1);
    // Just across the boundary a request for the previous epoch is still honoured; later it is not.
    const previous = currentEpoch() - 1;
    expect((await ask(ed25519KeyPairFromSeed(randomBytes(32)), { epoch: previous })).response.status).toBe(200);
    clock = new Date(clock.getTime() + 5 * 60_000);
    expect((await ask(ed25519KeyPairFromSeed(randomBytes(32)), { epoch: previous })).response.status).toBe(400);
  }, 180_000);

  it('accepts the media type spelling of docs/03 §5.3 as well', async () => {
    expect((await ask(ed25519KeyPairFromSeed(randomBytes(32)), { contentType: 'application/privacypass-request' })).response.status).toBe(200);
  }, 60_000);
});

describe('the relay in front of a DAP Leader', () => {
  let runtime: RelayRuntime;
  let relay: { url: string; close: () => Promise<void> };
  let leader: Server;
  const seen: Array<{ method: string; url: string; headers: Record<string, string>; body: Buffer }> = [];
  let collection: unknown;

  /** A stand-in Leader: records what it is asked and answers like the real one's internal API. */
  const startLeader = (): Promise<string> =>
    new Promise((resolve, reject) => {
      leader = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          const body = Buffer.concat(chunks);
          const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, String(value)]));
          seen.push({ method: request.method ?? '', url: request.url ?? '', headers, body });
          response.setHeader('content-type', 'application/json');
          const authorization = headers.authorization ?? '';
          if (request.url?.endsWith('/collections/latest')) {
            response.statusCode = collection ? 200 : 404;
            response.end(JSON.stringify(collection ?? { type: 'urn:ietf:params:dap:error:batchUnknown', title: 'batchUnknown', status: 404, detail: 'no batch has been released yet' }));
          } else if (request.url === '/internal/tasks' && request.method === 'PUT') {
            response.statusCode = 201;
            response.end(body.toString('utf8'));
          } else if (request.url?.startsWith('/tasks/') && request.url.endsWith('/reports')) {
            const good = authorization === 'PrivateToken token="good"';
            response.statusCode = good ? 201 : 401;
            response.end(JSON.stringify(good ? { report_id: 'r' } : { type: 'urn:ietf:params:dap:error:unauthorized', title: 'unauthorized', status: 401, detail: 'bad ticket' }));
          } else {
            response.statusCode = 404;
            response.end('{}');
          }
        });
      });
      leader.once('error', reject);
      leader.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(leader.address() as AddressInfo).port}`));
    });

  beforeAll(async () => {
    runtime = await createRuntime({ autoKyb: true, autoPublish: true, publicBaseUrl: 'http://relay.test', logger: quiet as never, dapLeaderUrl: await startLeader(), dapAdminToken: 'leader-operator' });
    relay = await startRelayServer(runtime, { port: 0 });
  }, 60_000);

  afterAll(async () => {
    await relay?.close();
    await runtime?.close();
    await new Promise<void>((resolve) => leader?.close(() => resolve()));
  });

  it('answers 503 without a configured Leader', async () => {
    const bare = await createRuntime({ autoKyb: true, autoPublish: true, logger: quiet as never });
    const app = buildApp(bare);
    const response = await app.request('/v1/dap/tasks/abc/reports', { method: 'PUT', headers: { 'content-type': 'application/dap-report', authorization: 'PrivateToken token="x"' }, body: new Uint8Array([1, 2, 3]) });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('dap_unavailable');
    await bare.close();
  });

  it('proxies the DAP upload to the Leader with the ticket and the body intact', async () => {
    const body = Buffer.from(randomBytes(64));
    const taskId = '3XTBHxTtUAtI516GeXZsVIKjBPYVNIYmF94vEBb4jcY';
    const upload = (authorization: string) => fetch(`${relay.url}/v1/dap/tasks/${taskId}/reports`, { method: 'PUT', headers: { 'content-type': 'application/dap-report', authorization }, body });
    expect((await upload('PrivateToken token="good"')).status).toBe(201);
    const bad = await upload('PrivateToken token="spent"');
    expect(bad.status).toBe(401);
    expect(((await bad.json()) as { type: string }).type).toBe('urn:ietf:params:dap:error:unauthorized');
    const uploads = seen.filter((entry) => entry.url === `/tasks/${taskId}/reports`);
    expect(uploads.map((entry) => entry.headers.authorization)).toEqual(['PrivateToken token="good"', 'PrivateToken token="spent"']);
    expect(uploads[0]!.body.equals(body)).toBe(true);
    expect(uploads[0]!.headers['content-type']).toBe('application/dap-report');
  });

  it('registers a published demand as a counting task and serves the released estimate', async () => {
    const app = buildApp(runtime);
    const org = await makeOrg();
    await registerOrg(app, org);
    const manifest = demand(org);
    const published = (await (await portal(app, org, 'POST', '/v1/portal/demands', envelopeOf(org, manifest))).json()) as { status: string; demand_id: string };
    expect(published.status).toBe('published');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const registration = seen.find((entry) => entry.url === '/internal/tasks');
    expect(registration).toBeDefined();
    expect(JSON.parse(registration!.body.toString('utf8'))).toMatchObject({ task_id: manifest.crypto.dap_task_id, demand_id: published.demand_id, org_id: org.did });
    expect(registration!.headers.authorization).toBe('Bearer leader-operator');

    // Before any batch is released the route has no estimate; afterwards it returns the Leader's.
    const before = await portal(app, org, 'GET', `/v1/portal/demands/${published.demand_id}/feasibility`);
    expect(before.status).toBe(200);
    expect(((await before.json()) as { estimate: unknown }).estimate).toBeNull();

    collection = {
      taskId: manifest.crypto.dap_task_id,
      batchTime: Math.floor(Date.now() / 1000 / EPOCH_SECONDS) * EPOCH_SECONDS,
      collected_at: '2026-12-20T04:15:30.000Z',
      release: { noisyCounts: [1, 46, 1, 1, 1, 66], mechanism: 'opendp-discrete-laplace', scale: 2, sigma: 2.83, epsilonSpent: 0.5 },
      estimate: { demand_id: manifest.crypto.dap_task_id, batch_completed_at: '2026-12-20T04:15:00.000Z', privacy_guarantee: { protocol: 'IETF-DAP-Prio3+OpenDP', epsilon: 0.5, k_threshold: 20 }, estimated_cohort: { status: 'below_k_threshold', display: '< 20 (受 k-匿名隐私保护)' } },
    };
    const after = await portal(app, org, 'GET', `/v1/portal/demands/${published.demand_id}/feasibility`);
    const served = (await after.json()) as { demand_id: string; estimate: { demand_id: string; privacy_guarantee: { protocol: string } }; stored_at: string };
    expect(served.demand_id).toBe(published.demand_id);
    expect(served.estimate.demand_id).toBe(published.demand_id);
    expect(served.estimate.privacy_guarantee.protocol).toBe('IETF-DAP-Prio3+OpenDP');
    expect(served.stored_at).toBe('2026-12-20T04:15:30.000Z');
    const latestCall = seen.find((entry) => entry.url === `/internal/tasks/${manifest.crypto.dap_task_id}/collections/latest`);
    expect(latestCall?.headers.authorization).toBe('Bearer leader-operator');
  }, 60_000);
});
