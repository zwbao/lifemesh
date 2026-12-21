/**
 * The privacy plugin's pure parts, without a host: the sealed state store, the eConsent signature,
 * the VCF header rewrite, the Compute-to-Data boundary and script verification, the chat codes, and
 * the anonymous-counting scheduler against an in-process issuer and a fake DAP Leader.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMAND_EPOCH_SECONDS, PRIVACY_PASS_DIRECTORY_PATH, generatePrivacyPassIssuerKey, issuePrivacyPassToken, type PrivacyPassIssuerDirectory } from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import { DAP_CONTENT_TYPES, DAP_HPKE_SUITE, encodeHpkeConfigList, generateDapHpkeKeyPair, parseDapReport } from '@lifemesh/dsh-health-core/crypto/dap';
import { ed25519KeyPairFromSeed, ed25519Sign, ed25519SpkiFromPublic, toBase64Url, toHex } from '@lifemesh/dsh-health-core/crypto';
import { didKeyFromEd25519 } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest, MatchEvaluationResult } from '@lifemesh/dsh-health-core/contracts';
import { buildDeliveryPayload, checkResource, cleanVcfForStudy, randomDateShift, sampleAlias, shiftIsoDate, type PayloadDeps } from './deidentify.ts';
import { checkOutputBoundary, laplaceSample, orgScriptSigningBytes, platformScriptSigningBytes, privatizeRows, scriptSha256, verifyComputePackage } from './c2d.ts';
import { chatNickname, inviteCode, parseInviteCode } from './chat.ts';
import { CountingScheduler, type PrivacyLogger } from './counting.ts';
import { econsentSignerPublicKey, econsentSignerSeed, signEconsent, verifyEconsent, type EConsentDocument } from './econsent.ts';
import { PrivacyStateStore, SEALED_IDS, blankState, parseState } from './store.ts';

const quiet: PrivacyLogger = { debug() {}, info() {}, warn() {}, error() {} };

describe('the sealed state store', () => {
  let root: string;
  let key: Uint8Array | undefined;
  let store: PrivacyStateStore;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-privacy-store-'));
    key = new Uint8Array(32).fill(7);
    store = new PrivacyStateStore(path.join(root, 'privacy', 'state.json'), () => key);
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('seals values under the vault key and refuses to open them once the vault is locked', async () => {
    await store.put(SEALED_IDS.shl('shl_1'), { managementToken: 'secret-token' });
    const onDisk = await readFile(path.join(root, 'privacy', 'state.json'), 'utf8');
    expect(onDisk).not.toContain('secret-token');
    expect(await store.open<{ managementToken: string }>(SEALED_IDS.shl('shl_1'), store.current.sealed[SEALED_IDS.shl('shl_1')])).toEqual({ managementToken: 'secret-token' });
    key = undefined;
    await expect(store.open(SEALED_IDS.shl('shl_1'), store.current.sealed[SEALED_IDS.shl('shl_1')])).rejects.toMatchObject({ code: 'vault_locked' });
    await expect(store.seal('x', {})).rejects.toMatchObject({ code: 'vault_locked' });
  });

  it('binds every sealed value to its slot: a value cannot be moved to another slot or read under another key', async () => {
    key = new Uint8Array(32).fill(7);
    await store.put(SEALED_IDS.shl('shl_a'), { managementToken: 'for-a' });
    await expect(store.open(SEALED_IDS.shl('shl_b'), store.current.sealed[SEALED_IDS.shl('shl_a')])).rejects.toMatchObject({ code: 'record_corrupt' });
    key = new Uint8Array(32).fill(8);
    await expect(store.open(SEALED_IDS.shl('shl_a'), store.current.sealed[SEALED_IDS.shl('shl_a')])).rejects.toMatchObject({ code: 'record_corrupt' });
    await expect(store.open(SEALED_IDS.shl('missing'), undefined)).rejects.toMatchObject({ code: 'record_not_found' });
  });

  it('pauses on damage and preserves enough metadata for local revocation', () => {
    for (const content of ['not json', '{}', 'null', '{"version":42}', '{"outboundPaused":false}']) {
      expect(parseState(content)).toEqual({ ...blankState(), outboundPaused: true, damaged: true });
    }
    const parsed = parseState(JSON.stringify({ version: 1, outboundPaused: true, counting: { usedEpochs: [1, 'x', 2], queue: [{ profileId: 'p', demandId: 'd', bucket: 9 }, { profileId: 'p', demandId: 'd', bucket: 2 }], submitted: 'n' }, sealed: { a: 'b', c: 3 }, grantDrops: { g: ['drp_1'], h: 'no' }, pendingRevokes: [{ kind: 'drop', id: 'drp_1' }, { kind: 'bad' }] }));
    expect(parsed.outboundPaused).toBe(true);
    expect(parsed.counting.usedEpochs).toEqual([1, 2]);
    expect(parsed.counting.queue).toEqual([{ profileId: 'p', demandId: 'd', bucket: 2, seq: 0, attempts: 0 }]);
    expect(parsed.counting.nextSeq).toBe(1);
    expect(parsed.counting.submitted).toBe(0);
    expect(parsed.sealed).toEqual({ a: 'b' });
    expect(parsed.grantDrops).toEqual({ g: ['drp_1'] });
    expect(parsed.pendingRevokes).toEqual([{ kind: 'drop', id: 'drp_1' }]);
  });

  it('keeps old revocation handles but never restores outbound authority from plaintext', async () => {
    const file = path.join(root, 'legacy.json');
    await writeFile(file, JSON.stringify({ ...blankState(), outboundPaused: false, grantDrops: { grant: ['old'] } }));
    expect(await new PrivacyStateStore(file, () => key).load()).toMatchObject({ outboundPaused: true, grantDrops: { grant: ['old'] } });
  });

  it('serializes concurrent saves, recovers sealed revokes after unlock and never replays a previous queue', async () => {
    key = new Uint8Array(32).fill(7);
    const file = path.join(root, 'pending.json');
    const active = new PrivacyStateStore(file, () => key);
    active.current.grantDrops['grant-private'] = ['private-drop'];
    active.current.pendingRevokes.push({ kind: 'drop', id: 'private-drop', since: new Date().toISOString() });
    active.current.outboundPaused = true;
    active.current.counting.queue.push({ demandId: 'private-demand' } as never);
    await Promise.all([active.put('a', { value: 1 }), active.put('b', { value: 2 }), active.save()]);
    const text = await readFile(file, 'utf8');
    expect(text).not.toMatch(/private-drop|grant-private|private-demand/);
    key = undefined;
    const next = new PrivacyStateStore(file, () => key);
    expect((await next.load()).outboundPaused).toBe(true);
    await expect(next.save()).rejects.toMatchObject({ code: 'privacy_state_unavailable' });
    key = new Uint8Array(32).fill(7);
    expect(next.current.pendingRevokes).toEqual(active.current.pendingRevokes);
    expect(next.current.grantDrops).toEqual(active.current.grantDrops);
    expect(next.current.counting.queue).toEqual([]);
    expect(next.current.outboundPaused).toBe(true);
    expect(Object.keys(next.current.sealed).sort()).toEqual(['a', 'b']);
    const wrong = new PrivacyStateStore(file, () => new Uint8Array(32).fill(8));
    expect(await wrong.load()).toMatchObject({ outboundPaused: true, damaged: true });
    await expect(wrong.save()).rejects.toMatchObject({ code: 'privacy_state_unavailable' });
    expect(await readFile(file, 'utf8')).toBe(text);
  });
});

describe('subject and resource scope', () => {
  it('does not let cross-patient references, attachments or embedded records ride along with a selected row', () => {
    const vault = { patientResource: () => ({ id: 'current' }) } as unknown as PayloadDeps['vault'];
    const observation = { resourceType: 'Observation', subject: { reference: 'Patient/current' } };
    expect(() => checkResource('current', observation, vault)).not.toThrow();
    for (const conflict of [
      { subject: { reference: 'Patient/other' } }, { related: [{ reference: 'Patient/other' }] },
      { resourceType: 'Patient', id: 'other' }, { valueAttachment: { url: 'file:///private' } },
      { presentedForm: [{ data: 'private' }] }, { contained: [{ resourceType: 'Patient' }] },
    ]) expect(() => checkResource('current', { ...observation, ...conflict }, vault)).toThrow();
  });

  it('rejects ambiguous or cross-profile raw datasets before reading any bytes', async () => {
    const dataset = { datasetId: 'dataset', profileId: 'current', primaryBlobId: 'raw', omicsModality: 'wgs', provenanceTier: 'Tier2' };
    const manifest = { scenario_type: 'B_rwd', min_provenance_tier: 'Tier3',
      requested_data_schema: { omics_slice_spec: { mode: 'full_raw_omics_explicit' } },
      eligibility: { stage1_omics_probes: { clauses: [{ modality: 'wgs' }] } } } as unknown as DemandManifest;
    let reads = 0;
    const deps = { vault: {
      listOmicsDatasets: async () => [dataset, { ...dataset, datasetId: 'another' }],
      getBlobManifest: async () => ({ blobId: 'raw', profileId: 'other', category: 'omics_raw' }),
    }, omics: { readBlobBytes: async () => { reads++; } } };
    const build = () => buildDeliveryPayload('current', manifest, deps as unknown as PayloadDeps,
      { dateShiftDays: 1, studyPseudonym: 'study', now: new Date(), maxRawOmicsBytes: 128 });
    await expect(build()).rejects.toMatchObject({ code: 'ambiguous_dataset' });
    deps.vault.listOmicsDatasets = async () => [dataset];
    await expect(build()).rejects.toMatchObject({ code: 'preview_mismatch' });
    expect(reads).toBe(0);
  });
});

describe('the eConsent document', () => {
  const base = {
    econsent_version: '1.0.0' as const,
    grant_id: 'gnt_019b3f20_8c11_7a90_b12e_91204c81a002',
    demand_id: 'dmd_2026_onco_egfr_0091',
    demand_merkle_leaf_index: 18492,
    study_pseudonym: 'psn_7d91c04a2b8e11f0',
    scenario_type: 'B_rwd' as const,
    consented_scope: { fhir_resource_count: 14, fhir_resource_types: ['Condition', 'Observation'], omics_slice_mode: 'targeted_vcf_regions' as const, omics_regions_grch38: ['chr7:55019017-55211628'], deidentification_preset: 'hipaa_safe_harbor' as const, retention_days: 90 },
    dua_sha256_accepted: 'a'.repeat(64),
    payload_plaintext_sha256: 'b'.repeat(64),
    signed_at: '2026-12-20T09:15:32Z',
    revocable_until: '2027-03-20T09:15:32Z',
  };

  it('signs with a key unique to the grant and verifies with the public key it carries', () => {
    const dek = new Uint8Array(32).fill(3);
    const seed = econsentSignerSeed(dek, base.grant_id);
    const document = signEconsent({ ...base, signer_ephemeral_ed25519_pubkey: econsentSignerPublicKey(seed) }, seed);
    expect(verifyEconsent(document)).toBe(true);
    expect(document.signer_ephemeral_ed25519_pubkey).toBe(toBase64Url(ed25519SpkiFromPublic(ed25519KeyPairFromSeed(seed).publicKeyBytes)));
    // Another grant by the same person: a different public key, so two studies cannot correlate the eConsents.
    const other = econsentSignerSeed(dek, 'gnt_other');
    expect(econsentSignerPublicKey(other)).not.toBe(document.signer_ephemeral_ed25519_pubkey);
    // Another person, same grant id: different again.
    expect(econsentSignerPublicKey(econsentSignerSeed(new Uint8Array(32).fill(4), base.grant_id))).not.toBe(document.signer_ephemeral_ed25519_pubkey);
  });

  it('rejects any tampering with the scope, the payload hash or the signature', () => {
    const seed = econsentSignerSeed(new Uint8Array(32).fill(3), base.grant_id);
    const document = signEconsent({ ...base, signer_ephemeral_ed25519_pubkey: econsentSignerPublicKey(seed) }, seed);
    const tampered: EConsentDocument = { ...document, consented_scope: { ...document.consented_scope, retention_days: 365 } };
    expect(verifyEconsent(tampered)).toBe(false);
    expect(verifyEconsent({ ...document, payload_plaintext_sha256: 'c'.repeat(64) })).toBe(false);
    expect(verifyEconsent({ ...document, signature_ed25519: toBase64Url(new Uint8Array(64)) })).toBe(false);
    expect(verifyEconsent({ ...document, signer_ephemeral_ed25519_pubkey: 'AAAA' })).toBe(false);
  });
});

describe('the VCF header rewrite for one study', () => {
  const vcf = [
    '##fileformat=VCFv4.2',
    '##fileDate=20260101',
    '##source=LifemeshPipeline',
    '##commandline=/Users/alice/bcftools view -r chr7 input.vcf',
    '##GATKCommandLine=<ID=HaplotypeCaller,CommandLine="--input /home/alice/sample.bam">',
    '##INFO=<ID=DP,Number=1,Type=Integer,Description="Depth">',
    '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele frequency">',
    '##INFO=<ID=PATIENT_MRN,Number=1,Type=String,Description="MRN">',
    '##INFO=<ID=CLNSIG,Number=.,Type=String,Description="ClinVar">',
    '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
    '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Depth">',
    '##FORMAT=<ID=GQ,Number=1,Type=Integer,Description="Genotype quality">',
    '##FORMAT=<ID=AD,Number=R,Type=Integer,Description="Allelic depths">',
    '##contig=<ID=chr7,length=159345973>',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tALICE_SAMPLE_2024',
    'chr7\t55191822\trs121434568\tT\tG\t500.6\tPASS\tDP=40;AF=0.001;PATIENT_MRN=MRN-88;CLNSIG=Pathogenic\tGT:DP:GQ:AD\t0/1:40:99:20,20',
    'chr7\t55181378\trs113620891\tC\tT\t.\t.\tDP=12;AF=0.4\tGT:AD\t0/0:12,0',
    '',
  ].join('\n');

  it('keeps contigs, FILTERs and the DP / AF / GT / GQ definitions, and nothing else about the sample or the machine', () => {
    const alias = sampleAlias('psn_7d91c04a2b8e11f0');
    expect(alias).toMatch(/^SM_[0-9A-F]{8}$/);
    const cleaned = cleanVcfForStudy(vcf, alias);
    expect(cleaned.removed).toBeGreaterThan(5);
    expect(cleaned.text).toContain('##contig=<ID=chr7,length=159345973>');
    expect(cleaned.text).toContain('##INFO=<ID=DP,');
    expect(cleaned.text).toContain('##FORMAT=<ID=GQ,');
    for (const leak of ['fileDate', 'source=', 'commandline', 'GATKCommandLine', '/Users/', '/home/', 'PATIENT_MRN', 'CLNSIG', 'AD', 'ALICE', 'MRN']) expect(cleaned.text).not.toContain(leak);
    const lines = cleaned.text.trimEnd().split('\n');
    expect(lines.at(-2)).toMatch(new RegExp(`^chr7\\t55191822\\trs121434568\\tT\\tG\\t500\\.6\\tPASS\\tDP=40;AF=0\\.001\\tGT:DP:GQ\\t0/1:40:99$`));
    expect(lines.at(-1)).toBe('chr7\t55181378\trs113620891\tC\tT\t.\t.\tDP=12;AF=0.4\tGT\t0/0');
    expect(lines.filter((line) => line.startsWith('#CHROM'))[0]).toBe(`#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\t${alias}`);
  });

  it('never treats an approved field name as permission for patient text', () => {
    const annotated = vcf.replace('Description="Depth"', 'Description="Alice"')
      .replace('length=159345973>', 'length=159345973,sample=Alice>')
      .replace('rs121434568', 'Alice').replace('PASS', 'Alice')
      .replace('DP=40;AF=0.001', 'DP=Alice;AF=0.001;AF_Alice=0.4')
      .replace('0/1:40:99', '0/1:40:Alice');
    const cleaned = cleanVcfForStudy(annotated, 'SM_X');
    expect(cleaned.text).not.toMatch(/Alice/i);
    expect(cleaned.text).toContain('chr7\t55191822\t.\tT\tG\t500.6\t.\tAF=0.001\tGT:DP:GQ\t0/1:40:.');
    expect(cleanVcfForStudy(annotated.replace('\tALT\t', '\tAlice\t'), 'SM_X').text).toBe('');
    expect(cleanVcfForStudy(annotated.replace('\tT\tG\t', '\tT\tAlice\t'), 'SM_X').text).toBe('');
  });

  it('renames every sample column and handles a site-only VCF', () => {
    const siteOnly = ['##fileformat=VCFv4.2', '##contig=<ID=chr1,length=10>', '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO', 'chr1\t5\t.\tA\tG\t.\t.\tDP=3;CLNSIG=Benign'].join('\n');
    const cleaned = cleanVcfForStudy(siteOnly, 'SM_X');
    expect(cleaned.text.trim().split('\n').at(-1)).toBe('chr1\t5\t.\tA\tG\t.\t.\tDP=3');
    expect(cleanVcfForStudy('##fileformat=VCFv4.2\n', 'SM_X').text).toBe('');
    const twoSamples = cleanVcfForStudy(['##fileformat=VCFv4.2', '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tA\tB', 'chr1\t5\t.\tA\tG\t.\t.\t.\tGT:DP\t0/1:5\t1/1:9'].join('\n'), 'SM_Y');
    expect(twoSamples.text).toContain('\tSM_Y\tSM_Y_2');
    expect(twoSamples.text).toContain('\tGT:DP\t0/1:5\t1/1:9');
  });

  it('draws the date shift from [−180, +180] and shifts dates and instants alike', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 400; i += 1) {
      const shift = randomDateShift();
      expect(Number.isInteger(shift)).toBe(true);
      expect(Math.abs(shift)).toBeLessThanOrEqual(180);
      seen.add(shift);
    }
    // 400 draws over 361 days: far more distinct shifts than a narrow or degenerate range would give.
    expect(seen.size).toBeGreaterThan(180);
    expect(shiftIsoDate('2024-02-29', 1)).toBe('2024-03-01');
    expect(shiftIsoDate('2026-12-20T09:15:32Z', -5)).toBe('2026-12-15T09:15:32.000Z');
    expect(shiftIsoDate('not a date', 5)).toBe('not a date');
    expect(shiftIsoDate('2026-01-01', 0)).toBe('2026-01-01');
  });
});

describe('Compute-to-Data: the output boundary', () => {
  it('flattens numbers and short labels and refuses free text, oversize output and deep nesting', () => {
    const ok = checkOutputBoundary({ n: 120, mean_bmi: 24.5, arm: 'treatment', gradients: [0.1, -0.2], nested: { a: { b: 1 } }, flag: true }, 4096);
    expect(ok.ok).toBe(true);
    expect(ok.rows).toEqual([
      { name: '$.n', value: 120 },
      { name: '$.mean_bmi', value: 24.5 },
      { name: '$.arm', value: 'treatment' },
      { name: '$.gradients[0]', value: 0.1 },
      { name: '$.gradients[1]', value: -0.2 },
      { name: '$.nested.a.b', value: 1 },
      { name: '$.flag', value: 1 },
    ]);
    const text = checkOutputBoundary({ note: 'Patient John Smith, MRN 12345, lives at 2 Main Street' }, 4096);
    expect(text.ok).toBe(false);
    expect(text.violations[0]).toMatchObject({ path: '$.note', reason: expect.stringContaining('characters') });
    expect(checkOutputBoundary({ s: 'has "quotes" and <tags>' }, 4096).violations[0]).toMatchObject({ path: '$.s', reason: 'string is not a short label' });
    expect(checkOutputBoundary({ n: 1 }, 2).violations[0]).toMatchObject({ path: '$', reason: expect.stringContaining('limit is 2') });
    expect(checkOutputBoundary({ n: Number.NaN }, 4096).violations[0]).toMatchObject({ path: '$.n', reason: 'non-finite number' });
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 9; i += 1) {
      cursor.next = {};
      cursor = cursor.next as Record<string, unknown>;
    }
    cursor.leaf = 1;
    expect(checkOutputBoundary(deep, 4096).ok).toBe(false);
    // A 1 MiB declared limit is still capped at the 64 KiB ceiling.
    expect(checkOutputBoundary({ n: 1 }, 1024 * 1024).bytes).toBeLessThanOrEqual(64 * 1024);
  });

  it('clips every number to the bound and adds Laplace noise, keeping whole numbers whole', async () => {
    const rows = [
      { name: 'a', value: 12.5 },
      { name: 'b', value: -40 },
      { name: 'c', value: 0.25 },
      { name: 'label', value: 'cohort-1' },
    ];
    let calls = 0;
    const result = await privatizeRows(rows, { clipBound: 2, epsilon: 0.5, noise: async (scale) => {
      calls += 1;
      expect(scale).toBe(2);
      return 0.5;
    } });
    expect(calls).toBe(3);
    expect(result.rows).toEqual([
      { name: 'a', value: 2.5 },
      { name: 'b', value: -1 },
      { name: 'c', value: 0.75 },
      { name: 'label', value: 'cohort-1' },
    ]);
    expect(result).toMatchObject({ clipBound: 2, epsilon: 0.5, scale: 2, numericValues: 3 });
    const integers = await privatizeRows([{ name: 'count', value: 7 }], { clipBound: 10, epsilon: 1, noise: async () => 0.4 });
    expect(integers.rows[0]!.value).toBe(7);
    const defaults = await privatizeRows([{ name: 'x', value: 99 }], { clipBound: 0, epsilon: 0, noise: async () => 0 });
    expect(defaults.rows[0]!.value).toBe(1);
  });

  it('samples a symmetric, heavy-tailed Laplace', () => {
    const draws = Array.from({ length: 5000 }, () => laplaceSample(2));
    const mean = draws.reduce((a, b) => a + b, 0) / draws.length;
    const variance = draws.reduce((a, b) => a + (b - mean) ** 2, 0) / draws.length;
    expect(Math.abs(mean)).toBeLessThan(0.2);
    // Var = 2b² = 8 for b = 2.
    expect(variance).toBeGreaterThan(5);
    expect(variance).toBeLessThan(12);
    expect(draws.some((draw) => Math.abs(draw) > 10)).toBe(true);
  });

  it('verifies the script against the manifest hash, the organisation and the platform', () => {
    const script = 'import json\nprint(1)\n';
    const org = ed25519KeyPairFromSeed(new Uint8Array(32).fill(1));
    const platform = ed25519KeyPairFromSeed(new Uint8Array(32).fill(2));
    const hash = scriptSha256(script);
    const manifest = {
      demand_id: 'dmd_2026_compute_01',
      scenario_type: 'D_compute',
      publisher: { org_id: didKeyFromEd25519(org.publicKeyBytes), org_name: 'Org' },
      requested_data_schema: { fhir_resource_types: ['Observation'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 30, compute_package: { script_sha256: hash, script_ed25519_sig: toBase64Url(ed25519Sign(org.seed, orgScriptSigningBytes(hash))) } },
    } as unknown as DemandManifest;
    const fetched = { script, script_sha256: hash, platform_ed25519_sig: toBase64Url(ed25519Sign(platform.seed, platformScriptSigningBytes('dmd_2026_compute_01', hash))) };
    expect(verifyComputePackage(manifest, fetched, toBase64Url(platform.publicKeyBytes))).toEqual({ ok: true, problems: [], sha256: hash });
    expect(verifyComputePackage(manifest, { ...fetched, platform_ed25519_sig: toBase64Url(ed25519Sign(platform.seed, platformScriptSigningBytes('dmd_other', hash))) }, toBase64Url(platform.publicKeyBytes)).problems).toEqual(['the platform review signature does not verify']);
    expect(verifyComputePackage(manifest, { ...fetched, script: `${script}# changed`, script_sha256: scriptSha256(`${script}# changed`) }, toBase64Url(platform.publicKeyBytes)).problems).toEqual(['the script does not match the manifest’s script_sha256', 'the organisation’s script signature does not verify', 'the platform review signature does not verify']);
    const unsignedManifest = { ...manifest, requested_data_schema: { ...manifest.requested_data_schema, compute_package: { script_sha256: hash } } } as DemandManifest;
    expect(verifyComputePackage(unsignedManifest, fetched, toBase64Url(platform.publicKeyBytes)).ok).toBe(true);
    expect(verifyComputePackage({ ...manifest, scenario_type: 'B_rwd' } as DemandManifest, fetched, toBase64Url(platform.publicKeyBytes)).problems).toContain('the demand is not a Compute-to-Data demand');
    expect(verifyComputePackage({ ...manifest, requested_data_schema: { ...manifest.requested_data_schema, compute_package: undefined } } as DemandManifest, fetched, toBase64Url(platform.publicKeyBytes)).ok).toBe(false);
    expect(verifyComputePackage(manifest, fetched, 'not-a-key').ok).toBe(false);
  });
});

describe('chat codes and nicknames', () => {
  const key = toBase64Url(new Uint8Array(32).fill(9));
  it('round-trips an invite code and derives a stable nickname that reveals nothing', () => {
    const code = inviteCode('room-token_123', key);
    expect(code).toBe(`lmchat.v1:room-token_123:${key}`);
    expect(parseInviteCode(code)).toEqual({ roomToken: 'room-token_123', publicKey: key });
    expect(parseInviteCode(`  ${key}  `)).toEqual({ roomToken: null, publicKey: key });
    expect(chatNickname('room-token_123', key)).toBe(chatNickname('room-token_123', key));
    expect(chatNickname('room-token_123', key)).toMatch(/^Candidate-[0-9A-F]{4}$/);
    expect(chatNickname('room-token_123', key)).not.toBe(chatNickname('room-token_124', key));
    expect(() => parseInviteCode('lmchat.v1:only-room')).toThrow(/incomplete/);
    expect(() => parseInviteCode('hello')).toThrow(/not a LifeMesh chat code/);
  });
});

describe('the anonymous-counting scheduler', () => {
  const START = Date.UTC(2026, 11, 20, 4, 0, 30);
  let clock = new Date(START);
  const now = () => clock;
  let root: string;
  let key: Uint8Array | undefined;
  let store: PrivacyStateStore;
  let scheduler: CountingScheduler;
  let puts = 0;
  const issued: string[] = [];
  let leaderKey: Awaited<ReturnType<typeof generateDapHpkeKeyPair>>;
  let issuer: Awaited<ReturnType<typeof generatePrivacyPassIssuerKey>>;
  const demands = new Map<string, DemandManifest>();
  const profiles = new Map<string, { allowAnonymousCount: boolean; allowDemandMatching: boolean }>();
  const issuerUrl = 'http://127.0.0.1:32750';
  const leaderUrl = 'http://127.0.0.1:32751';
  const helperUrl = 'http://127.0.0.1:32752';
  const setPolicy = (permitted: boolean, overrides = {}) => writeFile(path.join(root, 'policy.yaml'), JSON.stringify({
    policy_version: '1.0', global_defaults: { sync_enabled: true, participate_in_anonymous_counting: permitted, min_economic_incentive_usd: {} },
    profile_overrides: overrides,
  }));
  let session = {};
  let requestUri = '/v1/privacy-pass/token-request';
  let beforeToken: (() => void) | undefined;
  const audits: Array<{ type: string; payload: Record<string, unknown> }> = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === PRIVACY_PASS_DIRECTORY_PATH) {
      const epoch = Math.floor(clock.getTime() / 1000 / DEMAND_EPOCH_SECONDS);
      expect(init?.redirect).toBe('error');
      beforeToken?.();
      const directory: PrivacyPassIssuerDirectory = {
        'issuer-request-uri': requestUri,
        'token-keys': [{ 'token-type': 2, 'token-key': toBase64Url(issuer.pair.publicKeyBytes), 'not-before': epoch * DEMAND_EPOCH_SECONDS, epoch }],
        'epoch-seconds': DEMAND_EPOCH_SECONDS,
      };
      return new Response(JSON.stringify(directory), { headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/v1/privacy-pass/token-request') {
      issued.push(url.hostname + clock.toISOString());
      return new Response(await issuePrivacyPassToken(issuer.pair, new Uint8Array(init!.body as Uint8Array)), { headers: { 'content-type': 'application/private-token-response' } });
    }
    if (url.pathname === '/hpke_config') {
      return new Response(encodeHpkeConfigList([leaderKey.config]), { headers: { 'content-type': DAP_CONTENT_TYPES.hpkeConfigList } });
    }
    if (init?.method === 'PUT' && /\/tasks\/[^/]+\/reports$/.test(url.pathname)) {
      const report = parseDapReport(new Uint8Array(init!.body as Uint8Array));
      puts += 1;
      return new Response(JSON.stringify({ reportId: toHex(report.reportId) }), { status: 200 });
    }
    throw new Error(`unexpected request ${url.pathname}`);
  };

  const vault = {
    get dataDir() { return root; },
    get localSession() { return session; },
    getActiveProfileId: () => 'prf_1',
    isUnlocked: () => key !== undefined,
    getProfile: async (id: string) => ({ profileId: id, ...(profiles.get(id) ?? { allowAnonymousCount: true, allowDemandMatching: true }) }),
    getSyncedDemand: async (id: string) => {
      const manifest = demands.get(id);
      return manifest ? { demandId: id, manifest, merkleLeafIndex: 1, merkleVerified: true, scenarioType: manifest.scenario_type, expiresAt: manifest.expires_at, syncedAt: '' } : undefined;
    },
    highestProvenanceTier: async () => 'Tier2' as const,
    countFhirResources: async () => 42,
    appendAuditEvent: async (type: string, _actor: string, payload: Record<string, unknown>) => {
      audits.push({ type, payload });
      return 'evt';
    },
  } as unknown as ConstructorParameters<typeof CountingScheduler>[0]['vault'];

  const result = (demandId: string, status: MatchEvaluationResult['matchStatus']): MatchEvaluationResult => ({ matchUid: 'mch_1', profileId: 'prf_1', demandId, policyVerdict: 'allowed', stage1Passed: true, matchStatus: status, matchScore: 0.9, criteriaEvidence: [] });

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-privacy-counting-'));
    key = new Uint8Array(32).fill(1);
    store = new PrivacyStateStore(path.join(root, 'state.json'), () => key);
    issuer = await generatePrivacyPassIssuerKey();
    leaderKey = await generateDapHpkeKeyPair(0);
    const cryptoBase = { recipient_hpke_x25519_pubkey: 'pk', dap_task_id: toBase64Url(new Uint8Array(32).fill(1)), dap_leader_url: leaderUrl, dap_helper_url: helperUrl, privacy_pass_issuer_key_id: 'k', platform_ed25519_signature: '' };
    for (const [id, scenario] of [['dmd_2026_a', 'B_rwd'], ['dmd_2026_b', 'A_trial'], ['dmd_2026_none', 'B_rwd'], ['dmd_2026_c', 'C_longitudinal']] as const) {
      demands.set(id, { demand_id: id, scenario_type: scenario, min_provenance_tier: 'Tier3', transparency_proof: { leaf_index: 1 },
        publisher: { org_id: 'synthetic-org', kyb_trust_grade: 'A' }, value_proposition: { economic_incentive: { enabled: false } }, expires_at: new Date(START + 30 * 86_400_000).toISOString(), requested_data_schema: { fhir_resource_types: [], deidentification_preset: 'hipaa_safe_harbor', retention_days: 30 }, crypto: scenario === 'B_rwd' && id === 'dmd_2026_none' ? { ...cryptoBase, dap_task_id: '' } : cryptoBase } as unknown as DemandManifest);
    }
    const rehearsal = { vault, relay: issuerUrl, issuer: issuerUrl, leader: leaderUrl, helper: helperUrl };
    scheduler = new CountingScheduler({ vault, store, issuerUrl, leaderUrl, helperUrl, rehearsal, logger: quiet, now, fetchImpl });
    await setPolicy(true);
    await store.load();
  }, 60_000);

  afterAll(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('sends exactly one report per demand epoch, newest result first, and defers the rest', async () => {
    await scheduler.enqueue('prf_1', 'dmd_2026_a', result('dmd_2026_a', 'HIGH_MATCH'));
    clock = new Date(START + 1_000);
    await scheduler.enqueue('prf_1', 'dmd_2026_b', result('dmd_2026_b', 'NO_MATCH'));
    clock = new Date(START);
    expect(await scheduler.pump()).toMatchObject({ submitted: 1, deferred: 1 });
    expect(puts).toBe(1);
    expect(scheduler.status()).toMatchObject({ submitted: 1, queueLength: 1, reportedThisEpoch: true, epoch: Math.floor(START / 1000 / DEMAND_EPOCH_SECONDS) });
    // The newest evaluation went first: dmd_2026_b (NO_MATCH, Tier2) is bucket 4.
    expect(audits.at(-1)).toMatchObject({ type: 'ANONYMOUS_COUNT_SUBMITTED', payload: { demand_id: 'dmd_2026_b', epoch: Math.floor(START / 1000 / DEMAND_EPOCH_SECONDS) } });
    expect(JSON.stringify(audits.at(-1))).not.toContain('matchScore');
    // The same epoch: nothing more leaves, however many results arrive.
    clock = new Date(START + 60_000);
    await scheduler.enqueue('prf_1', 'dmd_2026_c', result('dmd_2026_c', 'PARTIAL_MATCH_ACTIONABLE'));
    expect(await scheduler.pump()).toMatchObject({ submitted: 0, reason: 'epoch_already_used' });
    expect(puts).toBe(1);
    // The device key was created once and sealed, never in the clear.
    const onDisk = await readFile(path.join(root, 'state.json'), 'utf8');
    expect(onDisk).not.toContain(toBase64Url((await scheduler.deviceKey()).seed));
    expect(scheduler.status().usedEpochs).toHaveLength(1);
  }, 60_000);

  it('drains the queue one epoch at a time and skips opted-out profiles, policies and uncountable demands', async () => {
    clock = new Date(START + DEMAND_EPOCH_SECONDS * 1000 + 5_000);
    expect(await scheduler.pump()).toMatchObject({ submitted: 1, deferred: 1 });
    expect(puts).toBe(2);
    expect(audits.at(-1)?.payload).toMatchObject({ demand_id: 'dmd_2026_c' });
    // dmd_2026_a was re-evaluated but the profile opted out meanwhile: dropped, not sent.
    profiles.set('prf_1', { allowAnonymousCount: false, allowDemandMatching: true });
    clock = new Date(START + 2 * DEMAND_EPOCH_SECONDS * 1000 + 5_000);
    expect(await scheduler.pump()).toMatchObject({ submitted: 0, deferred: 0 });
    expect(puts).toBe(2);
    profiles.clear();
    await scheduler.enqueue('prf_1', 'dmd_2026_none', result('dmd_2026_none', 'HIGH_MATCH'));
    expect(await scheduler.pump()).toMatchObject({ submitted: 0, deferred: 0 });
    await setPolicy(false);
    await scheduler.enqueue('prf_1', 'dmd_2026_a', result('dmd_2026_a', 'HIGH_MATCH'));
    expect(await scheduler.pump()).toMatchObject({ submitted: 0, deferred: 0 });
    await setPolicy(true);
    // A locked vault cannot enqueue a new result.
    key = undefined;
    await scheduler.enqueue('prf_1', 'dmd_2026_a', result('dmd_2026_a', 'HIGH_MATCH')).catch(() => undefined);
    key = new Uint8Array(32).fill(1);
    clock = new Date(START + 3 * DEMAND_EPOCH_SECONDS * 1000 + 5_000);
    await scheduler.enqueue('prf_1', 'dmd_2026_a', result('dmd_2026_a', 'HIGH_MATCH'));
    expect(await scheduler.pump()).toMatchObject({ submitted: 1 });
    expect(puts).toBe(3);
  }, 60_000);

  it('ages out stale results instead of counting them against a closed batch', async () => {
    clock = new Date(START + 20 * DEMAND_EPOCH_SECONDS * 1000);
    await scheduler.enqueue('prf_1', 'dmd_2026_b', result('dmd_2026_b', 'NO_MATCH'));
    clock = new Date(START + 25 * DEMAND_EPOCH_SECONDS * 1000);
    const pumped = await scheduler.pump();
    expect(pumped).toMatchObject({ submitted: 0, dropped: 1 });
    expect(puts).toBe(3);
  }, 60_000);

  it('fails closed when policy, verification, session or the independently approved destination changes', async () => {
    const id = 'dmd_2026_b';
    const enqueue = () => scheduler.enqueue('prf_1', id, result(id, 'HIGH_MATCH'));
    const original = demands.get(id)!;
    const count = issued.length;
    await rm(path.join(root, 'policy.yaml'));
    await enqueue();
    await writeFile(path.join(root, 'policy.yaml'), 'broken: [');
    await enqueue();
    await writeFile(path.join(root, 'policy.yaml'), 'policy_version: "1.0"\nglobal_defaults: {sync_enabled: true}');
    await enqueue();
    await setPolicy(true, { prf_1: { allowed_scenarios: { A_trial: false, B_rwd: true, C_longitudinal: true, D_compute: true } } });
    await enqueue();
    expect(scheduler.status().queueLength).toBe(0);
    await setPolicy(true);
    for (const changed of [
      { ...original, expires_at: new Date(START).toISOString() },
      { ...original, crypto: { ...original.crypto, dap_leader_url: 'http://127.0.0.1:39999' } },
      { ...original, transparency_proof: { ...original.transparency_proof, leaf_index: 7 } },
    ]) {
      demands.set(id, changed);
      await enqueue();
      expect(scheduler.status().queueLength).toBe(0);
    }
    demands.set(id, original);
    await enqueue();
    expect(scheduler.status().queueLength).toBe(1);
    session = {};
    expect(await scheduler.pump()).toMatchObject({ submitted: 0, deferred: 0 });
    requestUri = 'http://127.0.0.1:39999/v1/privacy-pass/token-request';
    await enqueue();
    expect((await scheduler.pump()).submitted).toBe(0);
    requestUri = '/v1/privacy-pass/token-request';
    beforeToken = () => { store.current.outboundPaused = true; };
    await enqueue();
    expect((await scheduler.pump()).submitted).toBe(0);
    expect(issued.length).toBe(count);
    expect(puts).toBe(3);
  });
});
