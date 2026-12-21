import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs, type JsonRouteRequest } from '@lifemesh/dsh-health-core/host';
import { createImmunization } from '@lifemesh/dsh-health-core/util';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { buildUiRoutes } from '../../dsh-health-ui/src/facade.ts';
import { IngestService } from './service.ts';
import { SmartOnFhirClient, type SmartProvider } from './smart-on-fhir.ts';

// The provider is an in-memory transport. Only the disposable callback
// listener receives actual HTTP traffic.
const origin = 'http://127.0.0.1:45991';
const provider = {
  issuer: origin + '/fhir', patientId: 'source-patient', authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
};
const token = { token_type: 'Bearer', patient: provider.patientId, access_token: 'synthetic-token', scope: 'patient/Observation.read', expires_in: 60 };
const subject = { reference: 'Patient/' + provider.patientId };
const observation = { resourceType: 'Observation', id: 'test-id', status: 'final', code: { text: 'test' }, subject, valueInteger: 1 };
const vaccine = createImmunization({ id: 'same-id', status: 'completed', vaccineCode: { text: 'synthetic' }, patient: subject,
  occurrenceDateTime: '2026-01-02', recorded: '2026-01-03' });
const bundle = (resources: unknown[], next?: string) => Response.json({
  resourceType: 'Bundle', type: 'searchset', entry: resources.map(resource => ({ resource })),
  ...(next ? { link: [{ relation: 'next', url: next }] } : {}),
});
const transport = (search: (url: URL) => Response | Promise<Response>, grant: unknown = token, config: SmartProvider = provider) =>
  vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/.well-known/smart-configuration')) return Response.json(config);
    if (url.pathname === '/token') return grant instanceof Response ? grant : Response.json(grant);
    return search(url);
  });

function callback(authorizationUrl: string, state?: string) {
  const authorization = new URL(authorizationUrl);
  const url = new URL(authorization.searchParams.get('redirect_uri')!);
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/callback' || !url.port) throw new Error('expected a loopback callback');
  url.search = new URLSearchParams({ code: 'synthetic-code', state: state ?? authorization.searchParams.get('state')! }).toString();
  return fetch(url, { redirect: 'error' });
}

async function pull(fetchImpl: typeof fetch) {
  const client = new SmartOnFhirClient(provider.issuer, { provider, fetchImpl });
  try {
    const session = await client.beginAuthorization();
    expect((await callback(session.authorizationUrl)).status).toBe(200);
    const code = await client.waitForCallback(session);
    await client.exchangeCode(code, session);
    return await client.importPatient();
  } finally {
    client.close();
  }
}

