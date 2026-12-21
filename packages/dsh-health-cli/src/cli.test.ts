/**
 * The `dsh health` command line end to end: the dispatcher and its help, then the whole journey a person
 * walks (init → verify the recovery words → profiles → ingest → query → lock/unlock → backup → audit)
 * against the real suite booted on a temporary data directory, plus the executable itself under plain Node.
 * Nothing here touches the network, the OS keychain or the user's dsh home.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main, takeDataDir } from './bin.ts';
import type { RunContext } from './commands/context.ts';
import { splitCopilotArgs } from './commands/copilot.ts';
import { resolveCommand, runCli } from './commands/index.ts';
import { withBudget } from './commands/research.ts';
import { bootHeadless, type Headless } from './headless.ts';
import { memoryIo } from './io.ts';
import { qrLines } from './qr.ts';
import { apply as applyStartup, mountRunner } from './startup.ts';

const run = promisify(execFile);
const PASS = 'correct horse battery staple';
const CSV = 'Date,Heart Rate (bpm),HRV (RMSSD) (ms)\n2026-01-19T08:00:00Z,72,48\n2026-01-19T08:05:00Z,75,52\n2026-01-19T08:10:00Z,71,47\n';

let root: string;
let headless: Headless;
let recoveryWords = '';
let csvFile: string;
/** The backup export target: a directory next to the vault, removed with it. */
let backupTarget: string | undefined;

interface Outcome {
  code: number;
  out: string;
  err: string;
  json: unknown;
}

interface Input {
  /** Lines of stdin, in order (passphrase, recovery words…). */
  lines?: string[];
  /** Answers to yes/no prompts. */
  answers?: boolean[];
  /** Start with the vault locked, as every real process does; the default opens it like a keychain would. */
  locked?: boolean;
}

let outcome: Outcome | undefined;

/** One command line against the booted suite; stdin lines and yes/no answers come from `input`. */
async function cli(argv: string[], input: Input = {}): Promise<Outcome> {
  await headless.services.vault.lock().catch(() => undefined);
  if (!input.locked && headless.services.vault.status !== 'uninitialized') await headless.services.vault.unlock(PASS);
  const io = memoryIo({ lines: input.lines, answers: input.answers, interactive: false });
  const ctx: RunContext = { io, json: false, yes: false, tty: false, interrupt: () => () => undefined, services: headless.services };
  const code = await runCli(ctx, argv);
  const out = io.stdout.join('\n');
  outcome = { code, out, err: io.stderr.join('\n'), json: ctx.json && out ? JSON.parse(out) : undefined };
  return outcome;
}

/** A command on a locked vault, with the passphrase typed on stdin when the command asks for it. */
const lockedCli = (argv: string[], lines: string[] = [PASS]): Promise<Outcome> => cli([...argv, '--passphrase-stdin'], { lines, locked: true });

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'lm-cli-'));
  process.env.LIFEMESH_DATA_DIR = root;
  csvFile = path.join(root, '..', `lm-cli-${path.basename(root)}-hr.csv`);
  await writeFile(csvFile, CSV);
  // An in-memory secret store: nothing in this file may reach the OS keychain.
  // The relay is pointed at a closed loopback port: nothing here may leave the machine.
  headless = await bootHeadless({ dataDir: root, secretStore: memorySecretStore(), relayUrl: 'http://127.0.0.1:9' });
}, 60_000);

