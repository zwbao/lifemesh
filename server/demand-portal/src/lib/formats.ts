/** Display helpers shared by the pages. */

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatDateTime(iso: string | undefined | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('zh-CN', { hour12: false });
}

export function formatUsd(cents: number | undefined): string {
  return cents === undefined ? '—' : `$${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

export const SUBMISSION_STATUS: Record<string, { label: string; tone: 'neutral' | 'ok' | 'warn' | 'bad' | 'info' }> = {
  pending_review: { label: '待人工复核', tone: 'warn' },
  published: { label: '已发布', tone: 'ok' },
  rejected: { label: '已拒绝', tone: 'bad' },
  frozen: { label: '机构冻结中', tone: 'bad' },
  suspended: { label: '挂起（托管不足）', tone: 'warn' },
  returned: { label: '退回修改', tone: 'warn' },
  revoked: { label: '已撤销', tone: 'neutral' },
  expired: { label: '已过期', tone: 'neutral' },
};

export const OUTCOME_LABEL: Record<string, string> = {
  pass: '通过',
  not_applicable: '不适用',
  manual: '需人工确认',
  return_for_edit: '退回修改',
  suspend: '挂起',
  freeze: '冻结',
  reject: '拒绝',
};

export const RULE_LABEL: Record<string, string> = {
  SCHEMA: 'Schema 校验',
  R1: 'R1 · 机构与伦理真实性',
  R2: 'R2 · 数据最小化',
  R3: 'R3 · 反猎捕',
  R4: 'R4 · 托管覆盖',
  R5: 'R5 · 差分探测预算',
  R6: 'R6 · Compute-to-Data 审计',
};

export const FINAL_LABEL: Record<string, string> = {
  publish: '通过全部自动审查，进入签名与透明日志',
  pending_review: '等待人工复核',
  returned: '退回修改',
  suspended: '挂起，禁止广播',
  frozen: '机构冻结',
  rejected: '拒绝',
};

export const DROP_STATUS: Record<string, string> = {
  initialized: '已初始化（密文未上传完）',
  committed: '已投递，待取走',
  accepted_burned: '已验收，密文已销毁',
  rejected_burned: '已拒收，密文已销毁',
  expired_burned: '过期未取，密文已销毁',
};

export function shortDid(did: string): string {
  return did.length > 24 ? `${did.slice(0, 15)}…${did.slice(-6)}` : did;
}
