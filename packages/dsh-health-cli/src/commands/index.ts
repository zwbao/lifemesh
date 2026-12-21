/**
 * The `dsh health` command table: what exists, how it is documented, how one command line reaches one
 * command, and how service errors turn into exit codes.
 */
import type { FlagSpec, Parsed } from '../args.ts';
import { parseArgs } from '../args.ts';
import { UsageError } from '../io.ts';
import { COPILOT_COMMAND } from './copilot.ts';
import { DATA_COMMANDS } from './data.ts';
import { COMMON_FLAGS, EXIT_OK, EXIT_USAGE, say, toCliError, type RunContext } from './context.ts';
import { EXCHANGE_COMMANDS } from './exchange.ts';
import { RESEARCH_COMMANDS } from './research.ts';
import type { CommandSpec } from './spec.ts';
import { VAULT_COMMANDS, VERSION } from './vault.ts';

export const COMMANDS: readonly CommandSpec[] = [...VAULT_COMMANDS, ...DATA_COMMANDS, COPILOT_COMMAND, ...RESEARCH_COMMANDS, ...EXCHANGE_COMMANDS];

const HELP_SECTIONS: ReadonlyArray<readonly [string, string]> = [
  ['Vault', 'vault'],
  ['Profiles', 'profile'],
  ['Import', 'ingest'],
  ['Query', 'query'],
  ['Assistant', 'copilot'],
  ['Research', 'research'],
  ['Demand network', 'match'],
  ['Policy', 'policy'],
  ['Consent', 'consent'],
  ['Care sharing', 'share'],
  ['Wallet', 'wallet'],
  ['Backup', 'backup'],
  ['Audit', 'audit'],
];

/** Every flag any command takes: a value flag written `--k v` must not have its value mistaken for a word. */
const ALL_FLAGS: Record<string, FlagSpec> = { ...COMMON_FLAGS };
for (const command of COMMANDS) Object.assign(ALL_FLAGS, command.flags ?? {});

const isWord = (token: string): boolean => !token.startsWith('-') || token === '-';
/** Read by the standalone binary before anything boots; kept here so its value is never taken for a word. */
const DATA_DIR_FLAG: FlagSpec = { type: 'string', description: 'vault location (standalone binary only)', value: '<path>' };

/** Whether some command path starts with these words. */
const hasPrefix = (words: readonly string[]): boolean => COMMANDS.some((command) => command.path.length >= words.length && words.every((word, index) => command.path[index] === word));

/**
 * The command a command line names, plus everything that is not its name (flags, wherever they are written,
 * and its arguments). The leading plain words are the command's name as long as they keep matching a path.
 */
export function resolveCommand(argv: readonly string[]): { command: CommandSpec; args: string[] } | undefined {
  const words: string[] = [];
  const args: string[] = [];
  let literal = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (literal) {
      args.push(token);
      continue;
    }
    if (token === '--') {
      literal = true;
      args.push(token);
      continue;
    }
    if (isWord(token)) {
      if (hasPrefix([...words, token])) words.push(token);
      else args.push(token);
      continue;
    }
    args.push(token);
    const eq = token.indexOf('=');
    const spec = ALL_FLAGS[eq === -1 ? token.slice(2) : token.slice(2, eq)];
    if (spec && spec.type !== 'boolean' && eq === -1 && argv[i + 1] !== undefined && (isWord(argv[i + 1]!) || argv[i + 1] === '-')) {
      i += 1;
      args.push(argv[i]!);
    }
  }
  const command = COMMANDS.find((item) => item.path.length === words.length && item.path.every((part, index) => part === words[index]));
  return command ? { command, args } : undefined;
}

const flagsOf = (command: CommandSpec): Record<string, FlagSpec> => ({ ...COMMON_FLAGS, 'data-dir': DATA_DIR_FLAG, ...(command.flags ?? {}) });

/** The full command line of a command: usages that already spell `dsh health …` are printed as written. */
export function commandUsage(command: CommandSpec): string {
  if (command.usage.startsWith('dsh health')) return command.usage;
  return `dsh health ${command.path.join(' ')}${command.usage ? ` ${command.usage}` : ''}`;
}

const padTo = (text: string, width: number): string => (text.length >= width ? `${text} ` : text.padEnd(width + 1));

