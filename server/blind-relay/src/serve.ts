/**
 * HTTP + WebSocket front end for a runtime (docs/05 §4): the Hono app behind a
 * plain `http.Server`, the blind chat relay on its `upgrade` event, and the
 * periodic signed-tree-head refresh, sweeps and witness pushes.
 */
import { getRequestListener } from '@hono/node-server';
import { createServer, type Server } from 'node:http';
import type { RelayRuntime } from './relay.ts';
import { buildApp } from './routes.ts';

export interface ServeOptions {
  port?: number;
  hostname?: string;
}

/** Serves the HTTP app and the WebSocket chat relay; schedules STH signing, sweeps and witness pushes. */
export async function startRelayServer(runtime: RelayRuntime, options: ServeOptions = {}): Promise<{ server: Server; close: () => Promise<void>; url: string }> {
  const app = buildApp(runtime);
  const hostname = options.hostname ?? '127.0.0.1';
  const timers: NodeJS.Timeout[] = [];
  const httpServer = createServer(async (request, response) => {
    try {
      await getRequestListener(app.fetch)(request, response);
    } catch (error) {
      runtime.config.logger?.error('request failed', { error: error instanceof Error ? error.stack ?? error.message : String(error) });
      if (!response.headersSent) {
        response.statusCode = 500;
        response.end('internal relay error');
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port ?? 8787, hostname, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : options.port ?? 8787;
  const detachChat = runtime.chat.attach(httpServer);
  timers.push(
    setInterval(() => void runtime.tlog.currentSth(), runtime.config.sthIntervalMs),
    setInterval(() => void runtime.runSweeps().catch((error: unknown) => runtime.config.logger?.error('sweep failed', { error: String(error) })), 60_000),
    setInterval(() => void runtime.tlog.notifyWitnesses().catch(() => undefined), runtime.config.sthIntervalMs),
  );
  for (const timer of timers) timer.unref();
  return {
    server: httpServer,
    url: `http://${hostname}:${port}`,
    close: async () => {
      for (const timer of timers) clearInterval(timer);
      detachChat();
      httpServer.closeAllConnections?.();
      await new Promise<void>((done) => httpServer.close(() => done()));
      await runtime.close();
    },
  };
}
