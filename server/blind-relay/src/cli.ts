#!/usr/bin/env node
/**
 * `@lifemesh/blind-relay` command line.
 *
 *   blind-relay serve [--port 8787] [--host 127.0.0.1]      run the relay (LIFEMESH_RELAY_* env, see README)
 *   blind-relay keys                                         print the log and platform public keys from the environment
 *   blind-relay sync --relay-url URL [--cursor N] [--json]   pull and *verify* the global demand log
 *   blind-relay preflight manifest.json --seed S [--org org.json]
 *                                                           run the six admission rules offline before submitting
 *   blind-relay compile "Inclusion Criteria: …"              natural language → ELM / probes / criteria draft
 *   blind-relay org keygen                                   new did:key + Ed25519 seed + HPKE X25519 key pair
 *   blind-relay org kyb --org org.json --seed S --relay-url U submit KYB
 *   blind-relay submit manifest.json --seed S --relay-url U  sign and submit a demand
 *   blind-relay status <id> | drops <demand-id>              follow a submission / fetch encrypted drop boxes
 *   blind-relay admin list|approve|reject|unfreeze|org-approve|org-suspend
 *
 * Secrets come from flags or the environment and are never logged: LIFEMESH_ORG_SEED,
 * LIFEMESH_RELAY_ADMIN_TOKEN, LIFEMESH_RELAY_URL.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalJson, didKeyFromEd25519, ed25519KeyPairFromSeed, ed25519Sign, fromBase64Url, generateHpkeKeyPair, hpkePublicKeyToBase64Url, openDrop, toBase64Url } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest, OrgType } from '@lifemesh/dsh-health-core/contracts';
import { VOUCHER_DENOMINATIONS_CENTS } from '@lifemesh/dsh-health-core/crypto/blind-voucher';
import { fetchKeys, portalHeaders, syncAndVerify, type RelayKeyInfo } from './client.ts';
import { configFromEnv, resolveConfig } from './config.ts';
import { createRuntime } from './relay.ts';
import { startRelayServer } from './serve.ts';
import { auditCompiled, compileNaturalLanguage } from './portal/compile.ts';
import { CtGovRegistry } from './review/r1.ts';
import { reviewSubmission } from './review/pipeline.ts';
import { RelayKeys } from './signing.ts';
import { MemoryRelayStore } from './store/memory-store.ts';
import type { OrgRecord } from './store/types.ts';

export interface CliIO {
  stdout(line: string): void;
  stderr(line: string): void;
}

interface Args {
  words: string[];
  flags: Record<string, string | true>;
}

function parse(argv: string[]): Args {
  const args: Args = { words: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const equals = token.indexOf('=');
      if (equals > 0) args.flags[token.slice(2, equals)] = token.slice(equals + 1);
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--')) args.flags[token.slice(2)] = argv[++i]!;
      else args.flags[token.slice(2)] = true;
    } else args.words.push(token);
  }
  return args;
}

const HELP = `LifeMesh blind relay

  serve [--port N] [--host H]        run the relay (configuration: LIFEMESH_RELAY_* environment variables)
  keys                               print the transparency-log and platform public keys from the environment
  sync --relay-url U [--cursor N] [--limit N] [--pinned-log-key K] [--pinned-platform-key K] [--json]
                                     pull a demand page and verify every signature, proof and consistency proof
  preflight <manifest.json> --seed S [--org org.json] [--script script.py] [--clip-bound C] [--offline]
                                     run R1–R6 offline against a draft before it is submitted
  compile "<eligibility prose>" [--scenario A_trial|B_rwd|C_longitudinal|D_compute]
                                     natural language → ELM, omics probes and stage-2 criteria (audited)
  org keygen                         new did:key, Ed25519 seed and HPKE X25519 key pair (printed as JSON)
  org kyb --org org.json --seed S --relay-url U
                                     submit an organisation for KYB (org.json: org_name, org_type, kyb_trust_grade, …)
  submit <manifest.json> --seed S --relay-url U [--script script.py] [--clip-bound C]
                                     sign a Demand Manifest with the organisation key and submit it for review
  status <submission-or-demand-id> --seed S --relay-url U
  drops <demand-id> --seed S --relay-url U [--out dir] [--hpke-private-key K] [--ack ACCEPTED|REJECTED --reason "…"]
  admin list|approve <id> --note "…"|reject <id> --note "…"|unfreeze <did>|org-approve <did>|org-suspend <did> --relay-url U
                                     operator actions (LIFEMESH_RELAY_ADMIN_TOKEN)

Environment: LIFEMESH_RELAY_URL, LIFEMESH_ORG_SEED, LIFEMESH_RELAY_ADMIN_TOKEN, plus every LIFEMESH_RELAY_* setting of \`serve\`.
`;

const out = (io: CliIO, value: unknown) => io.stdout(JSON.stringify(value, null, 2));
const flag = (args: Args, name: string, env?: string): string | undefined => {
  const value = args.flags[name];
  if (typeof value === 'string') return value;
  if (value === true) return '';
  return env ? process.env[env] || undefined : undefined;
};
const need = (value: string | undefined, what: string): string => {
  if (!value) throw new UsageError(`${what} is required`);
  return value;
};
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const trim = (url: string) => url.replace(/\/+$/, '');

class UsageError extends Error {}

/** The organisation identity: did:key plus the Ed25519 seed behind it. */
function identity(args: Args): { did: string; seed: string } {
  const seed = need(flag(args, 'seed', 'LIFEMESH_ORG_SEED'), '--seed (or LIFEMESH_ORG_SEED)');
  let seedBytes: Uint8Array;
  try {
    seedBytes = fromBase64Url(seed);
  } catch {
    throw new UsageError('--seed must be base64url');
  }
  if (seedBytes.length !== 32) throw new UsageError('--seed must be a 32-byte Ed25519 seed in base64url');
  const derived = didKeyFromEd25519(ed25519KeyPairFromSeed(seedBytes).publicKeyBytes);
  const did = flag(args, 'did', 'LIFEMESH_ORG_DID') ?? derived;
  if (did !== derived) throw new UsageError('--did does not match the key behind --seed');
  return { did, seed };
}

