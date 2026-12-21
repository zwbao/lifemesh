/**
 * HTTP surface of one aggregator (docs/05 §4.2).
 *
 *   GET  /hpke_config?task_id=          clients: the HPKE config to seal input shares to
 *   PUT  /tasks/{id}/reports            clients → Leader: a DAP-09 report with a Privacy Pass ticket
 *   PUT  /internal/tasks                operators (and the Leader → Helper): register a counting task
 *   POST /internal/tasks/{id}/aggregate operators → Leader: run a closed batch through both aggregators
 *   POST /internal/tasks/{id}/collect   operators → Leader: release a batch through the privacy gateway
 *   GET  /internal/tasks/{id}/collections/…  the released estimates the relay's feasibility route reads
 *   PUT  /tasks/{id}/aggregations       Leader → Helper: the aggregation sub-protocol
 *   PUT  /tasks/{id}/aggregate_shares   Leader → Helper: its half of a finished batch
 *
 * Errors are DAP problem documents: `{ type, title, status, detail }`.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { DAP_CONTENT_TYPES } from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import { DapAggregator, DapError, type AggregationResponse, type AggregateShareResponse, type CollectorKey, type PrepFinishStep, type PrepInitStep } from './aggregator.ts';

const problem = (c: Context, error: DapError) =>
  c.json({ type: `urn:ietf:params:dap:error:${error.type}`, title: error.type, status: error.status, detail: error.message }, error.status as 400);

const bearer = (c: Context): string => (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');

const taskIdOf = (c: Context): string => c.req.param('taskId') ?? '';

export function buildApp(aggregator: DapAggregator): Hono {
  const app = new Hono();
  const { adminToken, peerToken } = aggregator.options;
  const requireAdmin = (c: Context): void => {
    if (!adminToken || bearer(c) !== adminToken) throw new DapError(401, 'unauthorized', 'an operator token is required');
  };
  const requirePeer = (c: Context): void => {
    if (!peerToken || bearer(c) !== peerToken) throw new DapError(401, 'unauthorized', 'the aggregators share a token; this is not it');
  };
  const leader = (): void => {
    if (aggregator.role !== 'leader') throw new DapError(400, 'invalidMessage', 'this endpoint belongs to the Leader');
  };
  const batchTimeOf = async (c: Context): Promise<number> => {
    const body = (await c.req.json().catch(() => ({}))) as { batch_time?: unknown };
    if (typeof body.batch_time !== 'number' || !Number.isInteger(body.batch_time) || body.batch_time < 0) throw new DapError(400, 'invalidMessage', 'body must be {"batch_time": <unix seconds>}');
    return body.batch_time;
  };

  app.onError((error, c) => {
    if (error instanceof DapError) return problem(c, error);
    aggregator.options.logger?.error('request failed', { error: error instanceof Error ? error.stack ?? error.message : String(error) });
    return c.json({ type: 'urn:ietf:params:dap:error:internalError', title: 'internalError', status: 500, detail: 'internal aggregator error' }, 500);
  });

  app.get('/hpke_config', (c) => {
    return new Response(aggregator.hpkeConfigList(), { headers: { 'content-type': DAP_CONTENT_TYPES.hpkeConfigList, 'cache-control': 'no-store' } });
  });

  app.put('/tasks/:taskId/reports', async (c) => {
    leader();
    const taskId = taskIdOf(c);
    const body = new Uint8Array(await c.req.arrayBuffer());
    const contentType = c.req.header('content-type') ?? '';
    if (!contentType.startsWith(DAP_CONTENT_TYPES.report)) throw new DapError(415, 'invalidMessage', `send ${DAP_CONTENT_TYPES.report}`);
    const accepted = await aggregator.acceptReport(taskId, body, c.req.header('authorization'));
    return c.json({ report_id: accepted.reportId, time: accepted.time }, 201);
  });

  app.put('/internal/tasks', async (c) => {
    requireAdmin(c);
    const body = (await c.req.json()) as { task_id?: unknown; demand_id?: unknown; org_id?: unknown; time_precision_seconds?: unknown; verify_key?: unknown };
    const taskId = body.task_id;
    if (typeof taskId !== 'string' || typeof body.demand_id !== 'string' || typeof body.org_id !== 'string') throw new DapError(400, 'invalidMessage', 'body must be {"task_id", "demand_id", "org_id"}');
    const record = await aggregator.registerTask({
      taskId,
      demandId: body.demand_id,
      orgId: body.org_id,
      ...(typeof body.time_precision_seconds === 'number' ? { timePrecisionSeconds: body.time_precision_seconds } : {}),
      ...(typeof body.verify_key === 'string' ? { verifyKey: body.verify_key } : {}),
    });
    return c.json(record, 201);
  });

  app.get('/internal/tasks', async (c) => {
    requireAdmin(c);
    return c.json({ tasks: await aggregator.listTasks() });
  });

  app.post('/internal/tasks/:taskId/aggregate', async (c) => {
    requireAdmin(c);
    leader();
    const record = await aggregator.aggregateBatch(taskIdOf(c), await batchTimeOf(c));
    if (!record) throw new DapError(404, 'batchUnknown', 'no reports for that batch');
    return c.json(record);
  });

  app.post('/internal/tasks/:taskId/collect', async (c) => {
    requireAdmin(c);
    leader();
    return c.json(await aggregator.collect(taskIdOf(c), await batchTimeOf(c)));
  });

  app.get('/internal/tasks/:taskId/collections/latest', async (c) => {
    requireAdmin(c);
    leader();
    const latest = await aggregator.latestCollection(taskIdOf(c));
    if (!latest) throw new DapError(404, 'batchUnknown', 'no batch has been released yet');
    return c.json(latest);
  });

  app.get('/internal/tasks/:taskId/collections/:batchTime', async (c) => {
    requireAdmin(c);
    leader();
    const state = await aggregator.store.state();
    const record = state.collections.find((entry) => entry.taskId === taskIdOf(c) && entry.batchTime === Number(c.req.param('batchTime')));
    if (!record) throw new DapError(404, 'batchUnknown', 'no such collection');
    return c.json(record);
  });

  app.get('/internal/ledger', async (c) => {
    requireAdmin(c);
    leader();
    const state = await aggregator.store.state();
    return c.json({ annual_cap: aggregator.options.gateway?.annualEpsilon ?? null, entries: state.ledger });
  });

  app.post('/internal/process', async (c) => {
    requireAdmin(c);
    return c.json(await aggregator.processDueBatches());
  });

  // ---- Leader → Helper: the aggregation sub-protocol -------------------------------------------------------------------
  app.put('/tasks/:taskId/aggregations', async (c) => {
    requirePeer(c);
    const payload = (await c.req.json()) as { batch_time: number; steps: Array<PrepInitStep | PrepFinishStep> };
    if (!Number.isInteger(payload.batch_time) || !Array.isArray(payload.steps)) throw new DapError(400, 'invalidMessage', 'body must be {"batch_time", "steps": []}');
    return c.json((await aggregator.helperAggregate(taskIdOf(c), payload)) as AggregationResponse);
  });

  app.put('/tasks/:taskId/aggregate_shares', async (c) => {
    requirePeer(c);
    const payload = (await c.req.json()) as { batch_time: number; report_count: number; collector: CollectorKey };
    if (!Number.isInteger(payload.batch_time) || !Number.isInteger(payload.report_count) || !payload.collector) throw new DapError(400, 'invalidMessage', 'body must be {"batch_time", "report_count", "collector"}');
    return c.json((await aggregator.helperAggregateShare(taskIdOf(c), payload)) as AggregateShareResponse);
  });

  app.get('/healthz', (c) => c.json({ ok: true, role: aggregator.role }));
  return app;
}
