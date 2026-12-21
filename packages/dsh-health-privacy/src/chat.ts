/**
 * The double-blind, end-to-end-encrypted pre-screening chat of scenario A (docs/04 §1.2).
 *
 * The relay forwards binary frames between at most two sockets in a room and nothing else. On top of
 * it this module runs a tiny frame protocol:
 *
 *   hello  { v, type: "hello", key, nick }           — the sender's ephemeral X25519 public key
 *   msg    { v, type: "msg", seq, key, ct }          — HPKE-sealed to the peer's key; the AAD binds
 *                                                     room, sequence number and sender key
 *
 * Trust is established out of band: the user and the trial coordinator exchange invite codes
 * (`lmchat.v1:<room>:<key>`) through the opportunity page, and each side binds exactly the key it was
 * given. A key that merely appears in the room is offered to the UI, never trusted on its own, so a
 * relay that injected a frame could not read anything. The session key lives in memory only: when the
 * room is disposed the conversation cannot be decrypted again.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import type { BlindChatRoom } from '@lifemesh/dsh-health-core/contracts';
import { ToolFailure } from '@lifemesh/dsh-health-core/host';
import { concat, fromBase64Url, generateHpkeKeyPair, hpkeSeal, hpkeOpen, toBase64Url, toHex, utf8, zeroize } from '@lifemesh/dsh-health-core/crypto';
import { chatWsUrl, RelayClient } from './relay-client.ts';

export const CHAT_PROTOCOL_VERSION = 1 as const;
export const CHAT_INVITE_PREFIX = 'lmchat.v1';
/** The relay cuts frames above its own limit; stay well below it. */
export const CHAT_MAX_TEXT_CHARS = 4000;
const CHAT_AAD_PREFIX = 'lifemesh:chat:v1';

export interface ChatMessage {
  seq: number;
  text: string;
  at: string;
  self: boolean;
}

export interface BlindChatSession extends BlindChatRoom {
  readonly roomToken: string;
  readonly nickname: string;
  readonly relayWsUrl: string;
  readonly relayUrl: string;
  readonly expiresAt: string;
  readonly publicKeyB64Url: string;
  /** What the user hands to the coordinator out of band. */
  readonly inviteCode: string;
  readonly boundPeerKey: string | null;
  readonly offeredPeerKey: string | null;
  readonly connected: boolean;
  /** Bind the coordinator's key (from the code the user pasted). Re-announces our key so the peer can answer. */
  bindPeer(inviteCodeOrKey: string): Promise<void>;
  /** Seals, sends, and returns the sequence number. */
  send(text: string): Promise<number>;
  onMessage(listener: (message: ChatMessage) => void): () => void;
}

type HelloFrame = { v: 1; type: 'hello'; key: string; nick: string };
type MsgFrame = { v: 1; type: 'msg'; seq: number; key: string; ct: string };
type Frame = HelloFrame | MsgFrame;

export interface ChatDeps {
  fetchImpl?: typeof fetch;
  /** Required by the patient-side exchange, including retained session handles. */
  assertLive?: () => Promise<void>;
  now?: () => Date;
  /** The WebSocket constructor; defaults to the platform's global. */
  WebSocketImpl?: typeof WebSocket;
  logger?: { warn(message: string, fields?: Record<string, unknown>): void };
}

export function inviteCode(roomToken: string, publicKeyB64Url: string): string {
  return `${CHAT_INVITE_PREFIX}:${roomToken}:${publicKeyB64Url}`;
}

/** `lmchat.v1:<room>:<key>` → its parts; a bare key is accepted too (the room is then the current one). */
export function parseInviteCode(code: string): { roomToken: string | null; publicKey: string } {
  const trimmed = code.trim();
  if (trimmed.startsWith(`${CHAT_INVITE_PREFIX}:`)) {
    const [, roomToken, publicKey] = trimmed.split(':');
    if (!roomToken || !publicKey) throw new ToolFailure('That chat code is incomplete.', 'bad_invite_code');
    return { roomToken, publicKey };
  }
  if (/^[A-Za-z0-9_-]{43}$/.test(trimmed)) return { roomToken: null, publicKey: trimmed };
  throw new ToolFailure('That is not a LifeMesh chat code.', 'bad_invite_code');
}

/** `Candidate-8F3A`: a function of the room and the session key, so it is stable for both sides and reveals nothing. */
export function chatNickname(roomToken: string, publicKeyB64Url: string): string {
  return `Candidate-${toHex(sha256(utf8(`${roomToken}:${publicKeyB64Url}`))).slice(0, 4).toUpperCase()}`;
}

