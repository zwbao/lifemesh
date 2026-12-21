/**
 * HTTP surface inside the dsh web server.
 *
 * In legacy hosts `ctx.webServer` only routes. Every host must pass `ctx.connection`'s
 * Host/Origin/browser-session fence. Every route registered here asks the
 * connection service first and fails closed when it is not available.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Context } from '@deepseek-ai/cordis';
import { tryParseJson } from '../util/json.ts';
import type {} from './dsh-context.ts';
import { bindDesktopPeer, isLocalRequest } from './local-request.ts';

type Rejection = 401 | 403 | 503;
type HostAdmission = {
  requestRejection?(request: Pick<IncomingMessage, 'headers'>): Rejection | undefined;
  admit?(request: IncomingMessage): { peer: object } | { rejection: Rejection };
};

/** The 0.3 host added authenticated peers and removed requestRejection.
 * Invoke the host's own Host/Origin and identity checks on all surfaces.
 * Unknown adapters and failed or malformed admissions always fail closed. */
export function requestRejection(ctx: Context, request: IncomingMessage, peer?: unknown): Rejection | undefined {
  try {
    const host = ctx.connection as unknown as HostAdmission;
    if (typeof host?.requestRejection === 'function') {
      const status = host.requestRejection({ headers: request.headers });
      return status === undefined || status === 401 || status === 403 ? status : 503;
    }
    if (typeof host?.admit === 'function') {
      // On 0.3 a required route is dispatched only after Host/Origin checks
      // and authentication. Use that live Peer, never any client header.
      if (peer && typeof peer === 'object') {
        bindDesktopPeer(request);
        return;
      }
      const admission = host.admit(request);
      if ('rejection' in admission) return admission.rejection === 401 || admission.rejection === 403 ? admission.rejection : 503;
      if (admission.peer && typeof admission.peer === 'object') return;
    }
  } catch { /* No authorization on host error. */ }
  return 503;
}

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface JsonRouteRequest {
  request: IncomingMessage;
  method: HttpMethod;
  url: URL;
  headers: Headers;
  query: URLSearchParams;
  /** Parsed JSON body for methods that carry one; undefined otherwise. */
  body: unknown;
}

export type JsonRouteHandler = (req: JsonRouteRequest) => Promise<Response | unknown> | Response | unknown;

export interface JsonRoute {
  path: string;
  methods?: readonly HttpMethod[];
  /** Default 8 MiB. */
  maxBodyBytes?: number;
  handler: JsonRouteHandler;
}

const DEFAULT_MAX_BODY = 8 * 1024 * 1024;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(
    status: number,
    message: string,
    code = 'http_error',
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = 'HttpError';
  }
}

export function jsonResponse(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(init.headers ?? {}) },
  });
}

export function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ error: { code, message } }, { status });
}

const STATUS_BY_CODE: Record<string, number> = { vault_locked: 423, vault_uninitialized: 409, sensitive_reauth_required: 401, profile_not_found: 404 };

/**
 * The refusals plugins raise on purpose — a locked vault (`VaultError`), a tool's `ToolFailure` — carry
 * a code and a user-facing message, so a route answers with them instead of an opaque 500. Anything
 * else is unexpected and stays hidden.
 */
export function knownFailure(error: unknown): { status: number; code: string; message: string } | undefined {
  if (!(error instanceof Error) || (error.name !== 'VaultError' && error.name !== 'ToolFailure')) return undefined;
  const code = (error as { code?: unknown }).code;
  const typed = typeof code === 'string' ? code : error.name === 'VaultError' ? 'vault_error' : 'tool_error';
  return { status: STATUS_BY_CODE[typed] ?? 400, code: typed, message: error.message };
}

