#!/usr/bin/env node
/**
 * Boot the real DeepSeek Harness with LifeMesh mounted, in a throwaway DSH_HOME, and verify what the PRD
 * promises (docs/PRD-Master §3 step 1, §4.2, docs/05 §2):
 *
 *   web — one Loader row brings up all eight plugins; the /api/lifemesh/* routes answer behind dsh's sign-in
 *         fence; /lifemesh/ serves the app; the suite's browser half is delivered; the sidebar shows the
 *         LifeMesh row and its panel opens (a real Chromium, when one is cached).
 *   cli — `dsh --profile lifemesh-cli health …` runs the commands against the same vault.
 *
 * Nothing here touches your own dsh home, profile or global install: the profile is created under a fresh
 * temporary directory, the LifeMesh packages are linked from this checkout (not installed), telemetry is
 * disabled, and the relay is pointed at a closed loopback port. Your existing profiles are never read.
 *
 *   node scripts/dsh-isolated.mjs [--dsh <path to the dsh launcher>] [--only web|cli] [--no-browser] [--keep]
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const only = option('--only');
const wantWeb = !only || only === 'web';
const wantCli = !only || only === 'cli';
const keep = args.includes('--keep');
const noBrowser = args.includes('--no-browser');
const dsh = option('--dsh') ?? process.env.DSH_BIN ?? 'dsh';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  process.stdout.write(`${ok ? '✓' : '✗'} ${name}${detail ? `  — ${detail}` : ''}\n`);
};
const section = (title) => process.stdout.write(`\n${title}\n`);

const home = mkdtempSync(path.join(os.tmpdir(), 'lifemesh-dsh-'));
const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_MODE: 'DISABLED', LIFEMESH_RELAY_URL: 'http://127.0.0.1:9', LIFEMESH_DATA_DIR: '' };
delete env.LIFEMESH_DATA_DIR;
const children = new Set();
let dshVersion = '';

const dshRun = (argv, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(dsh, argv, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      children.delete(child);
      resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });

/** Link every LifeMesh package from the checkout into the profile: the Loader resolves rows from there. */
const linkPackages = (profileDir) => {
  const scope = path.join(profileDir, 'node_modules', '@lifemesh');
  mkdirSync(scope, { recursive: true });
  for (const entry of readdirSync(path.join(repo, 'packages'))) {
    if (!entry.startsWith('dsh-health-')) continue;
    const target = path.join(repo, 'packages', entry);
    if (!existsSync(path.join(target, 'package.json'))) continue;
    const link = path.join(scope, entry);
    rmSync(link, { force: true });
    symlinkSync(target, link, 'dir');
  }
};