class Session implements BlindChatSession {
  readonly relayWsUrl: string;
  readonly expiresAt: string;
  readonly publicKeyB64Url: string;
  readonly inviteCode: string;
  readonly nickname: string;
  boundPeerKey: string | null = null;
  offeredPeerKey: string | null = null;
  connected = false;
  private seq = 0;
  private readonly seen = new Set<string>();
  private readonly listeners = new Set<(message: ChatMessage) => void>();
  private readonly keyPair: Awaited<ReturnType<typeof generateHpkeKeyPair>>;
  private closed = false;

  readonly roomToken: string;
  readonly relayUrl: string;
  private readonly socket: WebSocket;
  private readonly assertLive?: ChatDeps['assertLive'];
  private readonly now: () => Date;
  private readonly logger: NonNullable<ChatDeps['logger']>;

  constructor(
    roomToken: string,
    relayUrl: string,
    room: { expires_at: string },
    socket: WebSocket,
    keyPair: Awaited<ReturnType<typeof generateHpkeKeyPair>>,
    now: () => Date,
    logger: NonNullable<ChatDeps['logger']>,
    assertLive?: ChatDeps['assertLive'],
  ) {
    this.roomToken = roomToken;
    this.relayUrl = relayUrl;
    this.socket = socket;
    this.now = now;
    this.logger = logger;
    this.assertLive = assertLive;
    this.relayWsUrl = chatWsUrl(relayUrl, roomToken);
    this.expiresAt = room.expires_at;
    this.keyPair = keyPair;
    this.publicKeyB64Url = toBase64Url(keyPair.publicKeyRaw);
    this.inviteCode = inviteCode(roomToken, this.publicKeyB64Url);
    this.nickname = chatNickname(roomToken, this.publicKeyB64Url);
    socket.addEventListener('open', () => {
      this.connected = true;
      void this.hello().catch(() => this.dispose());
    });
    socket.addEventListener('message', (event) => void this.onFrame(event.data));
    socket.addEventListener('close', () => {
      this.connected = false;
    });
    socket.addEventListener('error', () => {
      this.connected = false;
    });
  }

  async bindPeer(inviteCodeOrKey: string): Promise<void> {
    await this.assertLive?.();
    const parsed = parseInviteCode(inviteCodeOrKey);
    if (parsed.roomToken && parsed.roomToken !== this.roomToken) throw new ToolFailure('That chat code belongs to a different room.', 'wrong_room');
    fromBase64Url(parsed.publicKey);
    this.boundPeerKey = parsed.publicKey;
    await this.hello();
  }

  async send(text: string): Promise<number> {
    if (this.closed) throw new ToolFailure('This chat session is closed.', 'chat_closed');
    const trimmed = text.trim();
    if (!trimmed) return 0;
    if (trimmed.length > CHAT_MAX_TEXT_CHARS) throw new ToolFailure(`Messages are limited to ${CHAT_MAX_TEXT_CHARS} characters.`, 'message_too_long');
    if (!this.boundPeerKey) throw new ToolFailure('Bind the coordinator’s chat code first; nothing is sent unencrypted.', 'peer_not_bound');
    if (!this.connected) throw new ToolFailure('The chat room is not connected.', 'chat_disconnected');
    const seq = ++this.seq;
    const at = this.now().toISOString();
    const peer = this.boundPeerKey;
    const sealed = await hpkeSeal(fromBase64Url(peer), utf8(JSON.stringify({ text: trimmed, at })), this.aad(seq, this.publicKeyB64Url));
    const frame: MsgFrame = { v: CHAT_PROTOCOL_VERSION, type: 'msg', seq, key: this.publicKeyB64Url, ct: toBase64Url(concat(sealed.encapsulatedKey, sealed.ciphertext)) };
    await this.assertLive?.();
    if (this.closed || peer !== this.boundPeerKey) throw new ToolFailure('聊天状态已变化。', 'chat_closed');
    this.socket.send(utf8(JSON.stringify(frame)));
    return seq;
  }

