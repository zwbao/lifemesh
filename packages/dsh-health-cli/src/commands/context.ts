/**
 * What every `dsh health` command runs with, and the plumbing the commands share: output (`--json` prints
 * one JSON document on stdout, human lines go out only without it), secrets that never echo, unlocking,
 * profile selection and the mapping from service errors to exit codes.
 *
 * Exit codes: 0 ok · 1 failure · 2 usage · 3 vault locked · 4 vault not initialised · 5 sensitive action
 * needs the passphrase again · 6 declined at a confirmation · 7 nothing to do.
 */
import { readFile } from 'node:fs/promises';
import type { ProfileSummary } from '@lifemesh/dsh-health-core/contracts';
import { ToolFailure } from '@lifemesh/dsh-health-core/host';
import { VaultError } from '@lifemesh/dsh-health-vault';
import { flag } from '../args.ts';
import type { Io } from '../io.ts';
import { CliError, UsageError } from '../io.ts';
import { qrLines } from '../qr.ts';
import type { Services } from '../services.ts';

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_LOCKED = 3;
export const EXIT_UNINITIALIZED = 4;
export const EXIT_REAUTH = 5;
export const EXIT_DECLINED = 6;
export const EXIT_NOTHING = 7;

export interface RunContext {
  services: Services;
  io: Io;
  /** `--json`: stdout carries one JSON document; human-only lines are dropped. */
  json: boolean;
  /** `--yes`: confirmation prompts answer themselves. */
  yes: boolean;
  /** Whether a QR code is worth drawing (a terminal, not a pipe). */
  tty: boolean;
  /** Register what a Ctrl-C should abort; returns the unregister function. The binary wires SIGINT. */
  interrupt(abort: () => void): () => void;
  /** Inside dsh: run the health assistant in this process instead of starting a child `dsh`. */
  copilot?(argv: readonly string[]): Promise<number>;
}

/** Flags every command accepts. */
export const COMMON_FLAGS = {
  json: flag('boolean', 'print the result as one JSON document on stdout'),
  yes: flag('boolean', 'answer yes to confirmation prompts (non-interactive runs)'),
  profile: flag('string', 'the profile to act on: its id, its name, or "self" (default: the active profile)', { value: '<id|name|self>' }),
  'passphrase-stdin': flag('boolean', 'read the passphrase from the next line of stdin (when the vault is locked or must be re-authorised)'),
  'passphrase-file': flag('string', 'read the passphrase from a file', { value: '<path>' }),
};

/** A line of human-readable output; dropped under `--json`. */
export function say(ctx: RunContext, line = ''): void {
  if (!ctx.json) ctx.io.out(line);
}

/** Several lines at once. */
export function sayAll(ctx: RunContext, lines: readonly string[]): void {
  if (!ctx.json) for (const line of lines) ctx.io.out(line);
}

/** Diagnostic line on stderr whatever the output mode. */
export function note(ctx: RunContext, line: string): void {
  ctx.io.err(line);
}

/** The command's result: printed as JSON under `--json`, otherwise nothing (the human lines already went out). */
export function result(ctx: RunContext, data: unknown): void {
  if (ctx.json) ctx.io.out(JSON.stringify(data, null, 2));
}

export function printQr(ctx: RunContext, text: string, enabled = true): void {
  if (!enabled || ctx.json || !ctx.tty) return;
  sayAll(ctx, qrLines(text));
}

export function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function pad(text: string, width: number): string {
  return text.length >= width ? text : `${text}${' '.repeat(width - text.length)}`;
}

export function yesNo(value: boolean): string {
  return value ? 'yes' : 'no';
}

export function when(iso: string | undefined): string {
  return iso ? iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z').replace(/Z$/, ' UTC') : '—';
}

/** Aligned columns; the last column is not padded. */
export function table(ctx: RunContext, headers: readonly string[], rows: readonly (readonly string[])[]): void {
  if (ctx.json) return;
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map((row) => (row[i] ?? '').length)));
  const line = (cells: readonly string[]): string => cells.map((cell, i) => (i === headers.length - 1 ? cell : pad(cell, widths[i]!))).join('  ').trimEnd();
  say(ctx, line(headers));
  say(ctx, widths.map((width, i) => (i === headers.length - 1 ? ''.padEnd(Math.max(0, (rows[0]?.[i] ?? '').length)) : '─'.repeat(width))).join('  '));
  for (const row of rows) say(ctx, line(row));
}

/** A key/value block: `[key, value]` rows, those whose value is empty, false or undefined left out. */
export function kv(ctx: RunContext, rows: ReadonlyArray<readonly (string | false | undefined)[]>): void {
  const shown = rows.filter((row) => Boolean(row[1])).map((row) => [String(row[0]), String(row[1])] as const);
  const width = Math.max(1, ...shown.map(([key]) => key.length));
  for (const [key, value] of shown) say(ctx, `${pad(key, width)}  ${value}`);
}

