/**
 * `dsh health copilot "<question>"` — the personal health assistant in a terminal (docs/02 §1–2,
 * docs/PRD-Master §4.2).
 *
 * The assistant is a dsh agent turn: the twelve `health_*` tools, the copilot system-prompt rules, the
 * Presidio firewall on the model call and the non-SaMD guards. All of that belongs to the dsh host, so the
 * command is one headless dsh turn against the same vault:
 *
 *   • inside dsh (`dsh --profile lifemesh-cli health copilot "<question>"`) the startup plugin unlocks the
 *     vault and hands the question to the one-shot runner in the same process (`startup.ts`);
 *   • from the standalone `dsh-health` binary it starts that dsh command as a child process.
 */
import { spawn } from 'node:child_process';
import { flag } from '../args.ts';
import { CliError, UsageError } from '../io.ts';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, ensureUnlocked, say, type RunContext } from './context.ts';
import { PASSPHRASE_FLAGS, type CommandSpec } from './spec.ts';

export const DEFAULT_DSH_PROFILE = 'lifemesh-cli';

/** Questions worth asking first, shown by `dsh health copilot` without a prompt. */
export const QUICK_PROMPTS: readonly string[] = [
  '总结我近三年的血脂趋势，并给出生活方式建议',
  '基于我的 SLCO1B1 和 CYP2C19 基因型，他汀用药需要注意什么？',
  '我最近一个月的静息心率和 HRV 有什么变化？',
  '我正在服用的药物之间有没有相互作用？',
  '帮我设计一个“睡前补镁改善睡眠”的 N-of-1 实验',
  '检索最新文献：APOE ε4 携带者的生活方式干预证据',
];

const BOOLEAN_FLAGS = new Set(['--passphrase-stdin', '--no-dsh', '--json', '--yes', '--help', '-h']);
const VALUE_FLAGS = new Set(['--passphrase-file', '--dsh-profile']);

/** Splits a copilot command line into the question and the flags the delegate understands. */
export function splitCopilotArgs(argv: readonly string[]): { prompt: string; flags: string[]; booleanFlags: Set<string>; valueFlags: Map<string, string>; help: boolean } {
  const words: string[] = [];
  const flags: string[] = [];
  const booleanFlags = new Set<string>();
  const valueFlags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (BOOLEAN_FLAGS.has(token)) {
      flags.push(token);
      booleanFlags.add(token.slice(2).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()));
    } else if (VALUE_FLAGS.has(token)) {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError(`${token} needs a value`);
      flags.push(token, value);
      valueFlags.set(token.slice(2).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), value);
      i += 1;
    } else words.push(token);
  }
  return { prompt: words.join(' ').trim(), flags, booleanFlags, valueFlags, help: booleanFlags.has('help') };
}

const howTo = (ctx: RunContext): void => {
  say(ctx, 'The LifeMesh health assistant answers from your encrypted vault through the dsh agent: every');
  say(ctx, 'fact comes from the health_* tools, and the privacy firewall pseudonymises whatever goes to a');
  say(ctx, 'remote model. It runs as one headless dsh turn, so DeepSeek Harness must be installed.');
  say(ctx, '');
  say(ctx, 'Usage: dsh health copilot "<question>"');
  say(ctx, '       echo "<question>" | dsh health copilot   (reads the question from stdin)');
  say(ctx, '       dsh --profile lifemesh-cli health copilot "<question>"   (inside dsh)');
  say(ctx, '');
  say(ctx, 'Questions to start with:');
  for (const prompt of QUICK_PROMPTS) say(ctx, `  • ${prompt}`);
  say(ctx, '');
  say(ctx, 'No dsh at hand? The Copilot workspace in dsh web (http://127.0.0.1:3080 → LifeMesh) copies these');
  say(ctx, 'into the conversation and shows the firewall audit live.');
};

