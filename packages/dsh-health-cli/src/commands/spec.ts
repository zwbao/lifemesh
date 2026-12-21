/**
 * The shape of one `dsh health` command: how it is named, documented and run.
 */
import type { FlagSpec, Parsed } from '../args.ts';
import type { RunContext } from './context.ts';

export interface CommandSpec {
  /** Words after `dsh health`, e.g. `['ingest', 'review', 'commit']`. */
  path: readonly string[];
  /** One line for `dsh health --help`. */
  summary: string;
  /** How the arguments after the path look, e.g. `<demand_id> [--expires 24h]`. */
  usage: string;
  flags?: Record<string, FlagSpec>;
  /** Extra paragraphs for `dsh health help <command>`. */
  notes?: readonly string[];
  /** The arguments are free text: the command reads its flags itself and gets the raw tokens. */
  raw?: boolean;
  /** Returns the process exit code; `undefined` means 0. */
  run(ctx: RunContext, args: Parsed): Promise<number | void>;
}

/** The passphrase flags are part of every command's table (see COMMON_FLAGS); kept as a name for readers. */
export const PASSPHRASE_FLAGS: Record<string, FlagSpec> = {};

/** Flags that read the 24 recovery words. */
export const MNEMONIC_FLAGS = {
  'mnemonic-stdin': { type: 'boolean', description: 'read the 24 recovery words from the next line of stdin' } as FlagSpec,
  'mnemonic-file': { type: 'string', description: 'read the 24 recovery words from a file', value: '<path>' } as FlagSpec,
};

/** The flags `match run`, `query` and friends take to pick a profile other than the active one. */
export const PROFILE_FLAG = { profile: { type: 'string', description: 'a profile id or name; "all" for every profile', value: '<id|name|all>' } as FlagSpec };