/** `24h`, `7d`, `90m` or a bare number of hours → hours. */
export function parseHours(raw: string): number {
  const match = /^(\d+(?:\.\d+)?)([hdm]?)$/i.exec(raw.trim());
  if (!match) throw new UsageError(`not a duration: "${raw}" (use 24h, 7d or a number of hours)`);
  const value = Number(match[1]);
  return match[2] === 'd' ? value * 24 : match[2] === 'm' ? value / 60 : value;
}

export function oneOf<T extends string>(raw: string, allowed: readonly T[], flagName: string): T {
  const hit = allowed.find((value) => value.toLowerCase() === raw.toLowerCase());
  if (!hit) throw new UsageError(`--${flagName} must be one of ${allowed.join(', ')} (got "${raw}")`);
  return hit;
}

// ---- secrets ----------------------------------------------------------------------------------------------------

export interface SecretOptions {
  /** Base flag name: `--<base>-stdin` reads one line of stdin, `--<base>-file <path>` reads a file. */
  base: string;
  prompt: string;
}

/** The secret a command needs, from the flags first, then a no-echo prompt; `undefined` when nobody can answer. */
export async function readSecret(ctx: RunContext, flags: Record<string, unknown>, options: SecretOptions): Promise<string | undefined> {
  const file = flags[`${options.base}File`];
  if (typeof file === 'string' && file) {
    const text = await readFile(file, 'utf8').catch((error: unknown) => {
      throw new UsageError(`cannot read --${kebab(options.base)}-file ${file}: ${error instanceof Error ? error.message : String(error)}`);
    });
    const trimmed = text.trim();
    if (!trimmed) throw new UsageError(`--${kebab(options.base)}-file ${file} is empty`);
    return trimmed;
  }
  if (flags[`${options.base}Stdin`] === true || flags[options.base] === true) {
    // A terminal still gets the no-echo prompt: "--passphrase-stdin" only means "read it from stdin".
    const value = ctx.io.interactive ? await ctx.io.secret(`${options.prompt}: `) : await ctx.io.line();
    return value === undefined ? undefined : value.trim() || undefined;
  }
  return ctx.io.interactive ? readInteractive(ctx, options.prompt) : undefined;
}

async function readInteractive(ctx: RunContext, prompt: string): Promise<string | undefined> {
  const value = await ctx.io.secret(`${prompt}: `);
  return value === undefined ? undefined : value.trim() || undefined;
}

const kebab = (camel: string): string => camel.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** Ask for a secret twice when a person types it (the file/stdin sources are taken as deliberate). */
export async function readSecretTwice(ctx: RunContext, flags: Record<string, unknown>, options: SecretOptions): Promise<string | undefined> {
  const once = flags[`${options.base}File`] !== undefined || flags[`${options.base}Stdin`] === true;
  const first = await readSecret(ctx, flags, options);
  if (first === undefined || once || !ctx.io.interactive) return first;
  const again = await ctx.io.secret(`${options.prompt} (again): `);
  if (again !== first) throw new CliError('the two entries differ', EXIT_FAILURE);
  return first;
}

/** Non-secret text from a person or a pipe (a recovery phrase, a confirmation word). */
export async function readLine(ctx: RunContext, flags: Record<string, unknown>, base: string, prompt: string): Promise<string | undefined> {
  const file = flags[`${base}File`];
  if (typeof file === 'string' && file) return (await readFile(file, 'utf8')).trim() || undefined;
  if (flags[`${base}Stdin`] === true) {
    const line = await ctx.io.line();
    return line === undefined ? undefined : line.trim() || undefined;
  }
  if (!ctx.io.interactive) return undefined;
  ctx.io.err(`${prompt}:`);
  const line = await ctx.io.line();
  return line === undefined ? undefined : line.trim() || undefined;
}

/** A yes/no confirmation: `--yes` answers yes; a pipe without it declines rather than guessing. */
export async function confirm(ctx: RunContext, question: string): Promise<boolean> {
  if (ctx.yes) return true;
  const answer = await ctx.io.confirm(`${question} [y/N]`);
  return answer === true;
}

// ---- vault state ------------------------------------------------------------------------------------------------

export function requireInitialised(ctx: RunContext): void {
  const { vault } = ctx.services;
  if (vault.status === 'uninitialized') throw new CliError(`no LifeMesh vault exists in ${vault.dataDir} yet — run \`dsh health init\` first`, EXIT_UNINITIALIZED);
}

/**
 * Make sure the vault is open before `what` runs. A locked vault is opened with the keychain when that is
 * enabled, otherwise with a passphrase the command was given (`--passphrase-stdin` / `--passphrase-file`)
 * or is asked for when a person is present.
 */
// The passphrase a command unlocked with, so a sensitive step in the same run does not ask for it twice.
const unlockPassphrase = new WeakMap<RunContext, string>();