/** Sends an authenticated portal / admin request; a non-2xx answer becomes an error that names the relay's reason. */
async function call(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, init);
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  if (!response.ok) {
    const error = (parsed as { error?: { code?: string; message?: string } })?.error;
    throw new Error(`${init.method} ${new URL(url).pathname} → HTTP ${response.status}${error ? ` ${error.code}: ${error.message}` : ` ${text.slice(0, 200)}`}`);
  }
  return parsed;
}

async function portal(args: Args, method: string, route: string, body?: unknown): Promise<unknown> {
  const relay = need(flag(args, 'relay-url', 'LIFEMESH_RELAY_URL'), '--relay-url (or LIFEMESH_RELAY_URL)');
  const who = identity(args);
  const raw = body === undefined ? '' : JSON.stringify(body);
  return call(`${trim(relay)}${route}`, { method, headers: portalHeaders(who, method, route, raw), ...(body === undefined ? {} : { body: raw }) });
}

async function admin(args: Args, method: string, route: string, body?: unknown): Promise<unknown> {
  const relay = need(flag(args, 'relay-url', 'LIFEMESH_RELAY_URL'), '--relay-url (or LIFEMESH_RELAY_URL)');
  const token = need(process.env['LIFEMESH_RELAY_ADMIN_TOKEN'], 'LIFEMESH_RELAY_ADMIN_TOKEN');
  return call(`${trim(relay)}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

async function serve(args: Args, io: CliIO): Promise<number> {
  const config = resolveConfig({
    ...configFromEnv(),
    ...(typeof args.flags['log-key-seed'] === 'string' ? { logKeySeed: fromBase64Url(args.flags['log-key-seed'] as string) } : {}),
    ...(typeof args.flags['platform-key-seed'] === 'string' ? { platformKeySeed: fromBase64Url(args.flags['platform-key-seed'] as string) } : {}),
    ...(args.flags['admin-token'] ? { adminToken: String(args.flags['admin-token']) } : {}),
    ...(args.flags['public-url'] ? { publicBaseUrl: String(args.flags['public-url']) } : {}),
    ...(args.flags['auto-kyb'] ? { autoKyb: true } : {}),
    ...(typeof args.flags['cors-origins'] === 'string' ? { corsOrigins: String(args.flags['cors-origins']).split(',').map((o) => o.trim()).filter(Boolean) } : {}),
    ...(args.flags['auto-publish'] ? { autoPublish: true } : {}),
    ...(args.flags['store'] ? { store: args.flags['store'] as 'memory' | 'postgres' } : {}),
    ...(args.flags['database-url'] ? { databaseUrl: String(args.flags['database-url']) } : {}),
    ...(args.flags['blobs'] ? { blobs: args.flags['blobs'] as 'memory' | 'filesystem' | 's3' } : {}),
    logger: { info: (message, fields) => io.stdout(JSON.stringify({ level: 'info', message, ...fields })), warn: (message, fields) => io.stderr(JSON.stringify({ level: 'warn', message, ...fields })), error: (message, fields) => io.stderr(JSON.stringify({ level: 'error', message, ...fields })) },
  });
  if (config.autoKyb || config.autoPublish) io.stderr(JSON.stringify({ level: 'warn', message: 'development mode: automatic KYB / automatic publishing is on — never use these flags in production', auto_kyb: config.autoKyb, auto_publish: config.autoPublish }));
  const runtime = await createRuntime(config);
  const server = await startRelayServer(runtime, { port: Number(args.flags['port'] ?? 8787), hostname: typeof args.flags['host'] === 'string' ? args.flags['host'] : '127.0.0.1' });
  io.stdout(JSON.stringify({ level: 'info', message: 'relay listening', url: server.url, log_id: config.logId, log_key: runtime.keys.logPublicKey, platform_key: runtime.keys.platformPublicKey, store: config.store, blobs: runtime.blobs.backend, witnesses: config.witnesses, admin: 'set LIFEMESH_RELAY_ADMIN_TOKEN to use admin commands' }));
  const shutdown = async (): Promise<void> => {
    await server.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  // Keep the process alive for the server; the caller decides when to stop.
  return new Promise<number>(() => undefined);
}

async function sync(args: Args, io: CliIO): Promise<number> {
  const relay = need(flag(args, 'relay-url', 'LIFEMESH_RELAY_URL'), '--relay-url (or LIFEMESH_RELAY_URL)');
  const pinnedLogKey = flag(args, 'pinned-log-key', 'LIFEMESH_RELAY_PINNED_LOG_KEY');
  const pinnedPlatformKey = flag(args, 'pinned-platform-key', 'LIFEMESH_RELAY_PINNED_PLATFORM_KEY');
  const pinned: RelayKeyInfo | undefined = pinnedLogKey || pinnedPlatformKey ? { ...((await fetchKeys(relay)) as RelayKeyInfo), ...(pinnedLogKey ? { log_key: pinnedLogKey } : {}), ...(pinnedPlatformKey ? { platform_key: pinnedPlatformKey } : {}) } : undefined;
  const result = await syncAndVerify(relay, { cursor: Number(args.flags['cursor'] ?? 0), limit: Number(args.flags['limit'] ?? 100), pinned });
  if (args.flags['json']) {
    out(io, { ...result, page: { ...result.page, items: result.page.items.map((m) => ({ demand_id: m.demand_id, scenario_type: m.scenario_type, title: m.title?.en, leaf_index: m.transparency_proof.leaf_index })) } });
  } else {
    io.stdout(`log ${result.keys.log_id} · latest head ${result.page.latest_sth.tree_size} leaves · root ${result.page.latest_sth.root_hash.slice(0, 16)}…`);
    for (const manifest of result.page.items) io.stdout(`  #${String(manifest.transparency_proof.leaf_index).padStart(4)}  ${manifest.demand_id.padEnd(36)} ${manifest.scenario_type.padEnd(14)} ${(manifest.title?.en ?? '').slice(0, 60)}`);
    io.stdout(`verified ${result.verified}/${result.page.items.length} manifests · next cursor ${result.page.next_cursor} · revoked: ${result.page.revoked_demand_ids.join(', ') || 'none'}`);
  }
  for (const failure of result.failures) io.stderr(`FAILED ${failure.demand_id}: ${failure.reasons.join('; ')}`);
  if (!result.consistency.ok) io.stderr(`FAILED consistency: ${result.consistency.reason}`);
  return result.failures.length === 0 && result.consistency.ok ? 0 : 1;
}