afterAll(async () => {
  await headless?.dispose();
  delete process.env.LIFEMESH_DATA_DIR;
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  await rm(csvFile, { force: true });
  if (backupTarget) await rm(backupTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('the command table', () => {
  it('documents itself and names its commands however the flags are interleaved', async () => {
    const help = await cli(['help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('Usage: dsh health <command>');
    for (const word of ['init', 'ingest', 'query', 'copilot', 'research', 'match', 'policy', 'consent', 'share shl', 'wallet', 'backup']) expect(help.out).toContain(word);
    const one = await cli(['ingest', '--help']);
    expect(one.code).toBe(0);
    expect(one.out).toContain('dsh health ingest <path>...');
    expect(one.out).toContain('--sequencing-manifest');
    expect(one.out).toContain('--type');
    const deep = await cli(['help', 'ingest', 'review', 'commit']);
    expect(deep.out).toContain('dsh health ingest review commit <job>');
    const group = await cli(['help', 'backup']);
    expect(group.out).toContain('dsh health backup export <dest>');
    expect(group.out).toContain('dsh health backup restore <src>');
    expect((await cli(['help', 'ingest', 'review'])).out).toContain('pick one');
    expect((await cli(['frobnicate'])).code).toBe(2);
    expect((await cli(['help', 'nope'])).code).toBe(2);
    expect((await cli(['status', '--data-dir', '/tmp/x'])).code).toBe(2);
    expect((await cli(['--json', 'frobnicate'])).json).toMatchObject({ error: { exitCode: 2 } });
  });

  it('resolves a command path against free flags and arguments', () => {
    expect(resolveCommand(['--json', 'profile', 'create', 'Alice', '--sex', 'female'])?.command.path).toEqual(['profile', 'create']);
    expect(resolveCommand(['--json', 'profile', 'create', 'Alice', '--sex', 'female'])?.args).toEqual(['--json', 'Alice', '--sex', 'female']);
    expect(resolveCommand(['ingest', 'review', 'show', 'job-1'])?.command.path).toEqual(['ingest', 'review', 'show']);
    expect(resolveCommand(['query', '--gene', 'SLCO1B1', '--region', 'chr7:55019017-55211628'])?.command.path).toEqual(['query']);
    expect(resolveCommand(['profile', 'list'])?.command.path).toEqual(['profile', 'list']);
    // `--` keeps what follows literal; a repeat flag never swallows the next word as a value.
    expect(resolveCommand(['profile', 'switch', '--', '--odd-name'])?.args).toEqual(['--', '--odd-name']);
    expect(resolveCommand(['match', 'run', '--profile', 'all'])?.args).toEqual(['--profile', 'all']);
    expect(resolveCommand(['status', '--data-dir', '/tmp/x'])?.command.path).toEqual(['status']);
    expect(resolveCommand(['status', '--data-dir', '/tmp/x'])?.args).toEqual(['--data-dir', '/tmp/x']);
  });

  it('takes --data-dir out of the line wherever it is written', () => {
    expect(takeDataDir(['--data-dir', '/a', 'status'])).toEqual({ dataDir: '/a', rest: ['status'] });
    expect(takeDataDir(['status', '--data-dir=/b'])).toEqual({ dataDir: '/b', rest: ['status'] });
    expect(takeDataDir(['status'])).toEqual({ rest: ['status'] });
    expect(() => takeDataDir(['--data-dir'])).toThrow(/needs a path/);
  });

  it('applies budget overrides to a research.md front matter, or adds one', () => {
    const md = '---\nrun_title: "x"\nbudget:\n  max_wall_minutes: 30\n  max_iterations: 15\n---\n## Goal\n';
    const bumped = withBudget(md, { budgetMinutes: 45, maxIterations: 20 });
    expect(bumped).toContain('max_wall_minutes: 45');
    expect(bumped).toContain('max_iterations: 20');
    expect(bumped).toContain('run_title: "x"');
    expect(bumped).not.toContain('max_llm_tokens');
    const bare = withBudget('## Goal\n', { maxIterations: 9 });
    expect(bare.startsWith('---\n')).toBe(true);
    expect(bare).toContain('max_iterations: 9');
    expect(bare.endsWith('## Goal\n')).toBe(true);
    expect(withBudget(md, {})).toBe(md);
  });

  it('splits a copilot question from the flags a delegate understands', () => {
    const split = splitCopilotArgs(['How', 'is', 'my', 'LDL', '--passphrase-stdin']);
    expect(split.prompt).toBe('How is my LDL');
    expect(split.booleanFlags.has('passphraseStdin')).toBe(true);
    const file = splitCopilotArgs(['--passphrase-file', '/p', 'Question?']);
    expect(file.prompt).toBe('Question?');
    expect(file.valueFlags.get('passphraseFile')).toBe('/p');
    expect(splitCopilotArgs(['--help']).help).toBe(true);
  });

  it('draws a QR code as equal-width terminal lines', () => {
    const lines = qrLines('https://example.com/shl/abc');
    expect(lines.length).toBeGreaterThanOrEqual(17);
    const cells = (line: string): number => line.replace(/\x1b\[[0-9;]*m/g, '').length;
    expect(new Set(lines.map(cells)).size).toBe(1);
    expect(lines.join('')).toContain('▀');
    expect(lines.every((line) => line.endsWith('\x1b[0m'))).toBe(true);
  });
});

describe('a person setting LifeMesh up from the terminal', () => {
  it('is told to initialise before anything else', async () => {
    const status = await cli(['status'], { locked: true });
    expect(status.code).toBe(0);
    expect(status.out).toContain('uninitialized');
    expect(status.out).toContain('dsh health init');
    const query = await cli(['query', '--fhir-type', 'Patient'], { locked: true });
    expect(query.code).toBe(4);
    expect(query.err).toContain('dsh health init');
  });

  it('initialises with a passphrase from stdin and prints 24 recovery words', async () => {
    const weak = await lockedCli(['init'], ['short']);
    expect(weak.code).toBe(1);
    expect(weak.err).toContain('at least 8 characters');
    const init = await lockedCli(['--json', 'init']);
    expect(init.code).toBe(0);
    const result = init.json as { mnemonic24Words: string; challengePositions: number[]; challengeVerified: boolean; keychain: boolean };
    recoveryWords = result.mnemonic24Words;
    expect(recoveryWords.split(' ')).toHaveLength(24);
    expect(result.challengePositions).toHaveLength(3);
    expect(result.challengeVerified).toBe(false);
    expect(result.keychain).toBe(false);
    expect(init.err).toContain('cannot recover them');
    const again = await lockedCli(['init']);
    expect(again.code).toBe(1);
    expect(again.err).toContain('already exists');
    const pending = await lockedCli(['--json', 'status']);
    expect((pending.json as { mnemonicChallengePending: boolean }).mnemonicChallengePending).toBe(true);
  });

  it('cannot add a profile until the recovery words were typed back', async () => {
    const blocked = await lockedCli(['profile', 'create', 'Alice']);
    expect(blocked.code).toBe(1);
    expect(blocked.err).toContain('recovery words');
    // Three words for positions nobody knows in advance cannot be scripted; all 24 can.
    const wrong = await lockedCli(['mnemonic', 'verify', '--words', 'alpha beta gamma']);
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain('do not match');
  });

  it('verifies the words from stdin (all 24: the positions change with every unlock)', async () => {
    const verified = await lockedCli(['mnemonic', 'verify', '--mnemonic-stdin'], [PASS, recoveryWords]);
    expect(verified.code).toBe(0);
    expect(verified.out).toContain('Recovery phrase verified');
    const repeated = await lockedCli(['mnemonic', 'verify']);
    expect(repeated.out).toContain('already verified');
    const revealed = await lockedCli(['mnemonic', 'reveal']);
    expect(revealed.out).toContain(recoveryWords.split(' ')[0]!);
    expect(revealed.out).toContain('24.');
  });

  it('creates, lists, switches and shows family profiles', async () => {
    const alice = await cli(['--json', 'profile', 'create', 'Alice', '--sex', 'female', '--birth-year', '1988']);
    expect(alice.code).toBe(0);
    const aliceId = (alice.json as { profileId: string }).profileId;
    const bob = await cli(['profile', 'create', 'Bob', '--relationship', 'child']);
    expect(bob.code).toBe(0);
    expect(bob.out).toContain('created');
    expect((await cli(['profile', 'create', 'alice'])).code).toBe(1);
    expect((await cli(['profile', 'create', 'Carol', '--sex', 'other'])).code).toBe(0);
    expect((await cli(['profile', 'create', 'X', '--sex', 'nonsense'])).code).toBe(2);
    expect((await cli(['profile', 'create', 'X', '--birth-year', '1850'])).code).toBe(2);
    const list = await cli(['profile', 'list']);
    expect(list.out).toContain('Alice');
    expect(list.out).toContain('Bob');
    expect(list.out).toContain('›');
    const switched = await cli(['profile', 'switch', 'bob']);
    expect(switched.code).toBe(0);
    expect(switched.out).toContain('Active profile: Bob');
    const show = await cli(['profile', 'show', '--profile', 'alice']);
    expect(show.out).toContain('1988');
    expect(show.out).toContain('female');
    const updated = await cli(['profile', 'update', 'Bob', '--matching', 'off', '--birth-year', '2016']);
    expect(updated.out).toContain('Updated Bob');
    expect((await cli(['profile', 'update', 'Bob'])).code).toBe(2);
    const listJson = await cli(['--json', 'profile', 'list']);
    expect((listJson.json as { profiles: unknown[]; activeProfileId: string }).activeProfileId).not.toBe(aliceId);
    expect((listJson.json as { profiles: unknown[] }).profiles).toHaveLength(3);
    expect((await cli(['profile', 'show', 'nobody'])).code).toBe(2);
  });

  it('ingests a wearable export (file and directory) and queries what it holds', async () => {
    const ingested = await cli(['ingest', csvFile]);
    expect(ingested.code).toBe(0);
    expect(ingested.out).toContain('committed');
    expect(ingested.out).toContain('1 item(s)');
    const dir = path.join(root, '..', `lm-cli-${path.basename(root)}-dir`);
    await mkdir(path.join(dir, 'week1'), { recursive: true });
    await writeFile(path.join(dir, 'week1', 'hr.csv'), CSV);
    const daily = await cli(['--json', 'query', '--wearable', 'hrv_rmssd', '--daily']);
    expect((daily.json as { daily: Array<{ count: number }> }).daily[0]?.count).toBe(3);
    const walked = await cli(['ingest', dir, '--type', 'wearable']);
    expect(walked.code).toBe(0);
    expect(walked.out).toContain('week1');
    await rm(dir, { recursive: true, force: true });
    const jobs = await cli(['ingest', 'jobs']);
    expect(jobs.out).toContain('wearable_csv');
    const heart = await cli(['query', '--wearable', 'heart_rate']);
    expect(heart.code).toBe(0);
    expect(heart.out).toContain('72');
    expect(heart.out).toMatch(/bpm|\/min/);
    const patients = await cli(['query', '--fhir-type', 'Patient']);
    expect(patients.out).toContain('Bob');
    expect((await cli(['query', '--loinc', '4548-4'])).code).toBe(7);
    expect((await cli(['query'])).code).toBe(2);
    expect((await cli(['query', '--gene', 'SLCO1B1', '--region', 'chr7:1-2'])).code).toBe(2);
    expect((await cli(['query', '--datasets'])).code).toBe(7);
    expect((await cli(['ingest', '--tier', 'Tier1', csvFile])).code).toBe(2);
    expect((await cli(['ingest', path.join(root, 'missing.pdf')])).code).toBe(7);
    expect((await cli(['ingest', 'review', 'list'])).code).toBe(7);
  });

  it('rebuilds a variant index on request and says when there is nothing to index', async () => {
    // No omics dataset in this vault: `all` is nothing to do, a named id is a failure.
    // (Run on its own the vault does not exist yet: that is exit 4, which the journey covers elsewhere.)
    const all = await cli(['ingest', 'index', 'all']);
    expect(all.code, `${all.err}\n${all.out}`).toBe(headless.services.vault.status === 'uninitialized' ? 4 : 7);
    expect((await cli(['ingest', 'index', 'dts_nope'])).code).toBe(headless.services.vault.status === 'uninitialized' ? 4 : 1);
    expect((await cli(['ingest', 'index', 'dts_nope', '--timeout', '0'])).code).toBe(headless.services.vault.status === 'uninitialized' ? 4 : 2);
    // The ingest flags are documented.
    const help = await cli(['ingest', '--help']);
    expect(help.out).toContain('--no-wait');
    expect(help.out).toContain('--index-timeout');
    expect((await cli(['help', 'ingest', 'index'])).out).toContain('dsh health ingest index <dataset_id|all> [--timeout <minutes>]');
  });

  it('locks, and asks for the passphrase again before it opens', async () => {
    expect((await cli(['lock'])).out).toContain('vault locked');
    const locked = await cli(['query', '--fhir-type', 'Patient'], { locked: true });
    expect(locked.code).toBe(3);
    expect(locked.err).toContain('--passphrase-stdin');
    const wrong = await lockedCli(['query', '--fhir-type', 'Patient'], ['not the passphrase']);
    expect(wrong.code).toBe(3);
    expect(wrong.err).toContain('wrong passphrase');
    const right = await lockedCli(['query', '--fhir-type', 'Patient']);
    expect(right.code).toBe(0);
    expect(right.out).toContain('Bob');
    const keychain = await cli(['unlock'], { locked: true });
    expect(keychain.code).toBe(3);
  });

  it('exports an encrypted backup, peeks at it and audits the vault', async () => {
    const target = path.join(root, '..', `lm-cli-${path.basename(root)}-backup`);
    backupTarget = target;
    // A vault that was already open (keychain) asks for the passphrase again before an export.
    const exportNeedsPassphrase = await cli(['backup', 'export', target]);
    expect(exportNeedsPassphrase.code).toBe(5);
    const exported = await lockedCli(['backup', 'export', target]);
    expect(exported.code).toBe(0);
    expect(exported.out).toContain('snapshot');
    const peek = await cli(['--json', 'backup', 'peek', target]);
    expect(peek.code).toBe(0);
    expect((peek.json as { latest: { snapshotSha256: string } | null }).latest?.snapshotSha256).toMatch(/^[0-9a-f]{64}$/);
    const audit = await cli(['audit', 'list', '--limit', '2000']);
    for (const event of ['VAULT_INIT', 'MNEMONIC_CHALLENGE_PASSED', 'PROFILE_CREATED', 'FHIR_UPSERT', 'BACKUP_EXPORTED']) expect(audit.out).toContain(event);
    const verified = await cli(['--json', 'audit', 'verify']);
    expect((verified.json as { ok: boolean; events: number }).ok).toBe(true);
    expect((verified.json as { events: number }).events).toBeGreaterThan(5);
    await rm(target, { recursive: true, force: true });
  });

  it('changes the passphrase and changes it back', async () => {
    const changed = await lockedCli(['passphrase', '--current-passphrase-stdin', '--new-passphrase-stdin'], [PASS, 'a new passphrase 42']);
    expect(changed.code).toBe(0);
    expect(changed.out).toContain('Passphrase changed');
    const oldRejected = await lockedCli(['query', '--fhir-type', 'Patient'], [PASS]);
    expect(oldRejected.code).toBe(3);
    const back = await lockedCli(['passphrase', '--current-passphrase-stdin', '--new-passphrase-stdin'], ['a new passphrase 42', PASS]);
    expect(back.code).toBe(0);
  });

  it('reads policy, wallet, exchange state and research material without touching the network', async () => {
    const policy = await cli(['policy', 'show']);
    expect(policy.code).toBe(0);
    expect(policy.out).toContain('policy.yaml');
    const yaml = await cli(['policy', 'print']);
    expect(yaml.out).toContain('policy_version');
    expect((await cli(['policy', 'set', '--nope'])).code).toBe(2);
    const wallet = await cli(['wallet', 'balance']);
    expect(wallet.code).toBe(0);
    expect(wallet.out).toContain('vouchers');
    expect((await cli(['wallet', 'vouchers'])).code).toBe(7);
    const consent = await cli(['consent', 'status']);
    expect(consent.out).toContain('outbound');
    expect(consent.out).toContain('open');
    expect((await cli(['consent', 'list'])).code).toBe(7);
    expect((await cli(['consent', 'preview', 'd-unknown'])).code).toBe(1);
    expect((await cli(['consent', 'kill-all'])).code).toBe(6);
    expect((await cli(['consent', 'kill-all', '--yes'])).out).toContain('0 grant(s) revoked');
    expect((await cli(['consent','resume','--yes'])).code).toBe(5);
    const resumed = await lockedCli(['consent', 'resume', '--yes']);
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain('Existing revocations remain in force');
    expect((await cli(['match', 'demands'])).code).toBe(7);
    expect((await cli(['match', 'opportunities'])).code).toBe(7);
    const template = await cli(['research', 'template', 'genomic_pgx_prs']);
    expect(template.out).toContain('pipeline_preset: "genomic_pgx_prs"');
    expect((await cli(['research', 'template', 'nope'])).code).toBe(2);
    expect((await cli(['research', 'list'])).code).toBe(7);
    const nof1 = await cli(['research', 'nof1', 'create', '--title', 'Magnesium', '--design', 'ABAB', '--endpoint', 'metric=hrv_rmssd', '--mcid', '3']);
    expect(nof1.code).toBe(0);
    expect(nof1.out).toContain('experiment');
    const experiments = await cli(['research', 'nof1', 'list']);
    expect(experiments.out).toContain('Magnesium');
    expect((await cli(['research', 'nof1', 'evaluate', 'nope'])).code).toBe(1);
  });

  it('requires an explicit selection and refuses unconfigured sharing even if reauthenticated', async () => {
    // A clinical record for the active profile (the import pipelines are covered by the ingest tests).
    const vault = headless.services.vault;
    const bob = vault.getActiveProfileId()!;
    const attestation = await vault.createAttestation(bob, { tier: 'Tier3', verificationMethod: 'self_reported_manual' });
    const patientId = String(vault.patientResource(bob)?.id);
    const saved=await vault.upsertFhirResource(bob, { resourceType: 'Observation', id: 'obs-cli-1', status: 'final', subject: { reference: `Patient/${patientId}` }, code: { text: 'Heart rate' }, valueQuantity: { value: 72, unit: '/min' } }, attestation.attestationId, 'Tier3');
    // No relay in this file: the vault-bound half of the command must still behave.
    expect((await cli(['share','shl','create','--expires','2h'])).code).toBe(2);
    const created=await lockedCli(['share','shl','create','--resource',saved,'--expires','2h']);
    expect(created.code).toBe(6);
    expect(created.err).toMatch(/disabled outside an isolated local rehearsal/i);
    expect((await cli(['share', 'shl', 'show', 'no-grant'])).code).toBe(5);
    expect((await lockedCli(['share', 'shl', 'show', 'no-grant'])).code).toBe(1);
    expect((await cli(['share', 'shl', 'create', '--expires', '900h'])).code).toBe(2);
  });
});

it('does not report a postponed recovery check as verified in text or JSON', async () => {
  const paths = dataPaths(path.join(root, 'local-setup'));
  await ensureDataDirs(paths);
  const vault = new VaultService({ paths, secretStore: memorySecretStore() });
  const command = async (argv: string[]) => {
    const io = memoryIo({ interactive: false });
    const code = await runCli({ services: { ...headless.services, vault }, io, json: false, yes: false, tty: false, interrupt: () => () => undefined }, argv);
    return { code, text: io.stdout.join('\n') };
  };
  try {
    await vault.initLocal(PASS);
    expect((await command(['status'])).text).toContain('check deferred');
    const text = await command(['mnemonic', 'verify']);
    expect(text.code).toBe(7);
    expect(text.text).toContain('No words were verified');
    expect(text.text).not.toContain('already verified');
    const json = await command(['--json', 'mnemonic', 'verify']);
    expect(json.code).toBe(7);
    expect(JSON.parse(json.text)).toEqual({ verified: false, deferred: true, pending: false, positions: [], wrongPositions: [] });
    expect(vault.statusDetail().sensitiveAuthSecondsLeft).toBe(0);
  } finally {
    await vault.lock();
  }
});

it('restores a local backup into a new directory with hidden interactive input and a new passphrase', async () => {
  const sourcePaths = dataPaths(path.join(root, 'recovery-source'));
  const restoredPaths = dataPaths(path.join(root, 'restored 还原'));
  await ensureDataDirs(sourcePaths);
  await ensureDataDirs(restoredPaths);
  const source = new VaultService({ paths: sourcePaths, secretStore: memorySecretStore() });
  const restored = () => new VaultService({ paths: restoredPaths, secretStore: memorySecretStore() });
  const vault = restored();
  const again = restored();
  const destination = path.join(root, '备份 目录');
  const newPassword = 'second synthetic passphrase';
  try {
    const profile = await source.initLocal(PASS);
    const words = await source.revealMnemonic(PASS);
    await source.exportEncryptedBackup(destination);
    await source.lock();
    const io = memoryIo({ interactive: true, secrets: [words, newPassword, newPassword] });
    const code = await runCli({ services: { ...headless.services, vault }, io, json: false, yes: false, tty: true, interrupt: () => () => undefined },
      ['backup', 'restore', destination, '--mnemonic']);
    expect(code).toBe(0);
    expect(io.stdout).toContain('Backup restored.');
    const output = [...io.stdout, ...io.stderr].join('\n');
    expect(output).not.toContain(words);
    expect(output).not.toContain(newPassword);
    await vault.lock();
    await again.unlock(newPassword);
    expect(await again.listProfiles()).toEqual([profile]);
  } finally {
    await source.lock();
    await vault.lock();
    await again.lock();
  }
});

describe('the dsh startup plugin', () => {
  // The services by the names Cordis knows them under; read once the shared boot has run.
  const serviceNames = (): Record<string, unknown> => ({
    healthVault: headless.services.vault,
    healthIngest: headless.services.ingest,
    healthOmics: headless.services.omics,
    healthResearch: headless.services.research,
    healthMatcher: headless.services.matcher,
    healthPrivacy: headless.services.privacy,
    healthPrivacyFirewall: headless.services.firewall,
    healthSidecar: headless.services.sidecar,
  });
  const fakeContext = (args: string[], overrides: Record<string, unknown> = {}) => {
    const exits: number[] = [];
    const provided: Array<[string, unknown]> = [];
    const ctx = {
      cmdlineArgs: { get: () => args },
      appExit: (code: number) => void exits.push(code),
      provide: (name: string, value: unknown) => void provided.push([name, value]),
      get: (name: string) => (name in overrides ? overrides[name] : serviceNames()[name]),
      // Mounts a child plugin the way Cordis does, minus the lifecycle: active at once.
      plugin: (plugin: { apply: (child: unknown, config: unknown) => void }, config: unknown) => {
        const fiber = { state: 2, await: async () => fiber };
        plugin.apply(ctx, config);
        return fiber;
      },
      ...overrides,
    };
    const io = memoryIo();
    return { ctx: ctx as never, exits, provided, io };
  };

  it('hands a plain task to the shipped one-shot driver as a child plugin', async () => {
    const mounted: Array<[string, Record<string, unknown>]> = [];
    const driver = {
      name: 'headless-runner',
      inject: ['agentDefaultModel', 'agents', 'sessions'],
      apply(child: never, config: Record<string, unknown>) {
        mounted.push(['apply', config]);
      },
    };
    const tree = { import: async (name: string) => (name === '@deepseek-ai/dsh-headless' ? driver : undefined) };
    const { ctx, exits, provided, io } = fakeContext(['summarise', 'my', 'week'], {
      fiber: { entry: { parent: { tree } } },
      loader: { unwrapExports: (value: unknown) => value },
    });
    applyStartup(ctx, { io });
    expect(exits).toEqual([]);
    expect(provided).toEqual([['headlessStartup', { additionalWritableRoots: [] }]]);
    await vi.waitFor(() => expect(mounted.length).toBe(1));
    // The child is registered with the task and nothing else; the driver itself ends the process after its turn.
    expect(mounted[0]).toEqual(['apply', { task: 'summarise my week' }]);
    expect(exits).toEqual([]);
  });

  it('gives up when the one-shot driver never gets its model services', async () => {
    const tree = { import: async () => ({ apply: () => undefined }) };
    const exits: number[] = [];
    const io = memoryIo();
    const ctx = {
      fiber: { entry: { parent: { tree } } },
      get: () => ({ unwrapExports: (value: unknown) => value }),
      plugin: () => ({ state: 0, await: async () => undefined }),
    };
    await mountRunner(ctx as never, 'a task', io, (code) => void exits.push(code), 300);
    expect(exits).toEqual([1]);
    expect(io.stderr.join('\n')).toContain('waiting for a model service');
  });

  it('leaves a host-provided sandbox input untouched', () => {
    const help = fakeContext(['--help'], {headlessStartup: {additionalWritableRoots: []}});
    applyStartup(help.ctx, { io: help.io });
    expect(help.provided).toEqual([]);
  });

  it('prints the profile usage for --help and for an empty command line', () => {
    const help = fakeContext(['--help']);
    applyStartup(help.ctx, { io: help.io });
    expect(help.exits).toEqual([0]);
    expect(help.io.stdout.join('\n')).toContain('dsh --profile lifemesh-cli health <command…>');
    const empty = fakeContext([]);
    applyStartup(empty.ctx, { io: empty.io });
    expect(empty.exits).toEqual([2]);
    expect(empty.io.stderr.join('\n')).toContain('usage: dsh --profile lifemesh-cli');
  });

  it('runs a health command against the loaded services and exits with its code', async () => {
    await headless.services.vault.lock();
    const { ctx, exits, io } = fakeContext(['health', '--json', 'status']);
    applyStartup(ctx, { io });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(exits).toEqual([0]);
  });

  it('waits for the suite to finish loading instead of requiring it at activation', async () => {
    let ready = false;
    const exits: number[] = [];
    const ctx = {
      cmdlineArgs: { get: () => ['health', '--json', 'status'] },
      appExit: (code: number) => void exits.push(code),
      provide: () => undefined,
      get: (name: string) => (ready ? serviceNames()[name] : undefined),
    };
    const io = memoryIo();
    applyStartup(ctx as never, { io });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(exits).toEqual([]);
    expect(io.stdout).toEqual([]);
    ready = true;
    await vi.waitFor(() => expect(exits).toEqual([0]));
    expect(io.stdout.join('\n')).toContain('"status"');
  });

  it('still ends the process when Cordis deactivates the plugin while the command runs', async () => {
    // A plugin is restarted whenever a service it injected is re-announced; from then on its context refuses
    // every service access. The exit was captured at activation, so the command's code still gets out.
    let inactive = false;
    const exits: number[] = [];
    const refuse = (): never => {
      throw new Error('cannot get required service in inactive context');
    };
    const ctx = {
      cmdlineArgs: { get: () => ['health', '--json', 'status'] },
      provide: () => undefined,
      get: (name: string) => (inactive ? refuse() : serviceNames()[name]),
    };
    Object.defineProperty(ctx, 'appExit', {
      get: () => (inactive ? refuse() : (code: number) => void exits.push(code)),
    });
    const io = memoryIo();
    applyStartup(ctx as never, { io });
    inactive = true;
    await vi.waitFor(() => expect(exits).toEqual([0]));
  });

  it('refuses copilot while the vault is locked and nobody can type the passphrase', async () => {
    await headless.services.vault.lock();
    const { ctx, exits, provided, io } = fakeContext(['health', 'copilot', 'How is my LDL?']);
    applyStartup(ctx, { io });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(provided).toEqual([['headlessStartup', { additionalWritableRoots: [] }]]);
    expect(exits).toEqual([3]);
    await headless.services.vault.unlock(PASS);
    await headless.services.vault.lock();
  });
});

describe('the executable', () => {
  const bin = fileURLToPath(new URL('./dsh-health.ts', import.meta.url));

  it('runs under plain Node: version, help, and a vault that does not exist yet', async () => {
    const version = await run(process.execPath, [bin, '--version']);
    expect(version.stdout.trim()).toContain('dsh-health');
    const help = await run(process.execPath, [bin, 'help']);
    expect(help.stdout).toContain('Usage: dsh health <command>');
    const empty = await mkdtemp(path.join(os.tmpdir(), 'lm-cli-empty-'));
    try {
      const status = await run(process.execPath, [bin, '--data-dir', empty, 'status']);
      expect(status.stdout).toContain('uninitialized');
      await expect(run(process.execPath, [bin, '--data-dir', empty, 'query', '--fhir-type', 'Patient'])).rejects.toMatchObject({ code: 4, stderr: expect.stringContaining('dsh health init') });
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  }, 60_000);

  it('boots through main() and reports the version without touching the vault', async () => {
    const io = memoryIo();
    expect(await main({ argv: ['version'], io })).toBe(0);
    expect(io.stdout[0]).toContain('dsh-health');
    const helped = memoryIo();
    expect(await main({ argv: ['help', 'query'], io: helped })).toBe(0);
    expect(helped.stdout.join('\n')).toContain('--fhir-type');
  });
});

