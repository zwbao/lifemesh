/**
 * Double-blind chat over a real HTTP + WebSocket server (docs/04 §1.2, docs/05 §4.3):
 * rooms are random tokens with at most two sockets, only ciphertext frames are
 * relayed, full / unknown / expired rooms are refused, creation is rate-limited.
 */
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRuntime, startRelayServer, type RelayRuntime } from './index.ts';

/** Resolves with the upgrade status code for refused connections, or the open socket. */
function connect(url: string): Promise<{ socket?: WebSocket; status?: number }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.once('open', () => resolve({ socket }));
    socket.once('unexpected-response', (_request, response) => resolve({ status: response.statusCode }));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET') reject(error);
    });
  });
}

const nextMessage = (socket: WebSocket): Promise<Buffer> => new Promise((resolve, reject) => {
  socket.once('message', (data) => resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)));
  socket.once('error', reject);
});

describe('blind chat relay', () => {
  let runtime: RelayRuntime;
  let server: Awaited<ReturnType<typeof startRelayServer>>;
  let base: string;
  let nowMs: number;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    nowMs = Date.parse('2026-12-20T09:00:00Z');
    runtime = await createRuntime({ autoKyb: true, autoPublish: true, adminToken: 't', now: () => new Date(nowMs), pythonPath: 'python3' });
    server = await startRelayServer(runtime, { port: 0 });
    base = server.url;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.terminate();
    await server?.close();
  });

  const open = async (path: string): Promise<WebSocket> => {
    const result = await connect(`${base.replace('http://', 'ws://')}${path}`);
    if (!result.socket) throw new Error(`connection refused with ${result.status}`);
    sockets.push(result.socket);
    return result.socket;
  };

  it('serves HTTP health on the same port', async () => {
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, store: 'memory' });
  });

  it('relays ciphertext frames between exactly two peers and nothing else', async () => {
    const created = await fetch(`${base}/v1/chat/rooms`, { method: 'POST' });
    expect(created.status).toBe(201);
    const room = (await created.json()) as { room_token: string; expires_at: string };
    expect(room.room_token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(room.expires_at).toBe(new Date(nowMs + 30 * 60_000).toISOString());
    const path = `/v1/chat/blind/${room.room_token}`;

    const patient = await open(path);
    const trial = await open(path);
    // A third socket cannot join.
    expect((await connect(`${base.replace('http://', 'ws://')}${path}`)).status).toBe(409);

    const patientHeard: Buffer[] = [];
    patient.on('message', (data) => void patientHeard.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)));
    const frame = new Uint8Array(randomBytes(48)); // HPKE-sealed by the peers; the relay cannot read it
    const received = nextMessage(trial);
    patient.send(frame, { binary: true });
    expect(await received).toEqual(Buffer.from(frame));
    // The sender never hears its own frame back …
    await new Promise((done) => setTimeout(done, 50));
    expect(patientHeard).toEqual([]);
    // … and the other direction works too.
    trial.send(Buffer.from('reply'), { binary: true });
    await new Promise((done) => setTimeout(done, 50));
    expect(patientHeard.map((b) => b.toString())).toEqual(['reply']);

    // Rooms are single use: when both leave, the token is dead.
    patient.close(1000);
    trial.close(1000);
    await new Promise((done) => setTimeout(done, 80));
    expect(runtime.chat.roomCount).toBe(0);
    expect((await connect(`${base.replace('http://', 'ws://')}${path}`)).status).toBe(404);
  });

  it('refuses unknown rooms, oversized frames and expired rooms', async () => {
    expect((await connect(`${base.replace('http://', 'ws://')}/v1/chat/blind/${'a'.repeat(40)}`)).status).toBe(404);
    expect((await connect(`${base.replace('http://', 'ws://')}/v1/other/path`)).status).toBe(404);

    // `maxPayload` is the configured frame ceiling (64 KiB): a larger frame is cut with 1009.
    const room = (await (await fetch(`${base}/v1/chat/rooms`, { method: 'POST' })).json()) as { room_token: string };
    const peer = await open(`/v1/chat/blind/${room.room_token}`);
    const cut = new Promise<number>((resolve) => peer.once('close', (code) => resolve(code)));
    peer.send(new Uint8Array(70 * 1024));
    expect(await cut).toBe(1009);
    await new Promise((done) => setTimeout(done, 50));
    // With nobody left the token is dead for good.
    expect((await connect(`${base.replace('http://', 'ws://')}/v1/chat/blind/${room.room_token}`)).status).toBe(404);

    // After the TTL even an occupied room refuses new peers, and the sweep closes the ones inside.
    const occupied = (await (await fetch(`${base}/v1/chat/rooms`, { method: 'POST' })).json()) as { room_token: string };
    const holder = await open(`/v1/chat/blind/${occupied.room_token}`);
    nowMs += 31 * 60_000;
    expect((await connect(`${base.replace('http://', 'ws://')}/v1/chat/blind/${occupied.room_token}`)).status).toBe(410);
    const swept = new Promise<number>((resolve) => holder.once('close', (code) => resolve(code)));
    expect(runtime.chat.sweep()).toBe(1);
    expect(await swept).toBe(1000);
    expect(runtime.chat.roomCount).toBe(0);
  }, 30_000);

  it('rate-limits room creation per minute', async () => {
    nowMs += 60_000; // a fresh minute
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 7; attempt += 1) statuses.push((await fetch(`${base}/v1/chat/rooms`, { method: 'POST' })).status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(5);
    expect(statuses.filter((status) => status === 429)).toHaveLength(2);
    nowMs += 60_000;
    expect((await fetch(`${base}/v1/chat/rooms`, { method: 'POST' })).status).toBe(201);
  });
});
