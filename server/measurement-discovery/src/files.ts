import { createPrivateKey, createPublicKey, randomUUID, type KeyObject } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fingerprint } from '@lifemesh/dsh-health-core/catalog/discovery';
import { Hold } from '@lifemesh/dsh-health-core/catalog/compile';
export function keyId(key: KeyObject) {
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('Expected Ed25519 private key');
  return createPublicKey(key).export({ format: 'jwk' }).x!;
}

export function read(path: string, secret = false): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > (secret ? 16384 : 2_097_152)) throw new Error('Expected a bounded regular file');
    if (secret && process.platform !== 'win32' && (stat.mode & 0o077)) throw new Error('Private keys require mode 0600');
    return readFileSync(fd, 'utf8').trim();
  } finally { closeSync(fd); }
}
export function signingKey(path: string) {
  const key = createPrivateKey(read(path, true));
  keyId(key);
  return key;
}
export function write(path: string, data: string, mode = 0o600) {
  writeFileSync(path, data, { flag: 'wx', mode, flush: true });
}

/** Cooperating offline publishers serialize on the feed. Preserve the previously checked bytes as an archive. */
export function replaceFeed(path: string, expected: string, signed: string) {
  const lock = path + '.publish.lock';
  const tmp = path + '.next-' + randomUUID();
  write(lock, String(process.pid));
  try {
    const prior = read(path);
    if (fingerprint(prior) !== expected) throw new Hold('stale_inputs');
    const archive = path + '.' + expected + '.bak';
    if (lstatSync(archive, { throwIfNoEntry: false })) {
      if (read(archive) !== prior) throw new Hold('archive_mismatch');
    } else write(archive, prior);
    write(tmp, signed, 0o644);
    if (fingerprint(read(path)) !== expected) throw new Hold('stale_inputs');
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
    rmSync(lock, { force: true });
  }
}