async function preflight(args: Args, io: CliIO): Promise<number> {
  const file = need(args.words[0], 'a manifest JSON file');
  const manifest = readJson<DemandManifest>(file);
  const who = identity(args);
  const orgFile = flag(args, 'org');
  const payload = orgFile ? readJson<Record<string, unknown>>(orgFile) : (manifest.publisher as unknown as Record<string, unknown>);
  const org: OrgRecord = {
    org_id: who.did,
    org_name: String(payload['org_name'] ?? manifest.publisher.org_name),
    org_type: (payload['org_type'] ?? manifest.publisher.org_type) as OrgType,
    kyb_trust_grade: (payload['kyb_trust_grade'] ?? manifest.publisher.kyb_trust_grade) as OrgRecord['kyb_trust_grade'],
    did_public_key: toBase64Url(ed25519KeyPairFromSeed(fromBase64Url(who.seed)).publicKeyBytes),
    hpke_x25519_pubkey: String(payload['hpke_x25519_pubkey'] ?? manifest.crypto.recipient_hpke_x25519_pubkey),
    ...(typeof payload['registry_id'] === 'string' ? { registry_id: payload['registry_id'] } : manifest.publisher.registry_id ? { registry_id: manifest.publisher.registry_id } : {}),
    ethics_attestation: (payload['ethics_attestation'] ?? manifest.publisher.ethics_attestation) as OrgRecord['ethics_attestation'],
    status: 'verified',
    risk_points: 0,
    created_at: new Date().toISOString(),
  };
  const config = resolveConfig({ ...configFromEnv(), registry: args.flags['offline'] ? { fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch } : {} });
  const script = flag(args, 'script') ? readFileSync(flag(args, 'script')!, 'utf8') : undefined;
  const now = new Date();
  const review = await reviewSubmission({ manifest, org_signature: toBase64Url(sign(who.seed, canonicalJson(manifest))), ...(script ? { compute_script: script, dp_clip_bound: Number(args.flags['clip-bound'] ?? 1) } : {}) }, org, { config, store: new MemoryRelayStore(), registry: args.flags['offline'] ? { lookup: async () => ({ error: 'offline preflight: registry not consulted' }) } : new CtGovRegistry(config.registry.ctgovBaseUrl, fetch), now });
  out(io, { ...review, note: 'R4 escrow and R5 history cannot be judged offline; the relay re-runs every rule on submission' });
  return review.final === 'rejected' || review.final === 'frozen' || review.final === 'suspended' ? 1 : 0;
}

