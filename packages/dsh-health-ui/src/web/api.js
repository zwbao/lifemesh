/**
 * Thin client for the LifeMesh host routes. Same origin only: every request goes to the dsh web
 * server that serves this app, which authenticates it and enforces the connection fence.
 */
import {t,english} from './language.js';
const BASE = '/api/lifemesh';

// Only local, authored validation hints bypass the transport error map.
export class InputError extends Error {}

export class ApiError extends Error {
  constructor(status, code, message) {
    super(messageFor(status,code,message));
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const lockListeners = new Set();

/** Register a handler run whenever a request comes back `423 vault_locked` (the UI re-gates itself). */
export function onVaultLock(listener) {
  lockListeners.add(listener);
  return () => lockListeners.delete(listener);
}

async function request(method, path, body, signal) {
  let response;
  try {
    response = await fetch(BASE + path, {
      method, signal, mode: 'same-origin', redirect: 'error',
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ApiError(0, 'network_error', error?.message ?? 'network error');
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const error = new ApiError(response.status, data?.error?.code ?? `http_${response.status}`, data?.error?.message ?? response.statusText);
    if (error.status === 423 || error.code === 'vault_locked') for (const listener of lockListeners) listener(error);
    throw error;
  }
  return data;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body = {}, signal) => request('POST', path, body, signal),
  put: (path, body = {}) => request('PUT', path, body),
  del: (path, body = {}) => request('DELETE', path, body),
};

/**
 * `query('/ui/overview', { profile_id })` → `/ui/overview?profile_id=…`; empty and missing values are dropped.
 * The query helper takes the path as its first argument so a path can never be mistaken for the parameters.
 */
export function query(path, params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params && typeof params === 'object' ? params : {})) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `${path}?${text}` : path;
}

/**
 * Subscribe to a server-sent stream. `events` maps event names to handlers (`onerror` is called
 * when the stream fails). Returns a function that closes the stream.
 */
export function sse(path, events = {}) {
  const source = new EventSource(BASE + path);
  for (const [name, handler] of Object.entries(events)) {
    if (name === 'onerror') continue;
    source.addEventListener(name, (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        data = event.data;
      }
      try {
        handler(data);
      } catch (error) {
        console.error('[lifemesh] sse handler failed', error);
      }
    });
  }
  source.onerror = () => events.onerror?.();
  return () => source.close();
}

function messageFor(status,code,message) {
  const known={
    study_permission:t('请核对当前档案和本机密码后重试。','Check the current profile and local password.'),
    study_ambiguous:t('有多个来源或测量方法，请分开核对。','Different sources or methods need separate checks.'),
    study_unavailable:t('暂时找不到可用记录，请查看资料及处理进度。','Check the available records and processing status.'),
    study_incompatible:t('单位、时间或检测方法不同，无法直接合并。','These units, times or methods cannot be combined.'),
    study_insufficient:t('可用记录、配对或变化不足，无法按计划计算。','Too few eligible readings, matches or changes for this plan.'),
    study_conflict:t('记录存在冲突，请核对原件。','Check the original for conflicting readings.'),
    study_expired:t('计划已失效或档案已更改，请重新打开。','This plan has expired or your profile has changed. Reopen the plan.'),
    study_table_shape:t('未找到可配对的日期和数值列，请核对原表。','Check the original table for compatible date and value columns.'),
    backup_folder:t('请填写运行 DSH 的电脑上的完整备份目录。','Enter the full backup folder on the computer running DSH.'),
    backup_not_found:t('未找到配套备份，请检查目录和恢复词。','No matching backup. Check the folder and your recovery words.'),
    backup_unreadable:t('无法读取备份，请检查备份是否完整和恢复词是否匹配。','Check that the backup is complete and the recovery words match.'),
    vault_initialized:t('本机已有资料。请重新打开 LifeMesh。','Records already exist here. Reopen LifeMesh.'),
    wrong_passphrase:t('密码不正确，请重新输入。','Incorrect password. Try again.'),
    weak_passphrase:t('请设置至少 8 位的密码。','Choose at least 8 characters.'),
    invalid_mnemonic:t('请核对 24 个恢复词及顺序。','Check your 24 recovery words and their order.'),
    mnemonic_mismatch:t('恢复词与本机资料不匹配。','These recovery words do not match these records.'),
    keychain_unavailable:t('系统解锁不可用，请输入本机密码。','System unlock unavailable. Use your local password.'),
    vault_incomplete:t('本机资料不完整，请保留文件并查看恢复选项。','Some files are missing. Keep existing files and check recovery options.'),
    profile_changed:t('档案已切换，请在当前档案重试。','Profile changed. Try again from this profile.'),
    sensitive_reauth_required:t('请输入本机密码后继续。','Enter your local password to continue.'),
    local_request_required:t('请在这台设备的 DSH 中重新打开 LifeMesh。','Reopen LifeMesh in DSH on this device.'),
    empty_file:t('文件为空，请重新选择。','This file is empty. Choose another file.'),
    transfer_expired:t('请重新选择这份文件，已完成的资料不受影响。','Choose this file again. Completed files are unaffected.'),
    transfer_storage:t('无法保存文件，请检查本机空间和文件权限。','Check disk space and file permissions.'),
    insufficient_space: t(message || '本机空间不足，请释放空间后重试。','Free up disk space and retry this file.'),
  };
  if(known[code])return known[code];
  if(status===423 || code==='vault_locked')return t('请先解锁本机资料。','Unlock your records first.');
  if(status===401)return t('请重新登录 DSH。','Sign in to DSH again.');
  if(status===0)return t('与 DSH 的连接已中断，请检查应用后重试。','Connection to DSH lost. Check the app and retry.');
  if(status===413)return t(message && /[一-龥]/.test(message)?message:'这份资料过大，请拆分后重试。','This file is too large. Split it into smaller files and retry.');
  if(status===403)return t('当前操作未获授权，请检查档案和权限。','Check your profile and permissions before trying again.');
  if(!english && message && /[一-龥]/.test(message) && !/(?:stack|Error:|\/Users\/|\/private\/|file:\/)/.test(message))return message;
  if(status===404)return t('未找到这份资料，请重新打开资料列表。','Record not found. Reopen the list.');
  if(status===409)return t('资料状态已改变，请重新打开后再试。','Records changed. Reopen them and try again.');
  return t('未能完成操作，请检查输入后重试。','Could not finish. Check the details and retry.');
}

export function describeError(error) {
  if(error instanceof ApiError || error instanceof InputError)return error.message;
  return messageFor(error?.status,error?.code,error?.message);
}
