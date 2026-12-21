import { createHash } from 'node:crypto';
import path from 'node:path';
import type { HealthIngestService, IngestHintType, IngestResult } from '@lifemesh/dsh-health-core/contracts';
import { HttpError, type JsonRoute, type JsonRouteRequest } from '@lifemesh/dsh-health-core/host';
import type { UiDeps } from './facade.ts';
import { BLOCK, checkSpace, openInput, storageError, sweepTransfers } from './transfer-storage.ts';

const MiB = 1024 ** 2;
const MAX_FILE = 256 * 1024 ** 3;
const TTL = 15 * 60_000;
const OMICS = new Set(['vcf', 'cram', 'fastq', 'h5ad', 'mzml']);
type Body = Record<string, unknown>;
type Guard = (run: (req: JsonRouteRequest, id: string, check: () => void) => Promise<unknown>) => JsonRoute['handler'];
type Selection = { filename: string; hint: IngestHintType; size: number };
type Transfer = Selection & {
  id: string; session: object; profile: string; input: Awaited<ReturnType<typeof openInput>>;
  offset: number; last?: { offset: number; sha256: string }; writing?: boolean;
  hash: ReturnType<typeof createHash>; detected?: IngestHintType;
  expiry?: NodeJS.Timeout; stop?: () => void;
  finishing?: Promise<IngestResult>; done?: boolean;
};

function bad(): never {
  throw new HttpError(400, '文件传输参数不正确，请重新选择文件。', 'invalid_transfer');
}
function busy(): never {
  throw new HttpError(409, '上一片仍在写入，请稍后重试。', 'transfer_busy');
}
function selection(body: Body, hints: readonly IngestHintType[]): Selection {
  const { filename, size, hint } = body;
  if (typeof filename !== 'string' || !filename.trim() || filename.length > 255 ||
      /[\\/:\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(filename) || /^\.{1,2}$/.test(filename) ||
      typeof hint !== 'string' || !hints.includes(hint as IngestHintType) ||
      typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) bad();
  if (!size) throw new HttpError(400, '文件是空的，请重新选择。', 'empty_file');
  if (size > MAX_FILE) throw new HttpError(413, '单个文件不能超过 256 GiB。', 'transfer_too_large');
  if (hint === 'measurement_table' && (!/\.(csv|tsv)$/i.test(filename) || size > 4 * MiB)) {
    throw new HttpError(413, '检测目录支持单份不超过 4 MiB 的 CSV 或 TSV 表格。', 'table_too_large');
  }
  guardReader(hint, size, /\.zip$/i.test(filename), /\.xml$/i.test(filename));
  return { filename, hint: hint as IngestHintType, size };
}

// Raw Apple XML is streamed. The ZIP directory reader still needs the
// compressed archive, and the wearable CSV reader still needs the full CSV.
function guardReader(hint: string, size: number, archive: boolean, maybeXml = false) {
  if (size <= 64 * MiB) return;
  if (archive) throw new HttpError(413, '压缩包超过 64 MiB，请先解压。Apple 健康请选择 export.xml。', 'archive_too_large');
  if (hint === 'wearable' && !maybeXml) throw new HttpError(413, '穿戴表格请按时间分批导出，每份不超过 64 MiB。', 'wearable_too_large');
}

/** The original basename is display metadata only. Preserve the suffix that
 * the existing classifier and executable-file checks need. */
function inputName(t: Transfer) {
  const suffix = /\.[a-z0-9]{1,16}(?:\.gz)?$/i.exec(t.filename)?.[0].toLowerCase() ?? '';
  return (suffix === '.zip' && t.detected === 'apple_health' ? 'export' : 'input') + suffix;
}

function decode(body: Body, t: Transfer) {
  const { offset, content_base64: encoded, sha256 } = body;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof encoded !== 'string' || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) bad();
  if ((offset !== t.offset && offset !== t.last?.offset) || offset >= t.size) {
    throw new HttpError(409, '分片位置不匹配，请重试。', 'transfer_offset');
  }
  const length = Math.min(BLOCK, t.size - offset);
  if (encoded.length !== Math.ceil(length / 3) * 4) bad();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== length || bytes.toString('base64') !== encoded ||
      createHash('sha256').update(bytes).digest('hex') !== sha256 ||
      (offset === t.last?.offset && sha256 !== t.last.sha256)) {
    bytes.fill(0);
    throw new HttpError(422, '文件分片校验失败，请重新选择文件。', 'transfer_checksum');
  }
  return { bytes, offset, sha256 };
}

