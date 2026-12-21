#!/usr/bin/env node
/**
 * `dap-aggregator <leader|helper>` — one DAP-09 aggregator node (docs/05 §1 `dap-deploy`).
 *
 *   dap-aggregator leader --port 8788 --data-dir /var/lib/lifemesh/dap-leader \
 *       --helper-url https://dap-helper.example.org --issuer-directory https://relay.example.org/.well-known/private-token-issuer-directory \
 *       --admin-token-file /run/secrets/dap-admin --peer-token-file /run/secrets/dap-peer --python /opt/lifemesh/sidecar-venv/bin/python
 *   dap-aggregator helper --port 8789 --data-dir /var/lib/lifemesh/dap-helper --admin-token-file … --peer-token-file …
 *
 * Tokens are read from files (or `LIFEMESH_DAP_ADMIN_TOKEN` / `LIFEMESH_DAP_PEER_TOKEN`), never printed.
 */
import { readFile } from 'node:fs/promises';
import { randomBytes, toBase64Url } from '@lifemesh/dsh-health-core/crypto';
import { DEFAULT_ANNUAL_EPSILON, DapAggregator, FileAggregatorStore, MemoryAggregatorStore, OpenDpNoise, PrivacyGateway, TypeScriptLaplaceNoise, startAggregatorServer, type NoiseSource } from './index.ts';

interface Args {
  positional: string[];
  options: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const options = new Map<string, string | boolean>();
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    if (!argument.startsWith('--')) {
      positional.push(argument);
      continue;
    }
    const [name, inline] = argument.slice(2).split('=') as [string, string | undefined];
    if (inline !== undefined) options.set(name, inline);
    else if (argv[index + 1] !== undefined && !argv[index + 1]!.startsWith('--')) options.set(name, argv[++index]!);
    else options.set(name, true);
  }
  return { positional, options };
}

const USAGE = `usage: dap-aggregator <leader|helper> [--port N] [--data-dir DIR] [--admin-token T | --admin-token-file F]
                 [--peer-token T | --peer-token-file F] [--helper-url URL] [--issuer-directory URL]
                 [--python PATH] [--annual-epsilon N] [--epoch-seconds 900] [--process-interval-seconds 60] [--no-auto-process]`;

async function secret(args: Args, name: 'admin' | 'peer', env: string): Promise<string> {
  const inline = args.options.get(`${name}-token`);
  const file = args.options.get(`${name}-token-file`);
  if (typeof file === 'string') return (await readFile(file, 'utf8')).trim();
  if (typeof inline === 'string' && inline) return inline;
  const fromEnv = process.env[env];
  if (fromEnv) return fromEnv;
  // No token configured: a random one is made for this process so the internal API is never open.
  process.stderr.write(`warning: no ${name} token given; a random one was generated and the ${name === 'admin' ? 'operator' : 'Leader↔Helper'} API cannot be used from outside this process\n`);
  return toBase64Url(randomBytes(32));
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const role = args.positional[0];
  if (role !== 'leader' && role !== 'helper') {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const number = (name: string, fallback: number): number => {
    const raw = args.options.get(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be a non-negative number`);
    return value;
  };
  const dataDir = typeof args.options.get('data-dir') === 'string' ? (args.options.get('data-dir') as string) : undefined;
  const store = dataDir ? new FileAggregatorStore(`${dataDir.replace(/\/+$/, '')}/aggregator.json`) : new MemoryAggregatorStore();
  if (!dataDir) process.stderr.write('warning: no --data-dir; this aggregator forgets everything when it stops\n');

  const python = typeof args.options.get('python') === 'string' ? (args.options.get('python') as string) : process.env['LIFEMESH_SIDECAR_PYTHON'];
  let noise: NoiseSource = new TypeScriptLaplaceNoise();
  if (python && role === 'leader') {
    // OpenDP through the sidecar's Python; if it does not answer, the TypeScript mechanism of the same distribution.
    const openDp = new OpenDpNoise(python);
    if (await openDp.available()) noise = openDp;
    else process.stderr.write(`warning: OpenDP did not answer through ${python}; falling back to the TypeScript Laplace mechanism (releases will say so)\n`);
  }
  const logger = {
    info: (message: string, fields?: Record<string, unknown>) => process.stdout.write(`${message} ${JSON.stringify(fields ?? {})}\n`),
    warn: (message: string, fields?: Record<string, unknown>) => process.stderr.write(`${message} ${JSON.stringify(fields ?? {})}\n`),
    error: (message: string, fields?: Record<string, unknown>) => process.stderr.write(`${message} ${JSON.stringify(fields ?? {})}\n`),
  };

  const aggregator = new DapAggregator({
    role,
    store,
    adminToken: await secret(args, 'admin', 'LIFEMESH_DAP_ADMIN_TOKEN'),
    peerToken: await secret(args, 'peer', 'LIFEMESH_DAP_PEER_TOKEN'),
    ...(typeof args.options.get('helper-url') === 'string' ? { helperUrl: args.options.get('helper-url') as string } : {}),
    ...(typeof args.options.get('issuer-directory') === 'string' ? { issuerDirectoryUrl: args.options.get('issuer-directory') as string } : {}),
    ...(role === 'leader' ? { gateway: new PrivacyGateway(store, noise, { annualEpsilon: number('annual-epsilon', DEFAULT_ANNUAL_EPSILON) }) } : {}),
    epochSeconds: number('epoch-seconds', 900),
    logger,
  });
  const server = await startAggregatorServer(aggregator, {
    port: number('port', role === 'leader' ? 8788 : 8789),
    processIntervalMs: args.options.has('no-auto-process') ? 0 : number('process-interval-seconds', 60) * 1000,
  });
  logger.info(`LifeMesh DAP ${role} listening`, { url: server.url, noise: noise.mechanism, store: dataDir ? 'file' : 'memory' });
  const shutdown = (): void => void server.close().finally(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return 0;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