export async function ensureUnlocked(ctx: RunContext, what: string, flags: Record<string, unknown> = {}): Promise<void> {
  const { vault } = ctx.services;
  requireInitialised(ctx);
  if (vault.isUnlocked()) return;
  const locked = (): CliError => new CliError(`the vault is locked — run \`dsh health unlock\` first, or pass --passphrase-stdin before ${what}`, EXIT_LOCKED);
  if (vault.keychainUnlockEnabled()) {
    try {
      await vault.unlock();
      return;
    } catch {
      // fall through to the passphrase
    }
  }
  const passphrase = await readSecret(ctx, flags, { base: 'passphrase', prompt: 'LifeMesh passphrase' });
  if (passphrase === undefined) throw locked();
  try {
    await vault.unlock(passphrase);
  } catch (error) {
    if (error instanceof VaultError && error.code === 'wrong_passphrase') throw new CliError('wrong passphrase', EXIT_LOCKED);
    throw error;
  }
  unlockPassphrase.set(ctx, passphrase);
}

/**
 * The passphrase for an action that needs it as an argument (revealing the recovery words): the one this run
 * unlocked with when there is one, else the flags, else a prompt.
 */
export async function passphraseFor(ctx: RunContext, flags: Record<string, unknown>, what: string, base = 'passphrase'): Promise<string | undefined> {
  const used = unlockPassphrase.get(ctx);
  if (used !== undefined) return used;
  return readSecret(ctx, flags, { base, prompt: `Passphrase to ${what}` });
}

/** A sensitive action (signing consent, exporting a backup, revealing the recovery words) needs the passphrase again. */
export async function reauthenticate(ctx: RunContext, flags: Record<string, unknown>, what: string): Promise<string> {
  const { vault } = ctx.services;
  const window = vault.statusDetail().sensitiveAuthSecondsLeft > 0;
  // A passphrase typed seconds ago to open the vault is as fresh as one typed again; only ask when the vault
  // was already open (keychain, or an earlier step of this run) and the window has lapsed.
  const passphrase = unlockPassphrase.get(ctx) ?? (window ? undefined : await readSecret(ctx, flags, { base: 'passphrase', prompt: `Passphrase again to authorise ${what}` }));
  if (passphrase === undefined) {
    if (window) return '';
    throw new CliError(`${what} needs the passphrase again — pass --passphrase-stdin or run where you can be asked`, EXIT_REAUTH);
  }
  try {
    await vault.reauthenticate(passphrase);
  } catch (error) {
    if (error instanceof VaultError && error.code === 'wrong_passphrase') throw new CliError('wrong passphrase', EXIT_REAUTH);
    throw error;
  }
  return passphrase;
}

export async function profiles(ctx: RunContext): Promise<ProfileSummary[]> {
  const list = await ctx.services.vault.listProfiles();
  if (!list.length) throw new CliError('no profile yet — run `dsh health profile create <name>`', EXIT_FAILURE);
  return list;
}

/** The profile a command acts on: the active one, or the one `--profile` names. */
export async function resolveProfile(ctx: RunContext, flag: unknown): Promise<ProfileSummary> {
  const list = await profiles(ctx);
  if (flag === undefined) {
    const active = ctx.services.vault.getActiveProfileId();
    const current = list.find((profile) => profile.profileId === active);
    if (!current) throw new CliError('no active profile — choose a profile by ID', EXIT_FAILURE);
    return current;
  }
  if (typeof flag !== 'string' || !flag.trim()) throw new UsageError('--profile needs a profile id, name or "self"');
  const wanted = flag.toLowerCase();
  const matches = wanted === 'self'
    ? list.filter((profile) => profile.relationship === 'self')
    : list.filter((profile) => profile.profileId === flag || profile.displayName.toLowerCase() === wanted);
  if (matches.length !== 1) throw new UsageError('no unique profile — run `dsh health profile list` and choose an ID');
  return matches[0]!;
}

// ---- errors -----------------------------------------------------------------------------------------------------

/** Service errors become the CLI's exit codes; anything else keeps its message. */
export function toCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof VaultError || error instanceof ToolFailure) {
    switch (error.code) {
      case 'vault_locked':
        return new CliError('the vault is locked — run `dsh health unlock` first', EXIT_LOCKED);
      case 'vault_uninitialized':
        return new CliError('no LifeMesh vault here yet — run `dsh health init` first', EXIT_UNINITIALIZED);
      case 'sensitive_reauth_required':
        return new CliError('this is a sensitive action: pass --passphrase-stdin or run where you can be asked for it', EXIT_REAUTH);
      case 'wrong_passphrase':
      case 'invalid_mnemonic':
      case 'mnemonic_mismatch':
        return new CliError(error.message, EXIT_FAILURE);
      default:
        return new CliError(error.message, EXIT_FAILURE);
    }
  }
  if (error instanceof Error) {
    if (error.name === 'RangeError' && error.message.includes('Invalid string length')) return new CliError('result too large to print', EXIT_FAILURE);
    return new CliError(error.message, EXIT_FAILURE);
  }
  return new CliError(String(error), EXIT_FAILURE);
}
