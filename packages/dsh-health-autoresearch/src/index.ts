/** Local research only. No host model, network client or autonomous subscriptions. */
import type { Context as CordisContext } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { HttpError, dataPaths, registerJsonRoute, registerSseRoute, registerWhenWebServer, requireUnlocked } from '@lifemesh/dsh-health-core/host';
import type { HealthAutoResearchService, HealthOmicsService, HealthVaultService, SidecarService } from '@lifemesh/dsh-health-core/contracts';
import { ANALYTES, WEARABLE_METRICS } from '@lifemesh/dsh-health-core/util';
import { AutoResearchService, ResearchSpecError } from './service.ts';
import { renderResearchMdTemplate, PRESETS } from './spec.ts';

export const name = 'health-autoresearch';
export const inject = ['healthVault', 'healthOmics'];

export const Config: Schema<Config> = Schema.object({
  /** Interpreter for sandboxed scripts; defaults to the sidecar venv. */
  pythonPath: Schema.string().default(''),
  /** Per-script limits (docs/02 §3.5: 300 s, 8 GiB). */
  scriptTimeoutSeconds: Schema.number().default(300),
  memoryLimitGb: Schema.number().default(8),
  /** Legacy config kept for compatibility. A flag cannot grant disclosure rights. */
  useHostModel: Schema.boolean().default(false),
  /** Contact passed to NCBI E-utilities (etiquette; optional). */
  evidenceEmail: Schema.string().default(''),
});

export interface Config {
  pythonPath: string;
  scriptTimeoutSeconds: number;
  memoryLimitGb: number;
  useHostModel: boolean;
  evidenceEmail: string;
}


