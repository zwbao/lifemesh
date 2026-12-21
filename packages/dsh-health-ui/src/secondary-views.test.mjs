// Component interactions only. Chromium receives synthetic local API responses and never contacts a host.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH || chromium.executablePath();
const origin = 'http://127.0.0.1';
test('secondary pages keep reads, explicit actions and disclosure separate', {
  skip: !existsSync(executablePath) && 'Set CHROMIUM_EXECUTABLE_PATH to a Playwright Chromium binary.',
}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-ui-pages-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'],
    env: { HOME: home, TMPDIR: home, CFFIXED_USER_HOME: home, DSH_HOME: home, PATH: process.env.PATH } });
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block' });
  const calls = [], issues = [], actions = [];
  const trial = { id: 'test-id', title: '合成指标', unit: 'mg', latest: 7, recordedAs: '2026-01-01',
    count: 1, recent: [{ observedAt: '2026-01-01', recordedAs: '2026-01-01', value: 7, raw: '7' }] };
  const fixtures = {
    '/ui/measurements': {
      catalog: { configured: true, version: 1, definitions: 1, reader: 1, channel: 'test', discoveryOrigin: 'https://rules.invalid' },
      series: [], totalSources: 1, totalSeries: 0, sources: [{ filename: '合成.csv', status: 'waiting', sourceId: 's' }],
      issues: [{ reason: 'waiting', count: 1 }], adaptation: { enabled: false, local: [] },
    },
    '/ui/measurements/preview': { sample: [['原始字段'], ['7']], columns: 1 },
    '/ui/measurements/adapt': { ...trial, state: 'trial', source: 'terms', signal: {}, contribution: 'off', minimum: 3, token: 'preview' },
    '/ui/measurements/feedback': { destination: 'https://rules.invalid', choices: [
      { title: '合成反馈', detail: '示例', report: { nonce: 'item', signal: { marker: 'S', context: 'X', source: 'table' } } },
    ] },
    '/ui/wearables/inventory': {
      channels: [{ metric: 'steps' }, { metric: 'resting_hr' }],
      vocabulary: [{ name: '示例步数', key: 'steps', terms: ['步数'] }, { name: '示例心率', key: 'resting_hr', terms: ['心率'] }],
    },
    '/ui/history/pairs': { label: '示例步数', anchor: 'steps', anchorDays: 30, lagDays: 0, results: [
      { metric: 'resting_hr', name: '示例心率', days: 28, first: '2026-01-01', last: '2026-01-28', coefficient: 0.42 },
    ] },
    '/ui/history/personal-days': { sheets: [] },
    '/ui/grants': { grants: [{ grantId: 'local', status: 'active', scenarioType: 'E_care_share' }], vouchers: [], balance: {} },
    '/privacy/status': { rehearsal: false, outboundPaused: false, pendingRevokes: 0, chats: [] },
    '/privacy/reconcile': { revokesDelivered: 1, vouchersUnblinded: 0, resultsReceived: 0, subscriptionsPushed: 0 },
    '/ui/overview': { lastBackupAt: null },
    '/ui/history/records': { items: [] },
    '/research/runs': { runs: [] },
    '/research/template': { researchMd: '---\npreset: multiomics_cross_modal\n---\n## 研究目标\n合成问题' },
    '/research/preview': { profileId: 'p', ok: true, preset: 'multiomics_cross_modal',
      readings: [{ name: '示例一', count: 20 }, { name: '示例二', count: 30 }], minPoints: 20,
      budget: { maxLlmTokens: 0, maxWallMinutes: 30, maxIterations: 2 }, scope: { omicsDatasets: [], targetGenes: [] },
      remaining: 0, warnings: [], unresolved: [] },
    '/research/run': { profileId: 'p', runId: 'r', status: 'completed', reportMarkdown: '已保存的示例报告' },
    '/ui/radar': { subscriptions: [] },
    '/match/policy': { effective: { sync_enabled: false } },
    '/match/demands': { demands: [] },
    '/match/status': { relayUrl: 'https://invitations.invalid' },
    '/match/verify-log': { consistent: true, treeSize: 2 },
    '/match/opportunities': { opportunities: [{ demandId: 'trial', title: '演练项目', scenarioType: 'A_trial' }] },
    '/privacy/preview': { profileId: 'p', demandId: 'trial', scenarioType: 'A_trial', resourceUids: [] },
  };
  await context.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === origin) {
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="./app.css">' +
        '<div id="app" class="lm-root"><div class="lm-shell"><main class="lm-main"><div class="lm-content"><div class="lm-page"></div></div></main></div></div>' +
        '<div id="lm-modal-root"></div><div id="lm-toasts" class="lm-toasts"></div></html>' });
      if (url.pathname === '/app.css') return route.fulfill({ path: join(import.meta.dirname, 'web', 'app.css'), contentType: 'text/css' });
      if (/^\/(views\/)?[a-z0-9-]+\.js$/.test(url.pathname))
        return route.fulfill({ path: join(import.meta.dirname, 'web', url.pathname), contentType: 'text/javascript' });
      const path = url.pathname.replace(/^\/api\/lifemesh/, '');
      const action = req.method() + ' ' + path;
      calls.push(action);
      if (path === '/ui/measurements/adapt' || path === '/ui/measurements/feedback') {
        const step = req.postDataJSON().action;
        actions.push(step);
        if (step === 'use' || step === 'undo') {
          fixtures['/ui/measurements'].adaptation.local = step === 'use' ? [trial] : [];
          return route.fulfill({ json: { applied: true } });
        }
      }
      if (Object.hasOwn(fixtures, path)) return route.fulfill({ json: fixtures[path] });
    }
    issues.push('unexpected ' + url.pathname);
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', error => issues.push(error.message));
  page.setDefaultTimeout(3500);
  await page.goto(origin);
  const show = async (hash, options = {}) => {
    calls.length = 0;
    await page.evaluate(async ({ hash, options }) => {
      location.hash = hash;
      const root = document.querySelector('.lm-page');
      root.className = 'lm-page lm-page--' + hash.split('?')[0];
      root.replaceChildren();
      const module = await import('/views/' + hash.split('?')[0] + '.js');
      await (module.render ?? module.renderMeasurements)(root, {
        profileId: 'p', services: { privacy: true, matcher: true, research: true },
        state: { activeProfile: { displayName: '合成档案', profileId: 'p', allowDemandMatching: !!options.match },
          status: { mnemonicChallengeDeferred: options.defer, keychainUnlockEnabled: !!options.enabled } },
        onCleanup() {}, onCatalogStatus() {}, rerender() {}, toast() {},
      });
    }, { hash, options });
    assert.doesNotMatch(await page.locator('main').innerText(), /加载失败|undefined|\[object /);
    const overflow = await page.locator('main, .lm-content, .lm-page').evaluateAll(
      nodes => nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
    assert.deepEqual(overflow, [], hash + ' should fit the panel');
    if (hash === 'measurements') assert.deepEqual(calls, ['POST /ui/measurements']);
    else assert.ok(calls.every(x => x.startsWith('GET ') && !x.includes('verify-log')), calls.join(', '));
  };
  const button = name => page.getByRole('button', { name, exact: true });
  const cancel = () => button('取消').click();

  await show('ledger', { defer: true });
  assert.match(await page.locator('main').innerText(), /恢复词尚未核对/);
  assert.equal(calls.includes('GET /ui/overview'), false);
  await button('查看恢复词').click();
  await cancel();
  await page.getByText('系统钥匙串 · 未启用').click();
  await button('启用钥匙串解锁').click();
  await cancel();
  await page.getByText('备份目录与恢复').click();
  await page.getByLabel('备份目录').fill('/example/synthetic');
  await button('从备份恢复').click();
  assert.match(await page.getByRole('dialog').innerText(), /替换所有档案/);
  await cancel();
  await button('撤销').click();
  await cancel();
  await button('暂停数据共享').click();
  assert.match(await page.getByRole('dialog').innerText(), /所有档案.*清空.*人数统计/);
  await cancel();
  assert.ok(calls.every(x => x.startsWith('GET ') && !x.includes('/backup/peek')));
  await show('ledger', { enabled: true });
  assert.doesNotMatch(await page.locator('main').innerText(), /已备份|恢复词尚未核对/);
  assert.match(await page.locator('main').innerText(), /系统钥匙串 · 已启用/);
  const privacy = fixtures['/privacy/status'];
  fixtures['/privacy/status'] = { ...privacy, outboundPaused: true, rehearsal: true, pendingRevokes: 1 };
  await show('ledger');
  await button('重试撤销').click();
  await page.waitForFunction(() => !document.querySelector('button[disabled]'));
  assert.deepEqual(calls.filter(x => x.startsWith('POST')), ['POST /privacy/reconcile']);
  fixtures['/privacy/status'] = privacy;

  await show('exchange');
  assert.equal(calls.includes('GET /match/opportunities'), false);
  await button('研究偏好').click();
  assert.equal(await page.locator('input:checked').count(), 0);
  await cancel();
  assert.equal(await button('联网更新邀请').count(), 0);
  await show('exchange?tab=chat');
  await show('exchange?tab=policy');
  await show('exchange?tab=log');
  assert.equal(calls.length, 0);
  await button('联网核验').click();
  await page.getByText('记录一致').waitFor();
  assert.deepEqual(calls, ['GET /match/verify-log']);
  fixtures['/match/policy'].effective.sync_enabled = true;
  await show('exchange', { match: true });
  await button('联网更新邀请').click();
  await cancel();
  assert.ok(!calls.includes('POST /match/sync'));
  await button('本机预览').click();
  await page.getByText(/未开放对外发送/).waitFor();
  assert.equal(await page.getByRole('dialog').locator('input').count(), 0);
  await page.keyboard.press('Escape');
  assert.deepEqual(calls.filter(x => x.startsWith('POST')), ['POST /privacy/preview']);

  await show('research');
  assert.ok(!calls.includes('GET /research/template'));
  await page.getByRole('tab', { name: '文献订阅' }).click();
  await page.getByText('当前档案没有文献订阅。').waitFor();
  assert.ok(!calls.includes('POST /research/radar'));
  await show('research?run=r');
  await page.getByText('已保存的示例报告').waitFor();
  assert.doesNotMatch(await page.locator('main').innerText(), /undefined/);
  assert.equal(calls.filter(x => x === 'GET /research/runs').length, 1);
  await show('research?tab=plan');
  await button('检查计划').click();
  await button('确认运行').waitFor();
  assert.deepEqual(calls.filter(x => x.startsWith('POST')), ['POST /research/preview']);
  await button('确认运行').click();
  await page.getByText('已保存的示例报告').waitFor();
  assert.deepEqual(calls.filter(x => x.startsWith('POST')), ['POST /research/preview', 'POST /research/run']);

  await show('measurements');
  await page.getByText('合成.csv').waitFor();
  await button('查看原表').click();
  await page.getByText('原始字段').waitFor();
  await button('完成').click();
  await button('试算新格式').click();
  assert.match(await page.getByRole('dialog').innerText(), /rules\.invalid.*不调用模型/);
  await cancel();
  assert.deepEqual(actions, []);
  await button('试算新格式').click();
  await button('下载规则并试算').click();
  await button('在本机启用').waitFor();
  assert.deepEqual(actions, ['prepare']);
  await button('暂不启用').click();
  await page.getByText('反馈识别问题').click();
  await button('帮助识别新指标').click();
  await button('获取公开词表').click();
  await page.getByRole('radio').check();
  assert.equal(await button('发送这一项').isDisabled(), true);
  await page.getByRole('dialog').getByRole('checkbox').check();
  await button('发送这一项').click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByText('更新与隐私').click();
  await button('参与共同验证').click();
  await cancel();
  assert.deepEqual(actions, ['prepare', 'cancel', 'preview', 'cancel']);
  fixtures['/ui/measurements'].adaptation.enabled = true;
  await show('measurements');
  await button('试算新格式').click();
  assert.match(await page.getByRole('dialog').innerText(), /共同验证已开启.*验证结果/);
  await button('下载规则并试算').click();
  await button('在本机启用').click();
  await button('撤销试用').waitFor();
  assert.deepEqual(actions.slice(-2), ['prepare', 'use']);
  await button('撤销试用').click();
  await button('撤销试用').waitFor({ state: 'detached' });
  assert.equal(actions.at(-1), 'undo');

  fixtures['/ui/measurements'].adaptation.local = [trial];
  await page.setViewportSize({ width: 390, height: 800 });
  await page.addInitScript(() => Object.defineProperty(navigator, 'language', { value: 'en-US' }));
  await page.reload();
  await show('ledger', { defer: true });
  assert.match(await page.locator('main').innerText(), /Privacy and backup[\s\S]+Recovery words have not been checked/);
  await button('View recovery words').click();
  await page.getByRole('dialog').getByLabel('Local password', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await show('exchange', { match: true });
  await page.getByText('Research invitations', { exact: true }).waitFor();
  await page.getByText('演练项目', { exact: true }).waitFor();
  await button('Local preview').click();
  await page.getByText(/External sharing is unavailable/).waitFor();
  await page.keyboard.press('Escape');
  await show('measurements');
  await page.getByText('Other tests', { exact: true }).waitFor();
  await page.getByText('合成指标').waitFor();
  await page.getByText(/Original tables/).click();
  await page.getByText('合成.csv').waitFor();
  await button('View original').click();
  await page.getByText('原始字段').waitFor();
  await button('Done').click();
  await show('research?run=r');
  await page.getByText('Saved analyses', { exact: true }).waitFor();
  await page.getByText('已保存的示例报告').waitFor();
  await show('research?tab=plan');
  assert.equal(await page.getByLabel('Question', { exact: true }).inputValue(), '合成问题');
  await button('Compare records').click();
  await page.getByLabel('Reference measure').selectOption('steps');
  await page.getByLabel('示例心率').check();
  await button('Calculate on device').click();
  await page.getByText('ρ = 0.420').waitFor();
  await button('Manual entries').click();
  await button('Create table').waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(calls.filter(x => x.startsWith('POST')), ['POST /ui/history/pairs', 'POST /ui/history/personal-days']);
  fixtures['/ui/wearables/inventory'].channels = [];
  await show('research?tab=plan');
  await button('Compare records').click();
  await page.getByText('No wearable measures to compare yet').waitFor();
  assert.equal(await button('Calculate on device').count(), 0);
  assert.equal(await page.getByRole('link', { name: 'View or add wearable data' }).getAttribute('href'), '#vault?tab=wearables');
  assert.deepEqual(issues, []);
});
