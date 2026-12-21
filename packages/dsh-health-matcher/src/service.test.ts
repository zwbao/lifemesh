/**
 * The matcher end to end on a real vault against a real in-process relay (signed, anchored demands):
 * verified sync with key pinning and head checks, the policy gatekeeper, Stage 1 on the CQL engine and
 * the omics store, no implicit model or counting calls, revocations and witnesses.
 */
import { mkdtemp, rm, writeFile, unlink, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CqlEngine } from './cql.ts';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { buildElmLibrary, createNumericObservation } from '@lifemesh/dsh-health-core/util';
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { buildApp, createRuntime, type RelayRuntime } from '@lifemesh/blind-relay';
import { demand, envelopeOf, makeOrg, portal, registerOrg, type TestOrg } from '../../../server/blind-relay/src/test-helpers.ts';
import { MatcherService, memoryMatcherStore, type MatchEvaluationDetail } from './service.ts';
import { RelayTrustError } from './sync.ts';
import { readLocalPolicy } from './policy.ts';

const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const ICD10 = 'http://hl7.org/fhir/sid/icd-10';
const LOINC = 'http://loinc.org';
const RELAY = 'http://relay.test';

interface Submitted {
  submission_id: string;
  demand_id: string;
  status: string;
}

const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

describe('MatcherService on a real vault and relay', () => {
  let root: string;
  let paths: ReturnType<typeof dataPaths>;
  let vault: VaultService;
  let omics: OmicsService;
  let service: MatcherService;
  let runtime: RelayRuntime;
  let app: ReturnType<typeof buildApp>;
  let org: TestOrg;
  let selfId: string;
  let fatherId: string;
  let att: string;
  /** Which relay answers; swapped to simulate key changes and log rewinds. */
  let route: (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>;
  let store: ReturnType<typeof memoryMatcherStore>;
  const witnessCalls: string[] = [];
  const modelCalls: string[] = [];
  const counted: Array<{ profileId: string; demandId: string; status: string }> = [];
  let clock = new Date(2026, 11, 20, 10, 0);
  const enabled = 'policy_version: "1.0"\nglobal_defaults:\n  sync_enabled: true\n  participate_in_anonymous_counting: true\n';

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://witness.example/')) {
      witnessCalls.push(url);
      const sth = runtime.tlog.currentSth();
      return new Response(JSON.stringify({ sth: url.includes('evil') ? { ...sth, root_hash: '00'.repeat(32) } : sth }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return route(url, init);
  }) as typeof fetch;

  const scriptedModel = {
    async complete(input: { prompt: string }) {
      modelCalls.push(input.prompt);
      throw new Error('models are disabled during matching');
    },
  };

  const submit = async (manifest: DemandManifest, who: TestOrg = org) => json<Submitted>(await portal(app, who, 'POST', '/v1/portal/demands', envelopeOf(who, manifest)));
  /** A funded demand: the escrow commitment is topped up before the relay sees it (R4 needs 1.25×). */
  const funded = (id: string): typeof incentive => ({ ...incentive, escrow_commitment_id: `esc_${id}` });
  const deposit = (who: TestOrg, commitment: string) => portal(app, who, 'POST', '/v1/portal/escrow/deposits', { commitment_id: commitment, amount_usd_cents: 150000 });
  const resultOf = (results: MatchEvaluationDetail[], demandId: string, profileId: string) => results.find((result) => result.demandId === demandId && result.profileId === profileId)!;

  const egfrElm = () => buildElmLibrary({ id: 'egfr', conditions: [{ system: ICD10, code: 'E11.9', display: 'Type 2 diabetes mellitus' }], ageMinYears: 18, ageMaxYears: 60, sex: 'female', labs: [{ loinc: '4548-4', min: 6.5, max: 10, unit: '%' }] });
  const probes = [{ probe_id: 'p1', probe_type: 'gene_pathogenic' as const, gene_symbol: 'EGFR', hgvs_p_list: ['p.Glu746_Ala750del'] }];
  const egfrCriteria = [
    { type: 'inclusion' as const, text: 'Adults aged 18 to 60 years' },
    { type: 'inclusion' as const, text: 'Type 2 diabetes mellitus' },
    { type: 'inclusion' as const, text: 'EGFR exon 19 deletion or L858R mutation' },
    { type: 'inclusion' as const, text: 'Hemoglobin A1c 7.1 % or above' },
    { type: 'exclusion' as const, text: 'Prior EGFR inhibitor therapy' },
  ];
  const incentive = { enabled: true as const, per_participant_usd_cents: 20000, max_participants_funded: 5, escrow_commitment_id: 'esc_demo_001' };
  const ids = { egfr: 'dmd_2026_egfr_cohort_demo', age: 'dmd_2026_age_mismatch_demo', lab: 'dmd_2026_lab_missing_demo', gradeB: 'dmd_2026_grade_b_org_demo' };

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-matcher-'));
    paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    selfId = (await vault.createProfile({ displayName: '本人', relationship: 'self', biologicalSex: 'female', birthYear: 1979, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true } as never)).profileId;
    // Give the profile a full birth date so the age arithmetic is exact.
    await vault.updateProfile(selfId, { birthMonth: 6, birthDay: 15 } as never);
    const patient = vault.patientResource(selfId)!;
    await vault.upsertFhirResource(selfId, { ...patient, birthDate: '1979-06-15' } as never, (await vault.createAttestation(selfId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' })).attestationId, 'Tier2');
    fatherId = (await vault.createProfile({ displayName: '父亲', relationship: 'parent', biologicalSex: 'male', birthYear: 1955, defaultReferenceGenome: 'GRCh38', allowDemandMatching: false, allowAnonymousCount: false })).profileId;
    att = (await vault.createAttestation(selfId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' })).attestationId;
    const att1 = (await vault.createAttestation(selfId, { tier: 'Tier1', verificationMethod: 'pdf_ca_digital_signature' })).attestationId;
    const subject = { reference: `Patient/${String(vault.patientResource(selfId)?.id)}` };
    await vault.upsertFhirResource(selfId, { resourceType: 'Condition', id: 'cond-t2dm', clinicalStatus: { text: 'active' }, category: [{ text: 'diagnosis' }], code: { coding: [{ system: ICD10, code: 'E11.9', display: 'Type 2 diabetes mellitus' }] }, subject, onsetDateTime: '2021-03-01', recordedDate: '2026-03-01' } as never, att, 'Tier2');
    // No text on the condition: the matcher copies the coding display into code.text for the engine.
    await vault.upsertFhirResource(selfId, { resourceType: 'Condition', id: 'cond-egfr', clinicalStatus: { text: 'active' }, code: { coding: [{ system: 'http://snomed.info/sct', code: '1269514004', display: 'EGFR exon 19 deletion mutation' }] }, subject, onsetDateTime: '2026-04-12', recordedDate: '2026-04-12' } as never, att1, 'Tier1');
    await vault.upsertFhirResource(selfId, { resourceType: 'Observation', id: 'obs-hba1c', status: 'final', code: { coding: [{ system: LOINC, code: '4548-4', display: 'Hemoglobin A1c' }] }, subject, effectiveDateTime: '2026-11-02', valueQuantity: { value: 7.1, unit: '%', system: 'http://unitsofmeasure.org' } } as never, att, 'Tier2');
    await vault.upsertFhirResource(selfId, { resourceType: 'MedicationRequest', id: 'med-metformin', status: 'active', intent: 'order', medicationCodeableConcept: { coding: [{ system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '6809', display: 'metformin' }] }, subject, authoredOn: '2026-10-01' } as never, att, 'Tier2');
    omics = new OmicsService(vault, { interpreterPath: async () => 'python3', call: async () => { throw new Error('no sidecar in this test'); } } as never, paths);
    const blob = await omics.storeBlobBytes(selfId, new TextEncoder().encode('VCF'), { originalFilename: 'wgs.vcf', mimeType: 'text/plain', category: 'omics_raw' });
    const datasetId = (await vault.insertOmicsDataset({ profileId: selfId, omicsModality: 'targeted_panel', sampleType: 'saliva', referenceGenome: 'GRCh38', rawFileFormat: 'vcf', primaryBlobId: blob.blobId, attestationId: att, provenanceTier: 'Tier2' })).datasetId;
    await vault.upsertVariantsIndex([{ profileId: selfId, datasetId, referenceGenome: 'GRCh38', chrom: 'chr7', pos: 55141385, refAllele: 'DEL', altAllele: 'A', genotype: '0/1', readDepth: 88, rsid: 'rs121434568', geneSymbol: 'EGFR', hgvsP: 'p.Glu746_Ala750del', clinvarClnsig: 'Pathogenic', clinvarReviewStars: 4 }]);

    runtime = await createRuntime({ logKeySeed: new Uint8Array(32).fill(1), platformKeySeed: new Uint8Array(32).fill(2), adminToken: 'admin-token', autoKyb: true, autoPublish: true, publicBaseUrl: RELAY, logger: quiet as never, now: () => clock, registry: { fetchImpl: (async () => new Response('{}', { status: 500 })) as never } });
    app = buildApp(runtime);
    route = (input, init) => app.request(input as never, init);
    org = await makeOrg();
    await registerOrg(app, org);
    await portal(app, org, 'POST', '/v1/portal/escrow/deposits', { commitment_id: 'esc_demo_001', amount_usd_cents: 150000 });

    store = memoryMatcherStore({ relay: { baseUrl: RELAY, cursor: 0, witnessUrls: [] } });
    service = new MatcherService({ vault, omics, paths, store, relayUrl: RELAY, witnessUrls: ['https://witness.example/sth'], fetchImpl, logger: quiet as never, now: () => clock, maxStage2PerRun: 20 });
    await service.reloadLocalPolicy();
    await service.warmEngine();
    service.setModel(scriptedModel);
    service.setCounting({ submitAnonymousDapCount: async (profileId, demandId, result) => void counted.push({ profileId, demandId, status: result.matchStatus }) });
  }, 120_000);

  afterAll(async () => {
    await service?.dispose();
    await runtime?.close();
    await vault?.lock().catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('publishes four demands through the relay review', async () => {
    await deposit(org, `esc_${ids.egfr}`);
    expect((await submit(demand(org, { id: ids.egfr, keywords: ['metabolic', 'egfr', 'onco', 'registry'], criteria: egfrCriteria, probes, elm: egfrElm(), incentive: funded(ids.egfr), schema: { retention_days: 60 } }))).status).toBe('published');
    await deposit(org, `esc_${ids.age}`);
    expect((await submit(demand(org, { id: ids.age, ageMin: 30, ageMax: 40, keywords: ['thirties', 'asthma', 'spirometry', 'ventilation'], incentive: funded(ids.age) }))).status).toBe('published');
    await deposit(org, `esc_${ids.lab}`);
    expect((await submit(demand(org, { id: ids.lab, keywords: ['creatinine', 'renal', 'kidney', 'nephrology'], elm: buildElmLibrary({ id: 'lab', conditions: [], ageMinYears: 18, ageMaxYears: 80, labs: [{ loinc: '2160-0', min: 0.2, max: 1.2, unit: 'mg/dL' }] }), incentive: funded(ids.lab) }))).status).toBe('published');
    const beta = await makeOrg({ grade: 'B', org_name: 'Beta Research Ltd' });
    await registerOrg(app, beta);
    await deposit(beta, `esc_${ids.gradeB}`);
    const published = await submit(demand(beta, { id: ids.gradeB, keywords: ['beta', 'cohort', 'sodium', 'potassium'], incentive: funded(ids.gradeB) }), beta);
    expect(published.status).toBe('published');
    expect((await runtime.store.submissions.list()).map((record) => record.status)).toEqual(['published', 'published', 'published', 'published']);
  });

  it('refuses missing, malformed or unreadable policy before any fetch and never reuses a previous grant', async () => {
    const fetchSpy = vi.fn(fetchImpl);
    const gated = new MatcherService({ vault, omics, paths, store, relayUrl: RELAY, witnessUrls: [], fetchImpl: fetchSpy });
    try {
      expect(await vault.readPolicy()).toMatchObject({ global_defaults: { sync_enabled: false, participate_in_anonymous_counting: false } });
      await expect(readLocalPolicy(paths.policy, { required: true })).rejects.toThrow(/missing/);
      await expect(gated.syncGlobalDemands()).rejects.toThrow(/sync_enabled/);
      await writeFile(paths.policy, enabled);
      await gated.reloadLocalPolicy();
      await writeFile(paths.policy, 'policy_version: "1.0"\nglobal_defaults:\n  sync_enabled: "false"');
      await expect(gated.syncGlobalDemands()).rejects.toThrow(/invalid policy/);
      await expect(vault.readPolicy()).rejects.toThrow(/invalid policy/);
      await unlink(paths.policy);
      await expect(gated.syncGlobalDemands()).rejects.toThrow(/sync_enabled/);
      await writeFile(path.join(root, 'other.yaml'), enabled);
      await symlink(path.join(root, 'other.yaml'), paths.policy);
      await expect(gated.verifyLog()).rejects.toThrow(/unreadable/);
      await unlink(paths.policy);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await gated.dispose();
      await writeFile(paths.policy, enabled);
    }
  });

  it('does not advance the cursor past a failed vault write', async () => {
    const interrupted = vi.spyOn(vault, 'upsertSyncedDemand').mockRejectedValueOnce(new Error('failed write'));
    try {
      await expect(service.syncGlobalDemands()).rejects.toThrow('failed write');
      expect(store.current().relay.cursor).toBe(0);
      expect(store.current().relay.pinned?.log_key).toBe((await json<{ log_key: string }>(await app.request('/v1/keys'))).log_key);
    } finally { interrupted.mockRestore(); }
  });

  it('syncs, verifies every manifest locally, pins the keys and remembers the head', async () => {
    modelCalls.length = 0;
    const stats = await service.syncGlobalDemands();
    expect(stats).toEqual({ newDemands: 4, verifiedCount: 4, rejectedInvalidProofs: 0, revokedRemoved: 0 });
    const stored = await vault.listSyncedDemands();
    expect(stored.map((record) => record.demandId).sort()).toEqual(Object.values(ids).sort());
    expect(stored.every((record) => record.merkleVerified)).toBe(true);
    expect(stored.find((record) => record.demandId === ids.egfr)!.merkleLeafIndex).toBe(0);
    const pinned = await service.pinnedKeys();
    expect(pinned?.log_key).toBe((await json<{ log_key: string }>(await app.request('/v1/keys'))).log_key);
    // A second sync is incremental: nothing new, no pages beyond the first.
    expect(await service.syncGlobalDemands()).toMatchObject({ newDemands: 0, verifiedCount: 0, revokedRemoved: 0 });
  });

  it('separates rejected policy, hard failure, pending semantic terms and missing evidence', async () => {
    const { results, deferred, blocked } = await service.evaluatePendingBatch();
    expect(blocked).toBe(1);
    expect(deferred).toBe(2);
    expect(results).toHaveLength(1);
    expect(results.every(row => row.profileId === selfId)).toBe(true);
    expect(await vault.listMatchResults(fatherId)).toEqual([]);
    const age = resultOf(results, ids.age, selfId);
    expect(age).toMatchObject({ matchStatus: 'NO_MATCH', stage1Passed: false, policyVerdict: 'allowed', counted: false });
    expect(age.stage1).toMatchObject({ pruned: true, reason: expect.stringContaining('不满足') });
    expect(age.stage2).toBeUndefined();
    expect((await vault.getMatchResult(selfId, ids.age))!.dapReported).toBe(false);
    expect(await service.inspectDemand(ids.egfr, selfId)).toMatchObject({
      // This fixture inserts an isolated legacy index row and a three-byte
      // 'VCF'. Neither verifies sample identity or the original call.
      stage1: { verdict: 'INDETERMINATE', omics: { verdict: 'INDETERMINATE' } },
      stage2: { status: 'UNDETERMINED', modelUsed: false, tokensUsed: 0 }, match: null,
    });
    expect(await service.inspectDemand(ids.lab, selfId)).toMatchObject({ stage1: { verdict: 'INDETERMINATE' }, match: null });
    expect(await service.inspectDemand(ids.gradeB, selfId)).toMatchObject({ policy: { allowed: false, reasons: [expect.stringContaining('B 低于策略要求 A')] }, match: null });
    expect(await service.evaluateAllPending()).toEqual([]);
    await expect(service.evaluateDemand(selfId, ids.egfr)).rejects.toThrow(/尚未判定/);
    expect(modelCalls).toEqual([]);
    expect(counted).toEqual([]);
  });

  it('checks active identity before lookup and again after a switch, even when both profiles opted in', async () => {
    await vault.updateProfile(fatherId, { allowDemandMatching: true, allowAnonymousCount: true });
    const reads = vi.spyOn(vault, 'listFhirJson');
    try {
      await expect(service.evaluatePendingBatch(fatherId, { force: true })).rejects.toThrow(/当前档案/);
      await expect(service.inspectDemand(ids.lab, fatherId)).rejects.toThrow(/当前档案/);
      await expect(service.listOpportunities(fatherId)).rejects.toThrow(/当前档案/);
      await expect(service.dismissOpportunity(fatherId, ids.lab)).rejects.toThrow(/当前档案/);
      expect(reads).not.toHaveBeenCalled();
      await service.evaluatePendingBatch(undefined, { force: true });
      expect(reads.mock.calls.every(([id]) => id === selfId)).toBe(true);
      const probe = vi.spyOn(vault, 'highestProvenanceTier').mockImplementationOnce(async () => {
        vault.setActiveProfileId(fatherId);
        vault.setActiveProfileId(selfId);
        return 'Tier1';
      });
      try { await expect(service.evaluateDemand(selfId, ids.age)).rejects.toThrow(/会话/); }
      finally { probe.mockRestore(); }
      expect(await vault.listMatchResults(fatherId)).toEqual([]);
    } finally {
      reads.mockRestore();
      await vault.updateProfile(fatherId, { allowDemandMatching: false });
    }
    expect((await vault.getProfile(fatherId))!.allowAnonymousCount).toBe(false);
  });

  it('strictly rechecks the live policy and binds thresholds only to a stable profile ID', async () => {
    await writeFile(paths.policy, enabled + '  allowed_scenarios:\n    A_trial: true\n    B_rwd: false\n    C_longitudinal: true\n    D_compute: true\n');
    const blocked = await service.evaluatePendingBatch(selfId, { force: true });
    expect(blocked.blocked).toBe(4);
    expect(blocked.results).toEqual([]);
    expect(await service.inspectDemand(ids.egfr)).toMatchObject({ policy: { allowed: false, reasons: [expect.stringContaining('场景 B_rwd')] }, match: null });
    await writeFile(paths.policy, 'policy_version: "1.0"\nglobal_defaults:\n  sync_enable: true\n');
    await service.loadPolicyLenient();
    expect(service.policyProblem()?.issues.join(' ')).toContain('sync_enable');
    await expect(service.evaluateAllPending()).rejects.toThrow(/invalid policy.yaml/);
    const fixed = (threshold: number) => enabled + `profile_overrides:\n  ${selfId}:\n    preferred_match_score_threshold: ${threshold}\n  prf_unknown:\n    min_org_trust_grade: "B"\n`;
    await writeFile(paths.policy, fixed(0.99));
    await service.reloadLocalPolicy();
    expect(service.policyProblem()).toBeUndefined();
    const effective = await service.effectivePolicyFor({ profileId: selfId, displayName: '本人', relationship: 'self' });
    expect(effective).toMatchObject({ overrideKey: selfId, preferred_match_score_threshold: 0.99, min_org_trust_grade: 'A' });
    await writeFile(paths.policy, fixed(0.9));
    expect((await service.effectivePolicyFor((await vault.getProfile(selfId))!)).preferred_match_score_threshold).toBe(0.9);
    expect(await service.listOpportunities(selfId)).toEqual([]);
  });

  it('refuses a relay that changed its keys or rewound its log, and stores nothing from it', async () => {
    const before = (await vault.listSyncedDemands()).length;
    const keys = await service.pinnedKeys();
    // Same keys, an empty log: the head went backwards.
    const rewound = await createRuntime({ logKeySeed: new Uint8Array(32).fill(1), platformKeySeed: new Uint8Array(32).fill(2), adminToken: 'x', autoKyb: true, autoPublish: true, publicBaseUrl: RELAY, logger: quiet as never, now: () => clock, registry: { fetchImpl: (async () => new Response('{}', { status: 500 })) as never } });
    const rewoundApp = buildApp(rewound);
    route = (input, init) => rewoundApp.request(input as never, init);
    await expect(service.syncGlobalDemands()).rejects.toBeInstanceOf(RelayTrustError);
    await expect(service.syncGlobalDemands()).rejects.toMatchObject({ code: 'head_rewound' });
    await rewound.close();
    // Different keys: refused before a single manifest is looked at.
    const swapped = await createRuntime({ logKeySeed: new Uint8Array(32).fill(9), platformKeySeed: new Uint8Array(32).fill(9), adminToken: 'x', autoKyb: true, autoPublish: true, publicBaseUrl: RELAY, logger: quiet as never, now: () => clock, registry: { fetchImpl: (async () => new Response('{}', { status: 500 })) as never } });
    route = (input, init) => buildApp(swapped).request(input as never, init);
    await expect(service.syncGlobalDemands()).rejects.toMatchObject({ code: 'key_change' });
    await swapped.close();
    route = (input, init) => app.request(input as never, init);
    expect(await service.pinnedKeys()).toEqual(keys);
    expect(await vault.listSyncedDemands()).toHaveLength(before);
    expect((await service.syncGlobalDemands()).verifiedCount).toBe(0);
  });

  it('blocks a demand whose proof did not verify when the policy demands a verified log', async () => {
    const record = (await vault.getSyncedDemand(ids.lab))!;
    await vault.upsertSyncedDemand({ ...record, merkleVerified: false });
    const { results, blocked } = await service.evaluatePendingBatch(selfId, { force: true });
    expect(blocked).toBe(2);
    expect(results.find(row => row.demandId === ids.lab)).toBeUndefined();
    expect(results.find(row => row.demandId === ids.age)?.policyVerdict).toBe('allowed');
    expect(await service.inspectDemand(ids.lab, selfId)).toMatchObject({ policy: { allowed: false }, match: null });
    await vault.upsertSyncedDemand(record);
    expect(await service.inspectDemand(ids.lab, selfId)).toMatchObject({ policy: { allowed: true }, match: null });
    expect(counted).toEqual([]);
  });

  it('removes a revoked demand and its results on the next sync', async () => {
    const revoked = await json<{ demand_id: string; status: string }>(await portal(app, org, 'POST', `/v1/portal/demands/${ids.egfr}/revoke`));
    expect(revoked).toMatchObject({ demand_id: ids.egfr, status: 'revoked' });
    expect(await service.syncGlobalDemands()).toMatchObject({ revokedRemoved: 1, verifiedCount: 0 });
    expect(await vault.getSyncedDemand(ids.egfr)).toBeUndefined();
    expect((await vault.listMatchResults(selfId)).map((result) => result.demandId).sort()).toEqual([ids.age]);
    expect(await service.listOpportunities(selfId)).toEqual([]);
    expect(await service.inspectDemand(ids.egfr, selfId)).toBeUndefined();
  });

  it('inspects a demand with the policy verdict and Stage 1 replayed', async () => {
    const detail = (await service.inspectDemand(ids.lab, selfId)) as { verified: boolean; policy: { allowed: boolean }; stage1: { statements: Array<{ name: string; tri: string; reason?: string }> }; match: { matchStatus: string } };
    expect(detail.verified).toBe(true);
    expect(detail.policy.allowed).toBe(true);
    expect(detail.stage1.statements.find((statement) => statement.name === 'LabInRange_2160_0')).toMatchObject({ tri: 'INDETERMINATE', reason: '未记录化验 2160-0' });
    expect(detail.match).toBeNull();
  });

  it('compares the relay head with witnesses', async () => {
    witnessCalls.length = 0;
    const check = await service.verifyLog();
    expect(check).toMatchObject({ consistent: true, treeSize: 4, witnessAgreements: 1, witnessDisagreements: 0, problems: [] });
    expect(witnessCalls).toHaveLength(1);
    service.configure({ baseUrl: RELAY, witnessUrls: ['https://witness.example/sth', 'https://witness.example/evil/sth'] });
    const split = await service.verifyLog();
    expect(split).toMatchObject({ consistent: false, witnessAgreements: 1, witnessDisagreements: 1 });
    expect(split.problems[0]).toContain('疑似分叉');
    expect((await service.verifyLog()).treeSize).toBe(4);
  });

  it('never spends the notification budget on unresolved results and expires daily verdicts', async () => {
    // Bring the matched demand back by re-publishing under a new id.
    const two = 'dmd_2026_egfr_cohort_two';
    await deposit(org, `esc_${two}`);
    const again = await submit(demand(org, { id: two, keywords: ['second', 'replicate', 'validation', 'europewide', 'onco'], criteria: egfrCriteria, probes, elm: egfrElm(), incentive: funded(two), schema: { retention_days: 61 } }));
    expect(again.status).toBe('published');
    await service.syncGlobalDemands();
    const batch = await service.evaluatePendingBatch(selfId);
    expect(batch.deferred).toBeGreaterThan(0);
    expect(await service.listOpportunities(selfId)).toEqual([]);
    await expect(service.markNotified([again.demand_id])).rejects.toThrow(/未授权/);
    expect(store.current().notifications).toBeUndefined();
    clock = new Date(2026, 11, 21, 9, 0);
    // A new measurement day invalidates even unchanged prior age-based results.
    expect(await service.currentMatch(selfId, (await vault.getSyncedDemand(ids.age))!)).toBeUndefined();
  });

  it('uses no model even when an old budget and model are installed, including retries', async () => {
    for (const suffix of ['a', 'b', 'c']) {
      const analytes: Record<string, { text: string; words: string[] }> = { a: { text: 'Sodium 138 within range', words: ['cap', 'sodium', 'alpha'] }, b: { text: 'Potassium 4.1 within range', words: ['sweep', 'potassium', 'bravo'] }, c: { text: 'Chloride 102 within range', words: ['budget', 'chloride', 'charlie'] } };
      await deposit(org, `esc_cap_${suffix}`);
      const published = await submit(demand(org, { id: `dmd_2026_cap_${suffix}_demo`, keywords: analytes[suffix]!.words, criteria: [{ type: 'inclusion', text: analytes[suffix]!.text }], elm: buildElmLibrary({ id: `cap_${suffix}`, conditions: [], ageMinYears: 18, ageMaxYears: 80 }), incentive: funded(`cap_${suffix}`) }));
      expect(published.status).toBe('published');
    }
    await service.syncGlobalDemands();
    const narrow = new MatcherService({ vault, omics, paths, store, relayUrl: RELAY, witnessUrls: [], fetchImpl, logger: quiet as never, now: () => clock, maxStage2PerRun: 2 });
    await narrow.reloadLocalPolicy();
    await narrow.warmEngine();
    narrow.setModel(scriptedModel);
    try {
      for (const force of [false, false, true]) {
        const batch = await narrow.evaluatePendingBatch(selfId, { force });
        expect(batch.deferred).toBeGreaterThanOrEqual(3);
        expect(batch.results.every(row => !row.stage2?.modelUsed)).toBe(true);
      }
      expect(modelCalls).toHaveLength(0);
      expect(counted).toHaveLength(0);
    } finally { await narrow.dispose(); }
  });

  it('verifies a manifest proof against a tree head directly', async () => {
    const sth = runtime.tlog.currentSth();
    const manifest = (await vault.getSyncedDemand(ids.age))!.manifest as unknown as DemandManifest;
    const pinned = (await service.pinnedKeys())!;
    const logKey = Uint8Array.from(Buffer.from(pinned.log_key, 'base64url'));
    const ageManifest = { ...manifest, transparency_proof: { ...manifest.transparency_proof, inclusion_audit_path: [] } };
    expect(service.verifyManifestProof(ageManifest as unknown as Record<string, unknown>, sth, logKey)).toMatchObject({ ok: false });
    const synced = (await vault.listSyncedDemands()).find((record) => record.demandId === 'dmd_2026_egfr_cohort_two')!;
    expect(service.verifyManifestProof(synced.manifest, JSON.parse((synced.manifest as { transparency_proof: { signed_tree_head: string } }).transparency_proof.signed_tree_head), logKey)).toEqual({ ok: true });
    const audit = await vault.listAuditEvents(200);
    expect(audit.some((event) => event.eventType === 'DEMANDS_SYNCED')).toBe(true);
    expect(audit.some((event) => event.eventType === 'MATCH_EVALUATED' && event.actor === 'matcher')).toBe(true);
    expect(audit.some((event) => event.eventType === 'MATCH_BLOCKED_BY_POLICY')).toBe(true);
  });

  it('rechecks negatives, incomplete criteria and deletions without counting or affecting another profile', async () => {
    const demandId = 'fixture_incremental_threshold';
    const expiresAt = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const manifest = {
      demand_id: demandId, scenario_type: 'A_trial', expires_at: expiresAt, min_provenance_tier: 'Tier3',
      publisher: { org_id: 'fixture', kyb_trust_grade: 'A' }, requested_data_schema: {},
      value_proposition: { economic_incentive: { enabled: false } }, title: { en: 'Fixture' },
      eligibility: { stage1_cql_elm: buildElmLibrary({ id: 'incremental', conditions: [], labs: [{ loinc: '98765-4', min: 10 }] }),
        stage1_omics_probes: { logic_operator: 'AND', clauses: [] }, stage2_llm_criteria: [] },
    };
    const save = (n: number, value: number) => vault.upsertFhirResource(selfId, createNumericObservation({
      id: 'incremental-' + n, loincCode: '98765-4', loincDisplay: 'Synthetic',
      subject: { reference: 'Patient/' + vault.patientResource(selfId)!.id },
      effectiveDateTime: '2026-09-0' + n + 'T00:00:00Z', value, unit: 'mg/dL',
    }), att, 'Tier2');
    const revision = vault.measurements.inputRevision(fatherId);
    await vault.upsertSyncedDemand({ demandId, manifest, merkleLeafIndex: 22, merkleVerified: true, scenarioType: 'A_trial', expiresAt });
    const find = async (force = false) => (await service.evaluateAllPending(selfId, { force })).find(v => v.demandId === demandId)?.matchStatus;
    await save(1, 3);
    expect(await find()).toBe('NO_MATCH');
    expect(await find()).toBeUndefined();
    const uid = await save(2, 15);
    // A transient timeout on the new facts invalidates the old negative.
    // The next ordinary sweep, without force, must still have work to do.
    const interrupted = vi.spyOn(CqlEngine.prototype, 'execute').mockResolvedValue({
      id: 1, ok: false, timedOut: true, error: 'simulated timeout',
    });
    try {
      const incomplete = await service.evaluatePendingBatch(selfId);
      expect(incomplete.deferred).toBeGreaterThanOrEqual(1);
      expect(incomplete.results.some(r => r.demandId === demandId)).toBe(false);
      expect(await service.currentMatch(selfId,(await vault.getSyncedDemand(demandId))!)).toBeUndefined();
      expect((await vault.listAuditEvents(100, selfId)).some(e => e.eventType === 'MATCH_RETRY_PENDING' &&
        (e.payload as {demandId?:string}).demandId === demandId && (e.payload as {timedOut?:boolean}).timedOut)).toBe(true);
    } finally { interrupted.mockRestore(); }
    expect(await find()).toBeUndefined();
    expect(await find(true)).toBeUndefined();
    expect(await service.inspectDemand(demandId, selfId)).toMatchObject({ stage1: { verdict: 'PASS' }, match: null, stage2: { status: 'UNDETERMINED' } });
    expect((await service.listOpportunities(selfId)).some(v => v.match.demandId === demandId)).toBe(false);
    await expect(service.dismissOpportunity(selfId, demandId)).rejects.toThrow(/当前匹配/);
    await vault.deleteFhirResource(uid);
    expect((await service.inspectDemand(demandId, selfId))?.match).toBeNull();
    expect(await find()).toBe('NO_MATCH');
    expect(await find(true)).toBe('NO_MATCH');
    expect((await vault.getMatchResult(selfId, demandId))?.userDismissed).toBe(false);
    expect(counted).toHaveLength(0);
    expect(vault.measurements.inputRevision(fatherId)).toBe(revision);
  });

});
