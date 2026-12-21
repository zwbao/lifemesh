/** Local screening for the active profile. Public sync and deterministic auto-evaluation are opt-in. */
import path from 'node:path';
import type { Context as CordisContext } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { HttpError, dataPaths, registerJsonRoute, registerWhenWebServer, requireLocalRequest, requireUnlocked, type JsonRoute } from '@lifemesh/dsh-health-core/host';
import type { HealthMatcherService, HealthOmicsService, HealthVaultService } from '@lifemesh/dsh-health-core/contracts';
import { defaultPolicy, effectivePolicy, formatPolicyYaml, parsePolicyYaml, PolicyError, readPolicyText } from './policy.ts';
import { RelayTrustError } from './sync.ts';
import { fileMatcherStore, MatcherService, type MatcherLogger } from './service.ts';

export const name = 'health-matcher';
export const inject = ['healthVault', 'healthOmics'];

export const Config: Schema<Config> = Schema.object({
  /** The blind relay to follow; `LIFEMESH_RELAY_URL` overrides it. */
  relayUrl: Schema.string().default(process.env['LIFEMESH_RELAY_URL'] ?? 'https://relay.lifemesh.org'),
  /** Read-only witnesses whose signed tree heads are compared with the relay's (split-view defence). */
  witnessUrls: Schema.array(Schema.string()).default([]),
  /** Pull and verify new demands in the background, every `sync_interval_minutes` of the policy. */
  autoSync: Schema.boolean().default(false),
  /** Evaluate what the sync brought, right after it. */
  autoEvaluate: Schema.boolean().default(false),
  /** @deprecated Legacy settings cannot enable a model. */
  useHostModel: Schema.boolean().default(false),
  /** docs/05 §6: one demand's Stage 1 is fused at 500 ms. */
  stage1TimeoutMs: Schema.number().default(500),
  /** @deprecated No model budget is consumed. */
  maxStage2PerRun: Schema.number().default(0),
});

export interface Config {
  relayUrl: string;
  witnessUrls: string[];
  autoSync: boolean;
  autoEvaluate: boolean;
  useHostModel: boolean;
  stage1TimeoutMs: number;
  maxStage2PerRun: number;
}


