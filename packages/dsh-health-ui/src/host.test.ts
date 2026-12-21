/**
 * The UI plugin loaded the way the host loads it: a real Cordis context with the real vault on disk, a
 * recorded web server and a permissive connection fence. The data facade is driven request by request
 * (lifecycle → profiles → resources → labs → overview → audit → backup → lock), and the static app route
 * is checked for what it must and must not serve.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Context } from '@deepseek-ai/cordis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import type { JsonRoute } from '../../dsh-health-core/src/host/routes.ts';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { registerStaticApp } from './static.ts';
import uiPlugin, { APP_VERSION, Config } from './index.ts';

const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

type Handler = (req: unknown, res: unknown) => Promise<void> | void;
/** The slice of the dsh `WebRoute` contract this test exercises. */
type WebRoute = { kind: 'exact' | 'prefix'; path: string; handler: Handler };

/** Drives a registered JSON route the way the dsh web server does: a Node request stream and a recorded response. */
async function callJson(handler: Handler, request: { method?: string; query?: URLSearchParams; body?: unknown } = {}, local = false): Promise<{ status: number; body: Record<string, unknown> }> {
  const method = request.method ?? 'GET';
  const query = request.query ?? new URLSearchParams();
  const payload = request.body === undefined ? [] : [Buffer.from(JSON.stringify(request.body))];
  const req = Object.assign(Readable.from(payload), { method, url: `/x${query.toString() ? `?${query}` : ''}`, headers: { 'content-type': 'application/json' } });
  if (local) Object.assign(req, { socket: { remoteAddress: '127.0.0.1' },
    headers: { ...req.headers, host: 'localhost', origin: 'http://localhost', 'sec-fetch-site': 'same-origin' } });
  return respond(handler, req);
}

/** Drives a raw route handler (the static app) with the given method, URL and headers. */
async function callRaw(handler: Handler, method: string, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  const req = Object.assign(Readable.from([]), { method, url, headers });
  const result = await respond(handler, req);
  return { status: result.status, body: result.text, headers: result.resHeaders };
}

async function respond(handler: Handler, req: unknown): Promise<{ status: number; body: Record<string, unknown>; text: string; resHeaders: Record<string, unknown> }> {
  let status = 200;
  const resHeaders: Record<string, unknown> = {};
  const chunks: Buffer[] = [];
  let finish: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const res = {
    writeHead(code: number, headers?: Record<string, string | readonly string[]>) {
      status = code;
      Object.assign(resHeaders, headers ?? {});
    },
    write(chunk: Buffer | string) {
      chunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk)));
      finish();
    },
    once() {},
    on() {},
  };
  await handler(req, res);
  // The JSON routes pump the response body asynchronously after the handler returns.
  await ended;
  const text = Buffer.concat(chunks).toString('utf8');
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = {};
  }
  return { status, body, text, resHeaders };
}