async function ingestInput(deps: UiDeps, ingest: HealthIngestService, t: Transfer, check: () => void): Promise<IngestResult> {
  check();
  const digest = t.hash.digest('hex');
  // The omics path creates a new dataset even when the blob already exists.
  // Reuse only the same profile's successfully ingested pipeline, using a
  // digest calculated here from the accepted bytes, never a supplied digest.
  if (t.detected && OMICS.has(t.detected) && (t.hint === 'auto' || t.hint === t.detected) && deps.vault.reuseIngestionJob) {
    const blob = await deps.vault.findBlobBySha256(t.profile, digest);
    check();
    if (blob?.profileId === t.profile && blob.category === 'omics_raw' && blob.plaintextSizeBytes === t.size &&
        blob.plaintextSha256 === digest && ingest.detectHintType(blob.originalFilename) === t.detected) {
      const pipeline = ['h5ad', 'mzml'].includes(t.detected) ? 'omics_bulk' : 'omics_variant';
      const prior = await deps.vault.reuseIngestionJob(t.profile, blob.blobId, pipeline);
      check();
      if (prior && prior.profileId === t.profile && prior.blobId === blob.blobId && prior.status === 'committed') {
        return { jobId: prior.jobId, status: 'committed', duplicate: true, duplicateOfBlobId: blob.blobId };
      }
    }
  }
  const file = await t.input.materialize(inputName(t), t.size, check);
  check();
  try { return await ingest.ingestLocalPath(t.profile, file, t.hint, { sourceFilename: t.filename }); }
  catch (error) {
    check();
    const code = (error as { code?: string })?.code;
    if (code === 'ENOSPC' || code === 'EDQUOT' || code === 'insufficient_space') throw storageError(error);
    if (code === 'unsupported_executable') throw new HttpError(422, '脚本不能作为健康记录导入。', code);
    if (code === 'table_too_large') throw new HttpError(413, '检测表格请分成每份不超过 4 MiB 的文件。', code);
    throw new HttpError(422, '未能导入这份文件，请核对文件类型和内容后重试。', 'transfer_ingest');
  }
}

/** Single exact route, registered through the existing authenticated DSH JSON
 * adapter. All actions, including receipt replay, use the import guard. */
