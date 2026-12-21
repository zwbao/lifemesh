import { LIFEMESH_RELEASE } from '@lifemesh/dsh-health-core/host';

// This feed contains previews. The order returned by GitHub is not a version order.
// A tag without an uploaded package for this host is not an available update.
export function newestBuild(feed: unknown, target: string): number | undefined {
  if (!Array.isArray(feed)) return;
  let latest = 0;
  for (const entry of feed) {
    if (entry?.draft !== false || typeof entry.tag_name !== 'string' || !Array.isArray(entry.assets)) continue;
    const match = /^v1\.0\.0-ux([1-9]\d{0,8})$/.exec(entry.tag_name);
    if (!match) continue;
    const prefix = 'lifemesh-dsh-health-suite-1.0.0-' + target + '-';
    if (entry.assets.some((a: {name?:string;state?:string;size?:number}) =>
      a?.state === 'uploaded' && typeof a.size === 'number' && a.size > 0 &&
      typeof a.name === 'string' && a.name.startsWith(prefix) && /^[a-f0-9]{12}\.tgz$/.test(a.name.slice(prefix.length))))
      latest = Math.max(latest, Number(match[1]));
  }
  return latest || undefined;
}

// Only on an explicit update request. The URL never includes text, installed version,
// platform, user identity or health information. No auth, redirects or remote actions.
export async function checkUpdates(): Promise<number | undefined> {
  if (process.env.LIFEMESH_CHAT_DISABLED === '1' || process.env.LIFEMESH_OFFLINE === '1') return;
  try {
    const res = await fetch('https://api.github.com/repos/zwbao/lifemesh/releases?per_page=100', {
      headers: { accept:'application/vnd.github+json' }, credentials:'omit', redirect:'error',
      signal:AbortSignal.timeout(4500),
    });
    if (!res.ok) return;
    return newestBuild(await res.json(), process.platform + '-' + process.arch);
  } catch { return; }
}

export function updateMessage(locale:'zh'|'en', latest?:number) {
  const zh = locale === 'zh';
  if (!latest) return zh
    ? '暂时无法确认是否有适用的更新。你仍可使用当前版本。'
    : 'Could not verify updates for this device. You can keep using this version.';
  if (latest > Number(LIFEMESH_RELEASE.slice(2))) {
    const guide='https://github.com/zwbao/lifemesh/blob/main/INSTALL.md';
    return zh ? '有可用更新 **UX' + latest + '**。[查看更新步骤](' + guide + ')'
      : '**UX' + latest + '** is available. [How to update](' + guide + ')';
  }
  return zh ? '未发现适用于本机的更新。' : 'No newer build found for this device.';
}