export function requireJsonBody<T = Record<string, unknown>>(req: JsonRouteRequest): T {
  if (req.body === undefined) throw new HttpError(400, 'a JSON body is required', 'body_required');
  return req.body as T;
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) throw new HttpError(413, 'request body too large', 'body_too_large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Methods whose body is meaningful for an API call. */
const BODY_METHODS = new Set<string>(['POST', 'PUT', 'PATCH', 'DELETE']);

function toNodeResponse(res: ServerResponse, response: Response): void {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  if (response.body) {
    const reader = response.body.getReader();
    const pump = async (): Promise<void> => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) await new Promise<void>((resolve) => res.once('drain', resolve));
      }
      res.end();
    };
    void pump().catch(() => res.end());
  } else {
    res.end();
  }
}

/**
 * Register HTTP routes on the dsh web server whenever it exists — now, or once it mounts.
 *
 * The Loader may mount the web server after the plugin that wants to serve routes (and a headless profile has
 * none at all), so the body runs through `ctx.inject`, which re-runs it whenever those services change. The
 * body registers its routes with `scope.effect`, so they leave with the scope. Returns a disposer that also
 * cancels a body that never got to run.
 */
export function registerWhenWebServer(ctx: Context, register: (scope: Context) => void): () => Promise<void> {
  // Always through `ctx.inject`, never with the plugin's own context: Cordis refuses `ctx.webServer` on a
  // context that did not declare the inject ("cannot get property without inject"), and the web server is
  // usually already up by the time a LifeMesh row mounts inside dsh. The injected scope has both services,
  // runs at once when they exist, and re-runs when either is replaced.
  const fiber = ctx.inject(['webServer', 'connection'], (scope) => {
    register(scope);
  });
  return async () => {
    await fiber.dispose();
  };
}

/**
 * Register an authenticated JSON route: connection fence → size-capped body →
 * JSON parse → handler → JSON response. Returns the unregister function.
 */
export function registerJsonRoute(ctx: Context, route: JsonRoute): () => void {
  const methods = route.methods ?? ['GET'];
  return ctx.webServer.register({
    ...{ auth: 'required' as const },
    kind: 'exact',
    path: route.path,
    handler: async (req, res, peer?: unknown) => {
      try {
        const rejection = requestRejection(ctx, req, peer);
        if (rejection) {
          res.writeHead(rejection, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: rejection === 401 ? 'unauthorized' : 'forbidden', message: rejection === 401 ? 'Sign in to dsh first.' : 'This request is not allowed.' } }));
          return;
        }
        const method = (req.method ?? 'GET').toUpperCase() as HttpMethod;
        if (!methods.includes(method)) {
          res.writeHead(405, { allow: methods.join(', '), 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'method_not_allowed', message: `${method} is not allowed here` } }));
          return;
        }
        // All app data, even status and errors, are local. Reject before reading
        // request bodies. Only the static feature manifest needs no vault access.
        const headers = new Headers(req.headers as Record<string, string>);
        const manifest = method === 'GET' && route.path === '/api/lifemesh/ui/manifest';
        if (!manifest && !isLocalRequest({ request: req, headers, method })) {
          throw new HttpError(403, '请在本机打开 LifeMesh 后重试。', 'local_request_required');
        }
        const url = new URL(req.url ?? route.path, 'http://lifemesh.local');
        let body: unknown;
        if (BODY_METHODS.has(method)) {
          const contentType = (req.headers['content-type'] ?? '').toString();
          const raw = await readBody(req, route.maxBodyBytes ?? DEFAULT_MAX_BODY);
          if (raw.length > 0) {
            if (!/^application\/json\b/i.test(contentType)) throw new HttpError(415, 'send JSON with content-type application/json', 'unsupported_media_type');
            const parsed = tryParseJson<unknown>(raw.toString('utf8'));
            if (parsed === undefined) throw new HttpError(400, 'the JSON body could not be parsed', 'invalid_json');
            body = parsed;
          }
        }
        const result = await route.handler({ request: req, method, url, headers, query: url.searchParams, body });
        toNodeResponse(res, result instanceof Response ? result : jsonResponse(result));
      } catch (error) {
        const known = error instanceof HttpError ? undefined : knownFailure(error);
        const status = error instanceof HttpError ? error.status : known?.status ?? 500;
        const message = error instanceof Error ? error.message : String(error);
        if (!(error instanceof HttpError) && !known) ctx.logger('lifemesh').warn(`route ${route.path} failed`);
        toNodeResponse(res, errorResponse(status, error instanceof HttpError ? error.code : known?.code ?? 'internal_error', error instanceof HttpError || known ? message : 'Internal error'));
      }
    },
  });
}