/** `dsh health` and `dsh health help`. */
export function printHelp(ctx: RunContext): void {
  say(ctx, `LifeMesh ${VERSION} — local-first health and multi-omics vault for DeepSeek Harness`);
  say(ctx, '');
  say(ctx, 'Usage: dsh health <command> [args] [flags]');
  say(ctx, '       (the same commands: dsh-health <command>, or dsh --profile lifemesh-cli health <command>)');
  say(ctx, '');
  for (const [title, root] of HELP_SECTIONS) {
    say(ctx, `${title}:`);
    for (const command of COMMANDS) if (command.path.length === 1 && command.path[0] === root) say(ctx, `  ${padTo(command.path.join(' '), 22)}${command.summary}`);
    const leaves = COMMANDS.filter((command) => command.path.length > 1 && command.path[0] === root);
    if (leaves.length) {
      // One line per second-level word, with its own sub-words in brackets: `review  list | show <job> | …`.
      const second = [...new Set(leaves.map((command) => command.path[1]!))];
      for (const word of second) {
        const own = leaves.filter((command) => command.path[1] === word);
        const deeper = [...new Set(own.filter((command) => command.path.length > 2).map((command) => command.path[2]!))];
        const name = COMMANDS.some((command) => command.path.length === 1 && command.path[0] === root) ? word : `${root} ${word}`;
        say(ctx, `  ${padTo(name, 22)}${deeper.length ? deeper.join(' | ') : own[0]!.summary}`);
      }
    }
    say(ctx, '');
  }
  say(ctx, 'Flags every command accepts:');
  say(ctx, '  --json                    print the result as one JSON document on stdout');
  say(ctx, '  --yes                     answer yes to confirmation prompts (non-interactive runs)');
  say(ctx, '  --profile <id|name|self>  the profile to act on');
  say(ctx, '  --passphrase-stdin        read the passphrase from the next line of stdin (when the vault is locked)');
  say(ctx, '');
  say(ctx, 'Before the command:  --data-dir <path>   --version   --help [command]');
  say(ctx, 'Exit codes: 0 ok · 1 failure · 2 usage · 3 vault locked · 4 vault not initialised · 5 passphrase needed again · 6 declined at a confirmation · 7 nothing to do');
  say(ctx, '');
  say(ctx, 'Start here:  dsh health init  →  dsh health profile create <name>  →  dsh health ingest <file>');
}

/** `dsh health help <group>`: every command under a word that is not a command of its own (`backup`, `ingest review`). */
function printGroupHelp(ctx: RunContext, words: readonly string[]): boolean {
  const members = COMMANDS.filter((command) => command.path.length > words.length && words.every((word, index) => command.path[index] === word));
  if (!members.length) return false;
  say(ctx, `dsh health ${words.join(' ')} — pick one:`);
  for (const command of members) say(ctx, `  ${commandUsage(command)}`);
  return true;
}

/** `dsh health help <command…>`. */
export function printCommandHelp(ctx: RunContext, command: CommandSpec): void {
  say(ctx, commandUsage(command));
  say(ctx, '');
  say(ctx, command.summary);
  for (const note of command.notes ?? []) {
    say(ctx, '');
    say(ctx, note);
  }
  const flags = Object.entries(flagsOf(command)).filter(([name]) => !(name in COMMON_FLAGS) && name !== 'data-dir');
  if (flags.length) {
    say(ctx, '');
    say(ctx, 'Flags:');
    for (const [name, spec] of flags) {
      const left = `  --${name}${spec.type === 'boolean' ? '' : ` ${spec.value ?? '<value>'}`}`;
      say(ctx, `${padTo(left, 34)}${spec.description}${spec.default !== undefined && spec.type !== 'repeat' ? ` (default: ${String(spec.default)})` : ''}`);
    }
    say(ctx, '  (every command also takes --json, --yes, --profile and --passphrase-stdin)');
  }
}

/** `dsh health <command…>`: returns the exit code. */
export async function runCli(ctx: RunContext, argv: readonly string[]): Promise<number> {
  // Known before the flags are parsed, so a usage error is reported as JSON too.
  ctx.json = argv.some((token) => token === '--json' || token.startsWith('--json='));
  try {
    if (!argv.length) {
      printHelp(ctx);
      return EXIT_OK;
    }
    const wantsHelp = argv.includes('--help') || argv.includes('-h');
    const bare = argv.filter((token) => token !== '--help' && token !== '-h');
    if (argv[0] === 'help') {
      const words = argv.slice(1).filter((token) => token !== '--help' && token !== '-h');
      const target = resolveCommand(words);
      if (target) printCommandHelp(ctx, target.command);
      else if (words.length && !printGroupHelp(ctx, words)) throw new UsageError(`unknown command "${words.join(' ')}" — run \`dsh health --help\``);
      else if (!words.length) printHelp(ctx);
      return EXIT_OK;
    }
    const resolved = resolveCommand(bare);
    if (!resolved) throw new UsageError(`unknown command "${argv[0]}" — run \`dsh health --help\``);
    const { command } = resolved;
    if (wantsHelp) {
      printCommandHelp(ctx, command);
      return EXIT_OK;
    }
    const args: Parsed = command.raw ? { positionals: resolved.args, flags: {} } : parseArgs(resolved.args, flagsOf(command));
    if (args.flags.dataDir !== undefined) throw new UsageError('--data-dir is read by the standalone dsh-health binary before the command; here the vault follows LIFEMESH_DATA_DIR or the dsh home');
    ctx.json = args.flags.json === true;
    ctx.yes = args.flags.yes === true;
    try {
      return (await command.run(ctx, args)) ?? EXIT_OK;
    } catch (error) {
      return report(ctx, error);
    }
  } catch (error) {
    return report(ctx, error);
  }
}

function report(ctx: RunContext, error: unknown): number {
  const failure = toCliError(error);
  if (ctx.json) ctx.io.out(JSON.stringify({ error: { message: failure.message, exitCode: failure.exitCode, kind: failure.exitCode === EXIT_USAGE ? 'usage' : 'failure' } }, null, 2));
  else ctx.io.err(`dsh health: ${failure.message}`);
  return failure.exitCode;
}
