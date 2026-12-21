import { describe, expect, it } from 'vitest';
import type { MatchStatus } from '../contracts/types.ts';
import {
  DAP_CONTENT_TYPES,
  DAP_HPKE_SUITE,
  DAP_ROLE,
  dapInputShareAad,
  dapInputShareInfo,
  dapOpen,
  dapSeal,
  encodeHpkeConfigList,
  generateDapHpkeKeyPair,
  parseDapReport,
  parsePlaintextInputShare,
  submitAnonymousHistogram,
  taskIdBytes,
  type DapHpkeKeyPair,
} from './dap.ts';
import {
  decodeAggregatorShare,
  decodeInputShare,
  decodePreparationMessage,
  decodePublicShare,
  encodeLeaderInputShare,
  histogramBucket,
  histogramVdaf,
  type HistogramOutputShare,
} from './histogram-vdaf.ts';
import {
  DP_DEFAULTS,
  EpsilonLedger,
  feasibilityEstimate,
  laplaceAccuracy,
  laplaceSigma,
  laplaceSumAccuracy,
  sampleDiscreteLaplace,
  type DpRelease,
} from './dp-release.ts';
import {
  LIVENESS_HEADERS,
  PRIVACY_PASS_DIRECTORY_PATH,
  createPrivacyPassTokenRequest,
  generatePrivacyPassIssuerKey,
  importPrivacyPassIssuerKey,
  issuePrivacyPassToken,
  parseLiveness,
  parsePrivateTokenAuthorization,
  parsePrivacyPassTokenRequest,
  requestVoteTicket,
  serializeLiveness,
  signLiveness,
  verifyLiveness,
  verifyPrivacyPassToken,
  type PrivacyPassIssuerDirectory,
} from './privacy-pass.ts';
import { ed25519KeyPairFromSeed } from './ed25519.ts';
import { fromBase64Url, randomBytes, toBase64Url, toHex } from './bytes.ts';

type Vdaf = ReturnType<typeof histogramVdaf>;
interface Shard {
  nonce: Uint8Array;
  publicShare: Uint8Array;
  leaderShare: Uint8Array;
  helperShare: Uint8Array;
}

async function shard(vdaf: Vdaf, bucket: number): Promise<Shard> {
  const nonce = randomBytes(vdaf.nonceSize);
  const result = await vdaf.shardEncoded(bucket, Buffer.from(nonce), Buffer.from(randomBytes(vdaf.randSize)));
  return { nonce, publicShare: result.publicShare, leaderShare: result.inputShares[0]!, helperShare: result.inputShares[1]! };
}

/** The aggregation sub-protocol exactly as the Leader and the Helper run it, through the wire decoders. */
async function aggregate(vdaf: Vdaf, reports: Shard[]): Promise<number[]> {
  const verifyKey = Buffer.alloc(vdaf.verifyKeySize);
  const outputs: HistogramOutputShare[][] = [[], []];
  for (const report of reports) {
    const publicShare = decodePublicShare(vdaf, report.publicShare);
    const leader = await vdaf.prepareInit(verifyKey, 0, null, Buffer.from(report.nonce), publicShare, await decodeInputShare(vdaf, 0, report.leaderShare));
    const helper = await vdaf.prepareInit(verifyKey, 1, null, Buffer.from(report.nonce), publicShare, await decodeInputShare(vdaf, 1, report.helperShare));
    const message = await vdaf.unshardPreparationShares(null, [leader.preparationShare, helper.preparationShare]);
    outputs[0]!.push((vdaf.prepareNext(leader.preparationState, message) as { outputShare: bigint[] }).outputShare);
    outputs[1]!.push((vdaf.prepareNext(helper.preparationState, message) as { outputShare: bigint[] }).outputShare);
  }
  // Each aggregator encodes its aggregate share as it would hand it to the collector; the decoder reads it back.
  const shares = outputs.map((list) => decodeAggregatorShare(vdaf, vdaf.encodeAggregatorShare(vdaf.aggregate(null, list))));
  return vdaf.unshard(null, shares, reports.length);
}

