import { LIFEMESH_RELEASE } from '@lifemesh/dsh-health-core/host';

export const running = Number(LIFEMESH_RELEASE.slice(2));
export const target = process.platform + '-' + process.arch;
export const guide = 'https://github.com/zwbao/lifemesh/blob/main/INSTALL.md';
export type Build = { build:number; name:string; size:number; sha256?:string };
export const offline = () => process.env.LIFEMESH_CHAT_DISABLED === '1' || process.env.LIFEMESH_OFFLINE === '1';

// Published previews are not sorted by build number. Select the newest package
// for this host, even if it cannot be verified (don't fall back to an older one).
export function newestBuild(feed: unknown, platform: string): Build | undefined {
  if (!Array.isArray(feed)) return;
  let latest: Build | undefined;
  const prefix = 'lifemesh-dsh-health-suite-1.0.0-' + platform + '-';
  for (const entry of feed) {
    if (entry?.draft !== false || typeof entry.tag_name !== 'string' || !Array.isArray(entry.assets)) continue;
    const match = /^v1\.0\.0-ux([1-9]\d{0,8})$/.exec(entry.tag_name);
    if (!match) continue;
    const build = Number(match[1]);
    if (latest && latest.build > build) continue;
    for (const a of entry.assets) {
      if (a?.state !== 'uploaded' || !Number.isSafeInteger(a.size) || a.size <= 0 ||
          typeof a.name !== 'string' || !a.name.startsWith(prefix) ||
          !/^[a-f0-9]{12}\.tgz$/.test(a.name.slice(prefix.length))) continue;
      const digest = typeof a.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(a.digest)
        ? a.digest.slice(7) : undefined;
      const unique = latest?.build !== build;
      const verified = unique && digest && a.size <= 40_000_000 && a.name === prefix + digest.slice(0,12) + '.tgz';
      latest = {build, name:a.name, size:a.size, sha256:verified ? digest : undefined};
    }
  }
  return latest;
}

// No prompt, installed version, local paths, credentials or health data in the request.
export async function checkUpdates(signal?: AbortSignal): Promise<Build | undefined> {
  if (offline() || signal?.aborted) return;
  try {
    const timeout = AbortSignal.timeout(9000);
    const res = await fetch('https://api.github.com/repos/zwbao/lifemesh/releases?per_page=100', {
      headers: {accept:'application/vnd.github+json'}, credentials:'omit', redirect:'error',
      signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
    });
    if (res.ok) return newestBuild(await res.json(),target);
  } catch { /* unavailable is distinct from current */ }
}
