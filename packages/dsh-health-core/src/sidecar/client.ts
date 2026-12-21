/**
 * JSON-RPC 2.0 client for the Python sidecar: newline-delimited JSON over a
 * Unix domain socket (mode 0600), one request per line, responses matched by id.
 *
 * The server may send `progress` notifications for a pending call before its
 * response; large results are delivered as a single line.
 */
import { createConnection, type Socket } from 'node:net';
import type { Readable } from 'node:stream';

export class SidecarError extends Error {
  readonly code: number;
  readonly data?: unknown;
  readonly method?: string;
  constructor(
    message: string,
    code: number,
    data?: unknown,
    method?: string,
  ) {
    super(message);
    this.code = code;
    this.data = data;
    this.method = method;
    this.name = 'SidecarError';
  }
}

export interface SidecarProgress {
  progress: number;
  message?: string;
}

export interface SidecarCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: SidecarProgress) => void;
}

export interface SidecarClientOptions {
  connectTimeoutMs?: number;
  /** Default for calls that do not set their own. */
  defaultTimeoutMs?: number;
  /** A line longer than this is treated as a protocol failure. Default 256 MiB. */
  maxLineBytes?: number;
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
  onProgress?: (progress: SidecarProgress) => void;
  signal?: AbortSignal;
  abort?: () => void;
}

/** JSON-RPC 2.0 reserved codes the sidecar uses. */
export const RPC_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
} as const;

export class SidecarClient {
  private socket?: Socket;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;
  private readonly listeners = new Set<(event: string, params: unknown) => void>();

  readonly socketPath: string;
  private readonly options: SidecarClientOptions;

  constructor(
    socketPath: string,
    options: SidecarClientOptions = {},
  ) {
    this.socketPath = socketPath;
    this.options = options;
  }

  get connected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && !this.closed);
  }

  /** Open the socket; rejects when the sidecar is not listening. */
  connect(): Promise<void> {
    if (this.connected) return Promise.resolve();
    this.closed = false;
    return new Promise((resolve, reject) => {
      const socket = createConnection(this.socketPath);
      socket.setNoDelay(true);
      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new SidecarError(`sidecar did not accept the connection within ${this.options.connectTimeoutMs ?? 5000} ms`, RPC_ERROR_CODES.internalError));
      }, this.options.connectTimeoutMs ?? 5000);
      socket.once('connect', () => {
        clearTimeout(timeout);
        this.socket = socket;
        socket.on('data', (chunk: Buffer) => this.onData(chunk));
        socket.on('error', (error) => this.onClose(error));
        socket.on('close', () => this.onClose(new SidecarError('sidecar connection closed', RPC_ERROR_CODES.internalError)));
        resolve();
      });
      socket.once('error', (error) => {
        clearTimeout(timeout);
        socket.destroy();
        reject(new SidecarError(`cannot reach the sidecar at ${this.socketPath}: ${error.message}`, RPC_ERROR_CODES.internalError));
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    if (this.buffer.length > (this.options.maxLineBytes ?? 256 * 1024 * 1024)) {
      this.onClose(new SidecarError('sidecar sent a line larger than the protocol allows', RPC_ERROR_CODES.internalError));
      this.socket?.destroy();
      return;
    }
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.onLine(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.onClose(new SidecarError(`sidecar sent invalid JSON: ${line.slice(0, 200)}`, RPC_ERROR_CODES.parseError));
      this.socket?.destroy();
      return;
    }
    const { id, result, error, method, params } = message as { id?: unknown; result?: unknown; error?: { code?: number; message?: string; data?: unknown }; method?: string; params?: unknown };
    if (method === 'progress' && typeof params === 'object' && params) {
      const p = params as { id?: number; progress?: number; message?: string };
      this.pending.get(p.id ?? -1)?.onProgress?.({ progress: p.progress ?? 0, ...(p.message ? { message: p.message } : {}) });
      return;
    }
    if (typeof method === 'string') {
      for (const listener of this.listeners) listener(method, params);
      return;
    }
    const callId = typeof id === 'number' ? id : Number(id);
    const pending = this.pending.get(callId);
    if (!pending) return;
    this.pending.delete(callId);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.signal && pending.abort) pending.signal.removeEventListener('abort', pending.abort);
    if (error) pending.reject(new SidecarError(error.message ?? 'sidecar error', error.code ?? RPC_ERROR_CODES.internalError, error.data, pending.method));
    else pending.resolve(result);
  }

  private onClose(error: Error): void {
    this.closed = true;
    this.socket = undefined;
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.signal && pending.abort) pending.signal.removeEventListener('abort', pending.abort);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  /** Send a request and await its result. */
  async call<T = unknown>(method: string, params: unknown = {}, options: SidecarCallOptions = {}): Promise<T> {
    if (!this.connected) await this.connect();
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.options.defaultTimeoutMs ?? 120_000;
    return new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer: setTimeout(() => {
          this.pending.delete(id);
          reject(new SidecarError(`${method} timed out after ${timeoutMs} ms`, RPC_ERROR_CODES.internalError, undefined, method));
        }, timeoutMs),
        onProgress: options.onProgress,
      };
      if (options.signal) {
        pending.signal = options.signal;
        pending.abort = () => {
          this.pending.delete(id);
          if (pending.timer) clearTimeout(pending.timer);
          reject(new SidecarError(`${method} aborted`, RPC_ERROR_CODES.internalError, undefined, method));
        };
        options.signal.addEventListener('abort', pending.abort, { once: true });
      }
      this.pending.set(id, pending);
      this.socket!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  /** Fire-and-forget notification (no response is sent). */
  notify(method: string, params: unknown = {}): void {
    if (!this.connected) return;
    this.socket!.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  /** Observe server-initiated events (`event` notifications). Returns an unsubscribe function. */
  onEvent(listener: (event: string, params: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
    this.socket = undefined;
    this.onClose(new SidecarError('client closed', RPC_ERROR_CODES.internalError));
  }

  /** Test helper: feed raw bytes as if they came from the socket (writes are discarded). */
  static fromReadable(socketPath: string, readable: Readable, options?: SidecarClientOptions): SidecarClient {
    const client = new SidecarClient(socketPath, options);
    client.closed = false;
    client.socket = { write: () => true, destroyed: false } as unknown as Socket;
    readable.on('data', (chunk: Buffer) => client.onData(chunk));
    return client;
  }
}
