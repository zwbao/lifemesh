import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type JsonRouteRequest } from '@lifemesh/dsh-health-core/host';
import { buildUiRoutes } from './facade.ts';
import { BLOCK } from './transfer-storage.ts';
// @ts-expect-error The shipped ES module is plain JavaScript.
import { transferFile } from './web/transfer.js';

vi.mock('./web/language.js', () => ({ t: (zh: string) => zh }));

const disk = vi.hoisted(() => ({ full: false }));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, statfs: (dir: string) => disk.full ? { bsize: 4096, bavail: 1 } : fs.statfs(dir) };
});

const roots: string[] = [];
afterEach(async () => {
  disk.full = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 3 })));
});

type Body = Record<string, unknown>;
async function setup(prepare?: (tmp: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-upload-'));
  roots.push(root);
  const tmp = path.join(root, 'tmp');
  await prepare?.(tmp);
  let profile = 'self', unlocked = true;
  const listeners = new Set<() => void>();
  const vault = {
    localSession: {},
    isUnlocked: () => unlocked, getActiveProfileId: () => profile, statusDetail: () => ({}),
    on: (_event: string, fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    getIngestionJob: vi.fn(async () => ({ jobId: 'job', profileId: 'self', status: 'committed' })),
  };
  const ingest = {
    detectHintType: vi.fn(() => 'vcf'),
    ingestLocalPath: vi.fn(async (_profile: string, _target: string, _hint: string, _options: object) => ({ jobId: 'job', status: 'committed' })),
  };
  const route = buildUiRoutes({ vault: vault as never, ingest: ingest as never, appVersion: 'test', dataDir: root })
    .find(r => r.path.endsWith('/ingest/transfer'))!;
  const id = randomUUID();
  async function send(body: Body, peer = '127.0.0.1') {
    const host = '127.0.0.1:9999';
    return route.handler({
      request: { socket: { remoteAddress: peer } } as JsonRouteRequest['request'],
      method: 'POST', url: new URL('http://' + host), query: new URLSearchParams(),
      headers: new Headers({ host, origin: 'http://' + host, 'sec-fetch-site': 'same-origin' }),
      body: { profile_id: profile, id, ...body },
    });
  }
  return {
    tmp, id, route, vault, ingest, send,
    start: (extra: Body = {}) => send({ action: 'start', filename: '例子.vcf.gz', size: 4, hint: 'auto', ...extra }),
    async folders() { return (await readdir(tmp).catch(() => [])).filter(s => s.startsWith('lm-transfer-')); },
    switchTo(p: string) { profile = p; vault.localSession = {}; },
    lock() { unlocked = false; vault.localSession = {}; for (const fn of listeners) fn(); },
    unlock() { unlocked = true; vault.localSession = {}; },
  };
}
function chunk(bytes: Buffer, offset = 0) {
  return { action: 'chunk', offset, content_base64: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') };
}
const small = chunk(Buffer.from('test'));
const finish = { action: 'finish' };

describe('local resumable transfer', () => {
  it('requires an explicit same-origin active profile, rejects paths, arbitrary fields, table overflows and unlocked-epoch changes', async () => {
    const s = await setup();
    expect(s.route.maxBodyBytes).toBeLessThan(5 * 1024 ** 2);
    await expect(s.send({ action: 'start' }, '10.0.0.1')).rejects.toMatchObject({ code: 'local_request_required' });
    await expect(s.start({ profile_id: 'other' })).rejects.toMatchObject({ code: 'profile_changed' });
    for (const invalid of [{ profile_id: undefined }, { filename: '../out' }, { filename: 'C:\\untrusted.vcf' },
      { filename: 'note\u202e.jpg' }, { filename: '..' }, { size: -1 }, { size: '4' }, { size: 0.5 }, { size: 0 },
      { hint: 'untrusted' }, { passphrase: 'do not store' }, { path: '/tmp' }, { id: '../untrusted' }]) {
      await expect(s.start(invalid)).rejects.toMatchObject({ status: 400 });
    }
    await expect(s.start({ size: 1024 ** 4 })).rejects.toMatchObject({ status: 413 });
    await expect(s.start({ hint: 'measurement_table', size: 4 * 1024 ** 2 + 1, filename: 't.csv' })).rejects.toMatchObject({ code: 'table_too_large' });
    await expect(s.start({ hint: 'wearable', size: 64 * 1024 ** 2 + 1 })).rejects.toMatchObject({ code: 'wearable_too_large' });
    await expect(s.start({ filename: 'export.zip', size: 64 * 1024 ** 2 + 1 })).rejects.toMatchObject({ code: 'archive_too_large' });
    expect(await s.folders()).toHaveLength(0);
    await s.start();
    s.switchTo('other');
    s.switchTo('self');
    await expect(s.send(small)).rejects.toMatchObject({ code: 'transfer_expired' });
    await expect.poll(() => s.folders()).toHaveLength(0);
    expect(s.ingest.ingestLocalPath).not.toHaveBeenCalled();
  });

  it('rejects wrong positions, wrong bytes and early finish; retries exactly one block and finish idempotently', async () => {
    const s = await setup();
    const bytes = Buffer.alloc(BLOCK, 0x41);
    const first = chunk(bytes);
    const size = BLOCK + 4;
    await expect(s.start({ size })).resolves.toEqual({ offset: 0, chunkBytes: BLOCK });
    await expect(s.start({ size })).resolves.toEqual({ offset: 0, chunkBytes: BLOCK });
    await expect(s.start({ size, filename: 'other.pdf' })).rejects.toMatchObject({ status: 409 });
    await expect(s.send({ ...first, offset: -1 })).rejects.toMatchObject({ status: 400 });
    await expect(s.send({ ...first, offset: BLOCK })).rejects.toMatchObject({ code: 'transfer_offset' });
    await expect(s.send(small)).rejects.toMatchObject({ status: 400 });
    await expect(s.send({ ...first, sha256: small.sha256 })).rejects.toMatchObject({ code: 'transfer_checksum' });
    await expect(s.send(first)).resolves.toEqual({ offset: BLOCK });
    await expect(s.send(first)).resolves.toEqual({ offset: BLOCK });
    await expect(s.send(chunk(Buffer.alloc(BLOCK, 0x42)))).rejects.toMatchObject({ code: 'transfer_checksum' });
    await expect(s.send(finish)).rejects.toMatchObject({ code: 'transfer_incomplete' });
    await expect(s.send({ ...small, offset: BLOCK, content_base64: 'dGVzdA@@' })).rejects.toMatchObject({ code: 'transfer_checksum' });
    await expect(s.send({ ...small, offset: BLOCK })).resolves.toEqual({ offset: size });
    await expect(s.send(first)).rejects.toMatchObject({ code: 'transfer_offset' });
    const dir = path.join(s.tmp, (await s.folders())[0]!);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(await readdir(dir)).toEqual(['sealed']);
    expect((await stat(path.join(dir, 'sealed'))).mode & 0o777).toBe(0o600);
    expect((await readFile(path.join(dir, 'sealed'))).includes(bytes.subarray(0, 512))).toBe(false);
    s.ingest.ingestLocalPath.mockImplementationOnce(async (profile, target, hint, opts) => {
      expect([profile, hint, opts]).toEqual(['self', 'auto', { sourceFilename: '例子.vcf.gz' }]);
      expect(target).toBe(path.join(dir, 'input.vcf.gz'));
      expect((await stat(target)).mode & 0o777).toBe(0o600);
      expect(await readdir(dir)).toEqual(['input.vcf.gz']);
      expect((await readFile(target)).equals(Buffer.concat([bytes, Buffer.from('test')]))).toBe(true);
      return { jobId: 'job', status: 'committed' };
    });
    const results = await Promise.all([s.send(finish), s.send(finish)]);
    expect(results[0]).toEqual(results[1]);
    await expect(s.send(finish)).resolves.toMatchObject({ jobId: 'job', job: { profileId: 'self' } });
    expect(s.ingest.ingestLocalPath).toHaveBeenCalledTimes(1);
    expect(await s.folders()).toHaveLength(0);
    s.lock();
  });

  it('authenticates the staged bytes, fails closed on storage errors and removes plaintext even if ingest fails', async () => {
    const s = await setup();
    disk.full = true;
    await expect(s.start()).rejects.toMatchObject({ status: 507, code: 'insufficient_space' });
    disk.full = false;
    await s.start();
    await s.send(small);
    const file = await open(path.join(s.tmp, (await s.folders())[0]!, 'sealed'), 'r+');
    try {
      const b = Buffer.alloc(1);
      await file.read(b, 0, 1, 12);
      b[0] = b[0]! ^ 1;
      await file.write(b, 0, 1, 12);
    } finally { await file.close(); }
    await expect(s.send(finish)).rejects.toMatchObject({ code: 'transfer_damaged' });
    expect(s.ingest.ingestLocalPath).not.toHaveBeenCalled();
    await expect.poll(() => s.folders()).toHaveLength(0);
    await s.start();
    disk.full = true;
    await expect(s.send(small)).rejects.toMatchObject({ status: 507 });
    disk.full = false;
    expect(await s.folders()).toHaveLength(0);
    await s.start();
    await s.send(small);
    s.ingest.ingestLocalPath.mockRejectedValueOnce(new Error('/private/secret/ingest'));
    await expect(s.send(finish)).rejects.toMatchObject({ code: 'transfer_ingest', message: expect.not.stringContaining('secret') });
    expect(await s.folders()).toHaveLength(0);
  });

  it('purges abandoned work after 15 minutes and on cancellation or lock; limits simultaneous reservations', async () => {
    const s = await setup();
    const [opening, cancel] = await Promise.allSettled([s.start(), s.send({ action: 'cancel' })]);
    expect(opening).toMatchObject({ status: 'rejected', reason: { code: 'transfer_expired' } });
    expect(cancel).toMatchObject({ status: 'fulfilled', value: { cancelled: true } });
    expect(await s.folders()).toHaveLength(0);
    vi.useFakeTimers();
    await s.start();
    await s.send(small);
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 1);
    vi.useRealTimers();
    await expect(s.send(finish)).rejects.toMatchObject({ code: 'transfer_expired' });
    await expect.poll(() => s.folders()).toHaveLength(0);
    await s.start();
    await s.send(small);
    await expect(s.send({ action: 'cancel' })).resolves.toEqual({ cancelled: true });
    expect(await s.folders()).toHaveLength(0);
    await s.start();
    for (let i = 1; i < 4; i++) await s.start({ id: randomUUID() });
    await expect(s.start({ id: randomUUID() })).rejects.toMatchObject({ status: 429 });
    s.lock();
    s.unlock();
    await expect(s.send(small)).rejects.toMatchObject({ code: 'transfer_expired' });
    await expect.poll(() => s.folders()).toHaveLength(0);
  });

  it('cleans only abandoned transfer directories on startup and refuses a redirected tmp directory', async () => {
    const s = await setup(async tmp => {
      const stale = path.join(tmp, 'lm-transfer-' + process.pid + '-' + randomUUID());
      await mkdir(stale, { recursive: true, mode: 0o700 });
      await writeFile(path.join(stale, 'input.vcf.gz'), 'stale');
      await writeFile(path.join(tmp, 'other'), 'keep');
    });
    await s.start();
    await s.send({ action: 'cancel' });
    expect(await readdir(s.tmp)).toEqual(['other']);
    const linked = await setup(tmp => symlink(s.tmp, tmp, 'dir'));
    await expect(linked.start()).rejects.toMatchObject({ code: 'transfer_storage' });
    expect(await readdir(s.tmp)).toEqual(['other']);
  });

  it('does not return a receipt after a profile switch or allow stale receipt replay', async () => {
    const s = await setup();
    await s.start();
    await s.send(small);
    s.ingest.ingestLocalPath.mockImplementationOnce(async () => {
      s.switchTo('other');
      return { jobId: 'PRIVATE', status: 'committed' };
    });
    await expect(s.send(finish)).rejects.toMatchObject({ code: 'profile_changed' });
    expect(s.vault.getIngestionJob).not.toHaveBeenCalled();
    s.switchTo('self');
    await expect(s.send(finish)).rejects.toMatchObject({ code: 'transfer_expired' });
    expect(await s.folders()).toHaveLength(0);
  });
});

describe('File client', () => {
  it('retries only the unacknowledged block on the same File and never joins another same-name file', async () => {
    const s = await setup();
    const sent: Array<{ id: string; action: string; offset?: number }> = [];
    let disconnected = true;
    vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body));
      sent.push({ id: body.id, action: body.action, offset: body.offset });
      const result = await s.send(body);
      if (disconnected && body.action === 'chunk' && body.offset === BLOCK) throw new TypeError('offline');
      return Response.json(result);
    });
    const file = new File([Buffer.alloc(BLOCK + 9, 3)], 'test.vcf.gz', { lastModified: 1 });
    const opts = { profileId: 'self' };
    await expect(transferFile(file, opts)).rejects.toThrow(/中断/);
    await expect(transferFile(file, { profileId: 'other' })).rejects.toThrow(/档案/);
    disconnected = false;
    const second = new File([Buffer.alloc(BLOCK + 9, 4)], file.name, { lastModified: 1 });
    await expect(transferFile(second, opts)).resolves.toMatchObject({ jobId: 'job' });
    expect(sent.filter(x => x.action === 'start')).toHaveLength(2);
    expect(new Set(sent.map(x => x.id)).size).toBe(2);
    const later = sent.length;
    await expect(transferFile(file, opts)).resolves.toMatchObject({ jobId: 'job' });
    expect(sent.slice(later)).toEqual([{ id: sent[0]!.id, action: 'chunk', offset: BLOCK },
      { id: sent[0]!.id, action: 'finish', offset: undefined }]);
    expect(s.ingest.ingestLocalPath).toHaveBeenCalledTimes(2);
    s.lock();
  });

  it('cancels after an acknowledged block, before the path is materialized', async () => {
    const s = await setup();
    vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => Response.json(await s.send(JSON.parse(String(options.body)))));
    const file = new File(['test'], 'cancel.vcf.gz');
    const stop = new AbortController();
    await expect(transferFile(file, {
      profileId: 'self', signal: stop.signal,
      onProgress: ({ loaded }: { loaded: number }) => { if (loaded) stop.abort(); },
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(await s.folders()).toHaveLength(0);
    expect(s.ingest.ingestLocalPath).not.toHaveBeenCalled();
  });
});