const copilotCommand: CommandSpec = {
  path: ['copilot'],
  summary: 'Ask the health assistant (one headless dsh agent turn with the health tools and the privacy firewall)',
  usage: 'dsh health copilot "<question>" [--dsh-profile lifemesh-cli] [--passphrase-stdin] [--no-dsh]',
  flags: { ...PASSPHRASE_FLAGS, 'dsh-profile': flag('string', 'the dsh profile that carries LifeMesh and the one-shot runner', { value: '<name>', default: DEFAULT_DSH_PROFILE }), 'no-dsh': flag('boolean', 'never start dsh: only show how the assistant is reached and the starter questions') },
  /** The question is free text, so the command reads its own flags instead of the strict parser. */
  raw: true,
  notes: ['In a terminal without --passphrase-stdin the passphrase is asked for without echo before the turn starts (or the OS keychain opens the vault).'],
  run: async (ctx, args) => {
    const split = splitCopilotArgs(args.positionals);
    if (split.help) {
      howTo(ctx);
      return EXIT_OK;
    }
    // `echo "<question>" | dsh health copilot`: the question arrives on stdin, before any passphrase line.
    if (!split.prompt && !ctx.io.interactive && !split.booleanFlags.has('passphraseStdin')) split.prompt = await pipedPrompt(ctx);
    if (!split.prompt) {
      howTo(ctx);
      return EXIT_USAGE;
    }
    if (ctx.copilot) return ctx.copilot(args.positionals);
    if (split.booleanFlags.has('noDsh')) {
      howTo(ctx);
      return EXIT_OK;
    }
    const profile = split.valueFlags.get('dshProfile') ?? DEFAULT_DSH_PROFILE;
    return await runInDsh(ctx, split, profile);
  },
};

/** The standalone path: the same command, inside dsh, with the streams inherited. */
function runInDsh(ctx: RunContext, split: ReturnType<typeof splitCopilotArgs>, profile: string): Promise<number> {
  const bin = process.env.DSH_BIN?.trim() || 'dsh';
  const forwarded = split.flags.filter((token) => !['--no-dsh', '--help', '-h'].includes(token) && token !== `--dsh-profile` && token !== profile);
  const argv = ['--profile', profile, 'health', 'copilot', split.prompt, ...forwarded];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { stdio: ['inherit', 'inherit', 'inherit'], env: { ...process.env } });
    child.once('error', (error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new CliError(`"${bin}" was not found. The health assistant is a dsh agent turn: install DeepSeek Harness (https://github.com/deepseek-ai/deepseek-harness), point DSH_BIN at it, or use the Copilot workspace in dsh web.`, EXIT_FAILURE));
        return;
      }
      reject(new CliError(`could not start ${bin}: ${error instanceof Error ? error.message : String(error)}`, EXIT_FAILURE));
    });
    child.once('exit', (code, signal) => {
      if (signal) {
        ctx.io.err(`dsh health: ${bin} ended on ${signal}`);
        resolve(EXIT_FAILURE);
        return;
      }
      resolve(code ?? EXIT_FAILURE);
    });
  });
}

/**
 * The in-dsh path (startup.ts): open the vault for the tools, then let the one-shot runner take the question.
 * Resolves to the task text, or to an exit code when usage was shown instead.
 */
export async function prepareCopilotInDsh(ctx: RunContext, argv: readonly string[]): Promise<string | number> {
  const split = splitCopilotArgs(argv);
  if (split.help) {
    howTo(ctx);
    return EXIT_OK;
  }
  if (!split.prompt && !ctx.io.interactive && !split.booleanFlags.has('passphraseStdin')) split.prompt = await pipedPrompt(ctx);
  if (!split.prompt) {
    howTo(ctx);
    return EXIT_USAGE;
  }
  // A locked vault would make every health_* tool fail, so it is opened before the turn starts.
  await ensureUnlocked(ctx, 'the health assistant', {
    ...(split.booleanFlags.has('passphraseStdin') ? { passphraseStdin: true } : {}),
    ...(split.valueFlags.has('passphraseFile') ? { passphraseFile: split.valueFlags.get('passphraseFile') } : {}),
  });
  return split.prompt;
}

/** A question piped in: every line of stdin joined with spaces. */
export async function pipedPrompt(ctx: RunContext): Promise<string> {
  const lines: string[] = [];
  for (let line = await ctx.io.line(); line !== undefined; line = await ctx.io.line()) lines.push(line.trim());
  return lines.filter(Boolean).join(' ');
}

export const COPILOT_COMMAND = copilotCommand;
export { howTo as copilotHowTo };