/** Lossless JSON, the shape every tool's canonical output must have. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export async function apply(ctx: CordisContext, config: Config): Promise<void> {
  const vault = ctx.healthVault as HealthVaultService;
  const omics = ctx.healthOmics as HealthOmicsService;
  const paths = dataPaths(vault.dataDir);
  const logger = ctx.logger('lifemesh-health-matcher') as unknown as MatcherLogger;
  const relayUrl = (process.env['LIFEMESH_RELAY_URL'] ?? config.relayUrl).replace(/\/+$/, '');
  const witnesses = (process.env['LIFEMESH_RELAY_WITNESSES'] ?? '').split(',').map((url) => url.trim()).filter(Boolean);

  const service = new MatcherService({ vault, omics, paths, store: fileMatcherStore(path.join(paths.root, 'matcher.json'), { baseUrl: relayUrl, witnessUrls: witnesses.length ? witnesses : config.witnessUrls }), relayUrl, witnessUrls: witnesses.length ? witnesses : config.witnessUrls, logger, stage1TimeoutMs: config.stage1TimeoutMs });
  ctx.provide('healthMatcher', service);
  await service.loadPolicyLenient();

  const locked = (what: string): void => requireUnlocked(!vault.isUnlocked(), what);
  const profileOf = (query: URLSearchParams, requested?: unknown): string => {
    locked('research');
    const id = vault.getActiveProfileId();
    if (!id || (requested !== undefined && requested !== id) || query.getAll('profile_id').some(value => value !== id)) {
      throw new HttpError(403, '仅可操作当前档案', 'profile_mismatch');
    }
    return id;
  };
  const publicCard = async (card: Awaited<ReturnType<MatcherService['listOpportunities']>>[number]) => {
    const manifest = card.manifest as { title?: { en?: string; zh?: string }; publisher?: { org_name?: string; kyb_trust_grade?: string; org_id?: string }; value_proposition?: Record<string, unknown>; scenario_type?: string; expires_at?: string; transparency_proof?: Record<string, unknown> };
    return { demandId: card.match.demandId, title: manifest.title?.zh ?? manifest.title?.en ?? card.match.demandId, scenarioType: manifest.scenario_type, org: manifest.publisher?.org_name, orgTrustGrade: manifest.publisher?.kyb_trust_grade, valueProposition: manifest.value_proposition, expiresAt: manifest.expires_at, transparencyProof: manifest.transparency_proof, status: card.match.matchStatus, score: card.match.matchScore, criteria: card.criteria, notify: card.notify, evaluatedAt: card.match.evaluatedAt };
  };

  // ---- background sync ---------------------------------------------------------------------------------------
  if (config.autoSync === true && typeof vault.passive === 'function') {
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    const schedule = (delay: number): void => {
      if (stopped) return;
      // Node treats a delay over 2^31-1 ms as 1 ms. Preserve longer policy intervals.
      const wait = Math.min(delay, 2_147_483_647);
      timer = setTimeout(() => {
        if (delay > wait) schedule(delay - wait);
        else if (!stopped) void vault.passive?.(tick);
      }, wait);
      timer.unref?.();
    };
    const tick = async (): Promise<void> => {
      if (stopped) return;
      let minutes = 360;
      try {
        if (vault.isUnlocked()) {
          const policy = await service.getPolicy();
          minutes = policy.global_defaults?.sync_interval_minutes ?? 360;
          if (!stopped && policy.global_defaults?.sync_enabled === true) {
            const session = vault.localSession;
            await service.syncGlobalDemands();
            if (!stopped && config.autoEvaluate === true && session && vault.localSession === session) {
              const id = vault.getActiveProfileId();
              const profile = await vault.getProfile(id);
              if (!stopped && profile?.allowDemandMatching === true && vault.localSession === session) await service.evaluateAllPending(id);
            }
          }
        }
      } catch (error) {
        logger.warn('scheduled sync or local screening stopped', { code: error instanceof RelayTrustError ? error.code : 'unavailable' });
      }
      schedule(minutes * 60_000);
    };
    schedule(5_000);
    ctx.effect(() => () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    });
  }
  ctx.effect(() => () => void service.dispose());

  // ---- JSON routes for the Exchange workspace ------------------------------------------------------------------
  ctx.effect(() => registerWhenWebServer(ctx, (scope) => {
    const localRoute = (route: JsonRoute) => registerJsonRoute(scope, {
      ...route,
      handler: async req => {
        requireLocalRequest(req);
        locked('research');
        const session = vault.localSession;
        if (!session) throw new HttpError(403, '授权会话已失效', 'session_required');
        try {
          const result = await route.handler(req);
          if (!vault.isUnlocked() || vault.localSession !== session) throw new HttpError(409, '档案已切换', 'profile_changed');
          return result;
        } catch (error) {
          if (error instanceof PolicyError) throw new HttpError(422, '请在本地策略中核对文件，当前匹配已停用', 'invalid_policy');
          if (error instanceof HttpError || (error instanceof Error && ['ToolFailure', 'VaultError'].includes(error.name))) throw error;
          throw new HttpError(503, '研究服务暂不可用，请检查本地策略和服务状态', 'research_unavailable');
        }
      },
    });
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/status',
        methods: ['GET'],
        handler: async () => {
          locked('research');
          await service.loadPolicyLenient();
          return { relayUrl, unlocked: true, policyProblem: service.policyProblem()?.message ?? null, modelAvailable: false, pinned: (await service.pinnedKeys().catch(() => undefined)) ?? null };
        },
      }),
    );
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/sync',
        methods: ['POST'],
        handler: async () => {
          locked('demand sync');
          try {
            return await service.syncGlobalDemands();
          } catch (error) {
            if (error instanceof RelayTrustError) throw new HttpError(502, '无法验证公开需求', `relay_${error.code}`);
            throw error;
          }
        },
      }),
    );
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/run',
        methods: ['POST'],
        handler: async (req) => {
          locked('matching');
          const body = (req.body ?? {}) as { profile_id?: string; force?: boolean };
          const profileId = profileOf(req.query, body.profile_id);
          const batch = await service.evaluatePendingBatch(profileId, { force: body.force === true });
          return { ...batch, evaluated: batch.results.length, byStatus: countBy(batch.results.map((r) => r.matchStatus)) };
        },
      }),
    );
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/opportunities',
        methods: ['GET'],
        handler: async (req) => {
          locked('opportunities');
          const profileId = profileOf(req.query);
          return { profileId, opportunities: await Promise.all((await service.listOpportunities(profileId)).map(publicCard)) };
        },
      }),
    );
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/notify',
        methods: ['POST'],
        handler: async (req) => {
          const body = (req.body ?? {}) as { demand_ids?: unknown; profile_id?: unknown };
          profileOf(req.query, body.profile_id);
          if (!Array.isArray(body.demand_ids) || !body.demand_ids.every(id => typeof id === 'string')) throw new HttpError(400, 'body must be {"demand_ids": string[]}', 'invalid_body');
          await service.markNotified(body.demand_ids);
          return { ok: true };
        },
      }),
    );
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/dismiss',
        methods: ['POST'],
        handler: async (req) => {
          locked('opportunities');
          const body = (req.body ?? {}) as { profile_id?: string; demand_id?: string };
          const profileId = profileOf(req.query, body.profile_id);
          if (!profileId || !body.demand_id) throw new HttpError(400, 'body must include profile_id and demand_id', 'invalid_body');
          await service.dismissOpportunity(profileId, body.demand_id);
          return { dismissed: body.demand_id };
        },
      }),
    );
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/demand',
        methods: ['GET'],
        handler: async (req) => {
          locked('research');
          const demandId = req.query.get('demand_id') ?? '';
          if (!demandId) throw new HttpError(400, 'demand_id is required', 'missing_demand');
          const detail = await service.inspectDemand(demandId, profileOf(req.query));
          if (!detail) throw new HttpError(404, `demand ${demandId} has not been synced`, 'unknown_demand');
          return detail;
        },
      }),
    );
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/demands',
        methods: ['GET'],
        handler: async (req) => {
          const profileId = profileOf(req.query);
          const demands = await vault.listSyncedDemands();
          const rows = [];
          for (const demand of demands) {
            const manifest = demand.manifest as { title?: { en?: string; zh?: string }; publisher?: { org_name?: string; kyb_trust_grade?: string }; scenario_type?: string; expires_at?: string; value_proposition?: { economic_incentive?: { enabled?: boolean; per_participant_usd_cents?: number } } };
            const match = profileId ? await service.currentMatch(profileId, demand) : undefined;
            rows.push({ demandId: demand.demandId, title: manifest.title?.zh ?? manifest.title?.en ?? demand.demandId, org: manifest.publisher?.org_name, trustGrade: manifest.publisher?.kyb_trust_grade, scenarioType: manifest.scenario_type, expiresAt: demand.expiresAt, verified: demand.merkleVerified, leafIndex: demand.merkleLeafIndex, incentive: manifest.value_proposition?.economic_incentive, match: match ? { status: match.matchStatus, score: match.matchScore, policy: match.policyVerdict, evaluatedAt: match.evaluatedAt, dismissed: match.userDismissed } : null });
          }
          return { demands: rows };
        },
      }),
    );
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/policy',
        methods: ['GET', 'PUT'],
        handler: async (req) => {
          const body = (req.body ?? {}) as { profile_id?: unknown; yaml?: unknown; passphrase?: unknown };
          const id = profileOf(req.query, body.profile_id);
          const session = vault.localSession;
          if (req.method === 'PUT') {
            if (typeof body.yaml !== 'string') throw new HttpError(400, '请提供策略文件', 'invalid_body');
            let policy;
            try {
              policy = parsePolicyYaml(body.yaml);
            } catch (error) {
              if (error instanceof PolicyError) throw new HttpError(422, error.message, 'invalid_policy');
              throw error;
            }
            if (!session || body.profile_id !== id || typeof body.passphrase !== 'string' || !body.passphrase) {
              throw new HttpError(401, '请在本机确认当前档案和口令', 'sensitive_reauth_required');
            }
            await service.writePolicy(policy, body.passphrase);
          }
          const yaml = await readPolicyText(paths.policy) ?? formatPolicyYaml(defaultPolicy());
          if (!session || session !== vault.localSession || id !== profileOf(req.query)) throw new HttpError(409, '档案已切换', 'profile_changed');
          try {
            const policy = parsePolicyYaml(yaml);
            const effective = effectivePolicy(policy, { profileId: id });
            return { yaml, policy, effective, summary: service.describePolicy(effective), problem: null };
          } catch (error) {
            if (!(error instanceof PolicyError)) throw error;
            return { yaml, policy: null, effective: null, summary: [], problem: { message: error.message, issues: error.issues } };
          }
        },
      }),
    );
    scope.effect(() =>
      localRoute({
        path: '/api/lifemesh/match/verify-log',
        methods: ['GET'],
        handler: async () => {
          locked('research');
          return service.verifyLog();
        },
      }),
    );
  }), 'matcher: routes');
}

function countBy(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return out;
}

export type { HealthMatcherService };
export default { name, inject, Config, apply };