describe('SMART transport and patient scope', () => {
  it('requires a separately approved loopback service and verifies both discovery endpoints', async () => {
    const fetchImpl = transport(() => bundle([]));
    expect(() => new SmartOnFhirClient(provider.issuer, { fetchImpl })).toThrow(/approved/);
    for (const issuer of ['https://outside.invalid/fhir', 'http://localhost:45991/fhir', origin + '/fhir?x=1', 'http://name@127.0.0.1:45991/fhir']) {
      expect(() => new SmartOnFhirClient(issuer, { fetchImpl, provider: { ...provider, issuer } })).toThrow(/approved/);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    for (const change of [{ token_endpoint: origin + '/elsewhere' }, { authorization_endpoint: 'https://outside.invalid/authorize' }]) {
      const mismatch = transport(() => bundle([]), token, { ...provider, ...change });
      await expect(pull(mismatch)).rejects.toThrow(/endpoints/);
      expect(mismatch).toHaveBeenCalledTimes(1);
    }
  });

  it('binds and consumes the exact callback once, and never echoes an upstream error body', async () => {
    const fetchImpl = transport(() => bundle([]), new Response('private-error-payload', { status: 400 }));
    const client = new SmartOnFhirClient(provider.issuer, { provider, fetchImpl });
    try {
      const session = await client.beginAuthorization();
      expect((await callback(session.authorizationUrl, 'unrelated')).status).toBe(400);
      expect((await callback(session.authorizationUrl)).status).toBe(200);
      const code = await client.waitForCallback(session);
      await expect(client.exchangeCode(code, session)).rejects.toThrow(/^SMART request returned 400$/);
      await expect(client.exchangeCode(code, session)).rejects.toThrow(/session/);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      client.close();
    }
  });

  it('never guesses a patient from a JWT, first Patient, or unrelated scope', async () => {
    const id_token = 'synthetic.' + Buffer.from(JSON.stringify({ patient: provider.patientId })).toString('base64url') + '.synthetic';
    for (const fields of [{ patient: undefined, id_token }, { patient: 'not-approved' }, { expires_in: 0 },
      { token_type: 'other' }, { scope: 'system/*.read' }, { access_token: '' }]) {
      const fetchImpl = transport(() => bundle([]), { ...token, ...fields });
      await expect(pull(fetchImpl)).rejects.toThrow();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    }
  });

  it('follows relative pages within the same patient search, with only the approved read scope', async () => {
    const fetchImpl = transport(url => url.searchParams.has('page') ? bundle([{ ...observation, id: 'next' }]) :
      bundle([observation], '?patient=source-patient&page=2'));
    const result = await pull(fetchImpl);
    expect(result.resources.map(r => r.id)).toEqual(['test-id', 'next']);
    expect(result.provenance.scopes).toEqual(['patient/Observation.read']);
    expect(JSON.stringify(result.provenance)).not.toContain(token.access_token);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' });
      const auth = new Headers(init?.headers).get('authorization');
      expect(auth).toBe(String(url).startsWith(provider.issuer + '/Observation?') ? 'Bearer ' + token.access_token : null);
    }
  });

  it('distinguishes an empty search from denied types and a failed continuation', async () => {
    expect(await pull(transport(() => bundle([])))).toMatchObject({ importedCount: 0, unavailable: [] });
    await expect(pull(transport(() => new Response(null, { status: 403 })))).rejects.toThrow(/no authorised/);
    const partial = transport(url => url.pathname.endsWith('/Condition') ? new Response(null, { status: 404 }) : bundle([observation]),
      { ...token, scope: 'patient/Observation.read patient/Condition.read' });
    expect(await pull(partial)).toMatchObject({ importedCount: 1, unavailable: ['Condition'] });
    const interrupted = transport(url => url.searchParams.has('page') ? new Response(null, { status: 403 }) :
      bundle([observation], '?patient=source-patient&page=2'));
    await expect(pull(interrupted)).rejects.toThrow(/403/);
  });

  it('does not issue a second bearer request on foreign, cross-patient, ambiguous or cyclic pages', async () => {
    for (const link of [
      'http://127.0.0.1:45992/fhir/Observation?patient=source-patient',
      '/other/Observation?patient=source-patient', '/fhir/Condition?patient=source-patient',
      '?patient=another', '?patient=source-patient&patient=another', '?patient=source-patient&_count=500',
      '?patient=source-patient&_include=*', '?patient=source-patient&subject=another',
    ]) {
      const fetchImpl = transport(() => bundle([observation], link));
      await expect(pull(fetchImpl)).rejects.toThrow();
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    }
    const redirect = transport(() => Response.redirect(origin + '/other', 307));
    await expect(pull(redirect)).rejects.toThrow();
    expect(redirect).toHaveBeenCalledTimes(3);
  });
});

const passphrase = 'disposable-synthetic-vault';
const profile = { displayName: 'Test', relationship: 'self', biologicalSex: 'unknown',
  defaultReferenceGenome: 'GRCh38', allowDemandMatching: false, allowAnonymousCount: false } as const;