function sign(seed: string, message: Uint8Array): Uint8Array {
  return ed25519Sign(fromBase64Url(seed), message);
}

async function org(args: Args, io: CliIO): Promise<number> {
  const sub = args.words[0];
  if (sub === 'keygen') {
    const seed = new Uint8Array(randomBytes(32));
    const pair = ed25519KeyPairFromSeed(seed);
    const hpke = await generateHpkeKeyPair();
    io.stderr('keep the seed and the HPKE private key offline; only the did:key and the public keys are published');
    out(io, { did: didKeyFromEd25519(pair.publicKeyBytes), ed25519_seed: toBase64Url(seed), hpke_x25519_pubkey: hpkePublicKeyToBase64Url(hpke.publicKeyRaw), hpke_x25519_privkey: toBase64Url(hpke.privateKeyRaw), voucher_denominations_usd_cents: VOUCHER_DENOMINATIONS_CENTS });
    return 0;
  }
  if (sub === 'kyb') {
    const orgFile = need(flag(args, 'org'), '--org org.json');
    const relay = need(flag(args, 'relay-url', 'LIFEMESH_RELAY_URL'), '--relay-url (or LIFEMESH_RELAY_URL)');
    const who = identity(args);
    const payload = { ...readJson<Record<string, unknown>>(orgFile), org_id: who.did };
    const response = await fetch(`${trim(relay)}/v1/portal/orgs/kyb`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: payload, kyb_signature: toBase64Url(sign(who.seed, canonicalJson(payload))) }) });
    out(io, await response.json());
    return response.ok ? 0 : 1;
  }
  throw new UsageError('org keygen | org kyb');
}

