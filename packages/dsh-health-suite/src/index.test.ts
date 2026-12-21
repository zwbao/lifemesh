/**
 * The aggregate entry loaded the way dsh loads it: the web server arrives AFTER the suite (as a Loader row
 * that mounts later would), so the routes must appear on their own. Every child service is provided, the
 * UI app and the facade are reachable, `disabled` skips children, and disposal unmounts everything.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import suite, { CHILDREN, Config, type SuiteConfig } from './index.ts';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
type Handler = (req: unknown, res: unknown) => Promise<void> | void;

describe('the LifeMesh suite plugin', () => {
  let root: string;
  let ctx: Context;
  let fiber: { dispose(): Promise<void> };
  const routes = new Map<string, Handler>();
  const disposers: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-suite-'));
    process.env.LIFEMESH_DATA_DIR = root;
    await ensureDataDirs(dataPaths(root));
    ctx = new Context();
    const promptFiber = ctx.plugin(SystemPrompt);
    await promptFiber;
    const toolsFiber = ctx.plugin(ToolRuntime);
    await toolsFiber;
    disposers.push(() => toolsFiber.dispose(), () => promptFiber.dispose());
    // The suite first — no web server anywhere yet, exactly like a profile row that precedes the web server.
    fiber = ctx.plugin(suite, Config({ dataDir: root, matcher: { autoSync: false }, privacy: { autoCount: false, autoReconcile: false } } as unknown as SuiteConfig));
    await fiber;
    disposers.push(() => fiber.dispose());
  }, 60_000);

  afterAll(async () => {
    for (const disposer of disposers.reverse()) await disposer();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    delete process.env.LIFEMESH_DATA_DIR;
  });

  it('provides every child service without any web server', () => {
    for (const service of ['healthVault', 'healthSidecar', 'healthOmics', 'healthIngest', 'healthFirewall', 'healthPrivacyFirewall', 'healthCopilot', 'healthResearch', 'healthMatcher', 'healthPrivacy', 'healthUi']) {
      expect(ctx.get(service as never), service).not.toBeUndefined();
    }
    // One firewall under both names: the PRD's (docs/05 §2), which the privacy exchange reads, and the alias.
    expect(ctx.get('healthFirewall')).toBe(ctx.get('healthPrivacyFirewall'));
    expect(routes.size).toBe(0);
  });

  it('registers its routes by itself once the web server and connection fence mount later', async () => {
    disposers.push(
      ctx.provide('webServer', {
        register: (route: { kind: string; path: string; handler: Handler }) => {
          routes.set(route.path, route.handler);
          return () => routes.delete(route.path);
        },
      } as never),
      ctx.provide('connection', { requestRejection: () => undefined } as never),
    );
    // `ctx.inject` runs the body asynchronously once both services exist.
    for (let i = 0; i < 50 && routes.size === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const paths = [...routes.keys()].sort();
    expect(paths).toContain('/lifemesh');
    expect(paths).toEqual(expect.arrayContaining(['/api/lifemesh/ui/manifest', '/api/lifemesh/ui/status', '/api/lifemesh/match/status', '/api/lifemesh/privacy/status', '/api/lifemesh/research/runs', '/api/lifemesh/copilot/firewall']));
    // One registration per path: the dsh web server refuses duplicates, so children must not overlap.
    expect(new Set(paths).size).toBe(paths.length);
    const manifest = routes.get('/api/lifemesh/ui/manifest')!;
    let status = 0;
    let body = '';
    const res = { writeHead(code: number) {
      status = code;
    }, write(chunk: Buffer) {
      body += chunk.toString();
      return true;
    }, end(chunk?: Buffer) {
      if (chunk) body += chunk.toString();
    }, once() {}, on() {} };
    await manifest(Object.assign(Readable.from([]), { method: 'GET', url: '/api/lifemesh/ui/manifest', headers: {} }), res);
    for (let i = 0; i < 20 && !body; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ services: { ingest: true, omics: true, matcher: true, privacy: true, research: true, copilot: true, sidecar: true } });
    // The app itself is served under the prefix.
    let html = '';
    let appStatus = 0;
    await routes.get('/lifemesh')!(Object.assign(Readable.from([]), { method: 'GET', url: '/lifemesh/', headers: {} }), { writeHead(code: number) {
      appStatus = code;
    }, write(chunk: Buffer) {
      html += chunk.toString();
      return true;
    }, end(chunk?: Buffer) {
      if (chunk) html += chunk.toString();
    }, once() {}, on() {} });
    expect(appStatus).toBe(200);
    expect(html).toContain('<title>LifeMesh</title>');
  });

  it('lists its eight children in dependency order and ships a browser half that matches the UI bundle', async () => {
    expect(CHILDREN.map(([key]) => key)).toEqual(['vault', 'omics', 'ingest', 'copilot', 'research', 'matcher', 'privacy', 'ui']);
    const pkg = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))) as { dsh?: { client?: { platform?: string; inject?: string[] } }; exports: Record<string, string> };
    expect(pkg.dsh?.client).toMatchObject({ platform: 'web' });
    expect(pkg.exports['./client']).toBe('./src/client.js');
    const uiBundle = await import('node:fs').then((fs) => fs.readFileSync(new URL('../../dsh-health-ui/src/client.js', import.meta.url), 'utf8'));
    const suiteBundle = await import('node:fs').then((fs) => fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8'));
    // What scripts/gen-suite-client.mjs would write now: the UI bundle with the suite's module id.
    const expected = `/**\n * GENERATED from packages/dsh-health-ui/src/client.js by scripts/gen-suite-client.mjs — do not edit.\n * The browser half of @lifemesh/dsh-health-suite is the LifeMesh UI's bundle registered under the suite's id.\n */\n${uiBundle.replaceAll('"@lifemesh/dsh-health-ui"', '"@lifemesh/dsh-health-suite"')}`;
    expect(suiteBundle).toBe(expected);
  });

  it('unmounts every child when the suite is disposed', async () => {
    await fiber.dispose();
    for (const service of ['healthVault', 'healthOmics', 'healthIngest', 'healthMatcher', 'healthPrivacy', 'healthUi']) expect(ctx.get(service as never), service).toBeUndefined();
    for (let i = 0; i < 50 && routes.size > 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(routes.size).toBe(0);
  });

  it('skips the children named in `disabled`', async () => {
    const other = new Context();
    const promptFiber = other.plugin(SystemPrompt);
    await promptFiber;
    const toolsFiber = other.plugin(ToolRuntime);
    await toolsFiber;
    const partial = other.plugin(suite, Config({ dataDir: root, disabled: ['ingest', 'matcher', 'privacy', 'ui'] } as unknown as SuiteConfig));
    await partial;
    try {
      expect(other.get('healthVault')).not.toBeUndefined();
      expect(other.get('healthOmics')).not.toBeUndefined();
      for (const service of ['healthIngest', 'healthMatcher', 'healthPrivacy', 'healthUi']) expect(other.get(service as never), service).toBeUndefined();
    } finally {
      await partial.dispose();
      await toolsFiber.dispose();
      await promptFiber.dispose();
    }
  });
});
