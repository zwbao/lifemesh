import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs, type JsonRouteRequest } from '@lifemesh/dsh-health-core/host';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { IngestService } from '../../dsh-health-ingest/src/service.ts';
import { buildUiRoutes } from './facade.ts';

function chromiumPath(): string {
  if (process.env.LIFEMESH_CHROMIUM) return process.env.LIFEMESH_CHROMIUM;
  const bundled = chromium.executablePath();
  const cache = path.join(homedir(), 'Library/Caches/ms-playwright');
  if (existsSync(bundled) || !existsSync(cache)) return bundled;
  const installed = readdirSync(cache).filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.slice(9) - +a.slice(9));
  return installed.map(n => path.join(cache, n, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'))
    .find(p => existsSync(p)) ?? bundled;
}

// No HTTP server. Browser traffic is intercepted offline, with a simulated
// authenticated local socket. The facade, ingestion services and UI are real.
it.runIf(process.env.LIFEMESH_UI_E2E === '1')('opens a local original only by click, paginates literal text and clears the modal stack on lock', async () => {
  const executablePath = chromiumPath();
  expect(existsSync(executablePath)).toBe(true);
  const root = await mkdtemp(path.join(tmpdir(), 'lm-viewer-'));
  const paths = dataPaths(root);
  await ensureDataDirs(paths);
  const vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore() });
  const sidecar = { call: vi.fn().mockRejectedValue(new Error('no sidecar')) };
  const omics = new OmicsService(vault, sidecar as never, paths);
  const blocked = vi.spyOn(omics, 'openLoopbackRangeUrl').mockRejectedValue(new Error('no sockets'));
  const offline = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    const init = await vault.init('only-for-this-disposable-vault');
    await vault.confirmMnemonicChallenge(init.challengePositions.map(i => init.mnemonic24Words.split(' ')[i]!));
    const profile = await vault.createProfile({ displayName: 'Synthetic', relationship: 'self', biologicalSex: 'male', birthYear: 1982,
      defaultReferenceGenome: 'GRCh38', allowDemandMatching: false, allowAnonymousCount: false });
    const ingest = new IngestService(vault, omics, sidecar as never);
    const routes = buildUiRoutes({ vault, ingest, dataDir: root, appVersion: 'test' });
    const context = await browser.newContext({ locale:'zh-CN', offline: true, serviceWorkers: 'block', viewport: { width: 680, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [], requests: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const origin = 'http://127.0.0.1:4399';
    const html = '<!DOCTYPE html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="app"></div>' +
      '<div id="lm-modal-root"></div><div id="lm-toasts"></div><script type="module">' +
      'import {ingestPanel} from "/views/common.js"; import {clearTransientUi} from "/ui.js";' +
      'import {onVaultLock} from "/api.js"; onVaultLock(clearTransientUi);' +
      'const ctx={profileId:' + JSON.stringify(profile.profileId) + ',state:{view:"vault"},services:{ingest:true},onCleanup:(dispose)=>cleanup.push(dispose),reloadStatus:async()=>{},emit:render};' +
      'const cleanup=[]; function render(){for(const clean of cleanup.splice(0))clean(); document.querySelector("#app").replaceChildren(ingestPanel(ctx))} render();</script>';
    await context.route('**/*', async route => {
      const incoming = route.request();
      const url = new URL(incoming.url());
      const name = url.pathname;
      if (url.origin !== origin) { errors.push('unexpected destination'); return route.abort(); }
      if (name === '/') return route.fulfill({ contentType: 'text/html', body: html });
      if (['/views/common.js', '/api.js', '/ui.js', '/icons.js', '/app.css', '/language.js', '/import-queue.js', '/progress.js', '/transfer.js'].includes(name)) {
        return route.fulfill({ contentType: name.endsWith('.css') ? 'text/css' : 'application/javascript',
          body: await readFile(new URL('./web' + name, import.meta.url)) });
      }
      const handler = routes.find(r => r.path === name && name.startsWith('/api/lifemesh/ui/ingest/'))?.handler;
      if (!handler) { errors.push('unexpected request ' + name); return route.abort(); }
      const headers = new Headers(await incoming.allHeaders());
      // Playwright intercepts before the network stack adds these two
      // transport headers. Reconstruct them from the real frame and URL.
      headers.set('host', url.host);
      headers.set('sec-fetch-site', new URL(incoming.frame().url()).origin === url.origin ? 'same-origin' : 'cross-site');
      requests.push(name);
      try {
        const response = await handler({
          request: { socket: { remoteAddress: '127.0.0.1' } } as JsonRouteRequest['request'],
          method: incoming.method() as JsonRouteRequest['method'], body: incoming.postDataJSON(), headers, url, query: url.searchParams,
        });
        return route.fulfill({ json: response, headers: { 'cache-control': 'no-store' } });
      } catch (error) {
        const { code, status } = error as { code?: string; status?: number };
        if (code !== 'vault_locked') errors.push('route ' + name + ' ' + code);
        return route.fulfill({ status: code === 'vault_locked' ? 423 : status ?? 500, json: { error: { code } } });
      }
    });
    await page.goto(origin);
    const first = '<img src="/should-not-load"><script>throw Error(1)</script>\n[link](/unsafe)\n'.padEnd(8191, 'a') + '\n';
    const second = 'Collected: 2024-06-14\nGlucose 5.1 mmol/L\nprivate-after\n';
    await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles({ name: '验收.md', mimeType: 'text/markdown', buffer: Buffer.from(first + second) });
    const view = page.getByRole('button', { name: '查看原件' });
    await view.waitFor();
    expect(requests.filter(r => r.endsWith('/preview'))).toHaveLength(0);
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect(await page.locator('body').textContent()).not.toContain('private-after');
    await view.click();
    const literal = page.locator('.lm-paper pre');
    await page.locator('.lm-paper > *').first().waitFor();
    expect(errors).toEqual([]);
    await literal.waitFor();
    expect(await literal.textContent()).toBe(first);
    expect(await page.locator('.lm-paper img,.lm-paper script,.lm-paper a').count()).toBe(0);
    await page.getByRole('button', { name: '下一页' }).click();
    await literal.filter({ hasText: 'private-after' }).waitFor();
    expect(await literal.textContent()).toBe(second);
    await page.keyboard.press('Escape');
    expect(await page.locator('body').textContent()).not.toContain('private-after');
    await page.getByRole('button', { name: '核对', exact: true }).click();
    await page.getByRole('button', { name: '对照原件' }).click();
    await literal.waitFor();
    expect(await literal.textContent()).toBe(second);
    await vault.lock();
    await page.getByRole('button', { name: '上一页' }).click();
    await page.getByRole('dialog').first().waitFor({ state: 'detached' });
    expect(await page.locator('body').textContent()).not.toContain('private-after');
    expect(errors).toEqual([]);
    expect(blocked).not.toHaveBeenCalled();
    expect(offline).not.toHaveBeenCalled();
    expect(sidecar.call).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    await browser?.close();
    await omics.dispose();
    await vault.lock();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