async function submit(args: Args, io: CliIO): Promise<number> {
  const manifest = readJson<DemandManifest>(need(args.words[0], 'a manifest JSON file'));
  const who = identity(args);
  const script = flag(args, 'script') ? readFileSync(flag(args, 'script')!, 'utf8') : undefined;
  const result = (await portal(args, 'POST', '/v1/portal/demands', { manifest, org_signature: toBase64Url(sign(who.seed, canonicalJson(manifest))), ...(script ? { compute_script: script, dp_clip_bound: Number(args.flags['clip-bound'] ?? 1) } : {}) })) as { status?: string; submission_id?: string; review?: { final: string } };
  out(io, result);
  return result.status === 'rejected' ? 1 : 0;
}

async function status(args: Args, io: CliIO): Promise<number> {
  const id = need(args.words[0], 'a submission or demand id');
  out(io, await portal(args, 'GET', `/v1/portal/demands/${encodeURIComponent(id)}`));
  return 0;
}

async function drops(args: Args, io: CliIO): Promise<number> {
  const demandId = need(args.words[0], 'a demand id');
  const listed = (await portal(args, 'GET', `/v1/portal/demands/${encodeURIComponent(demandId)}/drops`)) as { drops?: Array<{ drop_id: string; status: string; envelope: Record<string, unknown>; chunk_download_urls: string[] }> };
  const outDir = flag(args, 'out');
  const privateKey = flag(args, 'hpke-private-key');
  const ack = flag(args, 'ack');
  if (outDir) mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const report: unknown[] = [];
  for (const drop of listed.drops ?? []) {
    let chunks: Uint8Array[] = [];
    if (outDir || privateKey || ack) {
      chunks = [];
      for (const [index, url] of drop.chunk_download_urls.entries()) {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`chunk ${index} of ${drop.drop_id}: HTTP ${response.status}`);
        chunks.push(new Uint8Array(await response.arrayBuffer()));
      }
    }
    let entry: Record<string, unknown> = { drop_id: drop.drop_id, status: drop.status, chunks: drop.chunk_download_urls.length };
    if (privateKey && chunks.length) {
      const opened = await openDrop(drop.envelope as never, chunks, fromBase64Url(privateKey));
      if (outDir) writeFileSync(path.join(outDir, `${drop.drop_id}.json`), opened.plaintext, { mode: 0o600 });
      entry = { ...entry, decrypted_bytes: opened.plaintext.byteLength, plaintext_sha256: opened.header.plaintext_sha256, ...(outDir ? { written: path.join(outDir, `${drop.drop_id}.json`) } : {}) };
    } else if (outDir) {
      chunks.forEach((chunk, index) => writeFileSync(path.join(outDir, `${drop.drop_id}.${index}.chunk`), chunk, { mode: 0o600 }));
      entry = { ...entry, ciphertext_dir: outDir };
    }
    if (ack) {
      if (!chunks.length) throw new UsageError('--ack needs the chunks: pass --out, --hpke-private-key or download explicitly');
      const reason = need(flag(args, 'reason'), '--reason (required for REJECTED)');
      entry = { ...entry, ack: await portal(args, 'POST', `/v1/portal/drops/${drop.drop_id}/ack`, { status: ack.toUpperCase(), reason }) };
    }
    report.push(entry);
  }
  out(io, { demand_id: demandId, drops: report });
  return 0;
}

