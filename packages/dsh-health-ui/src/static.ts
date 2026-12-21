/**
 * Static serving for the no-build LifeMesh web app (PRD docs/PRD-Master §4.1).
 *
 * The whole front-end is a handful of native ES modules under `src/web/`, read from disk on
 * first request and cached in memory. Only files with a known extension inside the web root
 * are ever served, so the route can't be talked into returning anything else from the package.
 */
import { requestRejection } from '@lifemesh/dsh-health-core/host';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/** Same-origin only: the app talks to the dsh host and styles itself inline in a few places; nothing else is allowed to run. */
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";

export interface StaticRouteOptions {
  /** URL prefix, no trailing slash (default `/lifemesh`). */
  mountPath?: string;
  /** Directory holding `index.html` (default: `./web` next to this module). */
  webDir?: string;
}

interface CacheEntry {
  body: Buffer;
  etag: string;
  mime: string;
}

/** Default web root: the `web/` directory next to this file, wherever the package is loaded from. */
export function defaultWebDir(): string {
  return fileURLToPath(new URL('./web/', import.meta.url));
}

/**
 * Register the app under `mountPath` (prefix route: `/lifemesh` and everything below it).
 * Returns the disposer.
 */
export function registerStaticApp(ctx: Context, options: StaticRouteOptions = {}): () => void {
  const mount = (options.mountPath ?? '/lifemesh').replace(/\/+$/, '');
  const root = path.resolve(options.webDir ?? defaultWebDir());
  const cache = new Map<string, Promise<CacheEntry | undefined>>();
  let realRoot: Promise<string> | undefined;
  const rootOnce = (): Promise<string> => (realRoot ??= realpath(root));

  const load = (relative: string): Promise<CacheEntry | undefined> => {
    let pending = cache.get(relative);
    if (!pending) {
      pending = (async (): Promise<CacheEntry | undefined> => {
        const ext = path.extname(relative);
        const mime = MIME[ext];
        if (!mime) return undefined;
        const target = path.resolve(root, relative);
        const inside = path.relative(await rootOnce(), await realpath(target).catch(() => target));
        if (inside.startsWith('..') || path.isAbsolute(inside)) return undefined;
        const info = await stat(target).catch(() => undefined);
        if (!info?.isFile()) return undefined;
        const body = await readFile(target);
        // Weak validator: length plus a 32-bit content hash is ample for cache revalidation of a few small modules.
        return { body, mime, etag: `W/"${body.length.toString(16)}-${fnv1a(body).toString(16)}"` };
      })();
      cache.set(relative, pending);
      // A missing file is not cached forever: the next request may come after a deploy.
      pending.catch(() => cache.delete(relative));
    }
    return pending;
  };

  return ctx.webServer.register({
    ...{ auth: 'required' as const },
    kind: 'prefix',
    path: mount,
    handler: async (req: IncomingMessage, res: ServerResponse, peer?: unknown) => {
      const rejection = requestRejection(ctx, req, peer);
      if (rejection) {
        res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(rejection === 401 ? 'Sign in to dsh first.' : 'This request is not allowed.');
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' });
        res.end();
        return;
      }
      let pathname: string;
      try {
        pathname = decodeURIComponent(new URL(req.url ?? mount, 'http://lifemesh.local').pathname);
      } catch {
        res.writeHead(400);
        res.end('bad request');
        return;
      }
      const relative = pathname === mount || pathname === `${mount}/` ? 'index.html' : pathname.slice(mount.length + 1);
      const entry = await load(relative);
      if (!entry) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('Not found');
        return;
      }
      const fresh = req.headers['if-none-match'] === entry.etag;
      const headers: Record<string, string> = {
        'content-type': entry.mime,
        'content-security-policy': CSP,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        // No hashed asset names: always revalidate, the ETag makes it a round trip of headers only.
        'cache-control': 'no-cache',
        etag: entry.etag,
      };
      if (fresh) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      res.writeHead(200, { ...headers, 'content-length': String(entry.body.length) });
      res.end(req.method === 'HEAD' ? undefined : entry.body);
    },
  });
}

/** Small non-cryptographic hash for the ETag; the body length and prefix make accidental collisions irrelevant here. */
function fnv1a(bytes: Buffer): number {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}
