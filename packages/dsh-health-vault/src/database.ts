/**
 * Opening the encrypted database.
 *
 * The PRD's pragmas are applied in order. `cipher = 'sqlcipher'` selects the
 * compatibility cipher (AES-256-CBC pages with an HMAC-SHA512 chain). Because
 * the key arrives as raw bytes (`x'…'`, derived by our own Argon2id + HKDF
 * chain instead of SQLCipher's PBKDF2), `kdf_iter` and `cipher_kdf_algorithm`
 * have nothing to act on; they are still issued for fidelity with the PRD.
 */
import Database from 'better-sqlite3-multiple-ciphers';
import * as sqliteVec from 'sqlite-vec';
import type { KeyRing } from '@lifemesh/dsh-health-core/crypto';
import { installMeasurementSchema } from './catalog/schema.ts';
import { VAULT_SCHEMA_VERSION } from './meta.ts';
import { VAULT_STATEMENTS } from './schema.ts';

/** `Statement.pragma()` takes the text after the `PRAGMA` keyword. */
/** Cipher settings shared by open and in-place encryption of a restored snapshot. */
export const VAULT_CIPHER_PRAGMAS: readonly string[] = VAULT_STATEMENTS.filter((s) => /^PRAGMA/i.test(s)).map((s) => s.replace(/^PRAGMA\s+/i, ''));
const DDL = VAULT_STATEMENTS.filter((s) => !/^PRAGMA/i.test(s));

export type VaultDatabase = Database.Database;

export class VaultKeyError extends Error {
  constructor() {
    super('the vault could not be opened with this key: the database file is not a valid SQLCipher database under the supplied key');
    this.name = 'VaultKeyError';
  }
}

/**
 * Open an existing database. Only a newly reserved file may receive the initial schema.
 * Throws `VaultKeyError` for a wrong key or a non-SQLCipher file.
 */
export function openVaultDatabase(dbPath: string, keys: KeyRing, options: { readonly?: boolean; initialize?: boolean; verifyExisting?: boolean } = {}): VaultDatabase {
  const db = new Database(dbPath, { readonly: options.readonly ?? false, fileMustExist: true, timeout: 15_000 });
  try {
    db.pragma("cipher = 'sqlcipher'");
    for (const pragma of VAULT_CIPHER_PRAGMAS.filter((p) => !/journal_mode/i.test(p))) db.pragma(pragma);
    db.pragma(`key = "${keys.sqlCipherKeyPragma()}"`);
    db.pragma('cipher_memory_security = ON');
    // A readonly WAL connection can leave its own -shm/-wal files behind.
    // A query-only probe can clean up on close, without migrations or database writes.
    if (options.verifyExisting) db.pragma('query_only = ON');
    // First read of the schema is what fails with SQLITE_NOTADB when the key is wrong.
    db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
    sqliteVec.load(db);
    const userVersion = db.pragma('user_version', { simple: true }) as number;
    if (userVersion === 0) {
      if (!options.initialize || options.readonly) throw new VaultKeyError();
      db.transaction(() => {
        for (const statement of DDL) db.exec(statement);
        db.pragma(`user_version = ${VAULT_SCHEMA_VERSION}`);
      })();
    } else if (userVersion > VAULT_SCHEMA_VERSION) {
      throw new Error(`vault.db was created by a newer LifeMesh version (schema ${userVersion}, this build understands ${VAULT_SCHEMA_VERSION})`);
    }
    // WAL keeps reads fast during long ingest transactions; pages are encrypted either way.
    // A read-only handle (snapshot verification, restore checks) cannot change the journal mode.
    if (!options.readonly && !options.verifyExisting) {
      installMeasurementSchema(db);
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
    }
    return db;
  } catch (error) {
    db.close();
    if (error instanceof VaultKeyError || /not a database|file is encrypted/i.test(String(error))) throw new VaultKeyError();
    throw error;
  }
}

/** Close and make sure no WAL file with plaintext free pages lingers when the vault locks. */
export function closeVaultDatabase(db: VaultDatabase): void {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // best effort
  }
  db.close();
}
