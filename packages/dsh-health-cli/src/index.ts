/**
 * `@lifemesh/dsh-health-cli` — the `dsh health …` command line (docs/PRD-Master §4.2).
 *
 *   • `dsh-health` (bin) runs any command standalone: the suite booted on a bare Cordis context;
 *   • `./startup` is the dsh app plugin behind `dsh --profile lifemesh-cli health …`;
 *   • `runCli` is the dispatcher both share, for tests and for anything that scripts commands.
 */
export { COMMANDS, commandUsage, printCommandHelp, printHelp, resolveCommand, runCli } from './commands/index.ts';
export type { CommandSpec } from './commands/spec.ts';
export type { RunContext } from './commands/context.ts';
export { main, run } from './bin.ts';
