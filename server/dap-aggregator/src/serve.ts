/** Runs one aggregator on a Node HTTP server, the way the relay is served. */
import { createServer, type Server } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { buildApp } from './app.ts';
import { quietLogger, type DapAggregator } from './aggregator.ts';

export interface ServeOptions {
  port?: number;
  hostname?: string;
  /** Leader: how often closed batches are aggregated and released; 0 disables the timer. */
  processIntervalMs?: number;
}

export async function startAggregatorServer(aggregator: DapAggregator, options: ServeOptions = {}): Promise<{ server: Server; close: () => Promise<void>; url: string }> {
  await aggregator.init();
  const app = buildApp(aggregator);
  const hostname = options.hostname ?? '127.0.0.1';
  const logger = aggregator.options.logger ?? quietLogger;
  const httpServer = createServer(async (request, response) => {
    try {
      await getRequestListener(app.fetch)(request, response);
    } catch (error) {
      logger.error('request failed', { error: error instanceof Error ? error.stack ?? error.message : String(error) });
      if (!response.headersSent) {
        response.statusCode = 500;
        response.end('internal aggregator error');
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port ?? 0, hostname, () => resolve());
  });
  const { port } = httpServer.address() as AddressInfo;
  const timer = options.processIntervalMs && aggregator.role === 'leader' ? setInterval(() => void aggregator.processDueBatches().catch((error: unknown) => logger.warn('scheduled processing failed', { error: String(error) })), options.processIntervalMs) : undefined;
  timer?.unref();
  return {
    server: httpServer,
    url: `http://${hostname}:${port}`,
    close: async () => {
      if (timer) clearInterval(timer);
      await new Promise<void>((resolve, reject) => httpServer.close((error) => (error ? reject(error) : resolve())));
    },
  };
}
