/** Private, short-lived input for the existing path-based ingest service.
 * Only sealed blocks are resumable. Neither the key nor a filename is written
 * alongside them. The final vault copy still uses the normal .lmenc writer. */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rm, statfs, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '@lifemesh/dsh-health-core/host';

const MiB = 1024 ** 2;
export const BLOCK = 3 * MiB; // exactly 4 MiB of base64 per full request
const NONCE = 12, TAG = 16;
const prefix = 'lm-transfer-';
const live = new Set<string>();

/** Never follow a link planted at the shared temporary directory. */
async function checkedTemp(dir: string) {
  const info = await lstat(dir);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) {
    throw new HttpError(503, '请检查本机临时目录的权限。', 'transfer_storage');
  }
}

async function remove(dir: string) {
  try {
    await checkedTemp(path.dirname(dir));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  } finally { live.delete(dir); }
}

/** Only reap our own abandoned, randomly named directories. A second host
 * can share the data root, so never disturb a running process's transfers. */
export async function sweepTransfers(tmp: string) {
  await checkedTemp(tmp);
  for (const entry of await readdir(tmp, { withFileTypes: true })) {
    const match = /^lm-transfer-([1-9]\d{0,9})-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const dir = path.join(tmp, entry.name);
    if (live.has(dir)) continue;
    const pid = Number(match[1]);
    if (pid !== process.pid) {
      try { process.kill(pid, 0); continue; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
    }
    await remove(dir);
  }
}

export function storageError(error: unknown) {
  if (error instanceof HttpError) return error;
  if (['ENOSPC', 'EDQUOT', 'insufficient_space'].includes((error as NodeJS.ErrnoException)?.code ?? '')) {
    return new HttpError(507, '本机存储空间不足，请释放空间后重试。', 'insufficient_space');
  }
  return new HttpError(503, '无法完成本机文件读写，请检查可用空间和临时目录权限。', 'transfer_storage');
}

/** At most two copies coexist. Retire the sealed staging file before ingest
 * starts its own encrypted copy. Leave room for block tags and the database. */
export async function checkSpace(tmp: string, needed: number) {
  const { bsize, bavail } = await statfs(tmp);
  const available = bsize * bavail;
  const required = needed + Math.ceil(needed / BLOCK) * 64 + 32 * MiB;
  if (available < required) {
    const mib = (n: number) => Math.ceil(n / MiB).toLocaleString('zh-CN');
    throw new HttpError(507, `本机导入约需 ${mib(required)} MiB，可用 ${mib(available)} MiB。请释放空间后重试。`, 'insufficient_space');
  }
}

export async function openInput(tmp: string, reserve: number) {
  await mkdir(tmp, { mode: 0o700, recursive: true });
  await checkedTemp(tmp);
  await checkSpace(tmp, reserve);
  const dir = path.join(tmp, prefix + process.pid + '-' + randomUUID());
  await mkdir(dir, { mode: 0o700 });
  live.add(dir);
  const sealed = path.join(dir, 'sealed');
  let file: FileHandle;
  try { file = await open(sealed, 'wx+', 0o600); }
  catch (e) { await remove(dir); throw e; }
  const key = randomBytes(32);
  let closing: Promise<void> | undefined;
  return {
    async append(offset: number, bytes: Buffer) {
      const iv = randomBytes(NONCE);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(String(offset)));
      const ciphertext = cipher.update(bytes);
      cipher.final();
      await file.writeFile(Buffer.concat([iv, ciphertext, cipher.getAuthTag()]));
    },

    /** Caller supplies a generated basename containing only a safe suffix. */
    async materialize(basename: string, size: number, check: () => void) {
      if (!/^(?:input(?:\.[a-z0-9]{1,16}(?:\.gz)?)?|export\.zip)$/.test(basename)) {
        throw new HttpError(400, '文件类型无效。', 'invalid_transfer');
      }
      await checkedTemp(tmp);
      await checkedTemp(dir);
      if ((await file.stat()).size !== size + Math.ceil(size / BLOCK) * (NONCE + TAG)) {
        throw new HttpError(422, '暂存内容的长度不匹配，请重新导入。', 'transfer_damaged');
      }
      await checkSpace(dir, size);
      check();
      const target = path.join(dir, basename);
      const output = await open(target, 'wx', 0o600);
      try {
        for (let offset = 0, pos = 0; offset < size; offset += BLOCK) {
          check();
          const n = Math.min(BLOCK, size - offset);
          const block = Buffer.allocUnsafe(NONCE + n + TAG);
          for (let filled = 0; filled < block.length;) {
            const { bytesRead } = await file.read(block, filled, block.length - filled, pos);
            if (!bytesRead) throw new HttpError(422, '暂存内容不完整，请重新导入。', 'transfer_damaged');
            filled += bytesRead;
            pos += bytesRead;
          }
          check();
          const decipher = createDecipheriv('aes-256-gcm', key, block.subarray(0, NONCE));
          decipher.setAAD(Buffer.from(String(offset)));
          decipher.setAuthTag(block.subarray(-TAG));
          const bytes = decipher.update(block.subarray(NONCE, -TAG));
          try {
            try { decipher.final(); }
            catch { throw new HttpError(422, '暂存内容未通过校验，请重新导入。', 'transfer_damaged'); }
            await output.writeFile(bytes);
          } finally { bytes.fill(0); }
        }
      } finally { await output.close(); }
      key.fill(0);
      await file.close();
      await unlink(sealed);
      return target;
    },

    close() {
      key.fill(0);
      return closing ??= file.close().finally(() => remove(dir));
    },
  };
}