describe('anonymous counting: Privacy Pass (RFC 9578 Blind RSA)', () => {
  it('issues a blind-signed ticket the issuer cannot recognise and the Leader can verify', async () => {
    const { pair, json } = await generatePrivacyPassIssuerKey();
    expect(json.privateKey.kty).toBe('RSA');
    const restored = await importPrivacyPassIssuerKey(json);
    expect(toHex(restored.keyId)).toBe(toHex(pair.keyId));

    const request = await createPrivacyPassTokenRequest(pair.publicKeyBytes);
    const parsed = parsePrivacyPassTokenRequest(request.requestBytes);
    expect(parsed.truncatedTokenKeyId).toBe(pair.keyId[31]);
    const token = await request.finalize(await issuePrivacyPassToken(pair, request.requestBytes));
    expect(token.keyId).toBe(toHex(pair.keyId));
    expect(token.nonce).toHaveLength(32);
    expect(token.authenticator).toHaveLength(256);
    expect(token.authorization).toMatch(/^PrivateToken token="[A-Za-z0-9_-]+"$/);

    expect(await verifyPrivacyPassToken(pair.publicKey, token)).toBe(true);
    const roundTripped = parsePrivateTokenAuthorization(token.authorization);
    expect(roundTripped.tokenBytes).toEqual(token.tokenBytes);
    expect(await verifyPrivacyPassToken(pair.publicKey, roundTripped)).toBe(true);

    // Another issuer key (another epoch) does not verify it; a flipped bit in the authenticator does not either.
    const other = await generatePrivacyPassIssuerKey();
    expect(await verifyPrivacyPassToken(other.pair.publicKey, token)).toBe(false);
    const tampered = new Uint8Array(token.tokenBytes);
    tampered[tampered.length - 1]! ^= 1;
    expect(await verifyPrivacyPassToken(pair.publicKey, parsePrivateTokenAuthorization(`PrivateToken token="${toBase64Url(tampered)}"`))).toBe(false);
  }, 60_000);

  it('refuses a token request that names another key or another token type', async () => {
    const { pair } = await generatePrivacyPassIssuerKey();
    const { pair: other } = await generatePrivacyPassIssuerKey();
    const request = await createPrivacyPassTokenRequest(other.publicKeyBytes);
    await expect(issuePrivacyPassToken(pair, request.requestBytes)).rejects.toThrow(/another issuer key/);
    const wrongType = new Uint8Array(request.requestBytes);
    wrongType[1] = 0x01;
    expect(() => parsePrivacyPassTokenRequest(wrongType)).toThrow(/token type/);
    expect(() => parsePrivacyPassTokenRequest(wrongType.subarray(0, 100))).toThrow(/259 bytes/);
  }, 60_000);

  it('signs and verifies the liveness proof over the epoch, the request and the declaration', () => {
    const device = ed25519KeyPairFromSeed(randomBytes(32));
    const declaration = serializeLiveness({ profile_active: true, best_provenance_tier: 'Tier2', attested_resources: 42, client: 'dsh-health-privacy', client_version: '1.0.0' });
    const request = randomBytes(259);
    const signature = signLiveness(device.seed, 7, request, declaration);
    expect(verifyLiveness(device.publicKeyBytes, 7, request, declaration, signature)).toBe(true);
    expect(verifyLiveness(device.publicKeyBytes, 8, request, declaration, signature)).toBe(false);
    expect(verifyLiveness(device.publicKeyBytes, 7, request, declaration.replace('Tier2', 'Tier1'), signature)).toBe(false);
    expect(verifyLiveness(ed25519KeyPairFromSeed(randomBytes(32)).publicKeyBytes, 7, request, declaration, signature)).toBe(false);
    expect(parseLiveness(declaration)).toEqual({ profile_active: true, best_provenance_tier: 'Tier2', attested_resources: 42, client: 'dsh-health-privacy', client_version: '1.0.0' });
    expect(parseLiveness('{"profile_active":true,"best_provenance_tier":"Tier2","attested_resources":5000,"client":"x"}').attested_resources).toBe(1000);
    expect(() => parseLiveness('{"profile_active":"yes"}')).toThrow('malformed');
  });

  it('requests a ticket end to end through an in-process issuer', async () => {
    const { pair } = await generatePrivacyPassIssuerKey();
    const epoch = 1_900_000;
    const directory: PrivacyPassIssuerDirectory = {
      'issuer-request-uri': '/v1/privacy-pass/token-request',
      'epoch-seconds': 900,
      'token-keys': [{ 'token-type': 2, 'token-key': toBase64Url(pair.publicKeyBytes), 'not-before': epoch * 900, epoch }],
    };
    const seen: Array<{ headers: Record<string, string>; body: Uint8Array }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith(PRIVACY_PASS_DIRECTORY_PATH)) return new Response(JSON.stringify(directory), { headers: { 'content-type': 'application/json' } });
      const body = new Uint8Array(init!.body as Uint8Array);
      seen.push({ headers: Object.fromEntries(new Headers(init?.headers).entries()), body });
      return new Response(await issuePrivacyPassToken(pair, body), { headers: { 'content-type': 'application/private-token-response' } });
    };
    const device = ed25519KeyPairFromSeed(randomBytes(32));
    const ticket = await requestVoteTicket({
      issuerUrl: 'https://relay.example',
      deviceSeed: device.seed,
      devicePublicKey: device.publicKeyBytes,
      declaration: { profile_active: true, best_provenance_tier: 'Tier3', attested_resources: 3, client: 'test', client_version: '0' },
      fetchImpl,
      now: new Date(epoch * 900_000 + 1_000),
    });
    expect(ticket.epoch).toBe(epoch);
    expect(await verifyPrivacyPassToken(pair.publicKey, ticket.token)).toBe(true);
    expect(seen[0]!.headers['x-lifemesh-device-key']).toBe(toBase64Url(device.publicKeyBytes));
    expect(seen[0]!.headers['x-lifemesh-epoch']).toBe(String(epoch));
    expect(verifyLiveness(device.publicKeyBytes, epoch, seen[0]!.body, seen[0]!.headers[LIVENESS_HEADERS.declaration]!, fromBase64Url(seen[0]!.headers[LIVENESS_HEADERS.signature]!))).toBe(true);
  }, 60_000);
});

