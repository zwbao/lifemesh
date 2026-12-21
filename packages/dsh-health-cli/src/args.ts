/**
 * A deliberately small argument parser: `--flag`, `--key value`, `--key=value`, `--` and positionals.
 * Every command declares the flags it accepts, so a mistyped one is a usage error instead of silence.
 */
import { UsageError } from './io.ts';

export type FlagType = 'boolean' | 'string' | 'number' | 'repeat';

export interface FlagSpec {
  type: FlagType;
  description: string;
  /** Shown after the flag in help, e.g. `<path>`. */
  value?: string;
  default?: string | boolean | number;
}

export interface Parsed {
  positionals: string[];
  flags: Record<string, string | number | boolean | string[] | undefined>;
}

const camel = (kebab: string): string => kebab.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

export function parseArgs(argv: readonly string[], specs: Record<string, FlagSpec>): Parsed {
  const flags: Parsed['flags'] = {};
  for (const [name, spec] of Object.entries(specs)) {
    if (spec.default !== undefined) flags[camel(name)] = spec.type === 'repeat' ? [String(spec.default)] : spec.default;
    else if (spec.type === 'repeat') flags[camel(name)] = [];
  }
  const positionals: string[] = [];
  let literal = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (literal || !token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      literal = true;
      continue;
    }
    const eq = token.indexOf('=');
    const name = camel(eq === -1 ? token.slice(2) : token.slice(2, eq));
    const spec = Object.entries(specs).find(([key]) => camel(key) === name)?.[1];
    if (!spec) throw new UsageError(`unknown option --${token.slice(2).split('=')[0]}`);
    const key = camel(name);
    if (spec.type === 'boolean') {
      if (eq !== -1) throw new UsageError(`--${name} takes no value`);
      flags[key] = true;
      continue;
    }
    const raw = eq === -1 ? argv[i + 1] : token.slice(eq + 1);
    if (raw === undefined || (eq === -1 && raw.startsWith('--'))) throw new UsageError(`--${name} needs ${spec.value ?? 'a value'}`);
    if (eq === -1) i += 1;
    if (spec.type === 'number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new UsageError(`--${name} needs a number, got "${raw}"`);
      flags[key] = n;
    } else if (spec.type === 'repeat') (flags[key] as string[]).push(raw);
    else flags[key] = raw;
  }
  return { positionals, flags };
}

export const flag = (type: FlagType, description: string, extra: { value?: string; default?: string | number | boolean } = {}): FlagSpec => ({ type, description, ...extra });

/** Renders `--flag <value>  description` lines for help. */
export function flagHelp(specs: Record<string, FlagSpec>): string[] {
  return Object.entries(specs).map(([name, spec]) => {
    const left = `  --${name}${spec.type === 'boolean' ? '' : ` ${spec.value ?? '<value>'}`}`;
    const suffix = spec.default !== undefined && spec.type !== 'repeat' ? ` (default ${String(spec.default)})` : '';
    return `${left.padEnd(28)}${spec.description}${suffix}`;
  });
}
