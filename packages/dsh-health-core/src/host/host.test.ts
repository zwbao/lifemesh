import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { classifyEndpoint, endpointBaseUrl, isLocalEndpoint, providerKey } from './endpoint.ts';
import { blobPath, dataPaths, ensureDataDirs, resolveDataDir } from './paths.ts';
import { HttpError, requestRejection, registerJsonRoute, registerSseRoute, type JsonRoute } from './routes.ts';
import { probeNetworkIsolation, networkIsolation, processGroupRssBytes, runIsolated, sandboxEnv, SandboxIsolationError } from './sandbox.ts';
import { requireUnlocked, sessionKeyOf, ToolFailure } from './tools.ts';

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lifemesh-core-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

describe('data paths', () => {
  it('resolves LIFEMESH_DATA_DIR, then DSH_HOME, then ~/.dsh', () => {
    expect(resolveDataDir({ LIFEMESH_DATA_DIR: '/tmp/x', DSH_HOME: '/tmp/dsh' })).toBe('/tmp/x');
    expect(resolveDataDir({ DSH_HOME: '/tmp/dsh' })).toBe(path.join('/tmp/dsh', 'lifemesh'));
    expect(resolveDataDir({ DSH_HOME: '   ' })).toBe(path.join(os.homedir(), '.dsh', 'lifemesh'));
  });

  it('shards blob paths by the first two hex digits and rejects other keys', () => {
    expect(blobPath('/v/blobs', 'a'.repeat(64))).toBe(path.join('/v/blobs', 'aa', `${'a'.repeat(64)}.lmenc`));
    expect(() => blobPath('/v/blobs', 'nothex')).toThrow(/SHA-256/);
  });

  it('creates the directory tree owner-only', async () => {
    const root = await tempDir();
    const paths = dataPaths(path.join(root, 'vault'));
    await ensureDataDirs(paths);
    for (const dir of [paths.blobs, paths.tiledb, paths.runtime, paths.sidecar]) {
      expect(((await stat(dir)).mode & 0o777).toString(8)).toBe('700');
    }
    expect(paths.sidecarSocket.endsWith(path.join('runtime', 'sidecar', 'rpc.sock'))).toBe(true);
  });
});

describe('endpoint classification', () => {
  it('normalises provider route keys', () => {
    expect(providerKey('llm-deepseek')).toBe('deepseek');
    expect(providerKey('pi-ai/Ollama')).toBe('ollama');
    expect(providerKey('LM Studio')).toBe('lmstudio');
  });

  it('treats only loopback as local by default', () => {
    expect(isLocalEndpoint('http://127.0.0.1:11434')).toBe(true);
    expect(isLocalEndpoint('http://localhost:1234/v1')).toBe(true);
    expect(isLocalEndpoint('http://[::1]:8080/v1')).toBe(true);
    expect(isLocalEndpoint('http://192.168.1.20:11434')).toBe(false);
    expect(isLocalEndpoint('http://192.168.1.20:11434', { trustPrivateNetwork: true })).toBe(true);
    expect(isLocalEndpoint('https://api.deepseek.com')).toBe(false);
    expect(isLocalEndpoint(undefined)).toBe(false);
    expect(isLocalEndpoint('not a url')).toBe(false);
  });

  function fakeCtx(configurable: Array<{ provider: string; settingsNs: string; settingsPath: string[] }>, sections: Record<string, unknown>): Context {
    // Host services are read through `ctx.get`: Cordis refuses a property access on a context that did not
    // declare the inject, and LifeMesh plugins never declare `llm` or `settings`.
    const services: Record<string, unknown> = {
      llm: { listConfigurableProviders: () => configurable },
      settings: { get: (ns: string) => sections[ns] },
    };
    return { ...services, get: (name: string) => services[name] } as unknown as Context;
  }

  it('reads the base URL from the adapter settings and classifies accordingly', () => {
    const ctx = fakeCtx(
      [
        { provider: 'ollama', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'ollama'] },
        { provider: 'openrouter/ollama', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openrouter'] },
      ],
      {
        'llm-pi-ai': {
          providers: {
            ollama: { baseURL: 'http://127.0.0.1:11434' },
            openrouter: { baseURL: 'https://openrouter.ai/api/v1', apiKeyEnv: 'X' },
          },
        },
      },
    );
    expect(endpointBaseUrl(ctx, 'pi-ai/ollama')).toBe('http://127.0.0.1:11434');
    expect(classifyEndpoint(ctx, { provider: 'pi-ai/ollama', model: 'qwen3:8b' })).toMatchObject({ local: true, endpoint: 'http://127.0.0.1:11434' });
    expect(classifyEndpoint(ctx, { provider: 'openrouter/ollama', model: 'x' })).toMatchObject({ local: false, endpoint: 'https://openrouter.ai/api/v1' });
  });

  it('falls back to known runtime defaults and otherwise fails closed', () => {
    const ctx = fakeCtx([], {});
    expect(classifyEndpoint(ctx, { provider: 'deepseek', model: 'deepseek-chat' })).toMatchObject({ local: false, endpoint: 'https://api.deepseek.com' });
    expect(classifyEndpoint(ctx, { provider: 'lmstudio', model: 'qwen' })).toMatchObject({ local: true, endpoint: 'http://127.0.0.1:1234/v1' });
    const unknown = classifyEndpoint(ctx, { provider: 'some-gateway', model: 'm' });
    expect(unknown.local).toBe(false);
    expect(unknown.reason).toMatch(/remote/);
  });
});