describe('anonymous counting: Prio3Histogram, six buckets', () => {
  it('maps every result to its documented bucket, padding with 5', () => {
    const status = (s: MatchStatus, tier: 'Tier1' | 'Tier2' | 'Tier3' | null) => histogramBucket({ status: s, bestTier: tier });
    expect([status('HIGH_MATCH', 'Tier1'), status('HIGH_MATCH', 'Tier2'), status('HIGH_MATCH', 'Tier3')]).toEqual([0, 1, 2]);
    expect([status('PARTIAL_MATCH_ACTIONABLE', 'Tier1'), status('PARTIAL_MATCH_ACTIONABLE', 'Tier2'), status('PARTIAL_MATCH_ACTIONABLE', 'Tier3')]).toEqual([3, 4, 5]);
    expect(status('NO_MATCH', 'Tier1')).toBe(5);
    expect(histogramBucket({ status: 'NO_MATCH' })).toBe(5);
  });

  it('aggregates 35 matches and 65 non-matches into the exact counts through both aggregators', async () => {
    const vdaf = histogramVdaf();
    const reports: Shard[] = [];
    for (let index = 0; index < 100; index++) reports.push(await shard(vdaf, index < 35 ? 1 : 5));
    expect(await aggregate(vdaf, reports)).toEqual([0, 35, 0, 0, 0, 65]);
    // The wire sizes the decoders insist on.
    const { publicShare, leaderShare, helperShare } = reports[0]!;
    expect(publicShare).toHaveLength(2 * vdaf.xof.seedSize);
    expect(leaderShare).toHaveLength(vdaf.flp.field.encodedSize * (vdaf.flp.measurementLen + vdaf.flp.proofLen) + vdaf.xof.seedSize);
    expect(helperShare).toHaveLength(3 * vdaf.xof.seedSize);
  }, 120_000);

  it('drops a client that lies about its measurement: the zero-knowledge proof fails', async () => {
    const vdaf = histogramVdaf();
    const honest = await shard(vdaf, 2);
    // The library refuses to shard 99999, so a liar has to craft the shares itself: it sharded bucket 1
    // honestly and now swaps in a vector holding two units. Neither aggregator can tell from the share —
    // only the proof can.
    await expect(vdaf.shardEncoded(99999 as never, Buffer.from(randomBytes(vdaf.nonceSize)), Buffer.from(randomBytes(vdaf.randSize)))).rejects.toThrow(/must an integer in/);
    const crafted = await shard(vdaf, 1);
    const twoUnits: Shard = { ...crafted, leaderShare: encodeLeaderInputShare(vdaf, crafted.leaderShare, [1n, 1n, 0n, 0n, 0n, 0n]) };
    await expect(aggregate(vdaf, [honest, twoUnits])).rejects.toThrow(/Verify error/);
    const inflated: Shard = { ...crafted, leaderShare: encodeLeaderInputShare(vdaf, crafted.leaderShare, [99999n, 0n, 0n, 0n, 0n, 0n]) };
    await expect(aggregate(vdaf, [inflated])).rejects.toThrow(/Verify error/);
    // The untouched crafted report is fine, so the failure above is the proof, not the encoding.
    expect(await aggregate(vdaf, [honest, crafted])).toEqual([0, 1, 1, 0, 0, 0]);
    // The decoders refuse malformed wire input instead of reading past it.
    expect(() => decodePublicShare(vdaf, new Uint8Array(3))).toThrow(/public share/);
    expect(() => decodePreparationMessage(vdaf, new Uint8Array(15))).toThrow(/preparation message/);
    expect(() => decodeAggregatorShare(vdaf, new Uint8Array(16))).toThrow(/aggregate share/);
    await expect(decodeInputShare(vdaf, 1, new Uint8Array(17))).rejects.toThrow(/helper input share/);
    await expect(decodeInputShare(vdaf, 0, new Uint8Array(17))).rejects.toThrow(/leader input share/);
  }, 120_000);
});

