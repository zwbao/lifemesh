/** Browser and DSH use the same File API. File identity is the resume key:
 * a different file with the same name, size and timestamp is a new import. */
import {InputError, api } from './api.js';
import { t } from './language.js';

const pending = new WeakMap();
const route = '/ui/ingest/transfer';

// Keep server-provided details such as available space in the original
// locale. Only translate known plugin errors, never a filename or job data.
const errors = {
  empty_file: 'This file is empty. Choose another file.',
  invalid_transfer: 'Check the filename and choose the file again.',
  transfer_too_large: 'Choose a file up to 256 GiB.',
  table_too_large: 'Choose a CSV or TSV file up to 4 MiB.',
  wearable_too_large: 'Split the wearable export into files up to 64 MiB each.',
  archive_too_large: 'The ZIP exceeds 64 MiB. Unzip it locally. For Apple Health, choose export.xml.',
  insufficient_space: 'Free up disk space and retry. Import needs about twice the file size plus 32 MiB.',
  transfer_storage: 'Check local disk space and temporary folder permissions.',
  transfer_damaged: 'The temporary copy was damaged. Choose the file again.',
  transfer_expired: 'The transfer expired. Choose the file again.',
  transfer_checksum: 'The file failed verification. Choose it again.',
  transfer_offset: 'The file position changed. Retry the transfer.',
  transfer_limit: 'Other files are still transferring. Try again shortly.',
  transfer_ingest: 'Check the file type and contents before retrying.',
  unsupported_executable: 'Scripts cannot be added as health records.',
  profile_changed: 'The profile changed. Choose the file again.',
  service_unavailable: 'The local import service is unavailable. Try again shortly.',
};

function encode(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  // Older browsers have btoa but cap the number of function arguments.
  let result = '';
  for (let i = 0; i < bytes.length; i += 24576) {
    result += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
  }
  return result;
}

async function readBlock(file, offset, length) {
  let bytes;
  try { bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()); }
  catch { throw new InputError(t('无法继续读取文件，请检查原文件后重新选择。', 'Unable to read the file. Check the original and choose it again.')); }
  if (bytes.length !== length) throw new InputError(t('文件长度已变化，请重新选择。', 'The file size changed. Choose it again.'));
  try {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const sha256 = Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
    return { offset, sha256, content_base64: encode(bytes) };
  } finally { bytes.fill(0); }
}

function interrupted(error) {
  return error?.status === 0 || error?.code === 'transfer_busy' ||
    error?.name === 'TypeError' || error?.name === 'TimeoutError';
}

/** Retry with the same File after a temporary failure. Cancel is available
 * until the final handoff. After that, an interrupted acknowledgement can
 * be replayed without creating another ingestion job. */
export async function transferFile(file, { profileId, hint = 'auto', signal, onProgress, isCurrent = () => true }) {
  if (!profileId) throw new InputError(t('请先选择档案。', 'Choose a profile first.'));
  const prev = pending.get(file);
  if (prev?.running) throw new InputError(t('这份文件正在导入。', 'This file is already being imported.'));
  if (prev && (prev.profileId !== profileId || prev.hint !== hint)) {
    throw new InputError(t('档案或导入类型已切换，请重新选择文件。', 'The profile or import type changed. Choose the file again.'));
  }
  const state = prev ?? { id: crypto.randomUUID(), profileId, hint, offset: 0 };
  state.running = true;
  pending.set(file, state);
  const progress = phase => onProgress?.({ loaded: state.offset, total: file.size, phase });
  const check = () => {
    if (!isCurrent()) throw new InputError(t('档案已切换，已停止后续导入。', 'The profile changed. Further imports stopped.'));
    if (!state.finishing && signal?.aborted) throw new DOMException(t('已取消传输。', 'Transfer cancelled.'), 'AbortError');
  };
  const base = { id: state.id, profile_id: profileId };
  async function send(action, data) {
    for (let attempt = 0; ; attempt++) {
      check();
      try {
        const deadline = AbortSignal.timeout(state.finishing ? 15 * 60_000 : 30_000);
        const requestSignal = signal && !state.finishing ? AbortSignal.any([signal, deadline]) : deadline;
        const response = await api.post(route, { ...base, action, ...data }, requestSignal);
        if (!response) throw new TypeError(t('未收到本机确认。', 'No response from the local host.'));
        return response;
      } catch (error) {
        check();
        if (!interrupted(error) || attempt >= 2) throw error;
        progress(state.finishing ? 'importing' : 'retrying');
        await new Promise(resolve => setTimeout(resolve, attempt ? 650 : 150));
      }
    }
  }

  try {
    check();
    progress(state.finishing ? 'importing' : 'uploading');
    if (!state.chunkBytes) {
      const start = await send('start', { filename: file.name, size: file.size, hint });
      if (!Number.isSafeInteger(start.chunkBytes) || start.chunkBytes <= 0 || start.chunkBytes > 4 * 1024 ** 2 || start.offset !== 0) {
        throw new InputError(t('文件未能打开，请重新选择。', 'Unable to verify the transfer size. Choose the file again.'));
      }
      state.chunkBytes = start.chunkBytes;
    }
    while (state.offset < file.size) {
      check();
      const size = Math.min(state.chunkBytes, file.size - state.offset);
      const chunk = await readBlock(file, state.offset, size);
      const ack = await send('chunk', chunk);
      check();
      if (ack.offset !== state.offset + size) throw new InputError(t('读取中断，请重新选择此文件。', 'File positions did not match. Choose the file again.'));
      state.offset = ack.offset;
      progress('uploading');
    }
    check();
    state.finishing = true;
    progress('importing');
    const result = await send('finish');
    check();
    if (!result.jobId || result.job?.jobId !== result.jobId || result.job.profileId !== profileId) {
      throw new InputError(t('请先在「资料」中查看是否已添加此文件。', 'Unable to confirm the result. Check the import history for this profile.'));
    }
    pending.delete(file);
    return result;
  } catch (error) {
    const cancelled = !state.finishing && signal?.aborted;
    if (!cancelled && interrupted(error) && isCurrent()) {
      throw new InputError(state.finishing
        ? t('本机导入确认中断，请重试查询结果。', 'Confirmation was interrupted. Retry to check the result.')
        : t('与本机的连接中断，请重试继续传输。', 'The local connection was interrupted. Retry to resume.'));
    }
    pending.delete(file);
    if (!state.finishing && (state.chunkBytes || cancelled) && error?.code !== 'transfer_expired') {
      await api.post(route, { ...base, action: 'cancel' }, AbortSignal.timeout(3000)).catch(() => {});
    }
    if (cancelled) throw new DOMException(t('已取消传输。', 'Transfer cancelled.'), 'AbortError');
    if (Object.hasOwn(errors, error?.code)) error.message = t(error.message, errors[error.code]);
    throw error;
  } finally { state.running = false; }
}
