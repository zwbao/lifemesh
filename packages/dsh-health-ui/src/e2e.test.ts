/**
 * The LifeMesh workspaces in Chromium against the plugin. Local initialization, manual lab and
 * wearable entry, evidence, deferred recovery and audit history, lock and unlock. Legacy challenge
 * contracts remain covered in host.test.ts. A stand-in supplies the optional draft capability flags. The host half,
 * the facade routes and the static app are the shipped ones; the dsh web server is a stand-in that
 * implements its registration contract.
 *
 *   LIFEMESH_UI_E2E=1 npx vitest run --project unit packages/dsh-health-ui/src/e2e.test.ts
 *
 * Skipped unless a Playwright Chromium is cached (or named in `LIFEMESH_CHROMIUM`).
 */
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import uiPlugin, { Config } from './index.ts';

const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const describeBrowser = process.env.LIFEMESH_UI_E2E === '1' ? describe : describe.skip;

/** Newest cached Playwright Chromium, or the one the environment names. */
function findChromium(): string | undefined {
  if (process.env.LIFEMESH_CHROMIUM) return process.env.LIFEMESH_CHROMIUM;
  const root = path.join(homedir(), 'Library/Caches/ms-playwright');
  if (!existsSync(root)) return undefined;
  const builds = readdirSync(root).filter((name) => /^chromium-\d+$/.test(name)).sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
  for (const build of builds) {
    const candidate = path.join(root, build, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

type Route = { kind: 'exact' | 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> };

/**
 * A stand-in for dsh-host-webserver: node:http with an exact table, a longest-prefix table and the same
 * `register` disposer contract. Permissive connection fence — authentication is the host's business.
 */
function standInWebServer() {
  const exact = new Map<string, Route>();
  const prefixes = new Map<string, Route>();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://lifemesh.local');
    const route = exact.get(url.pathname) ?? [...prefixes.values()].filter((r) => url.pathname === r.path || url.pathname.startsWith(`${r.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }
    void Promise.resolve(route.handler(req, res)).catch((error) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  return {
    server,
    service: {
      register: (route: Route) => {
        (route.kind === 'exact' ? exact : prefixes).set(route.path, route);
        return () => {
          (route.kind === 'exact' ? exact : prefixes).delete(route.path);
        };
      },
    },
  };
}

/** Playwright's own `expect` belongs to its test runner; these four cover what this file needs under vitest. */
const toBeVisible = (locator: Locator, timeout = 15_000) => locator.first().waitFor({ state: 'visible', timeout });
const toHaveCount = async (locator: Locator, count: number) => expect.poll(async () => locator.count()).toBe(count);
const toHaveText = async (locator: Locator, text: string) => {
  await toBeVisible(locator);
  expect((await locator.first().textContent())?.trim()).toBe(text);
};
const toContainText = async (locator: Locator, text: string, timeout = 15_000) =>
  expect.poll(async () => ((await locator.first().textContent().catch(() => '')) ?? '').includes(text), { timeout }).toBe(true);

describeBrowser('the LifeMesh workspaces in a real browser', () => {
  let root: string;
  let vault: VaultService;
  let ctx: Context;
  let web: ReturnType<typeof standInWebServer>;
  let browser: Browser;
  let page: Page;
  let origin: string;
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const disposers: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    const executablePath = findChromium();
    if (!executablePath) throw new Error('Set LIFEMESH_CHROMIUM to run this suite');
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-ui-e2e-'));
    process.env.LIFEMESH_DATA_DIR = root;
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
    web = standInWebServer();
    ctx = new Context();
    disposers.push(ctx.provide('healthVault', vault), ctx.provide('webServer', web.service as never), ctx.provide('connection', { requestRejection: () => undefined }));
    // Feature flags only. This Chromium test never constructs a model, tool reply, or a DSH conversation.
    disposers.push(ctx.provide('healthCopilot', {} as never), ctx.provide('healthPrivacyFirewall', { mode: ()=>'redact' } as never));
    const fiber = ctx.plugin(uiPlugin, Config({}));
    await fiber;
    disposers.push(() => fiber.dispose());
    await new Promise<void>((resolve) => web.server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ executablePath, headless: true });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    if (web) await new Promise<void>((resolve) => web.server.close(() => resolve()));
    for (const disposer of disposers.reverse()) await disposer();
    await vault?.lock().catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    delete process.env.LIFEMESH_DATA_DIR;
  });

  beforeAll(async () => {
    if (!browser) throw new Error('Set LIFEMESH_CHROMIUM to run this suite');
    const context = await browser.newContext({ locale:'zh-CN', timezoneId:'Pacific/Honolulu', viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
  });

  afterEach(async ({ task }) => {
    // Synthetic only. A failing dialog may contain recovery material, so never serialize the DOM.
    if (!page || task.result?.state !== 'fail') return;
    const target = path.join(root, 'last-step.json');
    const summary = await page.locator('h1,h2,h3,summary,.lm-btn,.lm-inline-error,.lm-toast').allTextContents();
    await writeFile(target, JSON.stringify(summary), { mode: 0o600 }).catch(() => undefined);
    console.warn('Visible actions on failure', summary);
  });

  afterAll(() => {
    // Every workspace ran without an uncaught exception; the only tolerated console noise is a dropped SSE stream.
    expect(pageErrors).toEqual([]);
    expect(consoleErrors.filter((line) => !/EventSource|net::ERR_|Failed to load resource/.test(line))).toEqual([]);
  });

  const action = (name: string) => page.getByRole('button', { name, exact: true });
  const navigate = async (name: string) => page.locator('.lm-nav').getByRole('link', { name, exact: true }).click();
  const records = async (id: string) => {
    await navigate('资料');
    await page.getByLabel('资料类别').selectOption(id);
    const summary = page.locator('summary', { hasText: '手动添加记录' });
    await page.locator('.lm-main form').first().waitFor({state:'attached'});
    if (await summary.count()) await summary.first().click();
    return page.locator('.lm-main form:visible').first();
  };

  it('opens one private profile with one password and no registration, sharing or recovery quiz', async () => {
    await page.goto(`${origin}/lifemesh/`);
    await toBeVisible(page.getByText('让 DSH 读懂你的健康记录'));
    const pass = page.getByLabel('设置本机密码', { exact: true });
    await toHaveCount(page.locator('.lm-gate input'), 1);
    await pass.fill('short');
    await action('开始使用').click();
    await toHaveCount(page.locator('.lm-shell'), 0);
    await pass.fill(PASS);
    await action('显示').click();
    expect(await pass.getAttribute('type')).toBe('text');
    await action('隐藏').click();
    await action('开始使用').click();
    await toBeVisible(page.locator('.lm-shell'));
    await toHaveCount(page.locator('.lm-mnemonic'), 0);
    await toHaveCount(page.locator('.lm-nav a'), 3);
    await toHaveText(page.locator('.lm-top h1'), '我的健康');
    await toContainText(page.locator('.lm-top'), '本人');
    await toBeVisible(page.getByText(/暂时无法添加文件/));
    expect(await page.getByText(/助记词|匿名人数|Kill Switch|Tier[123]|null/).count()).toBe(0);
  }, 35_000);

  it('keeps offline access available and notices model selection without a probe', async () => {
    await toBeVisible(page.getByText(/未连接模型/));
    await toHaveCount(page.getByLabel('健康问题', {exact:true}), 0);
    // Registration metadata only. Deliberately no callable provider or model.
    disposers.push(ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider:'test-registration', model:'disabled' }) } as never),
      ctx.provide('llm', { listProviders: () => [{id:'test-registration'}] } as never));
    await action('重新检查').click();
    await toBeVisible(page.getByLabel('健康问题', {exact:true}));
    await toContainText(page.locator('.lm-top'), '本人');
  });

  it('enters a lab value and shows the same calendar date and evidence, even west of UTC', async () => {
    const form = await records('labs');
    await form.locator('summary').first().click();
    const inputs = form.locator('input');
    for(const [i, value] of ['糖化血红蛋白','4548-4','6.8','%','2026-11-01'].entries()) await inputs.nth(i).fill(value);
    const sent = page.waitForRequest(req => req.method()==='POST' && req.url().endsWith('/ui/resources'));
    await form.getByRole('button', { name: '保存记录' }).click();
    expect((await sent).postDataJSON().fhir_json.effectiveDateTime).toBe('2026-11-01');
    await toBeVisible(page.locator('.lm-chart svg'));
    await page.getByLabel('化验时间范围').selectOption('recent');
    await toContainText(page.locator('.lm-table'), '6.8');
    expect(await page.locator('.lm-chart circle title').first().textContent()).toContain('2026-11-01');
    await navigate('我的健康');
    await toContainText(page.locator('.lm-readings'), '6.8');
    await toContainText(page.locator('.lm-readings'), '2026-11-01');
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForSelector('html[data-mode="dark"]',{state:'attached'});
    expect(await page.evaluate<boolean>('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1280, height: 900 });
    const original='这两次来自不同的机构，是否可比较？';
    const question=page.getByLabel('健康问题', { exact:true });
    await question.fill(original);
    await toBeVisible(page.getByText(/只带入问题文字/));
    await page.getByRole('link', { name: '糖化血红蛋白' }).click();
    await toContainText(page.locator('.lm-table'),'6.8');
    await navigate('我的健康');
    expect(await question.inputValue()).toBe(original);
    expect(await page.getByText(/匹配机会|数据资产评分|同步并匹配新机会/).count()).toBe(0);
  }, 40_000);

  it('requires real sample time, catches a missing field and shows the recorded wearable', async () => {
    const form = await records('wearables');
    await form.locator('input[type=date]').fill('2026-11-02');
    await form.locator('input[type=number]').fill('52');
    const save = form.getByRole('button', { name: '保存记录' });
    await save.click();
    await toBeVisible(page.locator('.lm-toast--bad, [role=alert]:visible, input[type=time]:invalid'));
    await form.locator('input[type=time]').fill('15:31');
    await save.click();
    await toBeVisible(page.locator('.lm-chart svg'));
    await toContainText(page.locator('.lm-main'), '52');
    await page.getByLabel('资料类别').selectOption('all');
    await toBeVisible(page.getByText(/暂时无法添加文件/));
  }, 35_000);

  it('keeps draft text private and editable and does not infer or attach data when typing', async () => {
    await navigate('我的健康');
    const entry=page.getByLabel('健康问题',{exact:true});
    const sent:string[]=[];
    page.on('request', req => { if(req.postData()?.includes('BA1C7')) sent.push(req.method()); });
    await entry.fill('I got file code BA1C7 last week. How is my sleep?');
    await entry.press('Enter');
    expect(await page.getByText(/按睡眠结束日/).count()).toBe(0);
    const prompt=page.locator('.lm-question');
    expect(await prompt.innerText()).not.toContain('6.8');
    await toBeVisible(action('复制问题'));
    await entry.fill('请核对我的Ａ１Ｃ。');
    expect(await entry.inputValue()).toBe('请核对我的Ａ１Ｃ。');
    await entry.fill('');
    await toHaveCount(action('复制问题'),0);
    expect(sent).toEqual([]);
    // Optional local comparisons remain available independently of the text-only DSH draft.
    const dates = await page.evaluate(`import('./views/paired.js').then(({dateHints})=>
      ['2024 年 12 月到 2025 年 3 月','截至 2024-02-29','自 2023 年 9 月以来',
        '2024-02-29 之后','2024-03-01 之前','截至 2025-02-29'].map(s=>dateHints(s)))`);
    expect(dates).toEqual([['2024-12-01','2025-03-31'],['','2024-02-29'],['2023-09-01',''],
      ['2024-03-01',''],['','2024-02-29'],['',null]]);
  },25_000);

  it('reveals recovery words only on request, clears the dialog and checks activity', async () => {
    await navigate('设置');
    await page.locator('a[href="#ledger"]').click();
    await toBeVisible(action('查看恢复词'));
    await toHaveCount(page.locator('.lm-mnemonic'),0);
    await action('查看恢复词').click();
    const modal=page.getByRole('dialog');
    await modal.locator('input[type=password]').fill(PASS);
    await action('显示恢复词').click();
    await toHaveCount(modal.locator('.lm-mnemonic span'),24);
    expect(await page.locator('#app').getAttribute('inert')).not.toBeNull();
    await page.keyboard.press('Escape');
    await toHaveCount(modal,0);
    await toHaveCount(page.locator('.lm-mnemonic'),0);
    expect(await page.locator('#app').getAttribute('inert')).toBeNull();
    await page.locator('summary',{hasText:'本机操作记录'}).click();
    await toBeVisible(page.getByText('记录完整性检查通过'));
    await toContainText(page.getByLabel('筛选操作记录'),'FHIR_UPSERT');
  }, 30_000);

  it('locks, rejects a wrong password, clears the question and reloads the saved entries', async () => {
    await navigate('我的健康');
    await page.getByLabel('健康问题',{exact:true}).fill('sensitive question');
    await action('锁定').click();
    await toBeVisible(page.getByText('欢迎回来'));
    const pass = page.getByLabel('本机密码', {exact:true});
    await pass.fill('wrong-passphrase');
    await action('解锁').click();
    await toBeVisible(page.locator('.lm-inline-error'));
    expect(await page.locator('.lm-shell').count()).toBe(0);
    await pass.fill(PASS);
    await action('解锁').click();
    await toBeVisible(page.locator('.lm-shell'));
    await navigate('我的健康');
    expect(await page.getByLabel('健康问题',{exact:true}).inputValue()).toBe('');
    await page.reload();
    await toHaveText(page.locator('.lm-top h1'), '我的健康');
    await navigate('资料');
    await page.getByLabel('资料类别').selectOption('clinical');
    await toBeVisible(page.locator('.lm-main'));
    await page.getByLabel('资料类别').selectOption('labs');
    await toContainText(page.locator('.lm-table'),'6.8');
  }, 45_000);
});