  onMessage(listener: (message: ChatMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    this.listeners.clear();
    zeroize(this.keyPair.privateKeyRaw);
    try {
      this.socket.close();
    } catch {
      // already closed by the relay
    }
  }

  private aad(seq: number, senderKey: string): Uint8Array {
    return utf8(`${CHAT_AAD_PREFIX}:${this.roomToken}:${seq}:${senderKey}`);
  }

  private async hello(): Promise<void> {
    await this.assertLive?.();
    if (this.closed || !this.connected) return;
    const frame: HelloFrame = { v: CHAT_PROTOCOL_VERSION, type: 'hello', key: this.publicKeyB64Url, nick: this.nickname };
    this.socket.send(utf8(JSON.stringify(frame)));
  }

  private async onFrame(data: unknown): Promise<void> {
    const bytes = await frameBytes(data);
    if (!bytes) return;
    let frame: Frame;
    try {
      frame = JSON.parse(new TextDecoder().decode(bytes)) as Frame;
    } catch {
      return;
    }
    if (frame.v !== CHAT_PROTOCOL_VERSION || typeof frame.key !== 'string') return;
    if (frame.key === this.publicKeyB64Url) return;
    if (frame.type === 'hello') {
      if (!this.boundPeerKey) this.offeredPeerKey = frame.key;
      return;
    }
    if (frame.type !== 'msg' || !Number.isSafeInteger(frame.seq) || typeof frame.ct !== 'string') return;
    if (this.boundPeerKey !== frame.key) {
      if (!this.boundPeerKey) this.offeredPeerKey = frame.key;
      this.logger.warn('chat frame from an unbound key ignored', { seq: frame.seq });
      return;
    }
    const replay = `${frame.key}:${frame.seq}`;
    if (this.seen.has(replay)) return;
    try {
      const blob = fromBase64Url(frame.ct);
      const opened = await hpkeOpen(this.keyPair.privateKeyRaw, blob.subarray(0, 32), blob.subarray(32), this.aad(frame.seq, frame.key));
      const body = JSON.parse(new TextDecoder().decode(opened)) as { text?: unknown; at?: unknown };
      if (typeof body.text !== 'string') return;
      await this.assertLive?.();
      if (this.closed) return;
      this.seen.add(replay);
      const message: ChatMessage = { seq: frame.seq, text: body.text, at: typeof body.at === 'string' ? body.at : this.now().toISOString(), self: false };
      for (const listener of this.listeners) listener(message);
    } catch {
      this.logger.warn('chat frame failed authentication', { seq: frame.seq });
    }
  }
}

async function frameBytes(data: unknown): Promise<Uint8Array | undefined> {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength as number);
  if (typeof Blob !== 'undefined' && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  if (typeof data === 'string') return utf8(data);
  return undefined;
}

/** Connects a session to `room` with a fresh key, waiting for the socket to open. */
async function connect(relayUrl: string, room: { room_token: string; expires_at: string }, deps: ChatDeps, WebSocketImpl: typeof WebSocket): Promise<Session> {
  const keyPair = await generateHpkeKeyPair();
  await deps.assertLive?.();
  const socket = new WebSocketImpl(chatWsUrl(relayUrl, room.room_token));
  socket.binaryType = 'arraybuffer';
  return new Promise<Session>((resolve, reject) => {
    const session = new Session(room.room_token, relayUrl, room, socket, keyPair, deps.now ?? (() => new Date()), deps.logger ?? { warn() {} }, deps.assertLive);
    const timer = setTimeout(() => finish(new ToolFailure('The chat relay did not answer.', 'chat_timeout')), 15_000);
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onClose);
      if (error) {
        session.dispose();
        reject(error);
      } else resolve(session);
    };
    const onOpen = (): void => finish();
    const onError = (): void => finish(new ToolFailure('Could not reach the chat relay.', 'chat_unavailable'));
    const onClose = (): void => finish(new ToolFailure('The chat room refused the connection (full, expired or unknown).', 'chat_refused'));
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
  });
}

function socketConstructor(deps: ChatDeps): typeof WebSocket {
  const WebSocketImpl = deps.WebSocketImpl ?? globalThis.WebSocket;
  if (!WebSocketImpl) throw new ToolFailure('This runtime has no WebSocket implementation; the blind chat needs Node 22 or a browser.', 'no_websocket');
  return WebSocketImpl;
}

/** Stage 1, the patient's side: opens a new room on the relay, generates the session key and connects. */
export async function openBlindChat(relayUrl: string, deps: ChatDeps = {}): Promise<BlindChatSession> {
  const client = new RelayClient(relayUrl, deps.fetchImpl);
  await deps.assertLive?.();
  const room = await client.createChatRoom();
  if (!room.room_token) throw new ToolFailure('The relay is limiting new chat rooms; try again in a minute.', 'rate_limited');
  return connect(relayUrl, room, deps, socketConstructor(deps));
}

/**
 * The coordinator's side (or a second device in tests): joins the room named by an invite code with a
 * fresh key, binds the inviter's key, and announces itself. Its own `inviteCode` goes back to the inviter.
 */
export async function joinBlindChat(relayUrl: string, peerInviteCode: string, deps: ChatDeps = {}): Promise<BlindChatSession> {
  const parsed = parseInviteCode(peerInviteCode);
  if (!parsed.roomToken) throw new ToolFailure('Joining needs a full chat code (lmchat.v1:<room>:<key>).', 'bad_invite_code');
  const session = await connect(relayUrl, { room_token: parsed.roomToken, expires_at: '' }, deps, socketConstructor(deps));
  try {
    await session.bindPeer(parsed.publicKey);
  } catch (error) {
    session.dispose();
    throw error;
  }
  return session;
}
