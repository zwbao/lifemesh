/**
 * `dsh-health` — the standalone binary behind the `dsh health` commands (docs/PRD-Master §4.2).
 *
 * It boots the LifeMesh suite on a bare Cordis context (no dsh host, no web server), runs one command
 * against it and exits. The passphrase and other secrets are read from stdin or a terminal, never from the
 * argument list.
 */
import { runCli } from './commands/index.ts';
import type { RunContext } from './commands/context.ts';
import { bootHeadless } from './headless.ts';
import { processIo, type Io } from './io.ts';

export const BANNER = 'dsh-health (LifeMesh CLI) 1.0.0';

export interface BinOptions {
  /** The command line after the program name. */
  argv: readonly string[];
  io?: Io;
  /** Ctrl-C hooks a running command registered; the executable wires SIGINT to them. */
  aborts?: Set<() => void>;
}

/** `--data-dir <path>` or `--data-dir=<path>`, wherever it is written; returned apart from the rest. */
export function takeDataDir(argv: readonly string[]): { dataDir?: string; rest: string[] } {
  const rest: string[] = [];
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--data-dir') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--data-dir needs a path');
      dataDir = value;
      i += 1;
      continue;
    }
    if (token.startsWith('--data-dir=')) {
      dataDir = token.slice('--data-dir='.length);
      continue;
    }
    rest.push(token);
  }
  return { ...(dataDir ? { dataDir } : {}), rest };
}

const HELP_WORDS = new Set(['--help', '-h']);

export function makeContext(io: Io, aborts: Set<() => void>): RunContext {
  return {
    io,
    json: false,
    yes: false,
    tty: Boolean(process.stdout.isTTY),
    interrupt: (abort) => {
      aborts.add(abort);
      return () => aborts.delete(abort);
    },
    services: undefined as never,
  };
}

export async function main(options: BinOptions): Promise<number> {
  const argv = options.argv;
  const io = options.io ?? processIo();
  const aborts = options.aborts ?? new Set();
  const { dataDir, rest } = takeDataDir(argv);
  if (dataDir) process.env.LIFEMESH_DATA_DIR = dataDir;
  const ctx = makeContext(io, aborts);
  // Help and version need no vault; `copilot` hands its question to dsh and needs none either.
  if (rest[0] === 'version' || rest[0] === '--version') {
    io.out(BANNER);
    return 0;
  }
  if (!rest.length || rest[0] === 'help' || rest[0] === 'copilot' || rest.some((token) => HELP_WORDS.has(token))) return runCli(ctx, rest);
  let headless: Awaited<ReturnType<typeof bootHeadless>>;
  try {
    headless = await bootHeadless({ ...(dataDir ? { dataDir } : {}) });
  } catch (error) {
    io.err(`dsh health: cannot open LifeMesh: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  ctx.services = headless.services;
  try {
    return await runCli(ctx, rest);
  } finally {
    await headless.dispose();
  }
}

/** The executable: run one command, flush stdout, exit with its code (lingering handles must not hold the process). */
export async function run(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const aborts = new Set<() => void>();
  // A running command aborts itself (a research run archives as aborted); a second Ctrl-C is immediate.
  process.once('SIGINT', () => {
    if (!aborts.size) process.exit(130);
    for (const abort of aborts) abort();
  });
  process.once('SIGTERM', () => {
    for (const abort of aborts) abort();
  });
  const code = await main({ argv, aborts }).catch((error: unknown) => {
    process.stderr.write(`dsh health: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  });
  process.stdout.write('', () => process.exit(code));
}