export function transferRoute(deps: UiDeps, hints: readonly IngestHintType[], duringImport: Guard,
  importJob: (profile: string, jobId: string) => Promise<unknown>): JsonRoute {
  const tmp = path.join(deps.dataDir, 'tmp');
  const ready = sweepTransfers(tmp).catch(e => (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : storageError(e));
  const sessions = new Map<string, Transfer>();
  const starting = new Map<string, { session: object; profile: string; size: number; cancelled: boolean }>();
  let queue = Promise.resolve();

  async function drop(t: Transfer) {
    if (sessions.get(t.id) === t) sessions.delete(t.id);
    clearTimeout(t.expiry);
    t.stop?.();
    await t.input.close();
  }
  const expire = (t: Transfer) => { void drop(t).catch(() => {}); };
  function arm(t: Transfer) {
    t.expiry = setTimeout(() => expire(t), TTL).unref();
  }
  async function begin(id: string, profile: string, session: object, file: Selection, check: () => void) {
    const live = [...sessions.values()].filter(t => !t.done);
    if (live.length + starting.size >= 4) throw new HttpError(429, '有多份文件正在传输，请稍后重试。', 'transfer_limit');
    if (starting.has(id)) busy();
    const reservation = { session, profile, size: file.size, cancelled: false };
    starting.set(id, reservation);
    try {
      const reserve = live.reduce((sum, t) => sum + 2 * t.size - t.offset, 0)
        + [...starting.values()].reduce((sum, item) => sum + 2 * item.size, 0);
      const input = await openInput(tmp, reserve);
      try {
        check();
        if (reservation.cancelled) throw new HttpError(410, '传输已取消。', 'transfer_expired');
      } catch (error) { await input.close(); throw error; }
      const t: Transfer = { id, profile, session, ...file, input, offset: 0, hash: createHash('sha256') };
      sessions.set(id, t);
      arm(t);
      t.stop = deps.vault.on('lock', () => expire(t));
      return { chunkBytes: BLOCK, offset: 0 };
    } finally { starting.delete(id); }
  }

  return {
    path: '/api/lifemesh/ui/ingest/transfer', methods: ['POST'], maxBodyBytes: BLOCK * 4 / 3 + 4096,
    handler: duringImport(async (req, profile, check) => {
      const body = req.body as Body;
      const { id, action } = body ?? {};
      const session = deps.vault.localSession;
      if (!session || body?.profile_id !== profile || req.query.size ||
          typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) bad();
      const extra = action === 'start' ? ['filename', 'hint', 'size'] : action === 'chunk' ? ['offset', 'content_base64', 'sha256'] : [];
      if (Object.keys(body).some(k => !['id', 'action', 'profile_id', ...extra].includes(k))) bad();
      const startup = await ready;
      check();
      if (startup) throw startup;
      for (const t of sessions.values()) if (t.session !== session) expire(t);
      const t = sessions.get(id);
      const ingest = deps.ingest;
      if (!ingest && action !== 'cancel') throw new HttpError(503, '本机导入服务暂不可用。', 'service_unavailable');
      try {
        if (action === 'start') {
          const file = selection(body, hints);
          if (!t) return await begin(id, profile, session, file, check);
          if (t.offset === 0 && t.profile === profile && t.filename === file.filename && t.size === file.size && t.hint === file.hint) {
            return { chunkBytes: BLOCK, offset: 0 };
          }
          throw new HttpError(409, '这次传输已经开始。', 'transfer_conflict');
        }
        const reservation = starting.get(id);
        if (action === 'cancel' && reservation?.session === session && reservation.profile === profile) {
          reservation.cancelled = true;
          return { cancelled: true };
        }
        if (!t || t.profile !== profile || t.session !== session) {
          throw new HttpError(410, '传输已过期，请重新选择文件。', 'transfer_expired');
        }
        if (action === 'cancel') {
          if (t.finishing) throw new HttpError(409, '已开始导入，请查看导入记录。', 'transfer_committed');
          await drop(t);
          return { cancelled: true };
        }
        if (t.writing) busy();
        if (action === 'chunk') {
          if (t.finishing) throw new HttpError(409, '文件已交给导入服务。', 'transfer_committed');
          const { bytes, offset, sha256 } = decode(body, t);
          t.writing = true;
          try {
            // Only a byte-identical replay of the immediately preceding block
            // can repeat its acknowledgement after a dropped HTTP response.
            if (offset === t.last?.offset) return { offset: t.offset };
            if (offset === 0) {
              t.detected = ingest!.detectHintType(t.filename, bytes.subarray(0, 64 * 1024));
              const hint = t.hint === 'auto' || (t.hint === 'wearable' && t.detected === 'apple_health') ? t.detected : t.hint;
              guardReader(hint, t.size, bytes[0] === 0x50 && bytes[1] === 0x4b);
            }
            await checkSpace(tmp, 2 * t.size - offset);
            check();
            if (sessions.get(id) !== t) throw new HttpError(410, '传输已取消。', 'transfer_expired');
            await t.input.append(offset, bytes);
            check();
            if (sessions.get(id) !== t) throw new HttpError(410, '传输已取消。', 'transfer_expired');
            t.hash.update(bytes);
            t.offset += bytes.length;
            t.last = { offset, sha256 };
            t.expiry?.refresh();
            return { offset: t.offset };
          } catch (error) {
            await drop(t);
            throw error;
          } finally { t.writing = false; bytes.fill(0); }
        }
        if (action !== 'finish') bad();
        if (t.offset !== t.size) throw new HttpError(409, '文件尚未传完。', 'transfer_incomplete');
        if (!t.finishing) {
          clearTimeout(t.expiry);
          // Serialize publication to avoid duplicate datasets when two tabs
          // finish the same file simultaneously. No plaintext while queued.
          t.finishing = queue.then(() => ingestInput(deps, ingest!, t, check))
            .finally(() => t.input.close())
            .then(result => {
              if (sessions.get(id) === t) {
                t.done = true;
                arm(t);
                const completed = [...sessions.values()].filter(item => item.done);
                if (completed.length > 64) expire(completed[0]!);
              }
              return result;
            }, e => { expire(t); throw e; });
          queue = t.finishing.then(() => {}, () => {});
        }
        const result = await t.finishing;
        check();
        return { ...result, job: await importJob(profile, result.jobId), filename: t.filename };
      } catch (error) {
        check();
        throw storageError(error);
      }
    }),
  };
}