class FakeResponse extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  writeHead(status: number, headers: Record<string, string> = {}): void {
    this.status = status;
    this.headers = headers;
  }
  write(chunk: Buffer | string): boolean {
    this.chunks.push(chunk.toString());
    return true;
  }
  end(chunk?: string): void {
    if (chunk) this.chunks.push(chunk);
    this.emit('finish');
  }
  get body(): string {
    return this.chunks.join('');
  }
}

const localBrowser = (req: Incoming, remote = false) => Object.assign(req, {
  socket: { remoteAddress: remote ? '192.0.2.7' : '127.0.0.1' },
  headers: { ...req.headers, host: 'localhost', origin: 'http://localhost', 'sec-fetch-site': 'same-origin' },
});

function fakeWebContext(rejection: 401 | 403 | undefined, route: JsonRoute): { ctx: Context; run: (method: string, body?: string, contentType?: string, remote?: boolean) => Promise<FakeResponse> } {
  let registered: { handler: (req: Incoming, res: FakeResponse) => Promise<void> } | undefined;
  const ctx = {
    webServer: { register: (r: typeof registered) => (registered = r) as never },
    connection: { requestRejection: () => rejection },
    logger: () => ({ warn: () => undefined }),
  } as unknown as Context;
  registerJsonRoute(ctx, route);
  return {
    ctx,
    run: async (method, body, contentType = 'application/json', remote = false) => {
      const req = Readable.from(body ? [Buffer.from(body)] : []) as unknown as Incoming;
      req.method = method;
      req.url = route.path;
      req.headers = body ? { 'content-type': contentType } : {};
      const res = new FakeResponse();
      await registered!.handler(localBrowser(req, remote), res as never);
      return res;
    },
  };
}
interface Incoming {
  method: string;
  url: string;
  headers: Record<string, string>;
  [Symbol.asyncIterator](): AsyncIterable<Buffer>;
}

