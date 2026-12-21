import {localAdapters} from './local-regression.ts';
/**
 * The matcher plugin loaded the way the host loads it: `ctx.provide` the vault + omics services, boot
 * SystemPrompt and ToolRuntime, then `ctx.plugin(matcher)`. The tools are then driven through the
 * local adapters against a signed in-process relay. The web server is recorded. No socket is opened.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import type { JsonRoute } from '../../dsh-health-core/src/host/routes.ts';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { buildApp, createRuntime, type RelayRuntime } from '@lifemesh/blind-relay';
import { envelopeOf, makeOrg, portal, registerOrg } from '../../../server/blind-relay/src/test-helpers.ts';
import type { MatcherService } from './service.ts';
import matcherPlugin, { Config, type Config as MatcherConfig, type JsonValue } from './index.ts';

const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const TOOL_NAMES = ['health_match_sync', 'health_match_run', 'health_match_inspect', 'health_policy_show', 'health_policy_set', 'health_policy_verify_log', 'health_opportunities', 'health_dismiss_opportunity'];
const exec = () => ({ signal: new AbortController().signal, deferContext() {}, concludeTurn() {} }) as never;

describe('the matcher plugin on a real host context', () => {
  let root: string;
  let vault: VaultService;
  let ctx: Context;
  const relay = { url: 'https://synthetic-relay.invalid' };
  let runtime: RelayRuntime;
  const disposers: Array<() => Promise<void> | void> = [];
  const routes = new Map<string, JsonRoute>();
  let demandId: string;
  let profileId: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-matcher-plugin-'));
    vi.stubEnv('LIFEMESH_DATA_DIR', path.join(root, 'unrelated'));
    vi.stubEnv('LIFEMESH_RELAY_URL', relay.url);
    vi.stubEnv('LIFEMESH_RELAY_WITNESSES', '');
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    profileId = (await vault.createProfile({ displayName: '本人', relationship: 'self', biologicalSex: 'female', birthYear: 1982, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true })).profileId;
    const att = (await vault.createAttestation(profileId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' })).attestationId;
    const patientId = String(vault.patientResource(profileId)?.id);
    await vault.upsertFhirResource(profileId, { resourceType: 'Condition', id: 'c1', clinicalStatus: { text: 'active' }, code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11.9', display: 'Type 2 diabetes mellitus' }] }, subject: { reference: `Patient/${patientId}` }, onsetDateTime: '2024-02-01' }, att, 'Tier2');
    const omics = new OmicsService(vault, { call: async () => { throw new Error('sidecar offline'); } } as never, paths);

    const url = relay.url;
    runtime = await createRuntime({ autoKyb: true, autoPublish: true, publicBaseUrl: url, logger: quiet as never, registry: { fetchImpl: (async () => new Response('{}', { status: 500 })) as never } });
    const app = buildApp(runtime);
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).startsWith(url + '/')) throw new Error('unexpected network request');
      return app.request(input as never, init);
    }));
    const org = await makeOrg();
    await registerOrg(app, org);
    const demand = {
      manifest_version: '1.0.0',
      demand_id: 'dmd_2026_plugin_host_demo',
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      publisher: { org_id: org.did, org_name: org.org_name, org_type: org.org_type, kyb_trust_grade: org.grade, ethics_attestation: { irb_or_ec_id: 'IRB-1', issuing_board: 'Board', dua_sha256: 'a'.repeat(64), dua_url: 'https://example.org/dua.pdf' } },
      scenario_type: 'B_rwd',
      title: { en: 'Diabetes registry review' },
      summary_markdown: { en: 'A review of Type 2 diabetes mellitus records.' },
      min_provenance_tier: 'Tier2',
      eligibility: {
        stage1_cql_elm: { library: { identifier: { id: 'LifeMesh_plugin', version: '1.0.0' }, usings: { def: [{ localIdentifier: 'System', uri: 'urn:hl7-org:elm-types:r1' }, { localIdentifier: 'FHIR', uri: 'http://hl7.org/fhir', version: '4.0.1' }] }, statements: { def: [
          { name: 'Patient', context: 'Patient', expression: { type: 'SingletonFrom', operand: { type: 'Retrieve', dataType: '{http://hl7.org/fhir}Patient', templateId: 'http://hl7.org/fhir/StructureDefinition/Patient' } } },
          { name: 'HasDiabetes', context: 'Patient', accessLevel: 'Public', expression: { type: 'Exists', operand: { type: 'Query', source: [{ alias: 'C', expression: { type: 'Retrieve', dataType: '{http://hl7.org/fhir}Condition', templateId: 'http://hl7.org/fhir/StructureDefinition/Condition', codeProperty: 'code', codes: { type: 'List', element: [{ type: 'Code', system: { type: 'CodeSystemRef', name: 'ICD10' }, code: 'E11.9' }] } } }] } } },
          { name: 'MeetsInclusionCriteria', context: 'Patient', accessLevel: 'Public', expression: { type: 'ExpressionRef', name: 'HasDiabetes' } },
        ] }, codeSystems: { def: [{ name: 'ICD10', id: 'http://hl7.org/fhir/sid/icd-10', accessLevel: 'Public' }] } } },
        stage1_omics_probes: { logic_operator: 'AND', clauses: [] },
        stage2_llm_criteria: [{ criterion_id: 'inc_01', type: 'inclusion', text: 'Type 2 diabetes mellitus', weight: 1, mandatory: true }],
      },
      requested_data_schema: { fhir_resource_types: ['Condition'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 30 },
      value_proposition: { clinical_benefit_summary: 'Registry evidence', economic_incentive: { enabled: true, per_participant_usd_cents: 5000, max_participants_funded: 10, escrow_commitment_id: 'esc_plugin' }, return_of_results: { promised: false } },
      crypto: { recipient_hpke_x25519_pubkey: 'pk', dap_task_id: 'task_plugin', dap_leader_url: 'https://dap-leader.example.org', dap_helper_url: 'https://dap-helper.example.org', privacy_pass_issuer_key_id: 'issuer', platform_ed25519_signature: '' },
      transparency_proof: { log_id: '', leaf_index: 0, tree_size: 1, signed_tree_head: '', inclusion_audit_path: [] },
    } as const;
    await portal(app, org, 'POST', '/v1/portal/escrow/deposits', { commitment_id: 'esc_plugin', amount_usd_cents: 100000 });
    const published = await (await portal(app, org, 'POST', '/v1/portal/demands', envelopeOf(org, demand as never))).json() as { status: string; demand_id: string };
    expect(published.status).toBe('published');
    demandId = published.demand_id;

    ctx = new Context();
    disposers.push(ctx.provide('healthVault', vault), ctx.provide('healthOmics', omics));
    // A recorded web server and a permissive connection fence, so the routes are registered like in dsh.
    disposers.push(
      ctx.provide('webServer', {
        register: (route: JsonRoute) => {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      }),
      ctx.provide('connection', { requestRejection: () => undefined }),
    );
    const promptFiber = ctx.plugin(SystemPrompt);
    await promptFiber;
    const toolsFiber = ctx.plugin(ToolRuntime);
    await toolsFiber;
    disposers.push(() => toolsFiber.dispose(), () => promptFiber.dispose());
    const fiber = ctx.plugin(matcherPlugin, Config({ autoSync: false, relayUrl: url, witnessUrls: [], useHostModel: false } as unknown as MatcherConfig));
    await fiber;
    local = localAdapters(ctx);
    disposers.push(() => fiber.dispose());
  }, 60_000);

  afterAll(async () => {
    for (const disposer of disposers.reverse()) await disposer();
    vi.unstubAllGlobals();
    await runtime?.close();
    await vault?.lock().catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    vi.unstubAllEnvs();
  });

  let local: ReturnType<typeof localAdapters>;
  const call = async <T = JsonValue>(name: string, args: Record<string, unknown> = {}): Promise<T> => (await local.get(name)!.execute(args, exec())) as T;
  /** Drives a registered route the way the dsh web server does: a Node request stream and a recorded response. */
  const route = async (routePath: string, request: { method?: string; query?: URLSearchParams; body?: unknown; remote?: boolean } = {}): Promise<{ status: number; body: Record<string, unknown> }> => {
    const registered = routes.get(routePath);
    if (!registered) throw new Error(`route ${routePath} not registered`);
    const method = request.method ?? 'GET';
    const query = request.query ?? new URLSearchParams();
    const payload = request.body === undefined ? [] : [Buffer.from(JSON.stringify(request.body))];
    const req = Object.assign(Readable.from(payload), { method, url: `${routePath}${query.toString() ? `?${query}` : ''}`, socket: { remoteAddress: request.remote ? '192.0.2.1' : '127.0.0.1' }, headers: { 'content-type': 'application/json', host: '127.0.0.1', origin: 'http://127.0.0.1', 'sec-fetch-site': 'same-origin' } }) as never;
    let status = 200;
    const chunks: Buffer[] = [];
    let finished: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const res = {
      writeHead(code: number) {
        status = code;
      },
      write(chunk: Buffer) {
        chunks.push(chunk);
        return true;
      },
      end() {
        finished();
      },
      once() {},
    } as never;
    await (registered.handler as unknown as (request: unknown, response: unknown) => Promise<void>)(req, res);
    // The body is pumped asynchronously after the handler returns.
    await ended;
    const text = Buffer.concat(chunks).toString('utf8');
    return { status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };

  it('registers only local services and routes, never the retired model tools or prompt', async () => {
    for(const name of TOOL_NAMES){
      expect(ctx.tools.get(name),name).toBeUndefined();
      expect(local.get(name)?.name).toBe(name);
    }
    const assembly = await ctx.systemPrompt.assemble();
    expect(assembly.sections.some((section) => section.name === 'lifemesh-health-matcher')).toBe(false);
    expect(assembly.tools.filter(tool=>tool.name.startsWith('health_'))).toEqual([]);
    expect(typeof ctx.get('healthMatcher')?.evaluateAllPending).toBe('function');
    expect([...routes.keys()].sort()).toEqual(['/api/lifemesh/match/demand', '/api/lifemesh/match/demands', '/api/lifemesh/match/dismiss', '/api/lifemesh/match/notify', '/api/lifemesh/match/opportunities', '/api/lifemesh/match/policy', '/api/lifemesh/match/run', '/api/lifemesh/match/status', '/api/lifemesh/match/sync', '/api/lifemesh/match/verify-log']);
  });

  it('starts offline, syncs a signed public demand only after opt-in and keeps semantic terms pending', async () => {
    const status = (await route('/api/lifemesh/match/status', {})).body as { relayUrl: string; unlocked: boolean; policyProblem: string | null; modelAvailable: boolean; pinned: unknown };
    expect(status).toMatchObject({ relayUrl: relay.url, unlocked: true, policyProblem: null, modelAvailable: false, pinned: null });

    expect(Config({} as MatcherConfig)).toMatchObject({ autoSync: false, autoEvaluate: false, useHostModel: false, maxStage2PerRun: 0 });
    await expect(call('health_match_sync')).rejects.toThrow(/sync_enabled/);
    expect(fetch).not.toHaveBeenCalled();
    await vault.writePolicy({ policy_version: '1.0', global_defaults: { sync_enabled: true } }, PASS);
    expect(await call('health_match_sync')).toEqual({ newDemands: 1, verifiedCount: 1, rejectedInvalidProofs: 0, revokedRemoved: 0 });
    const persisted = JSON.parse(await readFile(path.join(root, 'matcher.json'), 'utf8')) as { relay: { pinned: { log_key: string }; cursor: number; head: { treeSize: number } } };
    expect(persisted.relay.pinned.log_key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(persisted.relay).toMatchObject({ cursor: 1, head: { treeSize: 1 } });

    const run = await call('health_match_run', {});
    expect(run).toMatchObject({ evaluated: 0, deferred: 1, results: [], opportunities: [] });
    const inspect = await call('health_match_inspect', { demand_id: demandId });
    expect(inspect).toMatchObject({ verified: true, policy: { allowed: true }, stage1: { statements: [{ name: 'HasDiabetes', role: 'inclusion', tri: 'PASS', value: true, matchedEntries: [1] }] }, match: null, stage2: { status: 'UNDETERMINED' } });
    expect(await call('health_opportunities', {})).toEqual({ opportunities: [] });
    const listed = await route('/api/lifemesh/match/opportunities', { query: new URLSearchParams({ profile_id: profileId }) });
    expect(listed.body).toEqual({ opportunities: [], profileId });
    expect((await route('/api/lifemesh/match/demands', { query: new URLSearchParams({ profile_id: profileId }) })).body).toMatchObject({ demands: [{ demandId, verified: true, match: null }] });
    await expect(call('health_dismiss_opportunity', { demand_id: demandId })).rejects.toThrow(/当前匹配/);
    expect((await route('/api/lifemesh/match/dismiss', { method: 'POST', body: { profile_id: profileId, demand_id: demandId } })).status).toBe(400);
  });

  it('rejects remote or stale subjects across routes before reading records', async () => {
    const reads = vi.spyOn(vault, 'listFhirJson');
    try {
      for (const path of ['status', 'opportunities', 'demands', 'policy', 'verify-log']) {
        expect((await route('/api/lifemesh/match/' + path, { remote: true })).status).toBe(403);
      }
      for (const path of ['opportunities', 'demands', 'policy', 'demand']) {
        expect((await route('/api/lifemesh/match/' + path, { query: new URLSearchParams({ profile_id: 'other', demand_id: demandId }) })).status).toBe(403);
      }
      for (const id of ['', false, null, 'other']) {
        expect((await route('/api/lifemesh/match/run', { method: 'POST', body: { profile_id: id, force: true } })).status).toBe(403);
      }
      expect(reads).not.toHaveBeenCalled();
    } finally { reads.mockRestore(); }
  });

  it('keeps proposed policy read-only and requires an independent local passphrase for replacement', async () => {
    const shown = await call<{ problem: unknown; effective: { min_org_trust_grade: string }; summary: string[] }>('health_policy_show', {});
    expect(shown.problem).toBeNull();
    expect(shown.effective.min_org_trust_grade).toBe('A');
    expect(shown.summary.join('\n')).toContain('机构等级下限：A');

    const invalid = await call<{ ok: boolean; error: string; issues: string[] }>('health_policy_set', { yaml: 'policy_version: "1.0"\nglobal_defaults:\n  quiet_hours: "22:30-08:00"\n' });
    expect(invalid).toMatchObject({ ok: false, error: 'invalid_policy' });
    expect(invalid.issues.join(' ')).toContain('quiet_hours');
    const valid = await call<{ ok: boolean }>('health_policy_set', { yaml: 'policy_version: "1.0"\nglobal_defaults:\n  max_notifications_per_day: 1\n' });
    expect(valid).toMatchObject({ ok: false, changed: false, error: 'local_approval_required' });
    const edit = { profile_id: profileId, yaml: 'policy_version: "1.0"\nglobal_defaults:\n  sync_enabled: true\n  max_notifications_per_day: 1\n' };
    await vault.reauthenticate(PASS);
    expect((await route('/api/lifemesh/match/policy', { method: 'PUT', body: { ...edit, confirmed: true, approved: true } })).status).toBe(401);
    expect((await route('/api/lifemesh/match/policy', { method: 'PUT', body: { ...edit, passphrase: PASS }, remote: true })).status).toBe(403);
    expect((await vault.readPolicy()).global_defaults?.max_notifications_per_day).toBe(3);
    const approved = await route('/api/lifemesh/match/policy', { method: 'PUT', body: { ...edit, passphrase: PASS } });
    expect(approved.status).toBe(200);
    expect(JSON.stringify(approved.body)).not.toContain(PASS);
    expect(await call('health_policy_verify_log')).toMatchObject({ consistent: true, treeSize: 1, witnessAgreements: 0, witnessDisagreements: 0 });

    const policy = (await route('/api/lifemesh/match/policy', { query: new URLSearchParams(`profile_id=${profileId}`) })).body as { yaml: string; effective: { max_notifications_per_day: number }; problem: unknown };
    expect(policy.yaml).toContain('max_notifications_per_day: 1');
    expect(policy.effective.max_notifications_per_day).toBe(1);
    expect(policy.problem).toBeNull();
    const refused = await route('/api/lifemesh/match/policy', { method: 'PUT', body: { yaml: 'policy_version: "1.0"\nglobal_defaults:\n  nope: true\n' } });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ error: { code: 'invalid_policy' } });
    expect((await route('/api/lifemesh/match/policy', { method: 'PUT', body: {} })).status).toBe(400);
    expect((await route('/api/lifemesh/match/policy', { method: 'DELETE', body: {} })).status).toBe(405);
    expect((await route('/api/lifemesh/match/policy', {})).body).toMatchObject({ effective: { max_notifications_per_day: 1 } });
  });

  it('does not schedule a sweep when the vault cannot isolate passive work', async () => {
    const separate = new Context();
    const disposers = [separate.provide('healthVault', { dataDir: root, isUnlocked: () => true } as typeof vault), separate.provide('healthOmics', ctx.get('healthOmics')!)];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fiber = separate.plugin(matcherPlugin, Config({ autoSync: true, autoEvaluate: true } as MatcherConfig));
      await fiber;
      try {
        const matcher = separate.get('healthMatcher') as MatcherService;
        const read = vi.spyOn(matcher, 'getPolicy');
        vi.advanceTimersByTime(10_000);
        expect(read).not.toHaveBeenCalled();
      } finally { await fiber.dispose(); }
    } finally {
      vi.useRealTimers();
      for (const dispose of disposers) await dispose();
    }
  });

  it('a scheduled sweep is passive and legacy model settings cannot consume tokens or send counts', async () => {
    const separate = new Context();
    const disposers = [separate.provide('healthVault', vault), separate.provide('healthOmics', ctx.get('healthOmics')!)];
    const model = { complete: vi.fn(async () => ({ text: '{}', usageTokens: 100 })) };
    const counting = { submitAnonymousDapCount: vi.fn(async () => {}) };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fiber = separate.plugin(matcherPlugin, Config({ autoSync: true, autoEvaluate: true, useHostModel: true, maxStage2PerRun: 999 } as MatcherConfig));
      await fiber;
      const matcher = separate.get('healthMatcher') as MatcherService;
      matcher.setModel(model);
      matcher.setCounting(counting);
      const sync = vi.spyOn(matcher, 'syncGlobalDemands').mockResolvedValue({ newDemands: 0, rejectedInvalidProofs: 0, verifiedCount: 0, revokedRemoved: 0 });
      const evaluate = vi.spyOn(matcher, 'evaluateAllPending');
      const passive = vi.spyOn(vault, 'passive');
      try {
        vi.advanceTimersByTime(5_000);
        vi.useRealTimers();
        await vi.waitFor(() => expect(evaluate).toHaveBeenCalledWith(profileId));
        await evaluate.mock.results[0]!.value;
        expect(sync).toHaveBeenCalledTimes(1);
        expect(passive).toHaveBeenCalledTimes(1);
        expect(model.complete).not.toHaveBeenCalled();
        expect(counting.submitAnonymousDapCount).not.toHaveBeenCalled();
      } finally { passive.mockRestore(); await fiber.dispose(); }
    } finally {
      vi.useRealTimers();
      for (const dispose of disposers) await dispose();
    }
  });

  it('exposes sync, run, notify and demand routes, and refuses a locked vault', async () => {
    expect((await route('/api/lifemesh/match/sync', { method: 'POST', body: {} })).body).toMatchObject({ newDemands: 0, verifiedCount: 0 });
    expect((await route('/api/lifemesh/match/run', { method: 'POST', body: { force: true } })).body).toMatchObject({ evaluated: 0, deferred: 1, pending: { stage2_pending: 1 } });
    expect(await route('/api/lifemesh/match/notify', { method: 'POST', body: { demand_ids: [demandId] } })).toMatchObject({ status: 400, body: { error: { code: 'unknown_match' } } });
    expect((await route('/api/lifemesh/match/notify', { method: 'POST', body: {} })).status).toBe(400);
    expect((await route('/api/lifemesh/match/demand', { query: new URLSearchParams(`demand_id=${demandId}&profile_id=${profileId}`) })).body.demandId).toBe(demandId);
    expect((await route('/api/lifemesh/match/demand', { query: new URLSearchParams('demand_id=dmd_2026_missing') })).status).toBe(404);
    expect((await route('/api/lifemesh/match/verify-log', {})).body).toMatchObject({ consistent: true });

    // A locked vault is refused everywhere: by the tools and by the routes.
    await vault.lock();
    await expect(call('health_match_sync')).rejects.toMatchObject({ code: 'vault_locked' });
    await expect(call('health_match_run')).rejects.toMatchObject({ code: 'vault_locked' });
    const lockedRoute = await route('/api/lifemesh/match/run', { method: 'POST', body: {} });
    expect(lockedRoute.status).toBe(423);
    expect(lockedRoute.body).toMatchObject({ error: { code: 'vault_locked', message: expect.stringContaining('locked') } });
    await vault.unlock(PASS);
    expect((await route('/api/lifemesh/match/status', {})).body).toMatchObject({ unlocked: true });
  });
});
