import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type JsonRouteRequest } from '@lifemesh/dsh-health-core/host';
import { buildUiRoutes } from './facade.ts';
import { requireLocalRequest } from '@lifemesh/dsh-health-core/host';

const req = (peer = '127.0.0.1', host = 'localhost:4350'): JsonRouteRequest => ({
  request: { socket: { remoteAddress: peer } } as JsonRouteRequest['request'],
  headers: new Headers({ host, origin: 'http://' + host, 'sec-fetch-site': 'same-origin' }),
  method: 'POST', url: new URL('http://' + host), query: new URLSearchParams(),
  body: { job_id: 'original', profile_id: 'self', page: 1 },
});

describe('authenticated local UI request boundary', () => {
  it('only accepts direct local connections from the same browser origin', () => {
    for (const [peer, host] of [['::1', '[::1]:4444'], ['::ffff:127.0.0.1', 'localhost'], ['127.0.0.1', '127.0.0.1:8080']] as const) {
      const input = req(peer, host);
      expect(() => requireLocalRequest(input)).not.toThrow();
      input.method = 'GET';
      input.headers.delete('origin');
      expect(() => requireLocalRequest(input)).not.toThrow();
    }
    for (const peer of ['', '10.0.0.1', '192.168.1.1', '::ffff:192.168.1.1', 'localhost']) {
      expect(() => requireLocalRequest(req(peer))).toThrow();
    }
    for (const [key, value] of [
      ['x-forwarded-for', '127.0.0.1'], ['forwarded', 'for=localhost'], ['via', 'proxy'],
      ['origin', 'null'], ['origin', 'http://localhost:9999'], ['origin', 'http://unrelated.invalid'],
      ['sec-fetch-site', 'cross-site'], ['sec-fetch-site', ''], ['host', 'unrelated.invalid'],
    ] as const) {
      const input = req();
      if (value) input.headers.set(key, value);
      else input.headers.delete(key);
      expect(() => requireLocalRequest(input)).toThrow();
    }
    expect(() => requireLocalRequest(req('127.0.0.1', 'unrelated.invalid'))).toThrow();
    const noOrigin = req();
    noOrigin.headers.delete('origin');
    expect(() => requireLocalRequest(noOrigin)).toThrow();
  });
});

function setup(dataDir = 'unused') {
  let active = 'self', unlocked = true;
  const listeners = new Set<() => void>();
  const preview = vi.fn().mockResolvedValue({ page: 1, pages: 1, text: 'PRIVATE' });
  const locate = vi.fn();
  const vault = {
    localSession: {},
    isUnlocked: () => unlocked,
    getActiveProfileId: () => active,
    statusDetail: () => ({ mnemonicChallengePending: false }),
    on: (_event: string, fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    getIngestionJob: vi.fn().mockResolvedValue({ jobId: 'original', profileId: 'other', status: 'awaiting_user_review' }),
    listIngestionJobs: vi.fn().mockResolvedValue([{ profileId: 'other', text: 'PRIVATE' }]),
  };
  const ingestLocalPath = vi.fn().mockResolvedValue({ status: 'awaiting_user_review', jobId: 'PRIVATE', duplicateOfBlobId: 'PRIVATE' });
  const routes = buildUiRoutes({ vault: vault as never, dataDir, appVersion: 'test',
    ingest: { previewDocument: preview, locatePdf: locate, ingestLocalPath } as never });
  return {
    call: async (name: string, input = req()) => routes.find(r => r.path.endsWith('/ingest/' + name))!.handler(input),
    change() { active = 'other'; },
    lock() { unlocked = false; for (const fn of listeners) fn(); },
    unlock() { unlocked = true; },
    preview, locate, vault, listeners, ingestLocalPath,
  };
}

it('checks the peer and active profile before touching imports, including on omitted or conflicting IDs', async () => {
  const state = setup();
  await expect(state.call('preview', req('10.1.2.3'))).rejects.toMatchObject({ status: 403 });
  await expect(state.call('locate', req('10.1.2.3'))).rejects.toMatchObject({ status: 403 });
  const different = req();
  different.query.set('profile_id', 'other');
  for (const path of ['path', 'upload', 'jobs', 'preview', 'locate', 'review']) {
    await expect(state.call(path, different)).rejects.toMatchObject({ status: 403 });
  }
  const unbound = req();
  unbound.body = { job_id: 'original', action: 'discard' };
  await expect(state.call('review', unbound)).rejects.toMatchObject({ status: 404 });
  expect(state.preview).not.toHaveBeenCalled();
  expect(state.locate).not.toHaveBeenCalled();
  expect(state.listeners.size).toBe(0);
  expect(await state.call('jobs')).toEqual({ profileId: 'self', jobs: [] });
  expect(await state.call('preview')).toHaveProperty('text', 'PRIVATE');
  Reflect.deleteProperty(state.vault, 'localSession');
  await expect(state.call('preview')).rejects.toMatchObject({ status: 403 });
  expect(state.preview).toHaveBeenCalledTimes(1);
});

it('requires the local browser before starting any import or returning any receipt', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-receipt-'));
  try {
    const state = setup(root);
    const remote = req('192.168.0.5');
    remote.body = { profile_id: 'self', path: 'PRIVATE' };
    await expect(state.call('path', remote)).rejects.toMatchObject({ code: 'local_request_required' });
    expect(state.ingestLocalPath).not.toHaveBeenCalled();
    remote.body = { profile_id: 'self', job_id: 'original', action: 'discard' };
    await expect(state.call('review', remote)).rejects.toMatchObject({ status: 403 });
    await expect(state.call('jobs', remote)).rejects.toMatchObject({ status: 403 });
    remote.body = { profile_id: 'self', filename: 'PRIVATE.md', content_base64: Buffer.from('PRIVATE').toString('base64') };
    await expect(state.call('upload', remote)).rejects.toMatchObject({ status: 403 });
    expect(state.ingestLocalPath).not.toHaveBeenCalled();
    expect(state.vault.listIngestionJobs).not.toHaveBeenCalled();
    expect(state.vault.getIngestionJob).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('withholds stale responses and never echoes a decoder exception', async () => {
  for (const cause of ['switch', 'lock', 'reopen', 'returned', 'error']) {
    const state = setup();
    state.preview.mockImplementationOnce(async () => {
      if (cause === 'switch') state.change();
      if (cause === 'lock' || cause === 'reopen') state.lock();
      if (cause === 'reopen') state.unlock();
      if (cause === 'returned') state.vault.localSession = {};
      if (cause === 'error') throw new Error('PRIVATE');
      return { text: 'PRIVATE' };
    });
    await expect(state.call('preview')).rejects.toMatchObject({
      ...(cause === 'lock' ? { code: 'vault_locked' } : { status: cause === 'error' ? 404 : 403 }),
      message: expect.not.stringContaining('PRIVATE') });
    expect(state.listeners.size).toBe(0);
  }
});
