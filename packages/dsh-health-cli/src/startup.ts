/**
 * `@lifemesh/dsh-health-cli/startup` — the dsh app plugin behind `dsh --profile lifemesh-cli health …`.
 *
 * The profile is the one-shot (headless) dsh app with the LifeMesh suite mounted, the stock one-shot rows
 * (`headless-startup`, `headless-runner`) disabled by the profile patch and this plugin inserted. A `health …`
 * command line runs against the services already loaded in the process — the same vault, the same firewall —
 * and the app exits with the command's code. `health copilot "<question>"` opens the vault and hands the
 * question to the shipped one-shot driver, mounted here as a child plugin, so the answer is a real agent
 * turn: health tools, copilot rules, privacy firewall, non-SaMD guards. Anything else is answered as a plain
 * task, exactly like the stock headless app.
 *
 * Why the stock runner row is disabled rather than left in place: dsh refuses to boot while an enabled row is
 * still waiting for a service, and the stock driver waits for the `headlessStartup` task — which a `health`
 * command never produces, and which a `copilot` question only produces once the vault is open. With the row
 * disabled the tree settles for every command line, and the driver is mounted only when there is a task.
 *
 * The plugin injects only what the launcher provides, so it is never restarted by a child of the suite
 * finishing its own activation; the LifeMesh services are fetched once they exist, and the launcher's exit is
 * captured at activation.
 */
import type { Context, Fiber } from '@deepseek-ai/cordis';
import type {} from '@lifemesh/dsh-health-core/contracts';
import { runCli } from './commands/index.ts';
import { EXIT_FAILURE, toCliError, type RunContext } from './commands/context.ts';
import { prepareCopilotInDsh } from './commands/copilot.ts';
import { CliError, processIo, type Io } from './io.ts';
import type { Services } from './services.ts';

export const name = 'lifemesh-cli';
export const inject = ['cmdlineArgs', 'appExit'] as const;

/** The shipped one-shot driver, resolved the way Loader rows resolve their plugins. */
export const RUNNER_PACKAGE = '@deepseek-ai/dsh-headless';

/** The slice of the plugin tree a Loader row can import through. */
export interface EntryTreeLike {
  import(name: string, getOuterStack?: () => string[]): Promise<unknown>;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** In DSH 0.3 the stock sandbox policy depends on startup even with a custom driver. */
    headlessStartup?: { additionalWritableRoots: readonly string[] };
    /** The launcher's argument snapshot and bounded exit request (`@deepseek-ai/dsh-cmdline`). */
    cmdlineArgs?: { get(): readonly string[] };
    appExit?: (code: number) => void;
    /** The plugin tree this plugin is a row of (`@deepseek-ai/cordis-plugin-loader`). */
    loader?: { unwrapExports(value: unknown): unknown };
  }
}

/** How long the suite may take to finish loading before the command gives up. */
const LOAD_TIMEOUT_MS = 20_000;
/** How long the one-shot driver may wait for its model services before the invocation fails. */
const RUNNER_WAIT_MS = 30_000;

/** Fiber states (`@deepseek-ai/cordis`): 0 pending · 1 loading · 2 active · 3 failed · 4 disposed. */
const FIBER_ACTIVE = 2;
const FIBER_FAILED = 3;

export interface StartupOptions {
  /** The process streams; tests substitute an in-memory console. */
  io?: Io;
  /**
   * How long a plain task or a `copilot` question may wait for the profile's model services before the
   * invocation fails (default 30 s). Row config, so a profile can shorten it.
   */
  runnerWaitMs?: number;
}