describe('anonymous counting: DAP-09 on the wire', () => {
  it('parses the report the official client produces, opens both shares and aggregates the right bucket', async () => {
    const vdaf = histogramVdaf();
    const leaderKeys = await generateDapHpkeKeyPair(1);
    const helperKeys = await generateDapHpkeKeyPair(7);
    expect(leaderKeys.config).toMatchObject({ ...DAP_HPKE_SUITE, id: 1 });
    const taskId = '3XTBHxTtUAtI516GeXZsVIKjBPYVNIYmF94vEBb4jcY';
    const taskIdRaw = taskIdBytes(taskId);
    expect(taskIdRaw).toHaveLength(32);
    expect(() => taskIdBytes('too-short')).toThrow(/32 bytes/);

    let uploaded: Uint8Array | undefined;
    const authorizationSeen: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('hpke_config')) {
        expect(url.searchParams.get('task_id')).toBe(taskId);
        const list = encodeHpkeConfigList([url.host.startsWith('leader') ? leaderKeys.config : helperKeys.config]);
        return new Response(list, { headers: { 'content-type': DAP_CONTENT_TYPES.hpkeConfigList } });
      }
      expect(init?.method).toBe('PUT');
      expect(new Headers(init?.headers).get('content-type')).toBe(DAP_CONTENT_TYPES.report);
      authorizationSeen.push(new Headers(init?.headers).get('authorization') ?? '');
      uploaded = new Uint8Array(init!.body as Uint8Array);
      return new Response(null, { status: 200 });
    };
    const submitted = await submitAnonymousHistogram({ taskId, leaderUrl: 'https://leader.example/', helperUrl: 'https://helper.example', authorization: 'PrivateToken token="abc"', bucket: 4, timePrecisionSeconds: 900, timestamp: new Date(1_700_000_123_000), fetchImpl });
    expect(authorizationSeen).toEqual(['PrivateToken token="abc"']);
    expect(submitted.time).toBe(Math.floor(1_700_000_123 / 900) * 900);

    const report = parseDapReport(uploaded!);
    expect(toBase64Url(report.reportId)).toBe(submitted.reportId);
    expect(report.time).toBe(submitted.time);
    expect(report.leaderCiphertext.configId).toBe(1);
    expect(report.helperCiphertext.configId).toBe(7);

    const aad = dapInputShareAad(taskIdRaw, report.reportId, report.time, report.publicShare);
    const leaderPlain = parsePlaintextInputShare(await dapOpen(leaderKeys, report.leaderCiphertext, dapInputShareInfo(DAP_ROLE.leader), aad));
    const helperPlain = parsePlaintextInputShare(await dapOpen(helperKeys, report.helperCiphertext, dapInputShareInfo(DAP_ROLE.helper), aad));
    expect([...leaderPlain.extensions]).toEqual([]);
    expect(await aggregate(vdaf, [{ nonce: report.reportId, publicShare: report.publicShare, leaderShare: leaderPlain.payload, helperShare: helperPlain.payload }])).toEqual([0, 0, 0, 0, 1, 0]);

    // The Leader cannot open the Helper's share; a tampered AAD fails authentication.
    await expect(dapOpen(leaderKeys, report.helperCiphertext, dapInputShareInfo(DAP_ROLE.helper), aad)).rejects.toThrow();
    await expect(dapOpen(leaderKeys, report.leaderCiphertext, dapInputShareInfo(DAP_ROLE.leader), dapInputShareAad(taskIdRaw, report.reportId, report.time + 1, report.publicShare))).rejects.toThrow();
    expect(() => parseDapReport(uploaded!.subarray(0, 40))).toThrow(/truncated/);
    expect(() => parseDapReport(new Uint8Array([...uploaded!, 0]))).toThrow(/trailing/);
  }, 120_000);

  it('seals and opens with the same config encoding', async () => {
    const keys = await generateDapHpkeKeyPair(3);
    const sealed = await dapSeal(keys.config, new Uint8Array([1]), new Uint8Array([9, 9]), new Uint8Array([7]));
    expect(sealed.configId).toBe(3);
    expect(await dapOpen(keys, sealed, new Uint8Array([1]), new Uint8Array([7]))).toEqual(new Uint8Array([9, 9]));
    const pair: DapHpkeKeyPair = { config: keys.config, privateKeyRaw: keys.privateKeyRaw };
    expect(pair.privateKeyRaw).toHaveLength(32);
  });
});