export async function apply(ctx: CordisContext, config: Config): Promise<void> {
  const vault = ctx.healthVault as HealthVaultService;
  const omics = ctx.healthOmics as HealthOmicsService;
  const sidecar = ctx.get('healthSidecar') as SidecarService | undefined;
  const logger = ctx.logger('lifemesh-health-autoresearch');
  const paths = dataPaths(vault.dataDir);

  const service = new AutoResearchService({
    vault,
    omics,
    paths,
    ...(sidecar ? { sidecar } : {}),
    logger,
    sandboxOptions: { ...(config.pythonPath ? { pythonPath: config.pythonPath } : {}), timeoutMs: config.scriptTimeoutSeconds * 1000, memoryBytes: Math.round(config.memoryLimitGb * 1024 ** 3) },
  });
  ctx.provide('healthResearch', service);
  ctx.effect(() => () => service.dispose());
  const locked = (what: string): void => requireUnlocked(!vault.isUnlocked(), what);
  ctx.effect(() => registerWhenWebServer(ctx, (scope) => {
    const profileOf = (query: URLSearchParams): string => {
      locked('research');
      const id = query.get('profile_id') ?? vault.getActiveProfileId();
      if (!id) throw new HttpError(400, 'profile_id is required', 'missing_profile');
      if (id !== vault.getActiveProfileId()) throw new HttpError(409, '请先切换到目标档案。', 'profile_mismatch');
      return id;
    };
    scope.effect(() =>
      registerJsonRoute(scope, {
        path: '/api/lifemesh/research/runs',
        methods: ['GET'],
        handler: async (req) => ({ runs: await service.listRuns(profileOf(req.query)), modelAvailable: false }),
      }),
    );
    scope.effect(() =>
      registerJsonRoute(scope, {
        path: '/api/lifemesh/research/preview',
        methods: ['POST'],
        handler: async (req) => {
          locked('research preview');
          const body = (req.body ?? {}) as { profile_id?: string; research_md?: string };
          if (typeof body.research_md !== 'string' || typeof body.profile_id !== 'string' || !body.profile_id) {
            throw new HttpError(400, 'research_md and profile_id are required', 'invalid_body');
          }
          try {
            return { ...await service.previewResearch(body.profile_id, body.research_md), modelAvailable: false };
          } catch (error) {
            if (error instanceof ResearchSpecError) return { ok: false, errors: error.errors };
            throw error;
          }
        },
      }),
    );
    scope.effect(() =>
      registerJsonRoute(scope, {
        path: '/api/lifemesh/research/run',
        methods: ['GET', 'POST', 'DELETE'],
        handler: async (req) => {
          if (req.method === 'POST') {
            const body = (req.body ?? {}) as { profile_id?: string; research_md?: string };
            if (typeof body.research_md !== 'string') throw new HttpError(400, 'body must be {"research_md": string, "profile_id"?}', 'invalid_body');
            try {
              return await service.startResearchRun(body.profile_id ?? vault.getActiveProfileId() ?? '', body.research_md);
            } catch (error) {
              if (error instanceof ResearchSpecError) throw new HttpError(422, `${error.message} (errors: ${JSON.stringify(error.errors)})`, 'invalid_research_md');
              throw error;
            }
          }
          const runId = req.query.get('run_id') ?? '';
          if (!runId) throw new HttpError(400, 'run_id is required', 'missing_run');
          if (req.method === 'DELETE') {
            await service.abortResearchRun(runId);
            return { aborted: runId };
          }
          return service.getResearchRunStatus(runId);
        },
      }),
    );
    scope.effect(() =>
      registerJsonRoute(scope, {
        path: '/api/lifemesh/research/experiments',
        methods: ['GET', 'POST'],
        handler: async (req) => {
          const profileId = profileOf(req.query);
          if (profileId!==vault.getActiveProfileId()) throw new HttpError(409,'请先切换到目标档案。','profile_mismatch');
          if (req.method === 'GET') return { experiments: await service.listExperimentRecords(profileId) };
          const body = (req.body ?? {}) as Record<string, unknown>;
          if (!Array.isArray(body['primaryEndpoints'])) throw new HttpError(400, 'body must include primaryEndpoints', 'invalid_body');
          return service.createNof1Experiment(profileId, body);
        },
      }),
    );
    scope.effect(() =>
      registerJsonRoute(scope, {
        path: '/api/lifemesh/research/experiment',
        methods: ['GET', 'POST'],
        handler: async (req) => {
          const experimentId = req.query.get('experiment_id') ?? ((req.body ?? {}) as { experiment_id?: string }).experiment_id ?? '';
          if (!experimentId) throw new HttpError(400, 'experiment_id is required', 'missing_experiment');
          const experiment=await service.getExperiment(experimentId);
          if (!experiment || experiment.profileId!==vault.getActiveProfileId())
            throw new HttpError(404,'当前档案中没有该实验。','missing_experiment');
          if (req.method === 'GET') return { experiment };
          return service.evaluateNof1Experiment(experimentId);
        },
      }),
    );
    scope.effect(() =>
      registerJsonRoute(scope, {
        path: '/api/lifemesh/research/radar',
        methods: ['POST'],
        handler: async (req) => service.triggerLiteratureRadarSweep(profileOf(req.query)),
      }),
    );
    scope.effect(() =>
      registerJsonRoute(scope, {
        path: '/api/lifemesh/research/template',
        methods: ['GET'],
        handler: async (req) => {
          const preset = PRESETS.find(p => p === (req.query.get('preset') ?? 'multiomics_cross_modal'));
          if (!preset) throw new HttpError(400, 'Unknown research preset', 'invalid_preset');
          const draft=req.query.get('mode')==='draft';
          const researchMd=renderResearchMdTemplate(preset,draft?'draft':'template');
          if(!draft || preset!=='multiomics_cross_modal') return {researchMd};
          // No report content, profile context, file paths or readings here.
          const vocabulary=[
            ...WEARABLE_METRICS.map(m=>({key:m.metricType,terms:[m.zh,m.en,...m.aliases]})),
            ...ANALYTES.flatMap(a=>a.loinc && a.category!=='vitals'?
              [{key:a.loinc,terms:[a.loinc,a.zh,a.en,...a.aliases]}]:[]),
          ];
          return {researchMd,vocabulary};
        },
      }),
    );
    scope.effect(() =>
      registerSseRoute(scope, '/api/lifemesh/research/events', (_req, sse) => {
        locked('research');
        const session = vault.localSession;
        const off = service.onLog((event) => {
          if (session && vault.localSession === session && vault.isUnlocked()) sse.write('log', event);
        });
        sse.write('ready', { ok: true });
        return off;
      }),
    );
  }), 'autoresearch: routes');
}

export type { HealthAutoResearchService };
export default { name, inject, Config, apply };