/** The LifeMesh services once every one of them exists. */
export async function servicesOf(ctx: Context, waitMs = LOAD_TIMEOUT_MS): Promise<Services> {
  const names = ['healthVault', 'healthIngest', 'healthOmics', 'healthResearch', 'healthMatcher', 'healthPrivacy'] as const;
  for (const deadline = Date.now() + waitMs; ; ) {
    if (names.every((name) => ctx.get(name) !== undefined)) {
      return {
        vault: ctx.get('healthVault') as Services['vault'],
        ingest: ctx.get('healthIngest') as Services['ingest'],
        omics: ctx.get('healthOmics') as Services['omics'],
        research: ctx.get('healthResearch') as Services['research'],
        matcher: ctx.get('healthMatcher') as Services['matcher'],
        privacy: ctx.get('healthPrivacy') as Services['privacy'],
        firewall: ctx.get('healthPrivacyFirewall') as Services['firewall'],
        sidecar: ctx.get('healthSidecar') as Services['sidecar'],
      };
    }
    if (Date.now() > deadline) throw new CliError('the LifeMesh suite did not finish loading in this dsh profile', EXIT_FAILURE);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function contextOf(services: Services, io: Io): RunContext {
  return { io, json: false, yes: false, tty: Boolean(process.stdout.isTTY), interrupt: () => () => undefined, services };
}

/** `dsh --profile lifemesh-cli` with nothing to do. */
export function profileUsage(): string {
  return [
    'usage: dsh --profile lifemesh-cli health <command…> [flags]    the dsh health commands (see: dsh --profile lifemesh-cli health --help)',
    '       dsh --profile lifemesh-cli "<task>"                      answer one task, as the stock one-shot app does',
    '       dsh --profile lifemesh-cli health copilot "<question>"   answer with the health tools and the privacy firewall',
  ].join('\n');
}

/** The plugin tree this plugin is a Loader row of, if it is one. */
function treeOf(ctx: Context): EntryTreeLike | undefined {
  const entry = (ctx.fiber as { entry?: { parent: { tree: EntryTreeLike } } } | undefined)?.entry;
  return entry?.parent.tree;
}

/**
 * Mount the shipped one-shot driver for `task`. The driver runs the turn, prints the final text and exits
 * the process itself; it only starts once its model services exist, and that wait is bounded here because
 * stock dsh reports a model-less profile at boot, which this profile cannot do for a command line.
 */
export async function mountRunner(ctx: Context, task: string, io: Io, exit: (code: number) => void, waitMs = RUNNER_WAIT_MS): Promise<void> {
  const loader = ctx.get('loader');
  const tree = treeOf(ctx);
  if (!loader || !tree) throw new CliError('the one-shot driver needs a dsh plugin tree', EXIT_FAILURE);
  const plugin = loader.unwrapExports(await tree.import(RUNNER_PACKAGE, () => [])) as Parameters<Context['plugin']>[0];
  const fiber: Fiber = ctx.plugin(plugin, { task });
  await fiber.await();
  for (const deadline = Date.now() + waitMs; fiber.state !== FIBER_ACTIVE; ) {
    if (fiber.state === FIBER_FAILED) await fiber.await(); // rethrows the driver's own error
    if (fiber.state > FIBER_FAILED) return; // disposed while waiting: nothing more will run
    if (Date.now() > deadline) {
      io.err('dsh: the one-shot driver is still waiting for a model service — configure an LLM provider in this dsh profile');
      exit(EXIT_FAILURE);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export function apply(ctx: Context, options: StartupOptions = {}): void {
  // The profile replaces the default startup row. Supply only its sandbox input,
  // never a task, credentials, or any additional filesystem permissions.
  if (ctx.get('headlessStartup') === undefined) {
    ctx.provide('headlessStartup', Object.freeze({ additionalWritableRoots: Object.freeze([]) }));
  }
  const io = options.io ?? processIo();
  // Captured now: a deactivation while the command runs makes this context inactive, and an inactive
  // context refuses service access — the command must still be able to end the process.
  const args = [...(ctx.cmdlineArgs?.get() ?? [])];
  const exit = ctx.appExit;
  const finish = (code: number): void => void exit?.(code);
  const fail = (error: unknown): void => {
    io.err(`dsh: ${error instanceof Error ? error.message : String(error)}`);
    finish(EXIT_FAILURE);
  };
  const runnerWaitMs = options.runnerWaitMs ?? RUNNER_WAIT_MS;
  const runner = (task: string): Promise<void> => mountRunner(ctx, task, io, finish, runnerWaitMs);
  if (args[0] !== 'health') {
    // Not a LifeMesh command: behave as the one-shot startup this profile is built on.
    if (args.includes('--help') || args.includes('-h')) {
      io.out(profileUsage());
      finish(0);
      return;
    }
    const task = args.join(' ').trim();
    if (!task) {
      io.err(profileUsage());
      finish(2);
      return;
    }
    void runner(task).catch(fail);
    return;
  }
  const rest = args.slice(1);
  const commandFailed = (error: unknown): void => {
    const failure = toCliError(error);
    io.err(`dsh health: ${failure.message}`);
    finish(failure.exitCode);
  };
  if (rest[0] === 'copilot') {
    void servicesOf(ctx)
      .then((services) => prepareCopilotInDsh(contextOf(services, io), rest.slice(1)))
      .then((task) => (typeof task === 'string' ? runner(task) : finish(task)), commandFailed)
      .catch(fail);
    return;
  }
  void servicesOf(ctx)
    .then((services) => runCli(contextOf(services, io), rest))
    .then(finish, commandFailed);
}

export default { name, inject, apply };
