/**
 * The built portal in a real Chromium against a real relay: onboarding with
 * keys generated in the browser, compile → submit → published, the risk report
 * and log verification, and the drop box decrypted locally and acknowledged.
 *
 *   LIFEMESH_PORTAL_E2E=1 npx vitest run src/e2e/browser.e2e.test.ts
 *
 * Needs `npx vite build` first and a Playwright Chromium (cached by an earlier
 * install, or named in `LIFEMESH_CHROMIUM`). Skipped otherwise.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntime, quietLogger, startRelayServer, type RelayRuntime } from '@lifemesh/blind-relay';
import { fromBase64Url, sealDrop } from '@lifemesh/dsh-health-core/crypto';

const DIST = path.resolve(import.meta.dirname, '../../dist');
const describeBrowser = process.env.LIFEMESH_PORTAL_E2E === '1' && existsSync(path.join(DIST, 'index.html')) ? describe : describe.skip;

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

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };

/** Serves the built app with single-page-app fallback (the router lives in the hash). */
function serveDist(): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const file = path.join(DIST, url.pathname === '/' ? 'index.html' : url.pathname);
    const target = existsSync(file) && statSync(file).isFile() ? file : path.join(DIST, 'index.html');
    response.writeHead(200, { 'content-type': MIME[path.extname(target)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    response.end(readFileSync(target));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}

/** Playwright's own `expect` belongs to its test runner; these four cover what this file needs under vitest. */
async function see(locator: Locator, timeout = 15_000): Promise<void> {
  await locator.first().waitFor({ state: 'visible', timeout });
}
async function gone(locator: Locator, timeout = 15_000): Promise<void> {
  await expect.poll(async () => locator.count(), { timeout }).toBe(0);
}
async function enabled(locator: Locator, timeout = 15_000): Promise<void> {
  await expect.poll(async () => locator.first().isEnabled(), { timeout }).toBe(true);
}
async function text(page: Page, pattern: RegExp | string, timeout = 15_000): Promise<void> {
  await expect.poll(async () => page.getByText(pattern).count(), { timeout }).toBeGreaterThan(0);
}

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

describeBrowser('demand portal in a real browser', () => {
  let relay: { url: string; close: () => Promise<void> };
  let runtime: RelayRuntime;
  let app: { server: Server; url: string };
  let browser: Browser;
  let page: Page;
  const pageErrors: string[] = [];
  const context: { demandId?: string; dropId?: string } = {};

  beforeAll(async () => {
    const executablePath = findChromium();
    if (!executablePath) throw new Error('no Playwright Chromium found; set LIFEMESH_CHROMIUM');
    const port = await freePort();
    runtime = await createRuntime({ autoKyb: true, autoPublish: true, logger: quietLogger, publicBaseUrl: `http://127.0.0.1:${port}` });
    relay = await startRelayServer(runtime, { port });
    app = await serveDist();
    browser = await chromium.launch({ executablePath, headless: true });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((done) => app?.server.close(() => done()));
    await relay?.close();
  });

  async function freshPage(): Promise<Page> {
    const created = await browser.newPage();
    created.on('pageerror', (error) => pageErrors.push(error.message));
    created.on('console', (message) => {
      // "Failed to load resource" is the browser's own log for a network failure; everything else is the app's.
      if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) pageErrors.push(message.text());
    });
    await created.goto(app.url);
    return created;
  }

  it('onboards the organisation with keys made in the browser and passes KYB', async () => {
    page = await freshPage();
    await see(page.getByRole('heading', { name: '机构入驻与设置' }));
    await page.getByLabel('中继地址').fill(relay.url);
    await page.getByRole('button', { name: '保存并检查' }).click();
    await see(page.getByText('在线', { exact: true }), 15_000);
    await gone(page.getByText(/尚未固定中继公钥/));

    await page.getByLabel('机构名称').fill('Global Oncology Research Consortium');
    await page.getByLabel('IRB / 伦理批件编号').fill('IRB-2026-0412');
    await page.getByLabel('签发伦理委员会').fill('Central Ethics Committee');
    await page.getByLabel('数据使用协议 URL').fill('https://example.org/dua.pdf');
    await page.getByPlaceholder('或者在此粘贴协议全文…').fill('Data Use Agreement v1 — research use only, no re-identification.');
    await page.getByRole('button', { name: '从粘贴文本计算哈希' }).click();
    const create = page.getByRole('button', { name: '生成密钥并创建身份' });
    await enabled(create);
    await create.click();
    // The backup appears exactly once, with the seed and the HPKE private key.
    await see(page.getByText('这是机构身份的唯一备份'));
    const backup = await page.locator('pre.json').first().innerText();
    expect(backup).toMatch(/^LIFEMESH-ORG-WALLET-v1\nseed=[A-Za-z0-9_-]{43}\nhpke_private_key=[A-Za-z0-9_-]{43}\ndid=did:key:z6Mk[A-HJ-NP-Za-km-z1-9]{44}$/);
    await page.getByRole('button', { name: '我已保存，隐藏' }).click();
    await gone(page.getByText('备份（只显示这一次）'));
    // The relay knows the organisation by its did and HPKE public key only.
    await page.getByRole('button', { name: '提交 KYB 认证' }).click();
    await see(page.getByText('已通过', { exact: true }), 15_000);
    const orgs = await runtime.store.orgs.list();
    expect(orgs).toHaveLength(1);
    expect(orgs[0]).toMatchObject({ org_name: 'Global Oncology Research Consortium', status: 'verified' });
    expect(orgs[0]!.ethics_attestation.dua_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(backup).not.toContain(orgs[0]!.hpke_x25519_pubkey);
    // A reload keeps the identity (IndexedDB) and no key ever left the page.
    await page.reload();
    await see(page.getByText('机构身份', { exact: true }));
    await see(page.getByText('did:key:z6Mk'));
  }, 60_000);

  it('takes a demand through compile → hints → submit, and shows the review and the log proof', async () => {
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '需求', exact: true }).click();
    await page.getByRole('button', { name: '新建需求' }).click();
    await see(page.getByRole('heading', { name: '新需求' }));

    await page.getByLabel('标题（英文）').fill('Multi-centre EGFR-mutant metabolic cohort');
    await page.getByLabel('摘要（Markdown）').fill('Retrospective study of **EGFR-mutant** type 2 diabetes patients. A targeted sequencing slice around EGFR is requested; no identifiers leave the device.');
    await page.getByRole('tab', { name: '入排标准与编译器' }).click();
    await page.getByLabel('入排标准（自然语言）').fill('纳入标准：\n- 年龄 18 岁到 60 岁的 2 型糖尿病患者\n- EGFR exon 19 del 或 L858R 突变\n排除标准：\n- 既往接受过 EGFR 抑制剂治疗');
    await page.getByRole('button', { name: '编译', exact: true }).click();
    await see(page.getByText(/HasIncludedCondition/), 15_000);
    await see(page.getByText(/编译于/));
    await page.getByRole('tab', { name: '数据范围' }).click();
    await page.getByLabel('GRCh38 区段').fill('chr7:55019017-55211628');
    await page.getByRole('tab', { name: '价值与激励' }).click();
    await page.getByLabel('临床 / 科研价值摘要').fill('Feasibility of a real-world EGFR-mutant metabolic cohort');
    await page.getByRole('tab', { name: /检查并提交/ }).click();
    await see(page.getByText('没有阻止提交的问题'));
    await page.getByRole('button', { name: '提交审查' }).click();
    await see(page.getByText(/已提交，当前状态：published/), 20_000);
    const stored = await runtime.store.submissions.list();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.status).toBe('published');
    context.demandId = stored[0]!.demand_id;
    expect(stored[0]!.manifest.requested_data_schema.omics_slice_spec).toEqual({ mode: 'targeted_vcf_regions', regions_grch38: ['chr7:55019017-55211628'], strip_vcf_sample_headers: true });
    expect(stored[0]!.manifest.crypto.recipient_hpke_x25519_pubkey).toBe((await runtime.store.orgs.list())[0]!.hpke_x25519_pubkey);

    await page.getByRole('link', { name: '查看风控报告与看板' }).click();
    await see(page.getByText('已发布', { exact: true }));
    await page.getByRole('tab', { name: '风控报告' }).click();
    for (const rule of ['R1 · 机构与伦理真实性', 'R2 · 数据最小化', 'R3 · 反猎捕', 'R4 · 托管覆盖', 'R5 · 差分探测预算', 'R6 · Compute-to-Data 审计']) await see(page.getByText(rule, { exact: true }));
    await see(page.getByText('通过', { exact: true }).first());
    await page.getByRole('tab', { name: '日志验证' }).click();
    await see(page.getByText(/已验证：这条需求确实在透明日志里/), 15_000);
    await page.getByRole('tab', { name: '可行性看板' }).click();
    await see(page.getByText('等待匿名计数'));
    // The public log page verifies every entry against the pinned keys.
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '透明日志' }).click();
    await see(page.getByText('签名与包含证明有效'), 15_000);
    await see(page.getByText('日志中已验证'));
  }, 90_000);

  it('decrypts a drop locally, audits it, acknowledges it and burns the ciphertext', async () => {
    const org = (await runtime.store.orgs.list())[0]!;
    const demandId = context.demandId!;
    const dropId = `drp_${'e2e0'.repeat(8)}`;
    const payload = {
      econsent: { grant_id: 'gnt_e2e', demand_id: demandId, scenario_type: 'B_rwd', signed_at: new Date().toISOString() },
      bundle: {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { resource: { resourceType: 'Patient', id: 'pseudonym-1', gender: 'female', birthDate: '1979' } },
          { resource: { resourceType: 'Condition', clinicalStatus: { text: 'active' }, code: { text: 'Type 2 diabetes mellitus' } } },
          { resource: { resourceType: 'Observation', status: 'final', code: { text: 'EGFR p.L858R' }, valueQuantity: { value: 1, unit: '{presence}' } } },
        ],
      },
    };
    const sealed = await sealDrop(new TextEncoder().encode(JSON.stringify(payload)), fromBase64Url(org.hpke_x25519_pubkey), { demandId, dropId, returnChannelPubkey: org.hpke_x25519_pubkey, ttlExpiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const init = await runtime.dropbox.init({ demand_id: demandId, chunk_count: sealed.chunks.length, total_ciphertext_bytes: sealed.envelope.total_ciphertext_bytes, drop_id: dropId });
    for (const [index, chunk] of sealed.chunks.entries()) await runtime.blobs.put(init.chunk_keys[index]!, chunk);
    await runtime.dropbox.commit(dropId, init.drop_receipt_token, sealed.envelope);
    context.dropId = dropId;

    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '密信箱' }).click();
    await see(page.getByText(dropId), 15_000);
    await page.getByRole('button', { name: '下载并解密' }).click();
    await see(page.getByText('去标识化审计未发现直接标识符'), 15_000);
    await text(page, 'Type 2 diabetes mellitus');
    await text(page, /Patient × 1/);
    await page.getByLabel('验收说明').fill('eConsent verified, schema matches, provenance Tier2');
    await page.getByRole('button', { name: '验收并销毁密文' }).click();
    await see(page.getByText('密信箱是空的'), 15_000);
    expect(await runtime.blobs.size(`drops/${dropId}/0.chunk`)).toBeUndefined();
    expect((await runtime.store.drops.get(dropId))!.status).toBe('accepted_burned');
  }, 60_000);

  it('lets a researcher request resting heart rate only without automatically adding clinical history', async () => {
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '需求', exact: true }).click();
    await page.getByLabel('场景', { exact: true }).selectOption('C_longitudinal');
    await page.getByRole('button', { name: '新建需求' }).click();
    await see(page.getByRole('heading', { name: '新需求' }));
    await page.getByRole('tab', { name: '数据范围' }).click();
    await see(page.getByText(/尚未选择穿戴指标/));
    expect(await page.locator('input[type=checkbox]:checked').count()).toBe(0);
    await page.getByLabel('静息心率', { exact: true }).check();
    await see(page.getByText('所选指标为静息心率，不附带病历。'));
    await page.getByLabel('同步周期（天）').fill('7');
    await page.getByLabel('总时长（天）').fill('30');
    if (process.env.LIFEMESH_JOURNEY_DIR) await page.screenshot({ path: path.join(process.env.LIFEMESH_JOURNEY_DIR, 'sponsor.png'), fullPage: true });
    await page.getByRole('tab', { name: /检查并提交/ }).click();
    await text(page, 'resting_hr');
    await see(page.getByText(/请在基本信息填写研究标题/));
    await see(page.getByText(/请编译入排标准/));
    await text(page, /"fhir_resource_types":\s*\[\]/);
    expect(await page.getByRole('button', {name: '提交审查'}).isDisabled()).toBe(true);
  });

  it('ran without a single page error', () => {
    expect(pageErrors).toEqual([]);
  });
});
