import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { dataPaths } from '../host/paths.ts';
import { RPC_ERROR_CODES, SidecarClient, SidecarError } from './client.ts';
import { defaultSidecarPackageDir, SidecarManager, SidecarUnavailableError } from './manager.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempPaths(): Promise<ReturnType<typeof dataPaths>> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lifemesh-sidecar-'));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dataPaths(root);
}

/** A tiny JSON-RPC echo server on a Unix socket. */
async function fakeSidecar(socketPath: string, answer: (method: string, params: unknown) => unknown = (method, params) => ({ echo: method, params })): Promise<{ server: Server; calls: Array<{ jsonrpc: string; id: number; method: string; params: unknown }> }> {
  const calls: Array<{ jsonrpc: string; id: number; method: string; params: unknown }> = [];
  await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const server = createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (text) => {
      buffer += text;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim()) {
          const request = JSON.parse(line) as { jsonrpc: string; id: number; method: string; params: unknown };
          calls.push(request);
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: answer(request.method, request.params) })}\n`);
        }
        newline = buffer.indexOf('\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { server, calls };
}

describe('SidecarClient', () => {
  it('parses framed lines, including lines split across chunks and several per chunk', async () => {
    const readable = new PassThrough();
    const client = SidecarClient.fromReadable('/tmp/x.sock', readable);
    const result = new Promise((resolve) => {
      void client.call('system.ping', { a: 1 }).then(resolve);
      void client.call('system.capabilities').then(resolve);
    });
    const first = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pong: true } });
    const second = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: 1 } });
    const wire = `${first}\n${second}\n`;
    readable.write(wire.slice(0, 20));
    readable.write(wire.slice(20));
    expect(await result).toEqual({ pong: true });
  });

  it('delivers progress notifications and rejects on JSON-RPC errors', async () => {
    const readable = new PassThrough();
    const client = SidecarClient.fromReadable('/tmp/x.sock', readable);
    const progress: number[] = [];
    const call = client.call('omics.index_vcf_to_tiledb', {}, { onProgress: (p) => progress.push(p.progress) });
    readable.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'progress', params: { id: 1, progress: 0.5, message: 'half' } })}\n`);
    readable.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { kind: 'log' } })}\n`);
    readable.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'done' })}\n`);
    await expect(call).resolves.toBe('done');
    expect(progress).toEqual([0.5]);
    const failing = client.call('research.run_pharmcat');
    readable.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'VCF has no sample' } })}\n`);
    await expect(failing).rejects.toMatchObject({ name: 'SidecarError', code: -32000, message: 'VCF has no sample', method: 'research.run_pharmcat' });
  });

  it('times out and follows abort signals', async () => {
    const readable = new PassThrough();
    const client = SidecarClient.fromReadable('/tmp/x.sock', readable, { defaultTimeoutMs: 50 });
    await expect(client.call('slow')).rejects.toMatchObject({ name: 'SidecarError', code: RPC_ERROR_CODES.internalError, message: /timed out/ });
    const controller = new AbortController();
    const aborted = client.call('x', {}, { signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ message: /aborted/ });
  });

  it('talks to a real Unix socket', async () => {
    const paths = await tempPaths();
    const server = await fakeSidecar(paths.sidecarSocket, (method) => (method === 'system.ping' ? { pong: true, version: 'test' } : { echo: method }));
    const client = new SidecarClient(paths.sidecarSocket);
    await client.connect();
    expect(client.connected).toBe(true);
    await expect(client.call('system.ping')).resolves.toEqual({ pong: true, version: 'test' });
    expect(server.calls[0]).toMatchObject({ jsonrpc: '2.0', id: 1, method: 'system.ping', params: {} });
    client.close();
    expect(client.connected).toBe(false);
  });

  it('rejects when nothing listens on the socket', async () => {
    const paths = await tempPaths();
    const client = new SidecarClient(paths.sidecarSocket, { connectTimeoutMs: 500 });
    await expect(client.connect()).rejects.toMatchObject({ name: 'SidecarError' });
  });
});

class FakeChild extends EventEmitter {
  pid = 4242;
  exitCode: number | null = null;
  killed = false;
  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true;
    this.exitCode = signal === 'SIGKILL' ? null : 0;
    setImmediate(() => this.emit('exit', 0, signal ?? null));
    return true;
  }
}

describe('SidecarManager', () => {
  it('isolates long UTF-8 RPC paths and removes the private temp directory on shutdown', async () => {
    const paths = dataPaths(path.join((await tempPaths()).root, '资料'.repeat(22)));
    let socket = '';
    let mode = 0;
    const manager = new SidecarManager({
      paths, python: '/fake/python', startupTimeoutMs: 1200,
      spawnImpl: ((_command: string, args: string[]) => {
        socket = args[args.indexOf('--socket') + 1]!;
        const fake = new FakeChild();
        void stat(path.dirname(socket)).then(s => {
          mode = s.mode & 0o777;
          fake.exitCode = 1;
          fake.emit('exit', 1, null);
        });
        return fake;
      }) as never,
    });
    cleanups.push(() => manager.shutdown());
    await expect(manager.ready()).rejects.toThrow('sidecar exited');
    expect(socket).toMatch(/^\/tmp\/lm-rpc-[^/]+\/rpc\.sock$/);
    expect(mode).toBe(0o700);
    await manager.shutdown();
    await expect(stat(path.dirname(socket))).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('spawns the sidecar, pings it, proxies typed calls and shuts it down', async () => {
    const paths = await tempPaths();
    const server = await fakeSidecar(paths.sidecarSocket, (method, params) => (method === 'system.ping' ? { pong: true } : method === 'system.capabilities' ? { python: '3.12', methods: Object.keys(params as object) } : { done: true }));
    const spawned: Array<{ command: string; args: string[] }> = [];
    const fake = new FakeChild();
    const manager = new SidecarManager({
      paths,
      python: '/fake/venv/bin/python',
      idleShutdownMs: 0,
      spawnImpl: ((command: string, args: string[]) => {
        spawned.push({ command, args });
        return fake;
      }) as never,
    });
    cleanups.push(() => manager.shutdown());
    expect(manager.isRunning()).toBe(false);
    await expect(manager.capabilities()).resolves.toEqual({ python: '3.12', methods: [] });
    expect(spawned[0]).toEqual({ command: '/fake/venv/bin/python', args: ['-m', 'lifemesh_sidecar.rpc_server', '--socket', paths.sidecarSocket, '--data-dir', paths.root] });
    expect(manager.isRunning()).toBe(true);
    expect(await manager.interpreterPath()).toBe('/fake/venv/bin/python');
    // ready() reuses the cached capabilities instead of asking again.
    expect(await manager.ready()).toEqual({ python: '3.12', methods: [] });
    expect(server.calls.map((c) => c.method)).toEqual(['system.ping', 'system.capabilities']);
    await expect(manager.call('research.audit_script', { code: 'print(1)', language: 'python' })).resolves.toEqual({ done: true });
    expect(server.calls.at(-1)).toMatchObject({ method: 'research.audit_script', params: { code: 'print(1)', language: 'python' } });
    await manager.shutdown();
    expect(manager.isRunning()).toBe(false);
    expect(fake.killed).toBe(true);
  });

  it('fails with a clear error when the process never answers', async () => {
    const paths = await tempPaths();
    const fake = new FakeChild();
    const manager = new SidecarManager({ paths, python: '/fake/python', startupTimeoutMs: 900, spawnImpl: (() => fake) as never });
    cleanups.push(() => manager.shutdown());
    await expect(manager.call('system.ping', {})).rejects.toBeInstanceOf(SidecarUnavailableError);
    expect(fake.killed).toBe(true);
  });

  it('stops after a crash loop instead of relaunching forever', async () => {
    const paths = await tempPaths();
    const server = await fakeSidecar(paths.sidecarSocket);
    const processes: FakeChild[] = [];
    const manager = new SidecarManager({
      paths,
      python: '/fake/python',
      idleShutdownMs: 0,
      spawnImpl: (() => {
        const child = new FakeChild();
        processes.push(child);
        // The first process answers; every later one is dead on arrival.
        if (processes.length > 1) {
          child.exitCode = 2;
          setImmediate(() => child.emit('exit', 2, null));
        }
        return child;
      }) as never,
    });
    cleanups.push(() => manager.shutdown());
    await manager.call('system.ping', {});
    expect(processes).toHaveLength(1);
    processes[0]!.exitCode = 1;
    processes[0]!.emit('exit', 1, null);
    expect(manager.isRunning()).toBe(false);
    for (let attempt = 0; attempt < 3; attempt++) {
      // Every call relaunches once; each fresh process crashes before answering.
      await expect(manager.call('system.ping', {})).rejects.toBeInstanceOf(SidecarUnavailableError);
    }
    const launches = processes.length;
    await expect(manager.call('system.ping', {})).rejects.toThrow(/crashed 3 times/);
    expect(processes.length).toBe(launches);
    expect(server.server.listening).toBe(true);
  });

  it('finds the sidecar package directory from the repository layout', () => {
    const here = path.dirname(new URL(import.meta.url).pathname);
    expect(defaultSidecarPackageDir(here, {})).toBe(path.resolve(here, '../../../../sidecar/lifemesh-bio-sidecar'));
    expect(defaultSidecarPackageDir('/nonexistent', { LIFEMESH_SIDECAR_DIR: '/custom/sidecar' })).toBe('/custom/sidecar');
    expect(defaultSidecarPackageDir('/', {})).toBeUndefined();
  });
});
