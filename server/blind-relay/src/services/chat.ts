/**
 * Double-blind chat relay for scenario A (docs/04 §1.2, docs/05 §4.3 WSS):
 * a room is a random token with at most two sockets. The relay forwards
 * ciphertext frames between them and nothing else — no plaintext (it has no
 * key), no IP or user identifier is logged or stored, oversized frames are
 * cut, and the room dies when both sides leave or the TTL passes.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { RelayConfig } from '../config.ts';

export interface ChatRoom {
  token: string;
  createdAt: number;
  expiresAt: number;
  peers: Set<WebSocket>;
  framesRelayed: number;
}

export interface ChatLogger {
  (event: 'room_created' | 'room_closed' | 'peer_joined' | 'peer_left' | 'frame_rejected', fields: Record<string, unknown>): void;
}

export const CHAT_PATH = /^\/v1\/chat\/blind\/([A-Za-z0-9_-]{32,64})$/;

export class BlindChatRelay {
  private readonly rooms = new Map<string, ChatRoom>();
  private readonly wss: WebSocketServer;
  private createdThisMinute = 0;
  private minuteStarted = 0;

  private readonly config: RelayConfig;
  private readonly log: ChatLogger;

  constructor(
    config: RelayConfig,
    log: ChatLogger = () => undefined,
  ) {
    this.config = config;
    this.log = log;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: config.chat.maxFrameBytes });
    this.wss.on('connection', (socket: WebSocket, request: IncomingMessage, ...rest: unknown[]) => this.onConnection(socket, request, rest[0] as ChatRoom));
  }

  /** Creates a room and returns its token; the caller hands the token to both sides out of band. */
  createRoom(): { room_token: string; expires_at: string } {
    const now = this.config.now!().getTime();
    if (now - this.minuteStarted >= 60_000) {
      this.minuteStarted = now;
      this.createdThisMinute = 0;
    }
    this.createdThisMinute += 1;
    if (this.createdThisMinute > this.config.chat.maxRoomsPerMinute) return { room_token: '', expires_at: '' };
    const token = randomBytes(24).toString('base64url');
    const expiresAt = now + this.config.chat.ttlMinutes * 60_000;
    this.rooms.set(token, { token, createdAt: now, expiresAt, peers: new Set(), framesRelayed: 0 });
    this.log('room_created', { ttl_minutes: this.config.chat.ttlMinutes });
    return { room_token: token, expires_at: new Date(expiresAt).toISOString() };
  }

  /** Attach to the http server's `upgrade` event. */
  attach(server: Server): () => void {
    const onUpgrade = (request: IncomingMessage, socket: import('node:net').Socket, head: Buffer) => {
      const url = new URL(request.url ?? '/', 'http://relay.invalid');
      const match = CHAT_PATH.exec(url.pathname);
      const room = match ? this.rooms.get(match[1]!) : undefined;
      if (!match || !room) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (room.expiresAt <= this.config.now!().getTime() || room.peers.size >= 2) {
        socket.write(`HTTP/1.1 ${room.peers.size >= 2 ? 409 : 410} \r\nConnection: close\r\n\r\n`);
        socket.destroy();
        this.log('frame_rejected', { reason: room.peers.size >= 2 ? 'room_full' : 'room_expired' });
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (websocket) => this.wss.emit('connection', websocket, request, room));
    };
    server.on('upgrade', onUpgrade);
    return () => {
      server.off('upgrade', onUpgrade);
      // `wss.close()` only stops new connections: upgraded sockets must be terminated explicitly, or the
      // http server's `close()` waits on them forever.
      for (const peer of this.wss.clients) peer.terminate();
      for (const room of this.rooms.values()) for (const peer of room.peers) peer.terminate();
      this.rooms.clear();
      this.wss.close();
    };
  }

  private onConnection(socket: WebSocket, _request: IncomingMessage, room: ChatRoom): void {
    room.peers.add(socket);
    this.log('peer_joined', { room_age_ms: this.config.now!().getTime() - room.createdAt });
    socket.on('message', (data: WebSocket.RawData) => {
      const payload = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (payload.length > this.config.chat.maxFrameBytes) {
        this.log('frame_rejected', { reason: 'too_large', bytes: payload.length });
        socket.close(1009, 'frame too large');
        return;
      }
      for (const peer of room.peers) {
        if (peer !== socket && peer.readyState === WebSocket.OPEN) {
          peer.send(payload, { binary: true });
          room.framesRelayed += 1;
        }
      }
    });
    const leave = () => {
      if (!room.peers.delete(socket)) return;
      this.log('peer_left', { frames_relayed: room.framesRelayed });
      if (room.peers.size === 0) {
        this.rooms.delete(room.token);
        this.log('room_closed', { frames_relayed: room.framesRelayed });
      }
    };
    socket.on('close', leave);
    socket.on('error', leave);
  }

  /** Drops expired rooms; returns how many. */
  sweep(): number {
    const now = this.config.now!().getTime();
    let removed = 0;
    for (const [token, room] of this.rooms) {
      if (room.expiresAt <= now) {
        for (const peer of room.peers) peer.close(1000, 'room expired');
        this.rooms.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  close(): void {
    for (const room of this.rooms.values()) for (const peer of room.peers) peer.close(1001, 'relay shutting down');
    this.rooms.clear();
    this.wss.close();
  }
}