describe('JSON routes', () => {
  const handler: JsonRoute['handler'] = (req) => (req.method === 'POST' ? { echoed: req.body } : { ok: true, q: req.query.get('x') });

  it('refuses unauthenticated callers before touching the body', async () => {
    const { run } = fakeWebContext(401, { path: '/api/lifemesh/x', methods: ['GET', 'POST'], handler });
    const res = await run('POST', '{"a":1}');
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).error.code).toBe('unauthorized');
  });

  it('answers 405 / 415 / 400 for wrong method, media type and malformed JSON', async () => {
    const { run } = fakeWebContext(undefined, { path: '/api/lifemesh/x', methods: ['GET', 'POST'], handler });
    expect((await run('DELETE')).status).toBe(405);
    expect((await run('POST', 'a=1', 'application/x-www-form-urlencoded')).status).toBe(415);
    expect((await run('POST', '{bad')).status).toBe(400);
  });

  it('passes the parsed body and query to the handler and returns JSON with no-store', async () => {
    const { run } = fakeWebContext(undefined, { path: '/api/lifemesh/x', methods: ['GET', 'POST'], handler });
    const get = await run('GET');
    expect(get.status).toBe(200);
    expect(JSON.parse(get.body)).toEqual({ ok: true, q: null });
    expect(get.headers['cache-control']).toBe('no-store');
    const post = await run('POST', '{"hello":"world"}');
    expect(JSON.parse(post.body)).toEqual({ echoed: { hello: 'world' } });
  });

  it('maps HttpError status codes and hides internals behind 500', async () => {
    const { run } = fakeWebContext(undefined, {
      path: '/p',
      methods: ['GET'],
      handler: () => {
        throw new HttpError(409, 'conflict', 'state_conflict');
      },
    });
    const res = await run('GET');
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: { code: 'state_conflict', message: 'conflict' } });
  });

  it('answers a locked vault with 423 and keeps unexpected errors hidden', async () => {
    class VaultError extends Error {
      readonly code: string;
      constructor(message: string, code: string) {
        super(message);
        this.code = code;
        this.name = 'VaultError';
      }
    }
    const locked = fakeWebContext(undefined, { path: '/p', methods: ['GET'], handler: () => {
      throw new ToolFailure('The LifeMesh vault is locked.', 'vault_locked');
    } });
    expect((await locked.run('GET')).status).toBe(423);
    expect(JSON.parse((await locked.run('GET')).body)).toEqual({ error: { code: 'vault_locked', message: 'The LifeMesh vault is locked.' } });

    const missing = fakeWebContext(undefined, { path: '/p', methods: ['GET'], handler: () => {
      throw new VaultError('profile p does not exist', 'profile_not_found');
    } });
    const res = await missing.run('GET');
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: { code: 'profile_not_found', message: 'profile p does not exist' } });

    const broken = fakeWebContext(undefined, { path: '/p', methods: ['GET'], handler: () => {
      throw new Error('secret internals');
    } });
    const hidden = await broken.run('GET');
    expect(hidden.status).toBe(500);
    expect(JSON.parse(hidden.body)).toEqual({ error: { code: 'internal_error', message: 'Internal error' } });
  });

  it('denies non-local reads and mutations even with a host session, before JSON parsing', async () => {
    let calls = 0;
    const target = fakeWebContext(undefined, {
      path: '/api/lifemesh/ui/status', methods: ['GET','POST'], handler: async () => ++calls,
    });
    expect((await target.run('GET', undefined, undefined, true)).status).toBe(403);
    expect((await target.run('POST', 'unparseable', undefined, true)).status).toBe(403);
    expect(calls).toBe(0);
    expect((await target.run('GET')).status).toBe(200);
    expect(calls).toBe(1);
  });

  it('starts an SSE stream that is closed when the client disconnects', async () => {
    let registered: { handler: (req: Incoming, res: FakeResponse) => Promise<void> } | undefined;
    const ctx = { webServer: { register: (r: typeof registered) => (registered = r) as never }, connection: { requestRejection: () => undefined } } as unknown as Context;
    registerSseRoute(ctx, '/sse', (_req, sse) => sse.write('tick', { n: 1 }));
    const req = Readable.from([]) as unknown as Incoming & EventEmitter;
    req.method = 'GET';
    req.url = '/sse';
    req.headers = {};
    const res = new FakeResponse();
    const offDevice = new FakeResponse();
    await registered!.handler(localBrowser(req, true), offDevice);
    expect(offDevice.status).toBe(403);
    expect(offDevice.body).toEqual('');
    await registered!.handler(localBrowser(req), res as never);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    expect(res.body).toContain('event: tick');
    expect(res.body).toContain('"n":1');
  });
});

