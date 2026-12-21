/**
 * `vault.meta.json` — the non-secret half of the vault (docs/01 §1, §2.2):
 * KDF parameters and salt, the passphrase-wrapped Master Vault Key, the
 * MVK-wrapped BIP39 entropy (so the 24 words can be shown again after
 * re-authentication) and a public check value for mnemonic-only recovery.
 */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { VaultStatusDetail } from '@lifemesh/dsh-health-core/contracts';
import type { DataPaths } from '@lifemesh/dsh-health-core/host';

export const VAULT_META_VERSION = 1 as const;
export const VAULT_META_FILE = 'vault.meta.json';
/** Bumped whenever `schema.prd.sql` gains a migration. 1 = the PRD's DDL as shipped. */
export const VAULT_SCHEMA_VERSION = 1 as const;

const b64 = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/);
/** AES-256-GCM wrap as produced by `wrapKey`: hex nonce (12 bytes) and hex ciphertext ‖ tag. */
const wrapped = z.object({ nonce: z.string().regex(/^[0-9a-f]{24}$/), ciphertext: z.string().regex(/^[0-9a-f]{32,}$/) });

export const VaultMetaSchema = z.object({
  version: z.literal(VAULT_META_VERSION),
  created_at: z.string(),
  schema_version: z.number().int().positive(),
  kdf: z.object({
    algorithm: z.literal('argon2id'),
    memory_kib: z.number().int().positive(),
    iterations: z.number().int().positive(),
    parallelism: z.number().int().positive(),
    salt_b64: b64,
  }),
  /** AES-256-GCM(KEK, MVK): the only at-rest copy of the MVK besides the OS keychain. */
  wrapped_mvk: wrapped,
  /** AES-256-GCM(MVK, BIP39 entropy) for mnemonic display after re-authentication. */
  wrapped_entropy: wrapped,
  /** SHA-256("lifemesh:mvk:check" ‖ MVK): verifies a recovery mnemonic without a passphrase. */
  mvk_check_b64: b64,
  mnemonic_wordlist: z.enum(['english', 'chinese_simplified']),
  /** The init-time 3-word challenge was answered correctly. */
  mnemonic_challenge_confirmed: z.boolean().default(false),
  /** Absent on legacy vaults. Deferring the check makes no claim about an external backup. */
  mnemonic_challenge_deferred: z.literal(true).optional(),
  active_profile_id: z.string().optional(),
  keychain: z.object({ enabled: z.boolean(), service: z.string(), account: z.string() }).optional(),
  last_sync_at: z.string().optional(),
});

export type VaultMeta = z.infer<typeof VaultMetaSchema>;

function parseMeta(text: string): VaultMeta {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${VAULT_META_FILE} is not valid JSON`);
  }
  const parsed = VaultMetaSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${VAULT_META_FILE} is not a valid LifeMesh vault descriptor: ${parsed.error.message}`);
  return parsed.data;
}

/** Synchronous form: the vault's `status` is read on every UI poll. */
export function readVaultMetaSync(file: string): VaultMeta | undefined {
  try {
    return parseMeta(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** A missing half of a vault is never a new installation. Do not open SQLite to probe it. */
export function inspectVault(paths: DataPaths): { meta?: VaultMeta; issue?: VaultStatusDetail['recoveryIssue'] } {
  const exists = (file: string) => !!lstatSync(file, { throwIfNoEntry: false });
  let meta: VaultMeta | undefined;
  try {
    if (exists(paths.vaultMeta)) {
      if (!statSync(paths.vaultMeta).isFile()) return { issue: 'invalid_metadata' };
      meta = readVaultMetaSync(paths.vaultMeta);
      if (!meta) return { issue: 'invalid_metadata' };
    }
  } catch {
    return { issue: 'invalid_metadata' };
  }
  if (!meta) {
    const remnants = ['', '-wal', '-shm', '-journal'].some(suffix => exists(paths.vaultDb + suffix));
    return remnants ? { issue: 'missing_metadata' } : {};
  }
  const db = statSync(paths.vaultDb, { throwIfNoEntry: false });
  return db?.isFile() && db.size > 0 ? { meta } : { issue: 'missing_database' };
}

/** Exclusive creation also protects against another process finishing setup during the KDF. */
export function createVaultFiles(paths: DataPaths, meta: VaultMeta): void {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  writeVaultMeta(paths.vaultMeta, meta, true);
  writeFileSync(paths.vaultDb, '', { flag: 'wx', mode: 0o600 });
}

export async function readVaultMeta(file: string): Promise<VaultMeta | undefined> {
  try {
    return parseMeta(await readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** This tiny descriptor is also updated by synchronous profile switching. Finish the
 * atomic replace before returning so an older write can never undo a password reset. */
export function writeVaultMeta(file: string, meta: VaultMeta, createOnly = false): void {
  const options = { flag: 'wx', mode: 0o600 };
  const data = `${JSON.stringify(meta, null, 2)}\n`;
  if (createOnly) return writeFileSync(file, data, options);
  const temp = `${file}.tmp-${randomUUID()}`;
  writeFileSync(temp, data, options);
  try {
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