const cleanup = () => {
  for (const child of children) child.kill('SIGTERM');
  if (keep) {
    process.stdout.write(`\nkept ${home} (--keep)\n`);
    return;
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(home, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- web ----------------------------------------------------------------------------------------------------------

const findChromium = () => {
  if (process.env.LIFEMESH_CHROMIUM) return process.env.LIFEMESH_CHROMIUM;
  const root = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (!existsSync(root)) return undefined;
  for (const entry of readdirSync(root).filter((name) => name.startsWith('chromium-')).sort().reverse()) {
    const binary = path.join(root, entry, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
    if (existsSync(binary)) return binary;
  }
  return undefined;
};

/** The browser half where it matters: dsh's own page lists LifeMesh in its sidebar and opens the panel. */
async function browserCheck(url) {
  const binary = findChromium();
  if (!binary) {
    process.stdout.write('- sidebar/panel: skipped (no cached Playwright Chromium; set LIFEMESH_CHROMIUM)\n');
    return;
  }
  const require = createRequire(path.join(repo, 'packages', 'dsh-health-ui', 'package.json'));
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: binary, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text().slice(0, 200));
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    // dsh's own first-run notice (a modal) comes on top of everything; continue past it when it is there.
    const notice = page.getByRole('button', { name: /继续|continue|ok/i }).first();
    await notice.click({ timeout: 4000 }).catch(() => undefined);
    const row = page.locator('button[aria-label="LifeMesh"], button:has-text("LifeMesh")').first();
    await row.waitFor({ state: 'attached', timeout: 30_000 });
    check('sidebar lists the LifeMesh row', true, String(await row.getAttribute('aria-label') ?? await row.innerText()));
    await row.click({ timeout: 10_000 }).catch(() => row.evaluate((element) => element.click()));
    await sleep(4000);
    const frame = page.frames().find((candidate) => candidate.url().includes('/lifemesh/'));
    const title = frame ? await frame.title().catch(() => '') : '';
    const text = frame ? await frame.locator('body').innerText().catch(() => '') : '';
    check('the LifeMesh panel opens in dsh', title === 'LifeMesh' && /LifeMesh/.test(text), frame ? frame.url() : 'no panel frame');
    const shot = path.join(home, 'lifemesh-in-dsh.png');
    await page.screenshot({ path: shot });
    const bootErrors = errors.filter((line) => /lifemesh/i.test(line) && !/favicon/.test(line));
    check('no LifeMesh errors in the browser console', bootErrors.length === 0, bootErrors[0] ?? '');
    process.stdout.write(`  screenshot: ${shot}\n`);
  } finally {
    await browser.close();
  }
}

async function checkWeb() {
  section('web profile — dsh --profile lifemesh-web (isolated)');
  const profile = path.join(home, 'profiles', 'lifemesh-web');
  await dshRun(['--profile', 'lifemesh-web', '--from-default-profile', 'web', '--dump-config']);
  check('profile initialised from the shipped web template', existsSync(path.join(profile, 'cordis.patch.yml')));
  linkPackages(profile);
  writeFileSync(path.join(profile, 'cordis.patch.yml'), readFileSync(path.join(repo, 'profiles', 'lifemesh.patch.yml'), 'utf8'));

  const server = spawn(dsh, ['--profile', 'lifemesh-web', '--no-open', '--port', '0'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(server);
  let log = '';
  server.stdout.on('data', (chunk) => (log += chunk));
  server.stderr.on('data', (chunk) => (log += chunk));
  server.on('exit', () => children.delete(server));
  const url = await (async () => {
    for (let i = 0; i < 90; i += 1) {
      const match = /dsh web: (http:\/\/[^\s]+)/.exec(log);
      if (match) return match[1];
      if (!children.has(server)) break;
      await sleep(500);
    }
    return undefined;
  })();
  if (!url) {
    check('dsh boots with the LifeMesh row', false, log.split('\n').filter(Boolean).slice(-5).join(' | '));
    return;
  }
  // No trailing slash: `${base}${route}` must not become `//api/…`, which every URL parser reads as a host.
  const base = url.replace(/\?.*$/, '').replace(/\/+$/, '');
  check('dsh boots with the LifeMesh row', true, base);

  // Sign in the way a browser does: the launch token mints the session cookie.
  const signIn = await fetch(url, { redirect: 'manual' });
  const cookies = signIn.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
  const get = async (route) => {
    const response = await fetch(`${base}${route}`, { headers: { cookie: cookies }, redirect: 'manual' });
    return { status: response.status, text: await response.text(), type: response.headers.get('content-type') ?? '' };
  };
  check('launch token signs in', signIn.status === 303 && cookies.length > 0, `HTTP ${signIn.status}`);
  const anonymous = await fetch(`${base}/api/lifemesh/ui/manifest`, { redirect: 'manual' });
  check('LifeMesh routes sit behind dsh\'s sign-in fence', anonymous.status === 401, `unauthenticated → HTTP ${anonymous.status}`);

  // The suite's rows register their routes a moment after the server prints its URL: wait for them.
  let manifest = await get('/api/lifemesh/ui/manifest');
  for (let i = 0; i < 60 && manifest.status !== 200; i += 1) {
    await sleep(500);
    manifest = await get('/api/lifemesh/ui/manifest');
  }
  let services = {};
  try {
    services = JSON.parse(manifest.text).services ?? {};
  } catch {
    /* reported below */
  }
  check('GET /api/lifemesh/ui/manifest', manifest.status === 200 && Object.keys(services).length >= 7, `HTTP ${manifest.status} ${JSON.stringify(services)}`);
  const status = await get('/api/lifemesh/ui/status');
  check('non-browser request cannot read vault status even after sign-in', status.status === 403 && !status.text.includes(home), `HTTP ${status.status}`);
  // This synthetic client emulates browser headers. Separate browser tests cover the actual app.
  const fromClient = await fetch(`${base}/api/lifemesh/ui/status`, {
    headers: { cookie: cookies, 'sec-fetch-site':'same-origin', origin: new URL(base).origin }, redirect:'manual',
  });
  const localStatus = await fromClient.text();
  check('GET /api/lifemesh/ui/status reports isolated state with local browser context',
    fromClient.status === 200 && localStatus.includes('"uninitialized"'), `HTTP ${fromClient.status}`);
  for (const route of ['/api/lifemesh/match/status', '/api/lifemesh/privacy/status', '/api/lifemesh/copilot/firewall', '/api/lifemesh/research/runs', '/api/lifemesh/ui/profiles', '/api/lifemesh/ui/radar']) {
    const response = await get(route);
    check(`GET ${route} is registered`, response.status !== 404, `HTTP ${response.status}`);
  }
  const app = await get('/lifemesh/');
  check('GET /lifemesh/ serves the LifeMesh app', app.status === 200 && app.text.includes('<title>LifeMesh</title>'), `HTTP ${app.status} ${app.type.split(';')[0]}`);

  const index = await get('/');
  const listed = index.text.includes('@lifemesh/dsh-health-suite/client.js');
  check('the suite\'s browser half is in dsh\'s module list', listed);
  // DSH 0.3 uses document-relative URLs. Fetch only the plugin path on the signed-in test server.
  const clientPath = /plugins\/\?\?@lifemesh\/dsh-health-suite\/client\.js&rev=[0-9a-f-]+/.exec(index.text)?.[0];
  if (clientPath) {
    const bundle = await get('/' + clientPath);
    check('the suite\'s browser bundle is served', bundle.status === 200 && bundle.text.includes('@lifemesh/dsh-health-suite') && bundle.text.includes('sidebar'), `HTTP ${bundle.status}, ${bundle.text.length} bytes`);
  } else if (listed) {
    // Only the combined bundle is listed: fetch that one and look for the suite inside it.
    const combined = /plugins\/\?\?[^"\s]*@lifemesh\/dsh-health-suite\/client\.js[^"\s]*/.exec(index.text)?.[0]?.replace(/&amp;/g, '&');
    const bundle = combined ? await get('/' + combined) : { status: 0, text: '' };
    check('the suite\'s browser bundle is served (combined)', bundle.status === 200 && bundle.text.includes('@lifemesh/dsh-health-suite'), `HTTP ${bundle.status}, ${bundle.text.length} bytes`);
  }
  if (!noBrowser) await browserCheck(url);
}

// ---- cli ----------------------------------------------------------------------------------------------------------

async function checkCli() {
  section('one-shot profile — dsh --profile lifemesh-cli health … (isolated)');
  const profile = path.join(home, 'profiles', 'lifemesh-cli');
  await dshRun(['--profile', 'lifemesh-cli', '--from-default-profile', 'headless', '--dump-config']);
  linkPackages(profile);
  writeFileSync(path.join(profile, 'cordis.patch.yml'), readFileSync(path.join(repo, 'profiles', 'lifemesh-cli.patch.yml'), 'utf8'));
  const health = async (argv, input) => {
    const outcome = await dshRun(['--profile', 'lifemesh-cli', 'health', ...argv], input);
    return { ...outcome, lines: outcome.stdout.split('\n').filter(Boolean) };
  };
  const version = await dshRun(['--version']);
  dshVersion = version.stdout.trim();
  const status = await health(['status']);
  check('health status', status.code === 0 && status.stdout.includes('uninitialized'), `exit ${status.code}`);
  const early = await health(['profile', 'create', 'x']);
  check('commands refuse before init (exit 4)', early.code === 4 && early.stderr.includes('dsh health init'), `exit ${early.code}`);
  const usage = await health(['copilot']);
  check('health copilot without a question explains itself (exit 2)', usage.code === 2 && usage.stdout.includes('Usage: dsh health copilot'), `exit ${usage.code}`);
  const help = await health(['help', 'backup']);
  check('health help <group>', help.code === 0 && help.stdout.includes('dsh health backup export'), `exit ${help.code}`);
  const passphrase = 'isolated check passphrase 42';
  const init = await health(['--json', 'init', '--passphrase-stdin'], `${passphrase}\n`);
  let words = 0;
  try {
    words = JSON.parse(init.stdout).mnemonic24Words.split(' ').length;
  } catch {
    /* reported below */
  }
  check('health init --passphrase-stdin creates the vault (24 words)', init.code === 0 && words === 24, `exit ${init.code}, ${words} words`);
  const create = await health(['profile', 'create', 'Alice', '--passphrase-stdin'], `${passphrase}\n`);
  check('health profile create (blocked until the words are verified)', create.code === 1 && create.stderr.includes('recovery words'), `exit ${create.code}`);
  const bare = await dshRun(['--profile', 'lifemesh-cli'], '');
  const both = `${bare.stdout}\n${bare.stderr}`;
  check('a bare profile prints its usage', bare.code === 2 && both.includes('usage: dsh --profile lifemesh-cli'), `exit ${bare.code}`);
  const profileHelp = await dshRun(['--profile', 'lifemesh-cli', '--help'], '');
  check('the profile has its own --help', profileHelp.code === 0 && profileHelp.stdout.includes('usage: dsh --profile lifemesh-cli'), `exit ${profileHelp.code}`);

  // Every invocation is a fresh process, so the vault starts locked each time: commands that need it open
  // take the passphrase the same way init did.
  const unlocked = await health(['unlock', '--passphrase-stdin'], `${passphrase}\n`);
  check('health unlock --passphrase-stdin', unlocked.code === 0 && unlocked.stdout.includes('unlocked'), `exit ${unlocked.code}`);
  const recovery = JSON.parse(init.stdout).mnemonic24Words ?? '';
  const verified = await health(['mnemonic', 'verify', '--passphrase-stdin', '--mnemonic-stdin'], `${passphrase}\n${recovery}\n`);
  check('health mnemonic verify accepts all 24 words from stdin', verified.code === 0 && verified.stdout.includes('verified'), `exit ${verified.code}`);
  const created = await health(['--json', 'profile', 'create', 'Alice', '--passphrase-stdin'], `${passphrase}\n`);
  let profileId = '';
  try {
    profileId = String(JSON.parse(created.stdout).profileId ?? '');
  } catch {
    /* reported below */
  }
  check('health profile create (after the words are verified)', created.code === 0 && profileId.length > 0, `exit ${created.code}, id ${profileId || '-'}`);
  const listed = await health(['profile', 'list', '--passphrase-stdin'], `${passphrase}\n`);
  check('health profile list names it', listed.code === 0 && listed.stdout.includes('Alice'), `exit ${listed.code}`);
  const locked = await health(['--json', 'status'], '');
  check('a fresh process finds the vault locked and says so', locked.code === 0 && locked.stdout.includes('"locked"'), `exit ${locked.code}`);

  // A copilot question opens the vault with the passphrase and reaches the same driver.
  const question = await health(['copilot', 'How is my LDL trend?', '--passphrase-stdin'], `${passphrase}\n`);
  const questionOut = `${question.stdout}\n${question.stderr}`;
  check(
    'health copilot "<question>" opens the vault and reaches the one-shot driver',
    question.code === 1 && /MISSING_CREDENTIAL|no API key|waiting for a model service/i.test(questionOut) && !/load failure|did not activate|vault is locked/i.test(questionOut),
    `exit ${question.code}: ${(questionOut.match(/dsh: (?!all_proxy)[^\n]*/) ?? [''])[0].slice(0, 120)}`,
  );
  // A plain task goes to the shipped one-shot driver. The isolated profile has no credential, so the driver's
  // own turn fails at the model call — which is the proof it ran, as opposed to a load failure.
  const task = await dshRun(['--profile', 'lifemesh-cli', 'say hello'], '');
  const taskOut = `${task.stdout}\n${task.stderr}`;
  check(
    'a plain task reaches the shipped one-shot driver',
    task.code === 1 && /MISSING_CREDENTIAL|waiting for a model service|no API key/i.test(taskOut) && !/load failure|did not activate/.test(taskOut),
    `exit ${task.code}: ${(taskOut.match(/dsh: [^\n]*/) ?? [''])[0].slice(0, 120)}`,
  );
}

// ---- main ---------------------------------------------------------------------------------------------------------

process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});

let fatal;
try {
  const found = await run(dsh, ['--version'], { env }).catch((error) => error);
  if (found instanceof Error) throw new Error(`cannot run "${dsh}": ${found.message.split('\n')[0]} — pass --dsh <path> or set DSH_BIN`);
  dshVersion = found.stdout.trim();
  process.stdout.write(`LifeMesh × ${dshVersion}  ·  DSH_HOME=${home}  ·  checkout=${repo}\n`);
  if (wantWeb) await checkWeb();
  if (wantCli) await checkCli();
} catch (error) {
  fatal = error;
  process.stdout.write(`\n✗ aborted: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
} finally {
  cleanup();
}

const failed = results.filter((result) => !result.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed${dshVersion ? ` against ${dshVersion}` : ''}.\n`);
if (fatal) process.stdout.write('Nothing under your own dsh home was read or changed.\n');
process.exit(fatal || failed.length ? 1 : 0);