async function adminCommand(args: Args, io: CliIO): Promise<number> {
  const [action, id] = args.words;
  switch (action) {
    case 'list': {
      const result = (await admin(args, 'GET', '/v1/admin/submissions')) as { submissions: Array<{ submission_id: string; demand_id: string; status: string; created_at: string }> };
      for (const record of result.submissions) io.stdout(`${record.created_at.slice(0, 19)}  ${record.status.padEnd(15)} ${record.demand_id.padEnd(36)} ${record.submission_id}`);
      io.stdout(`${result.submissions.length} submissions`);
      return 0;
    }
    case 'approve':
    case 'reject': {
      const note = need(flag(args, 'note'), '--note');
      out(io, await admin(args, 'POST', `/v1/admin/submissions/${encodeURIComponent(need(id, 'a submission id'))}/review`, { decision: action, note }));
      return 0;
    }
    case 'unfreeze':
      out(io, await admin(args, 'POST', `/v1/admin/orgs/${encodeURIComponent(need(id, 'an organisation did'))}/unfreeze`));
      return 0;
    case 'org-approve':
      out(io, await admin(args, 'POST', `/v1/admin/orgs/${encodeURIComponent(need(id, 'an organisation did'))}/approve`, args.flags['grade'] ? { kyb_trust_grade: String(args.flags['grade']) } : {}));
      return 0;
    case 'org-suspend':
      out(io, await admin(args, 'POST', `/v1/admin/orgs/${encodeURIComponent(need(id, 'an organisation did'))}/approve`, { decision: 'reject' }));
      return 0;
    default:
      throw new UsageError('admin list | approve <id> --note … | reject <id> --note … | unfreeze <did> | org-approve <did> | org-suspend <did>');
  }
}

export async function runCli(argv: string[], io: CliIO = { stdout: console.log, stderr: console.error }): Promise<number> {
  const parsed = parse(argv);
  const [command] = parsed.words;
  // Subcommands see their own positional arguments (the command word is removed).
  const args: Args = { ...parsed, words: parsed.words.slice(1) };
  try {
    // `await` inside the try: a bare `return promise` would escape this catch.
    return await dispatch(command, args, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${error.message}\n\n${HELP}`);
      return 2;
    }
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function dispatch(command: string | undefined, args: Args, io: CliIO): Promise<number> {
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
      io.stdout(HELP);
      return 0;
    case 'serve':
      return serve(args, io);
    case 'keys': {
      const config = configFromEnv();
      const keys = new RelayKeys(config.logKeySeed, config.platformKeySeed);
      out(io, { log_id: config.logId, log_key: keys.logPublicKey, platform_key: keys.platformPublicKey, voucher_denominations_usd_cents: VOUCHER_DENOMINATIONS_CENTS, python: config.pythonPath });
      return 0;
    }
    case 'sync':
      return sync(args, io);
    case 'preflight':
      return preflight(args, io);
    case 'compile': {
      const text = args.words.join(' ');
      if (!text.trim()) throw new UsageError('compile needs the eligibility prose as argument');
      const result = compileNaturalLanguage({ natural_language: text, scenario_type: args.flags['scenario'] as never, id: String(args.flags['id'] ?? 'draft') });
      out(io, { ...result, audit: auditCompiled(result) });
      return 0;
    }
    case 'org':
      return org(args, io);
    case 'submit':
      return submit(args, io);
    case 'status':
      return status(args, io);
    case 'drops':
      return drops(args, io);
    case 'admin':
      return adminCommand(args, io);
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}

/** Only the entry file runs `main`; importing the module (tests, the portal) does not. */
export async function main(argv = process.argv.slice(2)): Promise<void> {
  try {
    process.exit(await runCli(argv));
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void main();
