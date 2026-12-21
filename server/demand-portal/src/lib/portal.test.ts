/**
 * The portal's logic layer against a real, in-process relay: onboarding with
 * keys made in the client, compile → submit → review report, log verification,
 * the feasibility view, and the drop box (decrypt locally, audit, ack, return
 * of results). The pages call exactly these methods.
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntime, quietLogger, startRelayServer, type RelayRuntime } from '@lifemesh/blind-relay';
import { blindVoucherSecret, newVoucherSecret, voucherKeyPairFromPublic } from '@lifemesh/dsh-health-core/crypto/blind-voucher';
import { fromBase64Url, generateHpkeKeyPair, hpkePublicKeyToBase64Url, openDrop, sealDrop, sha256, toHex } from '@lifemesh/dsh-health-core/crypto';
import type { FeasibilityEstimate } from '@lifemesh/dsh-health-core/contracts';
import { auditIdentifiers, summarisePlaintext } from './mailbox.ts';
import { draftHints, newDraft, newDraftId, type DemandDraft } from './demands.ts';
import { RelayError } from './relay.ts';
import { openStore } from './storage.ts';
import { Portal, type PortalStores } from './state.ts';
import { backupText, parseBackup, type OrgProfile } from './wallet.ts';

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const profile: OrgProfile = {
  orgName: 'Global Oncology Research Consortium',
  orgType: 'research_institute',
  kybTrustGrade: 'A',
  contact: 'research@example.org',
  ethics: { irb_or_ec_id: 'IRB-2026-0412', issuing_board: 'Central Ethics Committee', dua_sha256: 'a'.repeat(64), dua_url: 'https://example.org/dua.pdf' },
};

const memoryStores = async (suffix = ''): Promise<PortalStores> => ({ wallet: await openStore(`wallet${suffix}`), drafts: await openStore(`drafts${suffix}`), submissions: await openStore(`submissions${suffix}`), settings: await openStore(`settings${suffix}`) });

let runtime: RelayRuntime;
let relay: { url: string; close: () => Promise<void> };
let portal: Portal;

beforeAll(async () => {
  // A fixed port, because chunk upload URLs are minted from the relay's public base URL.
  const port = await new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(chosen));
    });
  });
  runtime = await createRuntime({ autoKyb: true, autoPublish: true, logger: quietLogger, publicBaseUrl: `http://127.0.0.1:${port}` });
  relay = await startRelayServer(runtime, { port });
  portal = new Portal(await memoryStores());
  await portal.load();
  await portal.setRelayUrl(relay.url);
});
afterAll(async () => {
  await relay.close();
});

const json = async (response: Response): Promise<unknown> => (await response.json()) as unknown;
const post = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** What the DSH plugin does on the user's side: seal to the organisation, blind a voucher, upload, commit. */
async function clientDelivers(demandId: string, plaintext: Uint8Array): Promise<{ dropId: string; receiptToken: string; returnKeys: Awaited<ReturnType<typeof generateHpkeKeyPair>> }> {
  const returnKeys = await generateHpkeKeyPair();
  const dropId = `drp_${randomBytes(16).toString('hex')}`;
  const wallet = portal.snapshot.wallet!;
  const sealed = await sealDrop(plaintext, fromBase64Url(wallet.hpkePublicKey), { demandId, dropId, returnChannelPubkey: hpkePublicKeyToBase64Url(returnKeys.publicKeyRaw), ttlExpiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  const info = (await json(await fetch(`${relay.url}/v1/vouchers/keys/20000`))) as { denomination_id: string; amount_usd_cents: number; public_key_spki_der: string };
  const blinded = blindVoucherSecret(info.denomination_id, info.amount_usd_cents, newVoucherSecret(), voucherKeyPairFromPublic(info));
  const init = (await json(await post(`${relay.url}/v1/dropbox/init`, { demand_id: demandId, drop_id: dropId, chunk_count: sealed.chunks.length, total_ciphertext_bytes: sealed.envelope.total_ciphertext_bytes, blinded_voucher_req: blinded.request }))) as { upload_urls: string[]; drop_receipt_token: string };
  for (const [index, chunk] of sealed.chunks.entries()) {
    const put = await fetch(init.upload_urls[index]!, { method: 'PUT', body: chunk as unknown as BodyInit });
    expect(put.status).toBe(200);
  }
  const commit = await post(`${relay.url}/v1/dropbox/${dropId}/commit`, { hpke_envelope_json: sealed.envelope }, { 'x-drop-receipt-token': init.drop_receipt_token });
  expect(commit.status, await commit.clone().text()).toBe(200);
  return { dropId, receiptToken: init.drop_receipt_token, returnKeys };
}

function fill(draft: DemandDraft, patch: Partial<DemandDraft>): DemandDraft {
  return { ...draft, ...patch };
}

const egfrText = '纳入标准：\n- 年龄 18 岁到 60 岁的 2 型糖尿病患者\n- EGFR exon 19 del 或 L858R 突变\n排除标准：\n- 既往接受过 EGFR 抑制剂治疗';

describe('demand portal', () => {
  let walletId: string;
  let egfrDraft: DemandDraft;
  let egfrDemandId: string;

  it('checks the relay and pins its keys on first contact', async () => {
    const health = await portal.checkRelay();
    expect(health).toMatchObject({ ok: true, treeSize: 0 });
    expect(portal.snapshot.settings.pinnedKeys).toMatchObject({ log_id: 'lifemesh-tlog-2026' });
    expect(portal.snapshot.settings.pinnedKeys!.log_key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expect(portal.setRelayUrl('ftp://relay.example.org')).rejects.toThrow(/http\(s\)/);
    const unreachable = new Portal(await memoryStores('unreachable'));
    await unreachable.load();
    await unreachable.setRelayUrl('http://127.0.0.1:9');
    await expect(unreachable.checkRelay()).rejects.toThrow();
    expect(unreachable.snapshot.relayHealth?.ok).toBe(false);
  });

  it('onboards an organisation with keys generated in the client and passes KYB', async () => {
    const wallet = await portal.createWallet(profile);
    walletId = wallet.orgId;
    expect(wallet.orgId).toMatch(/^did:key:z6Mk[A-HJ-NP-Za-km-z1-9]{44}$/);
    expect(fromBase64Url(wallet.seed)).toHaveLength(32);
    expect(fromBase64Url(wallet.hpkePrivateKey)).toHaveLength(32);
    expect(fromBase64Url(wallet.hpkePublicKey)).toHaveLength(32);
    expect(await portal.submitKyb()).toEqual({ org_id: wallet.orgId, status: 'verified' });
    expect(await runtime.store.orgs.get(wallet.orgId)).toMatchObject({ org_name: profile.orgName, org_type: 'research_institute', kyb_trust_grade: 'A', hpke_x25519_pubkey: wallet.hpkePublicKey, status: 'verified', contact: 'research@example.org' });
    expect(portal.snapshot.settings.kybStatus).toBe('verified');
    // Nothing but the did, the HPKE public key and signatures left the client: the relay has no seed.
    expect(JSON.stringify(await runtime.store.orgs.get(wallet.orgId))).not.toContain(wallet.seed);
    // A backup restores the same identity on another device (a fresh store), keys included.
    const backup = parseBackup(backupText(wallet));
    expect(backup).toEqual({ seed: wallet.seed, hpkePrivateKey: wallet.hpkePrivateKey, did: wallet.orgId });
    const elsewhere = new Portal(await memoryStores('elsewhere'));
    await elsewhere.load();
    const restored = await elsewhere.restoreWallet(profile, backup);
    expect(restored).toMatchObject({ orgId: wallet.orgId, seed: wallet.seed, hpkePrivateKey: wallet.hpkePrivateKey, hpkePublicKey: wallet.hpkePublicKey });
    await expect(elsewhere.restoreWallet(profile, { seed: backup.seed, did: 'did:key:z6MkhaXingAnotherIdentityForThisTest0000000' })).rejects.toThrow(/不匹配/);
    await expect(elsewhere.restoreWallet(profile, { seed: 'short' })).rejects.toThrow(/32 字节/);
    // And the same browser keeps the wallet across reloads.
    const reloaded = new Portal(await memoryStores());
    await reloaded.load();
    expect(reloaded.snapshot.wallet).toEqual(wallet);
  });

  it('takes a draft through compile → hints → submit → published, and proves it is in the log', async () => {
    egfrDraft = await portal.createDraft('B_rwd', {
      titleEn: 'Multi-centre EGFR-mutant diabetes cohort',
      titleZh: '多中心 EGFR 突变糖尿病队列',
      summary: 'Retrospective study of EGFR-mutant type 2 diabetes patients; a targeted sequencing slice around EGFR is requested.',
      clinicalBenefit: 'Feasibility of a real-world EGFR-mutant metabolic cohort',
      eligibilityText: egfrText,
      omicsRegions: 'chr7:55019017-55211628',
      slug: 'portal_egfr_cohort_01',
    });
    const beforeCompile = portal.hintsOf(egfrDraft);
    expect(beforeCompile).toContainEqual({ level: 'error', text: expect.stringMatching(/请编译入排标准/) });
    await expect(portal.submitDraft(egfrDraft.id)).rejects.toThrow(/请编译入排标准/);

    const answer = await portal.compile(egfrDraft.id);
    expect(answer.audit).toEqual({ rejected: [], manual: [] });
    expect(JSON.stringify(answer.stage1_cql_elm)).toContain('E11.9');
    expect(answer.stage1_omics_probes.clauses.map((clause) => clause.gene_symbol)).toContain('EGFR');
    expect(answer.stage2_llm_criteria.map((criterion) => criterion.type)).toEqual(['inclusion', 'inclusion', 'exclusion']);
    egfrDraft = portal.draft(egfrDraft.id);
    expect(egfrDraft.compiled?.sourceText).toBe(egfrText);
    expect(portal.hintsOf(egfrDraft).filter((hint) => hint.level === 'error')).toEqual([]);
    // The hints catch, before submission, what the relay's R2 would send back.
    const tooWide = portal.manifestOf(fill(egfrDraft, { omicsRegions: 'chr7:1-999999999' }));
    expect(draftHints(fill(egfrDraft, { omicsRegions: 'chr7:1-999999999' }), tooWide)).toContainEqual({ level: 'error', text: expect.stringMatching(/50 Mb/) });
    expect(draftHints(fill(egfrDraft, { omicsRegions: 'EGFR gene' }), portal.manifestOf(fill(egfrDraft, { omicsRegions: 'EGFR gene' })))).toContainEqual({ level: 'error', text: expect.stringMatching(/区段格式/) });
    expect(draftHints(fill(egfrDraft, { incentiveEnabled: true, perParticipantUsdCents: undefined, maxParticipantsFunded: undefined, escrowCommitmentId: '' }), portal.manifestOf(egfrDraft))).toContainEqual({ level: 'error', text: expect.stringMatching(/托管承诺/) });
    expect(draftHints(newDraft('A_trial'), portal.manifestOf(newDraft('A_trial')))).toContainEqual({ level: 'error', text: expect.stringMatching(/注册号/) });
    expect(draftHints(newDraft('D_compute'), portal.manifestOf(newDraft('D_compute')))).toContainEqual({ level: 'error', text: expect.stringMatching(/分析脚本/) });
    // … and a saved draft with such a problem cannot be submitted from the portal at all.
    const longitudinal: DemandDraft = { ...newDraft('C_longitudinal'), wearableMetrics: ['resting_hr'] };
    const request = portal.manifestOf(longitudinal);
    expect(request.requested_data_schema).toMatchObject({ fhir_resource_types: [], wearable_metrics: ['resting_hr'] });
    expect(draftHints(longitudinal, request).some(h => h.text.includes('至少选择'))).toBe(false);
    const unsupported = { ...longitudinal, wearableMetrics: ['example.sensor.balance'] };
    expect(draftHints(unsupported, portal.manifestOf(unsupported)).some(h => h.level === 'error' && h.text.includes('wearable_metrics'))).toBe(true);
    const stale = { ...egfrDraft, eligibilityText: 'changed' };
    expect(draftHints(stale, portal.manifestOf(stale))).toContainEqual({ level: 'error', text: expect.stringMatching(/重新编译/) });
    const tooWideDraft = await portal.saveDraft(fill(structuredClone(egfrDraft), { id: newDraftId(), slug: 'portal_egfr_too_wide_01', omicsRegions: 'chr7:1-999999999' }));
    await expect(portal.submitDraft(tooWideDraft.id)).rejects.toThrow(/50 Mb/);
    expect(await runtime.store.submissions.getByDemandId(portal.manifestOf(tooWideDraft).demand_id)).toBeUndefined();

    const entry = await portal.submitDraft(egfrDraft.id);
    expect(entry.status, JSON.stringify(entry.review)).toBe('published');
    expect(entry.manifest?.crypto.platform_ed25519_signature).not.toBe('');
    egfrDemandId = entry.demandId;
    expect(egfrDemandId).toBe('dmd_' + new Date().getUTCFullYear() + '_portal_egfr_cohort_01');
    expect(entry.manifest?.publisher).toMatchObject({ org_id: walletId, org_type: 'research_institute', kyb_trust_grade: 'A' });
    expect(entry.manifest?.requested_data_schema.omics_slice_spec).toEqual({ mode: 'targeted_vcf_regions', regions_grch38: ['chr7:55019017-55211628'], strip_vcf_sample_headers: true });
    expect(entry.manifest?.eligibility.stage1_omics_probes.clauses[0]).toMatchObject({ probe_id: 'probe_1', gene_symbol: 'EGFR' });
    expect(portal.snapshot.submissions[egfrDemandId]).toEqual(entry);
    // The leaf in the log is this manifest, under a head that still chains to the newest one.
    const verification = await portal.verifyInLog(egfrDemandId);
    expect(verification).toEqual({ ok: true, reasons: [], latestTreeSize: expect.any(Number) });
    // A tampered copy does not verify.
    const forged = { ...entry.manifest!, title: { en: 'Something else entirely' } } as typeof entry.manifest;
    expect((await portal.client.verifyInLog(forged!, portal.snapshot.settings.pinnedKeys)).ok).toBe(false);
    // Persisted history survives a reload.
    const reloaded = new Portal(await memoryStores());
    await reloaded.load();
    expect(Object.keys(reloaded.snapshot.submissions)).toEqual([egfrDemandId]);
    expect(Object.keys(reloaded.snapshot.drafts)).toEqual(expect.arrayContaining([egfrDraft.id]));
  });

  it("shows the relay's rejection for a re-identification probe, with the review trail", async () => {
    const probe = await portal.createDraft('B_rwd', {
      titleEn: 'Single-year asthma prevalence check',
      summary: 'Prevalence of asthma in adults of one exact age, with contact details for follow-up.',
      clinicalBenefit: 'Public health planning',
      eligibilityText: 'Inclusion Criteria:\n- Age 47 to 47 years\n- Adults with asthma\n- Patients living in postal code 100101',
      omicsSliceMode: 'none',
      slug: 'portal_exact_age_probe_01',
    });
    const answer = await portal.compile(probe.id);
    const drafted = portal.draft(probe.id);
    const errors = portal.hintsOf(drafted).filter((hint) => hint.level === 'error');
    expect(errors.length).toBeGreaterThan(0);
    await expect(portal.submitDraft(probe.id)).rejects.toThrow(/尚未就绪/);
    // Pushed through anyway (the way an API client would): the relay's R3 rejects it and the portal shows why.
    const pushed = await portal.client.submitDemand(portal.manifestOf(drafted));
    expect(pushed.status, JSON.stringify(pushed.review)).toBe('rejected');
    const r3 = pushed.review!.decisions.find((decision) => decision.rule === 'R3')!;
    expect(r3.outcome).toBe('reject');
    expect(r3.reasons.join(' ')).toMatch(/年龄|出生日期|精确/);
    const entry = await portal.refreshSubmission(pushed.demand_id);
    expect(entry.status).toBe('rejected');
    expect(entry.review?.decisions.map((decision) => decision.rule)).toEqual(['SCHEMA', 'R1', 'R3', 'R2', 'R5', 'R4', 'R6']);
    expect(answer.warnings.join(' ')).toMatch(/跨度不足/);
  });

  it('brings a returned demand back under the same id once edited', async () => {
    const draft = await portal.createDraft('B_rwd', {
      titleEn: 'Identifiable emergency care outcomes registry',
      summary: 'Outcomes of emergency care episodes with full identifiers for linkage.',
      clinicalBenefit: 'Emergency care quality',
      eligibilityText: 'Inclusion Criteria:\n- Age 30 到 70 岁的高血压患者',
      omicsSliceMode: 'none',
      deidentificationPreset: 'patient_initiated_identifiable_trial',
      slug: 'portal_identifiable_preset_01',
    });
    const manifest = portal.manifestOf(draft);
    // Hints catch this too; sent directly to exercise the relay's return-for-edit path.
    expect(draftHints(draft, manifest).some((hint) => hint.level === 'error' && /仅限患者主动发起/.test(hint.text))).toBe(true);
    const returned = await portal.client.submitDemand(manifest);
    expect(returned.status).toBe('returned');
    expect(returned.review!.decisions.find((decision) => decision.rule === 'R2')!.reasons.join(' ')).toMatch(/可识别数据预设仅限/);
    const fixed = await portal.saveDraft(fill(draft, { deidentificationPreset: 'hipaa_safe_harbor' }));
    await portal.compile(fixed.id);
    const resubmitted = await portal.submitDraft(fixed.id);
    expect(resubmitted.demandId).toBe(returned.demand_id);
    expect(resubmitted.status).toBe('published');
    expect((await portal.client.submission(returned.demand_id)).submission.review_history?.length).toBe(1);
  });

  it('shows feasibility only as the relay stored it — and never a number under the k threshold', async () => {
    expect(await portal.feasibility(egfrDemandId)).toMatchObject({ state: 'pending' });
    const ok: FeasibilityEstimate = {
      demand_id: egfrDemandId,
      batch_completed_at: new Date().toISOString(),
      privacy_guarantee: { protocol: 'IETF-DAP-Prio3+OpenDP', epsilon: 0.5, k_threshold: 20 },
      estimated_cohort: { status: 'ok', high_match_total_range: [145, 165], by_provenance_tier: { tier1_verified_range: [40, 52], tier2_corroborated_range: [80, 90], tier3_self_reported_range: [20, 28] }, partial_match_actionable_range: [300, 340] },
    };
    await runtime.store.feasibility.put({ demand_id: egfrDemandId, estimate: ok, stored_at: new Date().toISOString() });
    const view = await portal.feasibility(egfrDemandId);
    expect(view).toMatchObject({ state: 'estimate', headline: '145 ~ 165', privacy: { epsilon: 0.5, k_threshold: 20 } });
    expect(view.state === 'estimate' && view.ranges.map((range) => range.label)).toEqual(['高匹配合计', 'Tier 1 · 金标准', 'Tier 2 · 可信旁证', 'Tier 3 · 自述', '部分匹配 · 可行动']);
    await runtime.store.feasibility.put({ demand_id: egfrDemandId, estimate: { ...ok, estimated_cohort: { status: 'below_k_threshold', display: '< 20 (受 k-匿名隐私保护)' } }, stored_at: new Date().toISOString() });
    expect(await portal.feasibility(egfrDemandId)).toMatchObject({ state: 'below_threshold', headline: '< 20 (受 k-匿名隐私保护)' });
  });

  it('lists, decrypts and audits a drop locally, acknowledges it, and returns an encrypted report only the client can open', async () => {
    const draft = await portal.createDraft('B_rwd', {
      titleEn: 'Compensated longitudinal glycaemic variability panel',
      summary: 'Paid collection of continuous glucose monitoring summaries with observations.',
      clinicalBenefit: 'Glycaemic variability research',
      eligibilityText: 'Inclusion Criteria:\n- Age 40 到 65 岁的 2 型糖尿病患者',
      omicsSliceMode: 'none',
      fhirResourceTypes: ['Patient', 'Observation'],
      incentiveEnabled: true,
      perParticipantUsdCents: 20000,
      maxParticipantsFunded: 3,
      escrowCommitmentId: 'esc_portal_0001',
      slug: 'portal_glycaemic_panel_01',
    });
    // R4: without escrow the demand is suspended; the portal locks the funds and the same demand goes through.
    await portal.compile(draft.id);
    const noEscrow = await portal.submitDraft(draft.id);
    expect(noEscrow.status).toBe('suspended');
    expect(noEscrow.review?.decisions.find((decision) => decision.rule === 'R4')!.reasons.join(' ')).toMatch(/托管资金不足|托管承诺/);
    expect(await portal.client.depositEscrow('esc_portal_0001', 20000 * 3 * 1.25)).toEqual({ commitment_id: 'esc_portal_0001', locked_usd_cents: 75000 });
    const entry = await portal.submitDraft(draft.id);
    expect(entry.status).toBe('published');
    expect(entry.demandId).toBe(noEscrow.demandId);

    const payload = {
      econsent: { grant_id: 'gnt_1', demand_id: entry.demandId, scenario_type: 'B_rwd', payload_sha256: 'x', signed_at: new Date().toISOString() },
      bundle: {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { resource: { resourceType: 'Patient', id: 'pseudonym-7f3a', gender: 'female', birthDate: '1981-03-04', identifier: [{ system: 'urn:lifemesh:pseudonym', value: 'pseudonym-7f3a' }] } },
          { resource: { resourceType: 'Observation', status: 'final', code: { text: 'HbA1c' }, valueQuantity: { value: 6.8, unit: '%' }, effectiveDateTime: '2026-03-04T08:00:00Z' } },
        ],
      },
    };
    const plaintext = enc(JSON.stringify(payload));
    const delivered = await clientDelivers(entry.demandId, plaintext);
    const listings = await portal.listDrops(entry.demandId);
    expect(listings).toHaveLength(1);
    expect(listings[0]).toMatchObject({ drop_id: delivered.dropId, status: 'committed' });
    expect(listings[0]!.chunk_download_urls).toHaveLength(1);

    const opened = await portal.openDrop(listings[0]!);
    expect(opened.kind).toBe('drop');
    expect(dec(opened.plaintext)).toBe(dec(plaintext));
    expect(opened.payloadSha256).toBe(toHex(sha256(plaintext)));
    expect(opened.econsent).toMatchObject({ demand_id: entry.demandId, scenario_type: 'B_rwd' });
    expect(opened.bundle).toEqual({ resourceType: 'Bundle', bundleType: 'collection', entryCount: 2, resourceTypes: { Patient: 1, Observation: 1 }, provenanceTiers: {} });
    // The de-identification audit names exactly the identifiers a Safe Harbor bundle must not carry.
    expect(opened.identifierFindings.map((finding) => finding.identifier)).toEqual(['精确出生日期（1981-03-04）', '精确日期（2026-03-04T08:00:00Z）']);
    expect(opened.preview).toContain('pseudonym-7f3a');
    // With the identifiers gone (year-only birth date, no finer dates), the same bundle audits clean.
    const clean = {
      ...payload,
      bundle: {
        ...payload.bundle,
        entry: [{ resource: { ...payload.bundle.entry[0]!.resource, birthDate: '1981' } }, { resource: { resourceType: 'Observation', status: 'final', code: { text: 'HbA1c' }, valueQuantity: { value: 6.8, unit: '%' } } }],
      },
    };
    expect(summarisePlaintext(enc(JSON.stringify(clean))).findings).toEqual([]);
    // Names, contacts, addresses and external record numbers are all flagged.
    expect(auditIdentifiers({ resourceType: 'Bundle', entry: [{ resource: { resourceType: 'Patient', name: [{ family: 'Wang' }], telecom: [{ system: 'phone', value: '13800000000' }], address: [{ city: 'Beijing' }], identifier: [{ system: 'http://hospital.example.org/mrn', value: 'MRN-1' }] } }] }).map((finding) => finding.identifier)).toEqual(['姓名', '电话 / 邮箱', '地址', '外部编号（http://hospital.example.org/mrn）']);
    // Non-bundle payloads are summarised, never misread.
    expect(summarisePlaintext(enc('plain text report'))).toMatchObject({ kind: 'text', preview: 'plain text report' });
    expect(summarisePlaintext(new Uint8Array([0xff, 0xfe, 0x00]))).toMatchObject({ kind: 'binary', preview: expect.stringMatching(/二进制/) });

    // A rejection needs a reason; acceptance burns the ciphertext and releases the blind voucher.
    await expect(portal.ackDrop(delivered.dropId, 'REJECTED')).rejects.toMatchObject({ status: 422 });
    expect(await portal.ackDrop(delivered.dropId, 'ACCEPTED', 'eConsent verified, schema matches, provenance Tier2')).toEqual({ status: 'accepted_burned', voucher_issued: true });
    expect(await runtime.blobs.size(`drops/${delivered.dropId}/0.chunk`)).toBeUndefined();
    expect(await portal.listDrops(entry.demandId)).toEqual([]);
    expect((await runtime.store.escrow.get('esc_portal_0001'))!.locked_cents).toBe(75000 - 20000);
    await expect(portal.ackDrop(delivered.dropId, 'ACCEPTED')).rejects.toMatchObject({ status: 409 });

    // Return of results: sealed to the client's return channel, downloadable by the client, burned on confirmation.
    const report = enc(JSON.stringify({ report_id: 'rr_1', headline: '您的 HbA1c 位于队列第 61 百分位。', percentile: 61 }));
    expect(await portal.sendReturnReport(listings[0]!, report)).toEqual({ attached: true, chunkCount: 1 });
    const status = (await json(await fetch(`${relay.url}/v1/dropbox/${delivered.dropId}/status`, { headers: { 'x-drop-receipt-token': delivered.receiptToken } }))) as { return_of_results_hpke_envelope: Record<string, unknown>; return_of_results_download_urls: string[] };
    expect(status.return_of_results_download_urls).toHaveLength(1);
    const chunk = new Uint8Array(await (await fetch(status.return_of_results_download_urls[0]!)).arrayBuffer());
    const reportOpened = await openDrop(status.return_of_results_hpke_envelope as never, [chunk], delivered.returnKeys.privateKeyRaw);
    expect(JSON.parse(dec(reportOpened.plaintext))).toMatchObject({ percentile: 61 });
    await expect(portal.sendReturnReport({ ...listings[0]!, envelope: { ...listings[0]!.envelope!, return_channel_pubkey: walletHpke() } }, report)).rejects.toMatchObject({ code: 'bad_envelope' });
    expect((await fetch(`${relay.url}/v1/dropbox/${delivered.dropId}/return-results`, { method: 'DELETE', headers: { 'x-drop-receipt-token': delivered.receiptToken } })).status).toBe(200);
    expect(await runtime.blobs.size(`returns/${delivered.dropId}/0.chunk`)).toBeUndefined();
  });

  it('replays an identical re-submission after losing local state, then revokes', async () => {
    const fresh = new Portal(await memoryStores('lost-state'));
    await fresh.load();
    await fresh.setRelayUrl(relay.url);
    await fresh.checkRelay();
    await fresh.restoreWallet(profile, parseBackup(backupText(portal.snapshot.wallet!)));
    const sizeBefore = runtime.tlog.size;
    const again = await fresh.submitDraft((await fresh.saveDraft(egfrDraft)).id);
    expect(again.demandId).toBe(egfrDemandId);
    expect(again.idempotent).toBe(true);
    expect(runtime.tlog.size).toBe(sizeBefore);
    expect((await fresh.revoke(egfrDemandId)).status).toBe('revoked');
    expect((await fetch(`${relay.url}/v1/demands/${egfrDemandId}`)).status).toBe(404);
    await expect(fresh.verifyInLog(egfrDemandId)).resolves.toMatchObject({ ok: true });
  });

  it('fails with the relay\'s own error code and message', async () => {
    await expect(portal.client.drops('dmd_2026_never_submitted_xx')).rejects.toBeInstanceOf(RelayError);
    try {
      await portal.client.drops('dmd_2026_never_submitted_xx');
    } catch (error) {
      expect(error).toBeInstanceOf(RelayError);
      expect((error as RelayError).status).toBe(404);
      expect((error as RelayError).message).toMatch(/unknown_demand|需求不存在/);
    }
    await expect(portal.verifyInLog('dmd_2026_never_submitted_xx')).rejects.toThrow(/尚未发布/);
  });
});

function walletHpke(): string {
  return portal.snapshot.wallet!.hpkePublicKey;
}
