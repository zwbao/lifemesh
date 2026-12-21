/** File-system helpers: private-by-default directories and atomic replace-on-write. */
import { chmod, copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

/** Create `dir` (and parents) owned by the user only (0700). */
export async function mkdirp(dir: string, mode = 0o700): Promise<void> {
  await mkdir(dir, { recursive: true, mode });
  try {
    await chmod(dir, mode);
  } catch {
    // Some filesystems (e.g. certain network mounts) refuse chmod; the recursive mkdir above still applied the mode.
  }
}

/** Write a file atomically: content to a private temp sibling, then rename over the target. */
export async function writeFileAtomic(path: string, data: Uint8Array | string, mode = 0o600): Promise<void> {
  await mkdirp(dirname(path));
  const tmp = join(dirname(path), `.${basenameSafe(path)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  await writeFile(tmp, data, { mode });
  await chmod(tmp, mode).catch(() => {});
  await rename(tmp, path);
}

function basenameSafe(path: string): string {
  const base = path.split('/').pop() ?? 'file';
  return base || 'file';
}

/** Copy a file, giving the copy owner-only permissions. */
export async function copyFilePrivate(src: string, dest: string): Promise<void> {
  await mkdirp(dirname(dest));
  await copyFile(src, dest);
  await chmod(dest, 0o600).catch(() => {});
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export async function rmrf(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}