describe('anonymous counting: the release', () => {
  it('draws discrete Laplace noise with the documented σ ≈ 2.83 at ε = 0.5', () => {
    const scale = 1 / DP_DEFAULTS.epsilon;
    expect(laplaceSigma(scale)).toBeCloseTo(2.83, 1);
    const draws = Array.from({ length: 40_000 }, () => sampleDiscreteLaplace(scale));
    const mean = draws.reduce((a, b) => a + b, 0) / draws.length;
    const variance = draws.reduce((a, b) => a + (b - mean) ** 2, 0) / draws.length;
    expect(Math.abs(mean)).toBeLessThan(0.15);
    expect(Math.sqrt(variance)).toBeGreaterThan(2.6);
    expect(Math.sqrt(variance)).toBeLessThan(3.05);
    expect(Number.isInteger(draws[0])).toBe(true);
    expect(() => sampleDiscreteLaplace(0)).toThrow(/positive/);
    // 95% accuracy of one noisy count is b·ln(1/α) ≈ 6; the sum of three is narrower than three times that.
    expect(laplaceAccuracy(scale)).toBeCloseTo(5.99, 1);
    const sumThree = laplaceSumAccuracy(scale, 3);
    expect(sumThree).toBeGreaterThan(6);
    expect(sumThree).toBeLessThan(18);
    const covered = Array.from({ length: 6_000 }, () => sampleDiscreteLaplace(scale) + sampleDiscreteLaplace(scale) + sampleDiscreteLaplace(scale)).filter((value) => Math.abs(value) <= sumThree).length / 6_000;
    expect(covered).toBeGreaterThan(0.93);
    expect(covered).toBeLessThan(0.97);
  });

  it('hides a cohort under k and otherwise answers with 95% intervals only', () => {
    const release: DpRelease = { noisyCounts: [5, 4, 3, 40, 40, 500], mechanism: 'ts-discrete-laplace', scale: 2, sigma: 2.83, epsilonSpent: 0.5 };
    const hidden = feasibilityEstimate({ demandId: 'dmd_1', batchCompletedAt: '2026-12-20T04:00:00Z', release });
    expect(hidden.estimated_cohort).toEqual({ status: 'below_k_threshold', display: '< 20 (受 k-匿名隐私保护)' });
    expect(hidden.privacy_guarantee).toEqual({ protocol: 'IETF-DAP-Prio3+Laplace', epsilon: 0.5, k_threshold: 20 });

    const shown = feasibilityEstimate({ demandId: 'dmd_2', batchCompletedAt: '2026-12-20T04:00:00Z', release: { noisyCounts: [40, 80, 15, 110, 120, 900], mechanism: 'opendp-discrete-laplace', scale: 2, sigma: 2.83, epsilonSpent: 0.5 } });
    expect(shown.privacy_guarantee).toEqual({ protocol: 'IETF-DAP-Prio3+OpenDP', epsilon: 0.5, k_threshold: 20 });
    const cohort = shown.estimated_cohort;
    if (cohort.status !== 'ok') throw new Error('a cohort of 135 must be shown');
    expect(cohort.high_match_total_range[0]).toBeLessThan(135);
    expect(cohort.high_match_total_range[1]).toBeGreaterThan(135);
    expect(cohort.by_provenance_tier.tier2_corroborated_range).toEqual([74, 86]);
    expect(cohort.partial_match_actionable_range[0]).toBeLessThan(230);
    expect(cohort.partial_match_actionable_range[1]).toBeGreaterThan(230);
    // A negative noisy count is clamped: the dashboard never shows a negative number of people.
    const clamped = feasibilityEstimate({ demandId: 'dmd_3', batchCompletedAt: 'x', release: { ...release, noisyCounts: [-3, 30, 2, 0, 1, 5] } });
    if (clamped.estimated_cohort.status !== 'ok') throw new Error('unreachable');
    expect(clamped.estimated_cohort.by_provenance_tier.tier1_verified_range).toEqual([0, 6]);
  });

  it('charges the annual ε ledger per cluster and refuses to overspend', () => {
    let year = 2026;
    const ledger = new EpsilonLedger(2.0, () => new Date(`${year}-06-01T00:00:00Z`));
    ledger.spend('org-a', 0.5);
    ledger.spend('org-a', 0.5);
    ledger.spend('org-b', 1.5);
    expect(ledger.view('org-a')).toMatchObject({ spent: 1, remaining: 1, releases: 2 });
    expect(ledger.refusal('org-a', 1.0)).toBeUndefined();
    ledger.spend('org-a', 0.75);
    expect(ledger.refusal('org-a', 0.5)).toMatch(/budget exhausted for cluster org-a in 2026/);
    expect(() => ledger.spend('org-a', 0.5)).toThrow(/budget exhausted/);
    expect(ledger.refusal('org-b', 0.5)).toBeUndefined();
    // A new year resets the budget; the snapshot survives a restart.
    year = 2027;
    expect(ledger.view('org-a')).toMatchObject({ spent: 0, remaining: 2 });
    const restored = new EpsilonLedger(2.0, () => new Date('2026-06-01T00:00:00Z'));
    restored.restore(ledger.snapshot());
    expect(restored.view('org-a', 2026).spent).toBeCloseTo(1.75);
    expect(() => new EpsilonLedger(0)).toThrow(/positive/);
  });
});