export interface SseStart {
  write: (event: string, data: unknown) => void;
  close: () => void;
}

/** Hand a Node response over to a text/event-stream and return the writer. */
export function startSse(res: ServerResponse): SseStart {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write(': connected\n\n');
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 20_000);
  return {
    write: (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    close: () => {
      clearInterval(heartbeat);
      res.end();
    },
  };
}

/** A text/event-stream route guarded like `registerJsonRoute` (GET only). */
export type SseRouteHandler = (req: JsonRouteRequest, sse: SseStart) => void | (() => void) | Promise<void | (() => void)>;

/** `handler` may return a disposer, run when the client disconnects. */
export function registerSseRoute(ctx: Context, path: string, handler: SseRouteHandler): () => void {
  return ctx.webServer.register({
    ...{ auth: 'required' as const },
    kind: 'exact',
    path,
    handler: async (req, res, peer?: unknown) => {
      const rejection = requestRejection(ctx, req, peer);
      if (rejection) {
        res.writeHead(rejection);
        res.end();
        return;
      }
      const headers = new Headers(req.headers as Record<string, string>);
      if (req.method !== 'GET' || !isLocalRequest({ request: req, method: 'GET', headers })) {
        res.writeHead(403);
        res.end();
        return;
      }
      const sse = startSse(res);
      let cleanup: (() => void) | undefined;
      req.on('close', () => {
        cleanup?.();
        sse.close();
      });
      try {
        cleanup = (await handler({ request: req, method: 'GET', url: new URL(req.url ?? path, 'http://lifemesh.local'), headers, query: new URL(req.url ?? path, 'http://lifemesh.local').searchParams, body: undefined }, sse)) as (() => void) | undefined;
        if (req.destroyed) {
          cleanup?.();
          sse.close();
        }
      } catch (error) {
        sse.write('error', { message: '连接已中断，请从本机重新打开。' });
        sse.close();
      }
    },
  });
}

/** WebSocket-style upgrade route (the blind chat channel) behind the same fence. */
export function registerUpgradeRoute(ctx: Context, path: string, handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>): () => void {
  return ctx.webServer.registerUpgrade({
    ...{ auth: 'required' as const },
    path,
    handler: async (req, socket, head, peer?: unknown) => {
      const rejection = requestRejection(ctx, req, peer);
      if (rejection) {
        socket.end(`HTTP/1.1 ${rejection} Rejected\r\nConnection: close\r\n\r\n`);
        return;
      }
      await handler(req, socket, head);
    },
  });
}

export interface RpcEndpointHandlers {
  [endpoint: string]: (payload: unknown, signal: AbortSignal) => Promise<unknown> | unknown;
}

/** Serve `ctx.connection.rpc.call(channel, endpoint, payload)` from the browser side with one handler map. */
export function registerRpcChannel(ctx: Context, channel: string, handlers: RpcEndpointHandlers): () => Promise<void> {
  return ctx.connection.rpc.handle(channel, async (endpoint, payload, signal) => {
    const handler = Object.prototype.hasOwnProperty.call(handlers, endpoint) ? handlers[endpoint] : undefined;
    if (!handler) return { ok: false, error: { code: 'unknown_endpoint', message: `no handler for ${endpoint}`, details: { endpoint } } };
    try {
      return { ok: true, value: await handler(payload, signal) };
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'internal_error';
      return { ok: false, error: { code, message: error instanceof Error ? error.message : String(error), details: {} } };
    }
  });
}
