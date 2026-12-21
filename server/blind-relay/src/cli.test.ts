/**
 * The command line against a running relay: key generation, KYB, offline
 * preflight, signed submission, verified sync (including a rejected wrong key),
 * status, admin review and operator listing.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { didKeyFromEd25519, ed25519KeyPairFromSeed, fromBase64Url, hpkePublicKeyToBase64Url, toBase64Url } from '@lifemesh/dsh-health-core/crypto';
import { runCli, type CliIO } from './cli.ts';
import { HeadTracker, portalHeaders, verifyHeadChains, verifyPublishedManifest, type RelayKeyInfo } from './client.ts';
import { createRuntime, startRelayServer } from './index.ts';
import type { SignedTreeHead } from '@lifemesh/dsh-health-core/contracts';
import { demand, makeOrg, type TestOrg } from './test-helpers.ts';

async function cli(argv: string[], env: Record<string, string | undefined> = {}): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    const code = await runCli(argv, { stdout: (line) => void stdout.push(line), stderr: (line) => void stderr.push(line) });
    return { code, stdout, stderr };
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe('blind-relay command line', () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof startRelayServer>>;
  let relayUrl: string;
  let org: TestOrg;
  const seed = () => toBase64Url(org.seed);

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'lm-cli-'));
    const runtime = await createRuntime({ autoKyb: true, autoPublish: true, adminToken: 'cli-admin-token', logKeySeed: new Uint8Array(32).fill(5), platformKeySeed: new Uint8Array(32).fill(6), pythonPath: 'python3' });
    server = await startRelayServer(runtime, { port: 0 });
    relayUrl = server.url;
    org = await makeOrg();
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    await rm(dir!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('prints help, refuses unknown commands and generates an organisation identity', async () => {
    const help = await cli(['help']);
    expect(help.code).toBe(0);
    expect(help.stdout.join('\n')).toContain('sync --relay-url');
    expect((await cli(['nonsense'])).code).toBe(2);
    expect((await cli(['submit'])).code).toBe(2);
    const keygen = await cli(['org', 'keygen']);
    expect(keygen.code).toBe(0);
    expect(keygen.stderr[0]).toMatch(/keep the seed and the HPKE private key offline/);
    const identity = JSON.parse(keygen.stdout.join('\n')) as { did: string; ed25519_seed: string; hpke_x25519_pubkey: string; hpke_x25519_privkey: string };
    expect(identity.did).toMatch(/^did:key:z6Mk[A-HJ-NP-Za-km-z1-9]{44}$/);
    expect(identity.did).toBe(didKeyFromEd25519(ed25519KeyPairFromSeed(fromBase64Url(identity.ed25519_seed)).publicKeyBytes));
    expect(identity.ed25519_seed).toMatch(/^[\w-]{43}$/);
    expect(identity.hpke_x25519_pubkey).toMatch(/^[\w-]{43}$/);
    expect(identity.hpke_x25519_privkey).not.toBe(identity.hpke_x25519_pubkey);
  });

  it('compiles eligibility prose', async () => {
    const compiled = await cli(['compile', 'Inclusion Criteria:\n- Adults aged 40 to 65 years with non-small cell lung cancer\n- EGFR mutation positive', '--scenario', 'A_trial']);
    expect(compiled.code).toBe(0);
    const result = JSON.parse(compiled.stdout.join('\n')) as { stage1_omics_probes: { clauses: unknown[] }; audit: { rejected: string[] } };
    expect(result.stage1_omics_probes.clauses).toHaveLength(1);
    expect(result.audit.rejected).toEqual([]);
    expect((await cli(['compile'])).code).toBe(2);
  });

  it('registers an organisation through KYB from a JSON file', async () => {
    const orgFile = path.join(dir, 'org.json');
    await writeFile(orgFile, JSON.stringify({ org_name: org.org_name, org_type: org.org_type, kyb_trust_grade: org.grade, hpke_x25519_pubkey: hpkePublicKeyToBase64Url(org.hpke.publicKeyRaw), ethics_attestation: { irb_or_ec_id: 'IRB-2026-0412', issuing_board: 'Central Ethics Committee', dua_sha256: 'a'.repeat(64), dua_url: 'https://example.org/dua.pdf' }, contact: 'research@example.org' }));
    const kyb = await cli(['org', 'kyb', '--org', orgFile, '--seed', seed(), '--relay-url', relayUrl]);
    expect(kyb.code, kyb.stderr.join('\n')).toBe(0);
    expect(JSON.parse(kyb.stdout.join('\n'))).toEqual({ org_id: org.did, status: 'verified' });
    // A seed that does not match the did is refused before anything is sent.
    expect((await cli(['org', 'kyb', '--org', orgFile, '--seed', seed(), '--did', 'did:key:z6Mksomeoneelse', '--relay-url', relayUrl])).code).toBe(2);
    expect((await cli(['org', 'kyb', '--org', orgFile, '--seed', 'short', '--relay-url', relayUrl])).code).toBe(2);
  });

  it('preflights a draft offline and a draft that violates a red line', async () => {
    const orgFile = path.join(dir, 'org.json');
    const good = path.join(dir, 'good.json');
    await writeFile(good, JSON.stringify(demand(org, { id: 'dmd_2026_cli_demand_0001', keywords: ['command', 'line', 'preflight', 'draft'] })));
    const passed = await cli(['preflight', good, '--seed', seed(), '--org', orgFile, '--offline']);
    expect(passed.code, passed.stderr.join('\n')).toBe(0);
    const review = JSON.parse(passed.stdout.join('\n')) as { final: string; decisions: Array<{ rule: string; outcome: string }> };
    expect(review.final).toBe('publish');
    expect(review.decisions.find((d) => d.rule === 'SCHEMA')?.outcome).toBe('pass');
    const bad = path.join(dir, 'bad.json');
    await writeFile(bad, JSON.stringify(demand(org, { id: 'dmd_2026_cli_demand_0002', ageMin: 47, ageMax: 47, keywords: ['exact', 'age', 'probe', 'draft'] })));
    const failed = await cli(['preflight', bad, '--seed', seed(), '--org', orgFile, '--offline']);
    expect(failed.code).toBe(1);
    expect((JSON.parse(failed.stdout.join('\n')) as { final: string }).final).toBe('rejected');
    expect((await cli(['preflight', path.join(dir, 'missing.json'), '--seed', seed()])).code).toBe(1);
  });

  it('submits a signed demand, follows it and lists the drops', async () => {
    const manifestFile = path.join(dir, 'good.json');
    const submitted = await cli(['submit', manifestFile, '--seed', seed(), '--relay-url', relayUrl]);
    expect(submitted.code, submitted.stderr.join('\n')).toBe(0);
    expect(JSON.parse(submitted.stdout.join('\n'))).toMatchObject({ demand_id: 'dmd_2026_cli_demand_0001', status: 'published' });
    // The same manifest again is an idempotent replay; the same id carrying other content is rejected.
    const replayed = await cli(['submit', manifestFile, '--seed', seed(), '--relay-url', relayUrl]);
    expect(replayed.code, replayed.stderr.join('\n')).toBe(0);
    expect(JSON.parse(replayed.stdout.join('\n'))).toMatchObject({ demand_id: 'dmd_2026_cli_demand_0001', status: 'published', idempotent: true });
    const changedFile = path.join(dir, 'changed.json');
    await writeFile(changedFile, JSON.stringify({ ...demand(org, { id: 'dmd_2026_cli_demand_0001', keywords: ['command', 'line', 'preflight', 'draft'] }), summary_markdown: { en: 'Something else entirely.' } }));
    expect((await cli(['submit', changedFile, '--seed', seed(), '--relay-url', relayUrl])).code).toBe(1);
    const status = await cli(['status', 'dmd_2026_cli_demand_0001', '--seed', seed(), '--relay-url', relayUrl]);
    expect(JSON.parse(status.stdout.join('\n'))).toMatchObject({ submission: { demand_id: 'dmd_2026_cli_demand_0001', status: 'published' } });
    const drops = await cli(['drops', 'dmd_2026_cli_demand_0001', '--seed', seed(), '--relay-url', relayUrl]);
    expect(JSON.parse(drops.stdout.join('\n'))).toEqual({ demand_id: 'dmd_2026_cli_demand_0001', drops: [] });
    // Without the seed nothing is signed.
    expect((await cli(['status', 'dmd_2026_cli_demand_0001', '--relay-url', relayUrl], { LIFEMESH_ORG_SEED: undefined })).code).toBe(2);
  });

  it('syncs and verifies the log, and fails closed on a wrong pinned key or a forged manifest', async () => {
    const synced = await cli(['sync', '--relay-url', relayUrl]);
    expect(synced.code, synced.stderr.join('\n')).toBe(0);
    expect(synced.stdout.join('\n')).toMatch(/#\s+0\s+dmd_2026_cli_demand_0001\s+B_rwd/);
    expect(synced.stdout.join('\n')).toMatch(/verified 1\/1 manifests · next cursor 1/);
    const asJson = JSON.parse((await cli(['sync', '--relay-url', relayUrl, '--json'])).stdout.join('\n')) as { verified: number; keys: RelayKeyInfo; page: { latest_sth: { tree_size: number } } };
    expect(asJson.verified).toBe(1);
    expect(asJson.page.latest_sth.tree_size).toBe(1);
    expect(asJson.keys.log_key).toBe(toBase64Url(ed25519KeyPairFromSeed(new Uint8Array(32).fill(5)).publicKeyBytes));

    // A pinned log key that is not the relay's makes every proof untrustworthy.
    const wrong = await cli(['sync', '--relay-url', relayUrl, '--pinned-log-key', toBase64Url(ed25519KeyPairFromSeed(new Uint8Array(32).fill(9)).publicKeyBytes)]);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr.join('\n')).toMatch(/FAILED dmd_2026_cli_demand_0001: signed tree head does not verify/);

    // The verifier itself: a tampered manifest, a wrong log id and a forked head are all caught.
    const keys = asJson.keys;
    // A second leaf makes the first leaf's inclusion path non-trivial.
    const second = path.join(dir, 'second.json');
    await writeFile(second, JSON.stringify(demand(org, { id: 'dmd_2026_cli_demand_0003', keywords: ['second', 'leaf', 'inclusion', 'path'] })));
    expect((await cli(['submit', second, '--seed', seed(), '--relay-url', relayUrl])).code).toBe(0);
    const page = await (await fetch(`${relayUrl}/v1/demands/sync`)).json() as { items: Array<Record<string, any>>; latest_sth: SignedTreeHead };
    const manifest = page.items[0]!;
    const secondManifest = page.items[1]!;
    expect(secondManifest.transparency_proof.inclusion_audit_path).toHaveLength(1);
    expect(verifyPublishedManifest(manifest as never, keys).ok).toBe(true);
    expect(verifyPublishedManifest(secondManifest as never, keys).ok).toBe(true);
    expect(verifyPublishedManifest({ ...manifest, title: { en: 'rewritten' } } as never, keys).reasons).toEqual(['platform signature does not verify', 'inclusion proof does not verify']);
    expect(verifyPublishedManifest({ ...manifest, transparency_proof: { ...manifest.transparency_proof, log_id: 'another-log' } } as never, keys).reasons).toEqual([expect.stringMatching(/log id another-log is not the pinned log/)]);
    expect(verifyPublishedManifest({ ...secondManifest, transparency_proof: { ...secondManifest.transparency_proof, inclusion_audit_path: [] } } as never, keys).reasons).toEqual(['inclusion proof does not verify']);
    expect(verifyPublishedManifest({ ...manifest, crypto: { ...manifest.crypto, platform_ed25519_signature: 'not-base64!!' } } as never, keys).ok).toBe(false);
    const firstHead = JSON.parse(manifest.transparency_proof.signed_tree_head) as SignedTreeHead;
    const consistencyProof = async (first: number, second: number): Promise<string[]> => ((await (await fetch(`${relayUrl}/v1/tlog/consistency?first=${first}&second=${second}`)).json()) as { consistency_path: string[] }).consistency_path;
    expect(verifyHeadChains(manifest.transparency_proof, firstHead, []).ok).toBe(true);
    expect(verifyHeadChains(manifest.transparency_proof, { ...firstHead, root_hash: 'b'.repeat(64) }, [])).toEqual({ ok: false, reason: 'same tree size, different roots' });
    expect(verifyHeadChains(manifest.transparency_proof, page.latest_sth, [])).toEqual({ ok: false, reason: 'consistency proof does not verify' });
    expect(verifyHeadChains(manifest.transparency_proof, page.latest_sth, await consistencyProof(1, 2)).ok).toBe(true);
    expect(verifyHeadChains({ tree_size: 3, signed_tree_head: manifest.transparency_proof.signed_tree_head }, page.latest_sth, [])).toEqual({ ok: false, reason: 'manifest head is newer than the latest head' });

    // A head tracker refuses a rewind and a fork, and accepts a genuine extension only with a consistency proof.
    const tracker = new HeadTracker(keys);
    expect(await tracker.check(firstHead, async () => [])).toBeUndefined();
    // A rewritten head fails its signature as well as the rewind check.
    expect(await tracker.check({ ...firstHead, tree_size: 0 }, async () => [])).toEqual(['signed tree head does not verify against the pinned log key', 'tree rewound from 1 to 0']);
    const fork = { ...firstHead, root_hash: 'c'.repeat(64) };
    expect(await tracker.check(fork, async () => [])).toEqual(['signed tree head does not verify against the pinned log key', 'same tree size, different root: the relay forked its history']);
    expect(await tracker.check(page.latest_sth, async () => [])).toEqual([expect.stringMatching(/consistency proof 1\.\.2 does not verify/)]);
    expect(tracker.head?.tree_size).toBe(1);
    expect(await tracker.check(page.latest_sth, consistencyProof)).toBeUndefined();
    expect(tracker.head?.tree_size).toBe(2);
    // The shared portal signer produces headers the relay accepts, and binds the exact path.
    const route = '/v1/portal/demands/dmd_2026_cli_demand_0001';
    const portalSigned = portalHeaders({ did: org.did, seed: seed() }, 'GET', route, '');
    expect(Object.keys(portalSigned).sort()).toEqual(['content-type', 'x-lifemesh-nonce', 'x-lifemesh-org', 'x-lifemesh-signature', 'x-lifemesh-timestamp']);
    expect((await fetch(`${relayUrl}${route}`, { headers: portalSigned })).status).toBe(200);
    const forAnotherPath = portalHeaders({ did: org.did, seed: seed() }, 'GET', '/v1/portal/demands/other', '');
    expect((await fetch(`${relayUrl}${route}`, { headers: forAnotherPath })).status).toBe(401);
  });

  it('performs operator actions with the admin token', async () => {
    const held = path.join(dir, 'held.json');
    await writeFile(held, JSON.stringify(demand(org, { id: 'dmd_2026_cli_held_0001', ageMin: 6, ageMax: 9, keywords: ['held', 'for', 'human', 'review'] })));
    const submitted = JSON.parse((await cli(['submit', held, '--seed', seed(), '--relay-url', relayUrl])).stdout.join('\n')) as { submission_id: string; status: string };
    expect(submitted.status).toBe('pending_review');
    const env = { LIFEMESH_RELAY_ADMIN_TOKEN: 'cli-admin-token' };
    const listed = await cli(['admin', 'list', '--relay-url', relayUrl], env);
    expect(listed.code).toBe(0);
    expect(listed.stdout.join('\n')).toContain(`pending_review  ${'dmd_2026_cli_held_0001'.padEnd(36)} ${submitted.submission_id}`);
    expect((await cli(['admin', 'list', '--relay-url', relayUrl], { LIFEMESH_RELAY_ADMIN_TOKEN: undefined })).code).toBe(2);
    const wrongToken = await cli(['admin', 'list', '--relay-url', relayUrl], { LIFEMESH_RELAY_ADMIN_TOKEN: 'wrong' });
    expect(wrongToken.code).toBe(1);
    expect(wrongToken.stderr.join('\n')).toMatch(/GET \/v1\/admin\/submissions → HTTP 401 admin_required/);
    const approved = await cli(['admin', 'approve', submitted.submission_id, '--note', 'Paediatric sign-off obtained', '--relay-url', relayUrl], env);
    expect(JSON.parse(approved.stdout.join('\n'))).toMatchObject({ submission: { status: 'published' } });
    // A published submission is past the review stage: 409 from the relay, reported as a failure.
    const late = await cli(['admin', 'reject', submitted.submission_id, '--note', 'late', '--relay-url', relayUrl], env);
    expect(late.code).toBe(1);
    expect(late.stderr.join('\n')).toMatch(/HTTP 409 wrong_status/);
    const unfrozen = await cli(['admin', 'unfreeze', org.did, '--relay-url', relayUrl], env);
    expect(JSON.parse(unfrozen.stdout.join('\n'))).toEqual({ org_id: org.did, status: 'verified' });
    expect((await cli(['admin', 'approve', submitted.submission_id, '--relay-url', relayUrl], env)).code).toBe(2);
  });

  it('prints the keys the relay would use from the environment', async () => {
    const keys = await cli(['keys'], { LIFEMESH_RELAY_LOG_KEY_SEED: toBase64Url(new Uint8Array(32).fill(5)), LIFEMESH_RELAY_PLATFORM_KEY_SEED: toBase64Url(new Uint8Array(32).fill(6)) });
    expect(JSON.parse(keys.stdout.join('\n'))).toMatchObject({ log_id: 'lifemesh-tlog-2026', log_key: toBase64Url(ed25519KeyPairFromSeed(new Uint8Array(32).fill(5)).publicKeyBytes), platform_key: toBase64Url(ed25519KeyPairFromSeed(new Uint8Array(32).fill(6)).publicKeyBytes), voucher_denominations_usd_cents: [500, 3000, 5000, 20000] });
    const bad = await cli(['keys'], { LIFEMESH_RELAY_LOG_KEY_SEED: 'too-short' });
    expect(bad.code).toBe(1);
    expect(bad.stderr.join('\n')).toMatch(/32-byte base64url seed/);
  });
});
