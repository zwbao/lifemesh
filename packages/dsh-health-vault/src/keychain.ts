/**
 * OS keychain bridge for the Master Vault Key (docs/01 §2.2 step 1).
 *
 * macOS → `security` generic password (Keychain); Linux → Secret Service via
 * `secret-tool`; Windows → DPAPI (CurrentUser scope) through PowerShell. When a
 * platform tool is missing the store reports `available() === false` and the
 * vault keeps requiring the passphrase.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

export interface SecretStore {
  readonly platform: 'keychain' | 'secret-service' | 'dpapi' | 'unsupported';
  available(): Promise<boolean>;
  get(): Promise<string | undefined>;
  set(value: string): Promise<void>;
  delete(): Promise<void>;
}

export class KeychainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeychainError';
  }
}

function run(command: string, args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

const MAC_SECURITY = '/usr/bin/security';

const macKeychain = (service: string, account: string): SecretStore => ({
  platform: 'keychain',
  async available() {
    return process.platform === 'darwin' && existsSync(MAC_SECURITY);
  },
  async get() {
    const found = await run(MAC_SECURITY, ['find-generic-password', '-s', service, '-a', account, '-w']);
    if (found.code !== 0) return undefined;
    return found.stdout.replace(/\n+$/, '');
  },
  async set(value) {
    await this.delete().catch(() => undefined);
    const added = await run(MAC_SECURITY, ['add-generic-password', '-s', service, '-a', account, '-w', value]);
    if (added.code !== 0) throw new KeychainError(`could not store the vault key in the Keychain: ${added.stderr.trim()}`);
  },
  async delete() {
    await run(MAC_SECURITY, ['delete-generic-password', '-s', service, '-a', account]);
  },
});

const linuxSecretService = (service: string, account: string): SecretStore => ({
  platform: 'secret-service',
  async available() {
    if (process.platform !== 'linux') return false;
    const probe = await run('secret-tool', ['--version']);
    return probe.code === 0;
  },
  async get() {
    const found = await run('secret-tool', ['lookup', 'service', service, 'username', account]);
    return found.code === 0 && found.stdout ? found.stdout.replace(/\n+$/, '') : undefined;
  },
  async set(value) {
    // The secret travels over stdin, never argv.
    const stored = await run('secret-tool', ['store', '--label=LifeMesh Vault', 'service', service, 'username', account], `${value}\n`);
    if (stored.code !== 0) throw new KeychainError(`could not store the vault key in Secret Service: ${stored.stderr.trim()}`);
  },
  async delete() {
    await run('secret-tool', ['clear', 'service', service, 'username', account]);
  },
});

const PS_DPAPI_PROTECT = `
param([string]$Path, [string]$Secret)
Add-Type -AssemblyName System.Security
$bytes = [Text.Encoding]::UTF8.GetBytes($Secret)
$protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[IO.File]::WriteAllBytes($Path, $protected)
`;
const PS_DPAPI_UNPROTECT = `
param([string]$Path)
Add-Type -AssemblyName System.Security
$protected = [IO.File]::ReadAllBytes($Path)
$bytes = [Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))
`;

/** Windows: DPAPI blob at `%APPDATA%\\LifeMesh\\<service>.<account>.bin`; only the same Windows user can decrypt it. */
const windowsDpapi = (service: string, account: string): SecretStore => {
  const file = path.join(process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? '', 'AppData', 'Roaming'), 'LifeMesh', `${service}.${account}.bin`);
  const ps = async (script: string, params: string[]): Promise<{ code: number; stdout: string; stderr: string }> => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script, ...params]);
  return {
    platform: 'dpapi',
    async available() {
      return process.platform === 'win32';
    },
    async get() {
      if (!existsSync(file)) return undefined;
      const result = await ps(PS_DPAPI_UNPROTECT, ['-Path', file]);
      if (result.code !== 0) throw new KeychainError(`DPAPI could not read the vault key: ${result.stderr.trim()}`);
      return result.stdout;
    },
    async set(value) {
      await mkdir(path.dirname(file), { recursive: true });
      const result = await ps(PS_DPAPI_PROTECT, ['-Path', file, '-Secret', value]);
      if (result.code !== 0) throw new KeychainError(`DPAPI could not store the vault key: ${result.stderr.trim()}`);
    },
    async delete() {
      await rm(file, { force: true });
    },
  };
};

/** An in-memory store for tests and for hosts without an OS keychain. */
export function memorySecretStore(): SecretStore & { value?: string } {
  const store: SecretStore & { value?: string } = {
    platform: 'keychain',
    value: undefined,
    async available() {
      return true;
    },
    async get() {
      return store.value;
    },
    async set(value) {
      store.value = value;
    },
    async delete() {
      store.value = undefined;
    },
  };
  return store;
}

export const KEYCHAIN_SERVICE = 'io.lifemesh.vault';
export const KEYCHAIN_ACCOUNT = 'master-vault-key';

export function osSecretStore(service = KEYCHAIN_SERVICE, account = KEYCHAIN_ACCOUNT): SecretStore {
  if (process.platform === 'darwin') return macKeychain(service, account);
  if (process.platform === 'linux') return linuxSecretService(service, account);
  if (process.platform === 'win32') return windowsDpapi(service, account);
  return {
    platform: 'unsupported',
    available: async () => false,
    get: async () => undefined,
    set: async () => {
      throw new KeychainError(`no OS keychain on ${process.platform}`);
    },
    delete: async () => undefined,
  };
}
