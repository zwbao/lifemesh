/**
 * Loopback Range Proxy (docs/01 §4.2.2).
 *
 * An HTTP server bound to 127.0.0.1 on a random port that serves *plaintext*
 * byte ranges straight out of `.lmenc` containers. htslib-style readers ask for
 * `Range: bytes=a-b`; the proxy reads only the one or two 4 MiB chunks that
 * overlap the range, verifies each Poly1305 tag, decrypts in memory, streams
 * the slice and zeroes the buffer. No plaintext ever reaches disk, no FUSE
 * driver is needed, and the whole file is never held in memory.
 *
 * Every blob handle gets its own 256-bit bearer token that exists only in
 * process memory (Node ↔ Python sidecar) and dies with the handle.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { LmencReader } from '@lifemesh/dsh-health-core/crypto/lmenc';
import { toBase64Url } from '@lifemesh/dsh-health-core/crypto';

/** Largest slice decrypted and streamed per piece; bounds memory to a few chunks. */
const PIECE_BYTES = 4 * 1024 * 1024;

export interface RangeProxyBlob {
  reader: LmencReader;
  fileDek: Uint8Array;
  current?: () => boolean;
}

export interface RangeUrlIssue {
  url: string;
  bearerToken: string;
  dispose: () => void;
}

interface Session extends RangeProxyBlob {
  blobId: string;
}

interface ByteRange {
  start: number;
  end: number; // inclusive
}

/** Parse a single-range `Range` header against a total length; `bytes=a-b`, `a-`, `-n`. */
export function parseRangeHeader(header: string | undefined, total: number): ByteRange | 'unsatisfiable' | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'unsatisfiable';
  const [, startText, endText] = match;
  if (startText === '' && endText === '') return 'unsatisfiable';
  if (startText === '') {
    const suffix = Number(endText);
    if (suffix === 0) return 'unsatisfiable';
    const start = Math.max(0, total - suffix);
    return total === 0 ? 'unsatisfiable' : { start, end: total - 1 };
  }
  const start = Number(startText);
  const end = endText === '' ? total - 1 : Math.min(Number(endText), total - 1);
  if (!Number.isSafeInteger(start) || start >= total || start > end) return 'unsatisfiable';
  return { start, end };
}

export class LoopbackRangeProxy {
  private server?: http.Server;
  private readonly sessions = new Map<string, Session>();
  private port = 0;
  private readonly warn: (message: string) => void;

  constructor(options: { logger?: { warn(message: string): void } } = {}) {
    this.warn = options.logger?.warn.bind(options.logger) ?? (() => {});
  }

  /** Bind to 127.0.0.1 on an ephemeral port. Idempotent. */
  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        this.warn(`range proxy request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('range proxy error');
      });
    });
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server!.once('error', onError);
      this.server!.listen(0, '127.0.0.1', () => {
        this.server!.off('error', onError);
        const address = this.server!.address();
        this.port = typeof address === 'object' && address ? address.port : 0;
        resolve();
      });
    });
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get listening(): boolean {
    return this.port > 0;
  }

  /** Mint a scoped token for `blobId`; the URL works only with that bearer token until `dispose()`. */
  async issue(blobId: string, filename: string, blob: RangeProxyBlob): Promise<RangeUrlIssue> {
    await this.start();
    const bearerToken = toBase64Url(randomBytes(32));
    const safeName = encodeURIComponent(filename.replace(/[^\w.\-]/g, '_')) || 'blob';
    this.sessions.set(bearerToken, { blobId, ...blob });
    let disposed = false;
    return {
      url: `${this.baseUrl}/blob/${encodeURIComponent(blobId)}/${safeName}`,
      bearerToken,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.sessions.delete(bearerToken);
        void blob.reader.close().catch(() => {});
        blob.fileDek.fill(0);
      },
    };
  }

  /** Number of live blob handles (for tests and diagnostics). */
  get sessionCount(): number {
    return this.sessions.size;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Only our own loopback origin may talk to us: a mismatching Host means DNS rebinding.
    const expectedHosts = new Set([`127.0.0.1:${this.port}`, `127.0.0.1`]);
    if (req.headers.host && !expectedHosts.has(req.headers.host.toLowerCase())) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('forbidden host');
      return;
    }
    const auth = req.headers.authorization;
    const token = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const session = token ? this.sessions.get(token) : undefined;
    if (session?.current && !session.current() && token) {
      this.sessions.delete(token);
      session.fileDek.fill(0);
      await session.reader.close().catch(() => {});
    }
    if (!session || !token || !this.sessions.has(token)) {
      res.writeHead(401, { 'content-type': 'text/plain', 'www-authenticate': 'Bearer realm="lifemesh-range-proxy"' });
      res.end('a valid bearer token is required');
      return;
    }
    const blobId = decodeURIComponent(/^\/blob\/([^/]+)\//.exec(req.url ?? '')?.[1] ?? '');
    if (blobId !== session.blobId) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('this token is not valid for the requested blob');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain' });
      res.end('method not allowed');
      return;
    }
    const total = Number(session.reader.plaintextSize);
    const range = parseRangeHeader(req.headers.range, total);
    const common = {
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
    };
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...common, 'content-range': `bytes */${total}`, 'content-type': 'text/plain' });
      res.end('range not satisfiable');
      return;
    }
    const { start, end } = range ?? { start: 0, end: Math.max(0, total - 1) };
    const length = total === 0 ? 0 : end - start + 1;
    res.writeHead(range ? 206 : 200, {
      ...common,
      'content-type': 'application/octet-stream',
      'content-length': String(length),
      ...(range ? { 'content-range': `bytes ${start}-${end}/${total}` } : {}),
    });
    if (req.method === 'HEAD' || length === 0) {
      res.end();
      return;
    }
    // Decrypt piece by piece with backpressure; each buffer is zeroed once it has left the socket.
    await new Promise<void>((resolve, reject) => {
      let offset = start;
      const pump = async (): Promise<void> => {
        try {
          while (offset <= end) {
            if (res.destroyed || this.sessions.get(token) !== session || (session.current && !session.current())) {
              res.destroy();
              return;
            }
            const pieceEnd = Math.min(offset + PIECE_BYTES - 1, end);
            const piece = await session.reader.readRange(session.fileDek, offset, pieceEnd + 1);
            if (res.destroyed || this.sessions.get(token) !== session || (session.current && !session.current())) {
              piece.fill(0);
              res.destroy();
              return;
            }
            offset += piece.length;
            const done = offset > end;
            const ok = res.write(piece, () => piece.fill(0));
            if (!ok) {
              res.once('drain', () => void pump());
              return;
            }
            if (done) {
              res.end();
              resolve();
              return;
            }
          }
          res.end();
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      res.once('close', () => resolve());
      void pump();
    });
  }

  /** Revoke every token and close the listener. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.port = 0;
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of sessions) {
      await session.reader.close().catch(() => {});
      session.fileDek.fill(0);
    }
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  }
}