describe('SMART authorisation in an encrypted local vault', () => {
  let root: string;
  let vault: VaultService;
  let profileId: string;
  let other: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'lm-smart-'));
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore() });
    const init = await vault.init(passphrase);
    await vault.confirmMnemonicChallenge(init.challengePositions.map(i => init.mnemonic24Words.split(' ')[i]!));
    profileId = (await vault.createProfile(profile)).profileId;
    other = (await vault.createProfile({ ...profile, relationship: 'spouse' })).profileId;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    try { await vault?.lock(); }
    finally { if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  const service = (fetchImpl: typeof fetch, config = provider) => new IngestService(vault, {} as never, {} as never, {
    fetchImpl, smartGrant: { ...config, profileId, session: vault.localSession },
  });
  const run = async (fetchImpl: typeof fetch, config = provider) => {
    const session = await service(fetchImpl, config).beginSmartOnFhir(profileId, config.issuer);
    await callback(session.authorizationUrl);
    return session.waitForCompletion;
  };

  it('does not discover on a missing or mismatched grant, inactive profile or background sync', async () => {
    const fetchImpl = transport(() => bundle([]));
    const untrusted = new IngestService(vault, {} as never, {} as never, { fetchImpl });
    await expect(untrusted.beginSmartOnFhir(profileId, provider.issuer)).rejects.toThrow();
    const ingest = service(fetchImpl);
    await expect(ingest.beginSmartOnFhir(other, provider.issuer)).rejects.toThrow();
    await expect(ingest.beginSmartOnFhir(profileId, provider.issuer + '-different')).rejects.toThrow();
    await expect(ingest.syncSmartOnFhirProvider(profileId, provider.issuer)).rejects.toThrow();
    vault.setActiveProfileId(other);
    await expect(ingest.beginSmartOnFhir(profileId, provider.issuer)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects ambiguous resources before saving any part of an otherwise valid batch', async () => {
    for (const fields of [{ code: undefined }, { subject: undefined }, { subject: { reference: 'Patient/other' } },
      { patient: { reference: 'Patient/other' } }, { performer: [{ reference: 'Patient/other' }] },
      { contained: [{ resourceType: 'Patient', id: 'other' }] }, { id: 'test-id', valueInteger: 2 }]) {
      await expect(run(transport(() => bundle([observation, { ...observation, id: 'second', ...fields }])))).rejects.toThrow();
    }
    expect(await vault.countFhirResources(profileId, ['Observation'])).toBe(0);
    expect(await vault.listIngestionJobs(profileId)).toHaveLength(0);
  });

  it('invalidates pending callbacks on lock, and switching away and back during paging stops the next send', async () => {
    const idle = transport(() => bundle([]));
    const ingest = service(idle);
    const begun = await ingest.beginSmartOnFhir(profileId, provider.issuer);
    await vault.lock();
    await vault.unlock(passphrase);
    await expect(begun.waitForCompletion).rejects.toThrow();
    await expect(ingest.beginSmartOnFhir(profileId, provider.issuer)).rejects.toThrow();
    expect(idle).toHaveBeenCalledTimes(1);
    const switched = transport(() => {
      vault.setActiveProfileId(other);
      vault.setActiveProfileId(profileId);
      return bundle([observation], '?patient=source-patient&page=2');
    });
    await expect(run(switched)).rejects.toThrow();
    expect(switched).toHaveBeenCalledTimes(3);
    expect(await vault.countFhirResources(profileId, ['Observation'])).toBe(0);
    expect(await vault.countFhirResources(other, ['Observation'])).toBe(0);
  });

  it('rechecks after progress callbacks, before the first attestation or write', async () => {
    const ingest = service(transport(() => bundle([observation])));
    const sign = vi.spyOn(vault, 'createAttestation');
    ingest.onProgress(() => vault.setActiveProfileId(other));
    const begun = await ingest.beginSmartOnFhir(profileId, provider.issuer);
    await callback(begun.authorizationUrl);
    await expect(begun.waitForCompletion).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
    expect(await vault.countFhirResources(profileId, ['Observation'])).toBe(0);
    expect(await vault.countFhirResources(other, ['Observation'])).toBe(0);
  });

  it('stops between writes, leaving an incomplete checkpoint without claiming a rollback', async () => {
    const write = vault.upsertFhirResource.bind(vault);
    let count = 0;
    vi.spyOn(vault, 'upsertFhirResource').mockImplementation(async (...args) => {
      const uid = await write(...args);
      if (++count === 101) vault.setActiveProfileId(other);
      return uid;
    });
    const items = Array.from({ length: 102 }, (_, i) => ({ ...observation, id: 'item-' + i }));
    await expect(run(transport(() => bundle(items)))).rejects.toMatchObject({ code: 'smart_session_expired' });
    expect(await vault.countFhirResources(other, ['Observation'])).toBe(0);
    vault.setActiveProfileId(profileId);
    expect(await vault.countFhirResources(profileId, ['Observation'])).toBe(101);
    expect(await vault.listIngestionJobs(profileId)).toMatchObject([{
      status: 'parsing', pendingReview: { complete: false, confirmedAtLeast: 100, resources_fetched: 102 },
    }]);
    expect(await vault.listIngestionJobs(profileId, 'committed')).toHaveLength(0);
  });

  it('separates institutions, deduplicates replays and persists Immunization.patient across lock and reopen', async () => {
    const patient = { reference: 'Patient/' + vault.patientResource(profileId)!.id };
    const foreign = { reference: 'Patient/' + vault.patientResource(other)!.id };
    const att = await vault.createAttestation(profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual' });
    for (const record of [
      { resourceType: 'FamilyMemberHistory', id: 'family', status: 'completed', relationship: { text: 'parent' } },
      { resourceType: 'Encounter', id: 'visit', status: 'finished', class: { code: 'AMB' } },
      { resourceType: 'MolecularSequence', id: 'sequence', coordinateSystem: '0' },
    ]) {
      await expect(vault.upsertFhirResource(profileId, record, att.attestationId, 'Tier3')).rejects.toMatchObject({ code: 'invalid_fhir' });
    }
    for (const fields of [{ patient: foreign }, { patient, subject: foreign }, { patient: foreign, subject: patient },
      { patient: undefined, subject: patient }, { patient: { reference: patient.reference + '/suffix' } }]) {
      await expect(vault.upsertFhirResource(profileId, { ...vaccine, ...fields }, att.attestationId, 'Tier3')).rejects.toThrow();
    }
    const sign = vi.spyOn(vault, 'createAttestation');
    const second = { ...provider, issuer: origin + '/other-fhir' };
    for (const [config, importedCount] of [[provider, 1], [provider, 0], [second, 1]] as const) {
      const input = { ...vaccine, patient: { reference: config.issuer + '/' + subject.reference } };
      const fetchImpl = transport(() => bundle([input, input]), { ...token, scope: 'patient/Immunization.read' }, config);
      expect(await run(fetchImpl, config)).toEqual({ importedCount });
      const proof = sign.mock.calls.at(-1)![1].rawProof;
      expect(proof?.references).toContainEqual([input.patient.reference, patient.reference]);
      expect(JSON.stringify(proof)).not.toContain(token.access_token);
    }
    const receipts = (await vault.listIngestionJobs(profileId, 'committed')).map(j => j.pendingReview);
    expect(receipts).toContainEqual(expect.objectContaining({ complete: true, existingAtStart: 1, duplicates: 1, resources_fetched: 2 }));
    await vault.lock();
    await vault.unlock(passphrase);
    const rows = await vault.queryFhirResources({ profileId, resourceTypes: ['Immunization'] });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(r => r.fhirJson.id))).toHaveLength(2);
    for (const row of rows) {
      expect(row.fhirJson.patient).toEqual(patient);
      expect(row.fhirJson.subject).toBeUndefined();
      expect(row.provenanceTier).toBe('Tier1');
    }
    expect(await vault.countFhirResources(other, ['Immunization'])).toBe(0);
  });

  it('requires a local fresh confirmation and binds UI polling to the initiating instance and unlock session', async () => {
    const fetchImpl = transport(() => bundle([observation]));
    const ingest = service(fetchImpl);
    const route = () => buildUiRoutes({ vault, ingest, dataDir: root, appVersion: 'test' })
      .find(r => r.path.endsWith('/ingest/smart-on-fhir'))!.handler;
    const handler = route();
    const req = (state = '', local = true): JsonRouteRequest => ({
      request: { socket: { remoteAddress: '127.0.0.1' } } as JsonRouteRequest['request'],
      headers: new Headers({ host: 'localhost', origin: 'http://localhost', 'sec-fetch-site': 'same-origin',
        ...(!local ? { forwarded: 'for=another' } : {}) }),
      url: new URL('http://localhost/'), method: state ? 'GET' : 'POST',
      query: new URLSearchParams({ state }), body: state ? undefined : { issuer: provider.issuer, passphrase },
    });
    await expect(handler(req('', false))).rejects.toMatchObject({ status: 403 });
    await expect(handler({ ...req(), body: { issuer: provider.issuer } })).rejects.toMatchObject({ code: 'passphrase_required' });
    expect(fetchImpl).not.toHaveBeenCalled();
    const begun = await handler(req()) as { authorizationUrl: string; state: string };
    await expect(route()(req(begun.state))).rejects.toMatchObject({ status: 404 });
    // A forwarded request is now rejected by the common connection fence, before state lookup.
    await expect(handler(req(begun.state, false))).rejects.toMatchObject({ status: 403, code:'local_request_required' });
    await callback(begun.authorizationUrl);
    await expect.poll(() => handler(req(begun.state))).toMatchObject({ done: true, importedCount: 1 });
    const abandoned = await handler(req()) as { state: string };
    await vault.lock();
    await vault.unlock(passphrase);
    await expect(handler(req(abandoned.state))).rejects.toMatchObject({ status: 404 });
  });
});