describe('network-isolated sandbox', () => {
  it('selects a backend per platform and available binaries', () => {
    expect(networkIsolation('darwin', new Set()).backend).toBe('seatbelt');
    expect(networkIsolation('darwin').prefix).toEqual(['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny network*)']);
    expect(networkIsolation('linux', new Set(['bwrap'])).backend).toBe('bwrap');
    expect(networkIsolation('linux', new Set(['unshare'])).backend).toBe('unshare');
    expect(networkIsolation('linux', new Set()).backend).toBe('none');
    expect(networkIsolation('win32').backend).toBe('none');
  });

  it('scrubs the environment to a minimal, credential-free set', () => {
    const env = sandboxEnv('/w', { HOME:'/private', NODE_OPTIONS:'unsafe', DSH_TOKEN:'secret', PYTHONPATH:'/tmp/input', TMPDIR:'/w/out' });
    expect(env).toMatchObject({ HOME: '/w', TMPDIR: '/w/out' });
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.PYTHONPATH).toBeUndefined();
    expect(Object.keys(env).some((k) => /KEY|TOKEN|SECRET|DSH_/.test(k))).toBe(false);
  });

  it.skipIf(process.platform !== 'darwin')('denies network access to a real process and reports it', async () => {
    const cwd = await tempDir();
    const out = path.join(cwd, 'out');
    await ensureDataDirs(dataPaths(cwd));
    const result = await runIsolated(undefined, {
      argv: [process.execPath, '-e', "fetch('http://127.0.0.1:30021/').then(()=>console.log('REACHABLE'),(e)=>{console.log('BLOCKED:'+e.name);process.exit(7)})"],
      cwd,
      outputDir: out,
      isolation: networkIsolation(),
    });
    expect(result.networkVerified).toBe(true);
    expect(result.exitCode).toBe(7);
    expect(result.stdout).toContain('BLOCKED');
    expect(result.network.backend).toBe('seatbelt');
    const plain = await runIsolated(undefined, { argv: [process.execPath, '-e', "console.log('hello from sandbox')"], cwd, outputDir: out, isolation: networkIsolation() });
    expect(plain.fileEnforcement).toBe('none');
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout.trim()).toBe('hello from sandbox');
    // The seatbelt layer only removes the network; the output directory stays writable (file confinement is dsh's layer).
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, 'note.txt'), 'ok');
    expect((await stat(path.join(out, 'note.txt'))).isFile()).toBe(true);
  }, 60_000);

  it('distinguishes missing, failed and unrestricted runners from an actual denial', () => {
    for (const prefix of [['/missing/lm-runner'], ['/usr/bin/false'], ['/usr/bin/true'],
      ['/usr/bin/sandbox-exec','-p','(version 1)(allow default)(deny network*)(allow network*)'],
      ['/usr/bin/sandbox-exec','-p','(version 1)(deny network*)(invalid)']])
      expect(probeNetworkIsolation({backend:'seatbelt',prefix,detail:'no proof'})).toBe(false);
  });
  it('refuses to run when isolation cannot be proven', async () => {
    await expect(runIsolated(undefined, { argv: ['true'], cwd: '/', outputDir: '/', isolation: { backend: 'none', prefix: [], detail: 'none' } })).rejects.toBeInstanceOf(SandboxIsolationError);
  });

  it('enforces wall-clock and memory ceilings', async () => {
    const cwd = await tempDir();
    const isolation = networkIsolation();
    const slow = await runIsolated(undefined, { argv: [process.execPath, '-e', 'setTimeout(() => console.log("late"), 8000)'], cwd, outputDir: path.join(cwd, 'out'), timeoutMs: 400, isolation });
    expect(slow.timedOut).toBe(true);
    expect(slow.durationMs).toBeLessThan(8000);
    const hog = await runIsolated(undefined, {
      argv: [process.execPath, '-e', "const a=[];for(;;)a.push(new Array(1_000_000).fill(1.5));"],
      cwd,
      outputDir: path.join(cwd, 'out'),
      memoryBytes: 300 * 1024 * 1024,
      timeoutMs: 30_000,
      isolation,
    });
    expect(hog.memoryExceeded).toBe(true);
    expect(hog.exitCode).not.toBe(0);
  }, 60_000);

  it('measures process-group memory', async () => {
    // A detached child leads its own process group, so pid === pgid.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { detached: true, stdio: 'ignore' });
    try {
      const rss = await processGroupRssBytes(child.pid!, process.platform);
      if (process.platform === 'darwin' || process.platform === 'linux') expect(rss).toBeGreaterThan(0);
    } finally {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  });
});

describe('tool helpers', () => {
  it('derives the session key and the locked failure', () => {
    expect(sessionKeyOf({ agent: { session: { id: 's1' } } } as never)).toBe('s1');
    expect(sessionKeyOf({} as never)).toBeUndefined();
    expect(() => requireUnlocked(true, 'health_query_labs_trend')).toThrow(ToolFailure);
    expect(() => requireUnlocked(false)).not.toThrow();
  });
});

describe('DSH host admission', () => {
  const req = { headers: { host: '127.0.0.1:9001' } } as import('node:http').IncomingMessage;
  const check = (connection: unknown) => requestRejection({ connection } as Context, req);
  it('respects legacy rejections and requires a host-authenticated peer on 0.3', () => {
    expect(check({ requestRejection: () => undefined })).toBeUndefined();
    expect(check({ requestRejection: () => 401 })).toBe(401);
    expect(check({ admit: (r: unknown) => r === req ? { peer: {} } : { rejection: 403 } })).toBeUndefined();
    for (const rejection of [401,403,503]) expect(check({ admit: () => ({ rejection }) })).toBe(rejection);
  });
  it('denies missing, broken or ambiguous host authentication', () => {
    for (const host of [undefined, {}, { admit: () => ({}) }, { admit: () => ({ peer: null }) },
      { admit: () => ({ peer: {}, rejection: 403 }) }, { admit() { throw Error('down'); } }]) expect(check(host)).toBeGreaterThanOrEqual(400);
  });
});