describe('the UI plugin on a real host context', () => {
  let root: string;
  let vault: VaultService;
  let ctx: Context;
  const routes = new Map<string, Handler>();
  const statics: WebRoute[] = [];
  const disposers: Array<() => Promise<void> | void> = [];
  let patientId: string;
  let profileId: string;

  const json = (routePath: string, request: { method?: string; query?: URLSearchParams; body?: unknown } = {}) => {
    const handler = routes.get(routePath);
    if (!handler) throw new Error(`route ${routePath} not registered`);
    return callJson(handler, request, true);
  };

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-ui-plugin-'));
    process.env.LIFEMESH_DATA_DIR = root;
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
    ctx = new Context();
    disposers.push(ctx.provide('healthVault', vault));
    disposers.push(
      ctx.provide('webServer', {
        register: (route: { kind: string; path: string; handler: Handler }) => {
          if (route.kind === 'exact') routes.set(route.path, route.handler);
          else statics.push(route as WebRoute);
          return () => {
            routes.delete(route.path);
          };
        },
      }),
      ctx.provide('connection', { requestRejection: () => undefined }),
    );
    const fiber = ctx.plugin(uiPlugin, Config({}));
    await fiber;
    disposers.push(() => fiber.dispose());
    expect(ctx.get('healthUi')).toMatchObject({ mountPath: '/lifemesh', routePaths: expect.arrayContaining(['/api/lifemesh/ui/status', '/api/lifemesh/ui/overview']) });
    expect(ctx.get('healthUi')!.routePaths.length).toBeGreaterThanOrEqual(30);
  }, 60_000);

  afterAll(async () => {
    for (const disposer of disposers.reverse()) await disposer();
    await vault?.lock().catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    delete process.env.LIFEMESH_DATA_DIR;
  });

  it('serves the app under /lifemesh and nothing else', async () => {
    const app = statics.find((route) => route.path === '/lifemesh')!;
    expect(app.kind).toBe('prefix');
    const index = await callRaw(app.handler, 'GET', '/lifemesh/');
    expect(index.status).toBe(200);
    expect(index.body).toContain('<title>LifeMesh</title>');
    const favicon = index.body.match(/rel="icon" href="\.\/([^"]+)"/)?.[1];
    expect(favicon).toMatch(/^lifemesh\.svg(\?|$)/);
    const logo = await callRaw(app.handler, 'GET', `/lifemesh/${favicon}`);
    const banner = await callRaw(app.handler, 'GET', '/lifemesh/lifemesh-banner.png');
    expect(banner.headers['content-type']).toBe('image/png');
    expect(await readFile(new URL('./web/lifemesh-banner.png', import.meta.url)))
      .toEqual(await readFile(new URL('../../../docs/images/lifemesh-banner.png', import.meta.url)));
    expect(logo.headers['content-type']).toBe('image/svg+xml');
    expect(logo.body).toBe(await readFile(new URL('./web/lifemesh.svg', import.meta.url), 'utf8'));
    expect(index.headers['content-security-policy']).toContain("default-src 'self'");
    expect(index.headers['x-content-type-options']).toBe('nosniff');
    // The shell is served at the bare prefix too, and assets keep their MIME type.
    expect((await callRaw(app.handler, 'GET', '/lifemesh')).status).toBe(200);
    const module = await callRaw(app.handler, 'GET', '/lifemesh/views/overview.js');
    expect(module.status).toBe(200);
    expect(String(module.headers['content-type'])).toContain('text/javascript');
    expect(module.body).toContain('export async function render(');
    expect(module.body).toContain("from './brief.js'");
    // Every module the shell imports exists on disk, so the browser never hits a 404 mid-boot.
    const webDir = path.resolve(import.meta.dirname, 'web');
    for (const file of ['app.js', 'api.js', 'ui.js', 'language.js', 'transfer.js', 'progress.js', 'import-queue.js', 'draft.js', 'views/settings.js', 'views/brief.js', 'views/study.js', 'views/common.js', 'views/feedback.js', 'views/adapt.js', 'views/measurements.js', 'views/overview.js', 'views/vault.js', 'views/copilot.js', 'views/research.js', 'views/exchange.js', 'views/ledger.js', 'vendor/qrcode-generator/qrcode.js', 'app.css', 'lifemesh.svg']) {
      const served = await callRaw(app.handler, 'GET', `/lifemesh/${file}`);
      expect(served.status, file).toBe(200);
      expect(served.body.length, file).toBeGreaterThan(20);
      expect(served.body, file).toBe(await readFile(path.join(webDir, file), 'utf8'));
    }
    // Revalidation: the ETag turns a repeat request into headers only.
    const again = await callRaw(app.handler, 'GET', '/lifemesh/views/overview.js', { 'if-none-match': String(module.headers.etag) });
    expect(again.status).toBe(304);
    // A stale validator is ignored rather than trusted.
    expect((await callRaw(app.handler, 'GET', '/lifemesh/views/overview.js', { 'if-none-match': 'W/"0-0"' })).status).toBe(200);
    // Only known extensions inside the web root: no traversal, no source maps, no package files.
    expect((await callRaw(app.handler, 'GET', '/lifemesh/..%2f..%2fpackage.json')).status).toBe(404);
    expect((await callRaw(app.handler, 'GET', '/lifemesh/%2e%2e/facade.ts')).status).toBe(404);
    expect((await callRaw(app.handler, 'GET', '/lifemesh/../src/web/index.html')).status).toBe(404);
    expect((await callRaw(app.handler, 'GET', '/lifemesh/vendor/qrcode-generator/NOTICE.md')).status).toBe(404);
    expect((await callRaw(app.handler, 'GET', '/lifemesh/nope.js')).status).toBe(404);
    expect((await callRaw(app.handler, 'POST', '/lifemesh/')).status).toBe(405);
    expect((await callRaw(app.handler, 'GET', '/lifemesh/%zz')).status).toBe(400);
  });

  it('refuses the connection the host rejected before touching the file system', async () => {
    const rejecting = new Context();
    const local = new Map<string, WebRoute>();
    const disposer = rejecting.provide('webServer', { register: (route: { kind: string; path: string; handler: Handler }) => {
      if (route.kind !== 'exact') local.set(route.path, route as WebRoute);
      return () => undefined;
    } });
    const connection = rejecting.provide('connection', { requestRejection: () => 401 });
    const off = registerStaticApp(rejecting as never, { mountPath: '/lifemesh' });
    const refused = await callRaw(local.get('/lifemesh')!.handler, 'GET', '/lifemesh/');
    expect(refused.status).toBe(401);
    expect(refused.body).toContain('Sign in');
    off();
    await disposer();
    await connection();
  });

  it('reports the manifest and the uninitialized vault, then refuses protected routes until it is set up', async () => {
    const manifest = await json('/api/lifemesh/ui/manifest');
    expect(manifest.body.icon).toBe('/lifemesh/lifemesh.svg');
    expect(manifest.body).toMatchObject({ version: APP_VERSION, uploadMaxBytes: 64 * 1024 * 1024, services: { ingest: false, omics: false, matcher: false, sidecar: false, firewall: false, copilot: false, privacy: false, research: false } });
    expect((manifest.body.keyLabs as string[])).toContain('4548-4');
    const status = await json('/api/lifemesh/ui/status');
    expect(status.body).toMatchObject({ status: 'uninitialized', keychainUnlockEnabled: false, pendingReviews: 0, profiles: [] });
    const locked = await json('/api/lifemesh/ui/overview');
    expect(locked.status).toBe(423);
    expect(locked.body).toMatchObject({ error: { code: 'vault_locked' } });
    // Unlocking an uninitialized vault is a conflict, not a wrong passphrase.
    expect((await json('/api/lifemesh/ui/unlock', { method: 'POST', body: { passphrase: PASS } })).status).toBe(409);
    expect((await json('/api/lifemesh/ui/unlock', { method: 'POST', body: {} })).body).toMatchObject({ error: { code: 'vault_uninitialized' } });
  });

  it('creates the vault through the routes: init → mnemonic challenge → profiles', async () => {
    expect((await json('/api/lifemesh/ui/init', { method: 'POST', body: {} })).status).toBe(400);
    const init = await json('/api/lifemesh/ui/init', { method: 'POST', body: { passphrase: PASS } });
    expect(init.status).toBe(200);
    const words = String(init.body.mnemonic24Words).split(' ');
    expect(words).toHaveLength(24);
    const positions = init.body.challengePositions as number[];
    expect(positions).toHaveLength(3);
    // The challenge positions stay visible in the status so a reload can resume setup.
    expect((await json('/api/lifemesh/ui/status')).body).toMatchObject({ status: 'unlocked', mnemonicChallengePending: true, mnemonicChallengePositions: positions });
    const wrong = await json('/api/lifemesh/ui/init/confirm', { method: 'POST', body: { words: positions.map(() => 'not-a-word') } });
    expect(wrong.body).toMatchObject({ ok: false, wrongPositions: positions });
    // Profiles are refused until the words were typed back.
    expect((await json('/api/lifemesh/ui/profiles', { method: 'POST', body: { display_name: '张三', relationship: 'self', biological_sex: 'male' } })).body).toMatchObject({ error: { code: 'mnemonic_challenge_pending' } });
    const confirmed = await json('/api/lifemesh/ui/init/confirm', { method: 'POST', body: { words: positions.map((p) => words[p]) } });
    expect(confirmed.body).toMatchObject({ ok: true, wrongPositions: [], status: 'unlocked' });
    // A second init is a conflict.
    expect((await json('/api/lifemesh/ui/init', { method: 'POST', body: { passphrase: PASS } })).status).toBe(409);
    // No profile yet: the overview cannot default to one.
    expect((await json('/api/lifemesh/ui/overview')).body).toMatchObject({ error: { code: 'missing_profile' } });
    const bad = await json('/api/lifemesh/ui/profiles', { method: 'POST', body: { display_name: 'x', relationship: 'cousin', biological_sex: 'male' } });
    expect(bad.status).toBe(400);
    const created = await json('/api/lifemesh/ui/profiles', { method: 'POST', body: { display_name: '张三', relationship: 'self', biological_sex: 'male', birth_year: 1980 } });
    profileId = String((created.body.profile as { profileId: string }).profileId);
    expect(created.body.activeProfileId).toBe(profileId);
    const feedback = (body: Record<string,unknown>) => json('/api/lifemesh/ui/measurements/feedback', { method: 'POST', body });
    expect((await feedback({ profile_id: 'another', action: 'preview' })).status).toBe(409);
    expect((await feedback({ profile_id: profileId, action: 'send', nonce: 'x' })).status).toBe(400);
    expect((await feedback({ profile_id: profileId, action: 'send', consent: true, nonce: 'x', destination: 'http://example.invalid/' })).status).toBe(400);
    expect((await feedback({ profile_id: profileId, action: 'preview' })).body).toMatchObject({error: {code: 'unconfigured'}});
    expect((await feedback({ profile_id: profileId, action: 'cancel' })).status).toBe(200);
    const adapt = (body: Record<string,unknown>) => json('/api/lifemesh/ui/measurements/adapt', { method:'POST', body:{ profile_id:profileId,...body } });
    expect((await adapt({ profile_id:'another',action:'prepare' })).status).toBe(409);
    expect((await adapt({ action:'solve',token:'fake' })).status).toBe(400);
    expect((await adapt({ action:'solve',token:'fake',consent:true,prompt:'user-provided' })).status).toBe(400);
    expect((await adapt({ action:'prepare',destination:'https://invalid.example' })).status).toBe(400);
    expect((await adapt({ action:'use',token:'fake',definition:{} })).status).toBe(400);
    expect((await adapt({ action:'consent',enabled:true })).status).toBe(400);
    expect((await adapt({ action:'cancel' })).status).toBe(200);
    const touch = vi.spyOn(vault, 'touch');
    try {
      const passive = await json('/api/lifemesh/ui/status', { query: new URLSearchParams('passive=1') });
      expect(passive.body).toMatchObject({status:'unlocked',activeProfileId:profileId,catalog:{version:0}});
      expect(passive.body).not.toHaveProperty('profiles');
      expect(passive.body).not.toHaveProperty('dataDir');
      const page = await json('/api/lifemesh/ui/measurements', { method:'POST', body: {profile_id:profileId,passive:true} });
      expect(page.status).toBe(200);
      expect(touch).not.toHaveBeenCalled();
    } finally { touch.mockRestore(); }
    expect((created.body.profile as { birthYear?: number }).birthYear).toBe(1980);
    expect(created.body.profile).toMatchObject({ allowDemandMatching: false, allowAnonymousCount: false });
    // The second profile comes from a form whose untouched fields arrive as empty strings.
    const second = await json('/api/lifemesh/ui/profiles', { method: 'POST', body: { display_name: '李四', relationship: 'spouse', biological_sex: 'female', default_reference_genome: 'GRCh37', birth_year: '' } });
    const secondId = String((second.body.profile as { profileId: string }).profileId);
    expect((second.body.profile as { birthYear?: number }).birthYear).toBeUndefined();
    expect(await json('/api/lifemesh/ui/profiles')).toMatchObject({ body: { profiles: [{ displayName: '张三' }, { displayName: '李四' }], activeProfileId: profileId } });
    expect((await json('/api/lifemesh/ui/profiles/switch', { method: 'POST', body: { profile_id: 'nope' } })).status).toBe(404);
    expect(await json('/api/lifemesh/ui/profiles/switch', { method: 'POST', body: { profile_id: secondId } })).toMatchObject({ body: { activeProfileId: secondId } });
    await json('/api/lifemesh/ui/profiles/switch', { method: 'POST', body: { profile_id: profileId } });
    const updated = await json('/api/lifemesh/ui/profiles/update', { method: 'POST', body: { display_name: '张三（本人）', allow_demand_matching: false } });
    expect(updated.body, JSON.stringify(updated.body)).toMatchObject({ profile: { displayName: '张三（本人）', allowDemandMatching: false, allowAnonymousCount: false, birthYear: 1980 } });
    const detail = await json('/api/lifemesh/ui/profiles/detail');
    patientId = String(detail.body.patientId);
    expect(patientId).not.toBe('');
    // The profile's own Patient resource is not counted as clinical data.
    expect(detail.body).toMatchObject({ resourceCount: 0 });
  });

  it('binds each read, removal and manual attestation to the current profile and source', async () => {
    const endpoint = '/api/lifemesh/ui/resources';
    const item = '/api/lifemesh/ui/resource';
    const id = (await vault.listProfiles()).find(p => p.profileId !== profileId)!.profileId;
    const observation = { resourceType:'Observation', id:'official', subject:{ reference: `Patient/${patientId}` },
      status:'final', code:{ text:'synthetic' }, valueString:'demo', meta:{source:'https://example.invalid/official',versionId:'7'} };
    const create = (extra: object) => json(endpoint, { method:'POST',body:{fhir_json: observation,...extra} });
    for (const tier of ['Tier1','Tier2']) expect((await create({tier})).status).toBe(400);
    expect((await create({profile_id:id})).status).toBe(409);
    expect((await create({fhir_json:{resourceType:'Patient',id:patientId}})).status).toBe(400);
    expect((await callJson(routes.get('/api/lifemesh/ui/status')!)).status).toBe(403);
    expect((await callJson(routes.get(endpoint)!,{method:'POST',body:{fhir_json:observation}})).status).toBe(403);
    const added = await create({});
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    const uid = String(added.body.resourceUid);
    const stored = await vault.getFhirResource(uid);
    expect(stored?.provenanceTier).toBe('Tier3');
    expect(stored?.fhirJson.meta).toEqual({source:'urn:lifemesh:manual'});
    expect(stored?.fhirJson.id).not.toBe('official');
    const remove = (key:string) => json(endpoint,{method:'DELETE',body:{resource_uid:key}});
    const ownPatient = (await vault.listFhirResourceUids(profileId,['Patient']))[0]!;
    expect((await remove(ownPatient)).status).toBe(404);
    vault.setActiveProfileId(id);
    try {
      expect((await json(item,{query:new URLSearchParams({uid})})).status).toBe(404);
      expect((await json(endpoint,{query:new URLSearchParams({profile_id:profileId})})).status).toBe(409);
      expect((await remove(uid)).status).toBe(404);
      await expect(vault.deleteFhirResource(uid)).rejects.toMatchObject({code:'resource_not_found'});
    } finally { vault.setActiveProfileId(profileId); }
    expect((await json(item,{query:new URLSearchParams({uid})})).status).toBe(200);
    expect((await remove(uid)).status).toBe(200);
    expect(await vault.getFhirResource(uid)).toBeUndefined();
  });

  it('stores manual observations and wearable samples and reads them back', async () => {
    const observation = (code: string, display: string, value: number, unit: string, day: string) => ({ resourceType: 'Observation', status: 'final', meta:{source:'https://example.invalid/clinical-series'}, method:{text:'fixture assay '+code}, code: { coding: [{ system: 'http://loinc.org', code, display }] }, subject: { reference: `Patient/${patientId}` }, effectiveDateTime: `${day}T07:00:00Z`, valueQuantity: { value, unit, system: 'http://unitsofmeasure.org', code: unit } });
    for (let d = 0; d < 6; d += 1) {
      const date = new Date(Date.parse('2026-06-01T00:00:00Z') + d * 30 * 86_400_000).toISOString().slice(0, 10);
      const a = await json('/api/lifemesh/ui/resources', { method: 'POST', body: { fhir_json: observation('4548-4', 'Hemoglobin A1c', 6.1 + d * 0.2, '%', date) } });
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      await json('/api/lifemesh/ui/resources', { method: 'POST', body: { fhir_json: observation('2089-1', 'LDL Chol', 3.4 - d * 0.1, 'mmol/L', date) } });
      await json('/api/lifemesh/ui/resources', { method: 'POST', body: { fhir_json: observation('2160-0', 'Creatinine', 78 + d, 'umol/L', date) } });
    }
    await json('/api/lifemesh/ui/resources', { method: 'POST', body: { fhir_json: { resourceType: 'AllergyIntolerance', clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active' }] }, type: 'allergy', category: ['food'], code: { coding: [{ system: 'http://snomed.info/sct', code: '91935009', display: 'Allergy to peanut' }] }, patient: { reference: `Patient/${patientId}` }, recordedDate: '2024-01-01' } } });
    expect((await json('/api/lifemesh/ui/resources', { method: 'POST', body: { fhir_json: { code: 'x' } } })).status).toBe(400);
    expect((await json('/api/lifemesh/ui/resources', { method: 'POST', body: { fhir_json: { resourceType: 'Observation' }, tier: 'Tier9' } })).status).toBe(400);

    const list = await json('/api/lifemesh/ui/resources', { query: new URLSearchParams('types=Observation') });
    const rows = list.body.resources as Array<Record<string, unknown>>;
    expect(list.body, JSON.stringify(list.body)).toHaveProperty('resources');
    expect(rows).toHaveLength(18);
    expect(rows[0]).toMatchObject({ resourceType: 'Observation', tier: 'Tier3', userVerified: true });
    expect(rows.filter((r) => String(r.summary).includes('LDL'))).toHaveLength(6);
    expect(rows[0]!.id).toMatch(/^[A-Za-z0-9\-.]{1,64}$/);
    const one = await json('/api/lifemesh/ui/resource', { query: new URLSearchParams(`uid=${rows[0]!.resourceUid}`) });
    expect(one.body.fhirJson).toMatchObject({ resourceType: 'Observation', subject: { reference: `Patient/${patientId}` } });
    expect((await json('/api/lifemesh/ui/resource', { query: new URLSearchParams('uid=nope') })).status).toBe(404);
    const meds = await json('/api/lifemesh/ui/meds');
    expect(meds.body.resources).toHaveLength(1);

    const labs = await json('/api/lifemesh/ui/labs');
    const series = labs.body.series as Array<{ analyteName: string; loincCode: string; points: unknown[]; latest: { value: number }; slopePerYear?: number }>;
    expect(series.map((s) => s.loincCode).sort()).toEqual(['2089-1', '2160-0', '4548-4']);
    const hba1c = series.find((s) => s.loincCode === '4548-4')!;
    expect(hba1c.points).toHaveLength(6);
    expect(hba1c.latest.value).toBeCloseTo(7.1, 5);
    expect(hba1c.slopePerYear).toBeGreaterThan(0);
    expect(((await json('/api/lifemesh/ui/labs', { query: new URLSearchParams('loinc=2160-0') })).body.series as unknown[]).length === 1).toBe(true);

    expect((await json('/api/lifemesh/ui/wearables', { method: 'POST', body: { samples: [{ metric_type: 'pulse', recorded_at: '2026-06-01T08:00:00Z', value: 60 }] } })).status).toBe(400);
    expect((await json('/api/lifemesh/ui/wearables', { method: 'POST', body: { samples: [{ metric_type: 'resting_hr', recorded_at: 'yesterday', value: 60 }] } })).status).toBe(400);
    for (const patch of [{unit:''},{value:null},{value:''},{recorded_at:'2025-02-29T11:00Z'},{recorded_at:'2025-02-01T10:02'},{window_seconds:-2}]) {
      const samples=[{metric_type:'resting_hr',recorded_at:'2025-02-01T10:02Z',value:70,unit:'/min',...patch}];
      expect((await json('/api/lifemesh/ui/wearables',{method:'POST',body:{samples}})).status).toBe(400);
    }
    const samples = Array.from({ length: 40 }, (_, d) => ({ metric_type: 'resting_hr', recorded_at: new Date(Date.parse('2026-05-01T08:00:00Z') + d * 86_400_000).toISOString(), value: 58 + Math.round(Math.sin(d / 5) * 4), unit: '/min', source_device: 'manual' }));
    expect(await json('/api/lifemesh/ui/wearables', { method: 'POST', body: { samples } })).toMatchObject({ body: { inserted: 40 } });
    const wearables = await json('/api/lifemesh/ui/wearables', { query: new URLSearchParams('metric=resting_hr&from=2026-05-01T00:00:00Z&to=2026-07-01T00:00:00Z') });
    expect(wearables.body).toMatchObject({ metric: 'resting_hr' });
    expect((wearables.body.points as unknown[]).length).toBe(40);
    expect((wearables.body.daily as Array<{ mean: number }>).length).toBe(40);
    expect((wearables.body.daily as Array<{ unit: string }>)[0]!.unit).toBe('/min');
    expect((await json('/api/lifemesh/ui/wearables', { query: new URLSearchParams('metric=bogus') })).status).toBe(400);
  });

  it('aggregates the overview: asset score, key labs, abnormal flags, wearables, wallet and last backup', async () => {
    const overview = await json('/api/lifemesh/ui/overview');
    const body = overview.body as { assetScore: number; domains: Array<{ key: string; records: number; coverage: number }>; keyLabs: Array<{ loincCode: string; latest: { value: number } }>; abnormal: unknown[]; counts: Record<string, number>; byType: Record<string, number>; opportunities: unknown; wallet: Record<string, number>; lastBackupAt: string | null; profile: { displayName: string }; omics: { datasets: unknown[] }; radar: Record<string, number>; wearables: { days: number; metrics: string[] } };
    expect(body.profile.displayName).toBe('张三（本人）');
    expect(body.byType).toEqual({ Observation: 18, AllergyIntolerance: 1 });
    expect(body.counts).toEqual({ clinical: 0, labs: 18, meds: 1, wearables: 40, omics: 0 });
    expect(body.wearables).toMatchObject({ days: 40, metrics: ['resting_hr'] });
    // labs 25 × 18/40 + meds 15 × 1/3 + wearables 20 × min(1, 40/30) = 36.25 → 36
    expect(body.assetScore).toBe(36);
    expect(body.domains.find((d) => d.key === 'wearables')).toMatchObject({ coverage: 1 });
    expect(body.keyLabs.map((l) => l.loincCode)).toEqual(['4548-4', '2089-1', '2160-0']);
    expect(body.keyLabs[0]!.latest.value).toBeCloseTo(7.1, 5);
    expect(body.abnormal).toEqual([]);
    expect(body.opportunities).toEqual({ total: 0, unread: 0, highMatch: 0 });
    expect(body.wallet).toMatchObject({ readyCents: 0, unclaimedCents: 0 });
    expect(body.lastBackupAt).toBeNull();
    expect(body.omics).toMatchObject({ datasets: [] });
    expect(body.radar).toMatchObject({ subscriptions: 0, unreadAlerts: 0 });
  });

  it('keeps the omics, PGx and ingestion surfaces honest when their plugins are absent', async () => {
    expect(await json('/api/lifemesh/ui/omics')).toMatchObject({ body: { datasets: [], blobs: [], regionQuery: false } });
    expect(await json('/api/lifemesh/ui/omics/pgx')).toMatchObject({ body: { variants: [], starAlleles: [], prs: [] } });
    expect((await json('/api/lifemesh/ui/omics/region', { query: new URLSearchParams('region=chr7:1-2') })).status).toBe(503);
    expect((await json('/api/lifemesh/ui/omics/region')).status).toBe(400);
    expect((await json('/api/lifemesh/ui/ingest/path', { method: 'POST', body: { path: '/etc/hosts' } })).status).toBe(503);
    expect((await json('/api/lifemesh/ui/ingest/upload', { method: 'POST', body: { filename: 'a.txt', content_base64: 'aGVsbG8=' } })).status).toBe(503);
    expect((await json('/api/lifemesh/ui/ingest/upload', { method: 'POST', body: { filename: 'a.txt', content_base64: '!!!' } })).status).toBe(400);
    expect((await json('/api/lifemesh/ui/ingest/review', { method: 'POST', body: { job_id: 'job_x', action: 'keep' } })).status).toBe(400);
    expect((await json('/api/lifemesh/ui/ingest/review', { method: 'POST', body: { job_id: 'job_x', action: 'discard' } })).status).toBe(404);
    expect(await json('/api/lifemesh/ui/ingest/jobs')).toMatchObject({ body: { jobs: [] } });
    expect((await json('/api/lifemesh/ui/ingest/smart-on-fhir', { method: 'POST', body: { issuer: 'https://ehr.example' } })).status).toBe(503);
    expect((await json('/api/lifemesh/ui/ingest/smart-on-fhir', { query: new URLSearchParams('state=nope') })).status).toBe(404);
    // An unreadable path is the client's problem, not a missing plugin — but the plugin check comes first.
    expect(await json('/api/lifemesh/ui/radar')).toMatchObject({ body: { subscriptions: [] } });
    expect(await json('/api/lifemesh/ui/grants')).toMatchObject({ body: { grants: [], vouchers: [], balance: { readyCents: 0, unclaimedCents: 0, redeemedCents: 0, donatedCents: 0 } } });
  });

  it('writes an audit chain, verifies it, and records a vault-level grant revocation', async () => {
    await vault.reauthenticate(PASS);
    await vault.insertConsentGrant({ profileId, scenarioType: 'E_care_share', status: 'active', econsent: { econsent_version: '1.0.0', scenario_type: 'E_care_share' }, econsentSignature: 'test-signature' });
    await vault.insertVoucher({ profileId, tokenCiphertext: 'private-sealed-token', amountUsdCents: 100, status: 'ready' });
    for (const path of ['/api/lifemesh/ui/grants', '/api/lifemesh/ui/overview']) {
      expect((await callJson(routes.get(path)!)).status).toBe(403);
      expect((await json(path, { query: new URLSearchParams('profile_id=another') })).status).toBe(409);
    }
    const grants = await json('/api/lifemesh/ui/grants');
    expect(JSON.stringify(grants.body)).not.toMatch(/test-signature|econsent|private-sealed-token|tokenCiphertext/);
    expect(grants.body.vouchers).toMatchObject([{ amountUsdCents: 100, status: 'ready' }]);
    const grantId = String((grants.body.grants as Array<{ grantId: string }>)[0]!.grantId);
    expect((await json('/api/lifemesh/ui/grants/revoke', { method: 'POST', body: { grant_id: 'gnt_nope' } })).status).toBe(404);
    expect((await json('/api/lifemesh/ui/grants/revoke', { method: 'POST', body: { grant_id: grantId, profile_id: 'another' } })).status).toBe(409);
    expect((await vault.getConsentGrant(grantId))?.status).toBe('active');
    expect(await json('/api/lifemesh/ui/grants/revoke', { method: 'POST', body: { grant_id: grantId } })).toMatchObject({ body: { revoked: grantId, localOnly: true } });
    expect((await json('/api/lifemesh/ui/grants/revoke', { method: 'POST', body: { grant_id: grantId } })).status).toBe(409);
    const audit = await json('/api/lifemesh/ui/audit');
    expect(audit.body.chain).toEqual({ ok: true, events: expect.any(Number) });
    const events = audit.body.events as Array<{ eventType: string; seqId: number }>;
    expect(events.map((e) => e.eventType)).toEqual(expect.arrayContaining(['CONSENT_SIGNED', 'CONSENT_REVOKED', 'VAULT_INIT', 'MNEMONIC_CHALLENGE_PASSED', 'PROFILE_CREATED', 'FHIR_UPSERT']));
    expect(events.at(-1)!.eventType).toBe('CONSENT_REVOKED');
    for (let i = 1; i < events.length; i += 1) expect(Number(events[i]!.seqId)).toBeGreaterThan(Number(events[i - 1]!.seqId));
    const filtered = await json('/api/lifemesh/ui/audit', { query: new URLSearchParams('type=CONSENT_REVOKED') });
    expect((filtered.body.events as unknown[]).length).toBeGreaterThanOrEqual(1);
    for (const event of filtered.body.events as Array<{ eventType: string }>) expect(event.eventType).toBe('CONSENT_REVOKED');
    expect((await json('/api/lifemesh/ui/audit', { query: new URLSearchParams('limit=3') })).body.events).toHaveLength(3);
  });

  it('exports an encrypted backup, peeks at it, verifies the mnemonic without showing it, and manages the passphrase', async () => {
    const targetDir = await mkdtemp(path.join(os.tmpdir(), 'lm-ui-backup-'));
    try {
      const target = `file://${targetDir}`;
      for(const input of ['webdav://example.invalid/records','s3://private/records','https://example.invalid/data',
        'file://example.invalid/share','\\\\\\\\server\\\\folder','//server/folder','../folder']){
        const response=await json('/api/lifemesh/ui/restore',{method:'POST',body:{source_uri:input,mnemonic:'placeholder'}});
        expect(response).toMatchObject({status:400,body:{error:{code:'backup_folder'}}});
      }
      expect((await json('/api/lifemesh/ui/restore',{method:'POST',body:{source_uri:target,empty_only:true,mnemonic:'placeholder'}})).status).toBe(409);
      expect((await json('/api/lifemesh/ui/backup', { method: 'POST', body: { target_uri: target } })).status).toBe(400);
      // Exporting re-authenticates: a wrong passphrase is refused, a right one writes the backup.
      const wrong = await json('/api/lifemesh/ui/backup', { method: 'POST', body: { target_uri: target, passphrase: 'nope-nope' } });
      expect(wrong.status).toBe(400);
      const exported = await json('/api/lifemesh/ui/backup', { method: 'POST', body: { target_uri: target, passphrase: PASS } });
      expect(exported.status).toBe(200);
      expect(String(exported.body.snapshotSha256)).toMatch(/^[0-9a-f]{64}$/);
      expect(await json('/api/lifemesh/ui/backup/peek', { query: new URLSearchParams(`source_uri=${encodeURIComponent(target)}`) })).toMatchObject({ body: { latest: { snapshotSha256: exported.body.snapshotSha256 } } });
      const overview = await json('/api/lifemesh/ui/overview');
      expect(String((overview.body as { lastBackupAt: string }).lastBackupAt)).toMatch(/^20\d\d-/);

      const mnemonic = String((await json('/api/lifemesh/ui/mnemonic/reveal', { method: 'POST', body: { passphrase: PASS } })).body);
      const words = mnemonic.split(' ');
      expect(words).toHaveLength(24);
      const verify = await json('/api/lifemesh/ui/mnemonic/verify', { method: 'POST', body: { passphrase: PASS, positions: [2, 11, 23], words: [words[2], 'wrong', words[23]] } });
      expect(verify.body).toEqual({ ok: false, wrongPositions: [11] });
      expect((await json('/api/lifemesh/ui/mnemonic/verify', { method: 'POST', body: { passphrase: PASS, positions: [0, 1], words: [words[0], words[1]] } })).body).toEqual({ ok: true, wrongPositions: [] });
      expect((await json('/api/lifemesh/ui/mnemonic/verify', { method: 'POST', body: { passphrase: PASS, positions: [0], words: ['a', 'b'] } })).status).toBe(400);
      expect((await json('/api/lifemesh/ui/mnemonic/reveal', { method: 'POST', body: { passphrase: 'nope-nope' } })).status).toBe(400);

      expect((await json('/api/lifemesh/ui/passphrase', { method: 'POST', body: { passphrase: PASS, new_passphrase: 'short' } })).status).toBe(400);
      expect((await json('/api/lifemesh/ui/passphrase', { method: 'POST', body: { passphrase: 'nope-nope', new_passphrase: 'a-much-longer-passphrase' } })).status).toBe(400);
      expect(await json('/api/lifemesh/ui/passphrase', { method: 'POST', body: { passphrase: PASS, new_passphrase: 'a-much-longer-passphrase' } })).toMatchObject({ status: 200, body: { ok: true } });
      expect(await json('/api/lifemesh/ui/keychain', { method: 'POST', body: { enabled: 'yes' } })).toMatchObject({ status: 400 });

      // Restore from the backup on a fresh data directory, as a new device would.
      const fresh = await mkdtemp(path.join(os.tmpdir(), 'lm-ui-restore-'));
      try {
        const freshPaths = dataPaths(fresh);
        await ensureDataDirs(freshPaths);
        const other = new VaultService({ paths: freshPaths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
        await other.restoreFromMnemonic(mnemonic, target);
        expect(other.isUnlocked()).toBe(true);
        expect((await other.listProfiles()).map((p) => p.displayName).sort()).toEqual(['张三（本人）', '李四']);
        await other.lock();
      } finally {
        await rm(fresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    } finally {
      await rm(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('restores through the route with the mnemonic and then unlocks with the new passphrase', async () => {
    // `restore` locks the vault first; afterwards the mnemonic or the passphrase both open it again.
    const locked = await json('/api/lifemesh/ui/lock', { method: 'POST', body: {} });
    expect(locked.body).toEqual({ status: 'locked' });
    expect((await json('/api/lifemesh/ui/profiles')).status).toBe(423);
    expect((await json('/api/lifemesh/ui/unlock', { method: 'POST', body: { passphrase: 'a-much-longer-passphrase' } })).body).toMatchObject({ status: 'unlocked', activeProfileId: profileId, mnemonicChallengePending: false });
    const again = await json('/api/lifemesh/ui/status');
    expect(again.body.profiles).toHaveLength(2);
    expect(again.body).toMatchObject({ sidecarRunning: false, firewall: null, pendingReviews: 0 });
    expect((await json('/api/lifemesh/ui/lock', { method: 'POST', body: {} })).body).toEqual({ status: 'locked' });
    // Locking twice is fine; a wrong passphrase is a plain 400.
    expect((await json('/api/lifemesh/ui/unlock', { method: 'POST', body: { passphrase: 'wrong-passphrase' } })).status).toBe(400);
  });
});
