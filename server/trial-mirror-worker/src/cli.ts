#!/usr/bin/env node
/**
 * `@lifemesh/trial-mirror-worker` command line.
 *
 *   lifemesh-trial-mirror run [--since YYYY-MM-DD] [--dry-run] [--max-pages N]   one incremental scan
 *   lifemesh-trial-mirror serve [--interval-hours 24]                             scan daily
 *   lifemesh-trial-mirror compile <NCTID> [--from-file study.json]               print the manifest a record compiles to
 *   lifemesh-trial-mirror status                                                 summarise the state file
 *
 * Environment: LIFEMESH_MIRROR_RELAY_URL, LIFEMESH_MIRROR_SEED (32-byte Ed25519 seed, base64url),
 * LIFEMESH_MIRROR_HPKE_PRIVATE_KEY, LIFEMESH_MIRROR_STATE_FILE, LIFEMESH_MIRROR_ORG_NAME,
 * LIFEMESH_MIRROR_KYB_GRADE, LIFEMESH_MIRROR_COMPILER (local|relay), LIFEMESH_MIRROR_CTGOV_URL.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { didKeyFromEd25519, ed25519KeyPairFromSeed, fromBase64Url } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';
import { CtGovStudyClient, type CtGovStudy } from './ctgov.ts';
import { compileTrial, registryUrl } from './compile.ts';
import { StateStore } from './state.ts';
import { TrialMirrorWorker } from './worker.ts';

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

const HELP = `LifeMesh public trial mirror worker (docs/03 §2.2)

  run [--since YYYY-MM-DD] [--dry-run] [--max-pages N]   pull registry updates since the last scan and publish them
  serve [--interval-hours 24]                             run, then repeat on the interval
  compile <NCTID> [--from-file study.json]                show the Demand Manifest a registry record compiles to
  status                                                  what the state file tracks

Environment: LIFEMESH_MIRROR_RELAY_URL, LIFEMESH_MIRROR_SEED, LIFEMESH_MIRROR_HPKE_PRIVATE_KEY,
             LIFEMESH_MIRROR_STATE_FILE, LIFEMESH_MIRROR_ORG_NAME, LIFEMESH_MIRROR_KYB_GRADE,
             LIFEMESH_MIRROR_COMPILER (local|relay), LIFEMESH_MIRROR_CTGOV_URL
`;

class UsageError extends Error {}

const need = (value: string | undefined, what: string): string => {
  if (!value) throw new UsageError(`${what} is required`);
  return value;
};

function workerFrom(args: Args, io: CliIO): TrialMirrorWorker {
  const seed = need(args.flags['seed'] as string | undefined ?? process.env['LIFEMESH_MIRROR_SEED'], '--seed (or LIFEMESH_MIRROR_SEED)');
  if (fromBase64Url(seed).length !== 32) throw new UsageError('the seed must be a 32-byte Ed25519 seed in base64url');
  const grade = args.flags['kyb-grade'] ?? process.env['LIFEMESH_MIRROR_KYB_GRADE'] ?? 'B';
  if (!['A+', 'A', 'B'].includes(String(grade))) throw new UsageError('--kyb-grade must be A+, A or B');
  const compiler = String(args.flags['compiler'] ?? process.env['LIFEMESH_MIRROR_COMPILER'] ?? 'local');
  if (compiler !== 'local' && compiler !== 'relay') throw new UsageError('--compiler must be local or relay');
  return new TrialMirrorWorker({
    relayUrl: need((args.flags['relay-url'] as string | undefined) ?? process.env['LIFEMESH_MIRROR_RELAY_URL'], '--relay-url (or LIFEMESH_MIRROR_RELAY_URL)'),
    identity: { did: String(args.flags['did'] ?? didKeyFromEd25519(ed25519KeyPairFromSeed(fromBase64Url(seed)).publicKeyBytes)), seed },
    orgName: String(args.flags['org-name'] ?? process.env['LIFEMESH_MIRROR_ORG_NAME'] ?? 'LifeMesh Public Trial Mirror'),
    kybTrustGrade: grade as 'A+' | 'A' | 'B',
    hpkePrivateKey: (args.flags['hpke-private-key'] as string | undefined) ?? process.env['LIFEMESH_MIRROR_HPKE_PRIVATE_KEY'],
    statePath: (args.flags['state'] as string | undefined) ?? process.env['LIFEMESH_MIRROR_STATE_FILE'] ?? 'mirror-state.json',
    ctgov: { baseUrl: (args.flags['ctgov-url'] as string | undefined) ?? process.env['LIFEMESH_MIRROR_CTGOV_URL'] ?? undefined, pageSize: Number(args.flags['page-size'] ?? 200) },
    sync: { sinceDays: Number(args.flags['since-days'] ?? 7), maxPages: Number(args.flags['max-pages'] ?? 50) },
    compiler,
    dryRun: args.flags['dry-run'] === true,
    logger: (event, fields) => io.stderr(JSON.stringify({ level: ['error', 'run_failed', 'rejected', 'ephemeral_hpke_key'].includes(event) ? 'warn' : 'info', event, ...fields })),
  });
}

const print = (io: CliIO, value: unknown): void => io.stdout(JSON.stringify(value, null, 2));

export async function runCli(argv: string[], io: CliIO = { stdout: console.log, stderr: console.error }): Promise<number> {
  const args = parse(argv);
  const [command] = args.words;
  try {
    switch (command) {
      case undefined:
      case 'help':
      case '--help':
        io.stdout(HELP);
        return 0;
      case 'run':
      case 'serve': {
        const worker = workerFrom(args, io);
        if (command === 'run') {
          const report = await worker.runOnce({ since: typeof args.flags['since'] === 'string' ? args.flags['since'] : undefined });
          print(io, report);
          return report.rejected.length ? 1 : 0;
        }
        const hours = Number(args.flags['interval-hours'] ?? 24);
        if (!(hours > 0)) throw new UsageError('--interval-hours must be positive');
        const stop = worker.start(hours * 3_600_000);
        process.once('SIGINT', () => void stop().then(() => process.exit(0)));
        process.once('SIGTERM', () => void stop().then(() => process.exit(0)));
        return new Promise<number>(() => undefined);
      }
      case 'compile': {
        const nctId = need(args.words[1], 'an NCT id (or --from-file)');
        let study: CtGovStudy;
        if (args.flags['from-file']) study = JSON.parse(readFileSync(String(args.flags['from-file']), 'utf8')) as CtGovStudy;
        else {
          const found = await new CtGovStudyClient({ baseUrl: (args.flags['ctgov-url'] as string | undefined) ?? process.env['LIFEMESH_MIRROR_CTGOV_URL'] }).get(nctId);
          if (!found) throw new Error(`${nctId} is not in ClinicalTrials.gov`);
          study = found;
        }
        const worker = workerFrom({ ...args, flags: { ...args.flags, 'relay-url': 'http://relay.invalid' } }, io);
        const identity = await worker.identity();
        const compiled = compileTrial(study, identity);
        print(io, { registry: registryUrl(study.protocolSection.identificationModule.nctId), analysis: compiled.analysis, manifest: compiled.manifest satisfies DemandManifest });
        return 0;
      }
      case 'status': {
        const state = new StateStore((args.flags['state'] as string | undefined) ?? process.env['LIFEMESH_MIRROR_STATE_FILE'] ?? 'mirror-state.json').current;
        const tracked = Object.values(state.studies);
        const statuses: Record<string, number> = {};
        for (const entry of tracked) statuses[entry.status] = (statuses[entry.status] ?? 0) + 1;
        const stateFile = path.resolve((args.flags['state'] as string | undefined) ?? process.env['LIFEMESH_MIRROR_STATE_FILE'] ?? 'mirror-state.json');
        print(io, { stateFile, lastSync: state.lastSync ?? null, tracked: tracked.length, statuses });
        return 0;
      }
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${error.message}\n\n${HELP}`);
      return 2;
    }
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  try {
    process.exit(await runCli(argv));
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void main();
