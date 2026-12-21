/**
 * `dsh-health-privacy` — the exchange side of LifeMesh (docs/03 §5, docs/04, docs/05 §2 `healthPrivacy`).
 *
 *   • the opt-in counting scheduler for local rehearsals (Privacy Pass ticket + DAP);
 *   • scenarios A–E as one state machine the user walks: de-identified preview → re-authenticated
 *     eConsent → HPKE envelope to the blind relay; SMART Health Links; the double-blind E2EE chat;
 *     Compute-to-Data; the blinded voucher wallet; return of results; the Kill Switch.
 *
 * The exchange workspaces own consent. Actions such as signing
 * an eConsent and sending a Compute-to-Data result — additionally need a re-authentication window the
 * user opens from the UI or the CLI with their passphrase. The model never sees that passphrase.
 */
import path from 'node:path';
import type { Context as CordisContext } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { HttpError, dataPaths, registerJsonRoute, registerSseRoute, registerWhenWebServer, requireUnlocked, requireLocalRequest, type JsonRoute } from '@lifemesh/dsh-health-core/host';
import type { HealthOmicsService, HealthPrivacyFirewallService, HealthVaultService, ScenarioType, SidecarService } from '@lifemesh/dsh-health-core/contracts';
import { PrivacyExchangeService, type Approval } from './service.ts';
import type { LocalRehearsal } from './access.ts';
import { RelayClientError } from './relay-client.ts';
import { PrivacyStateStore } from './store.ts';

export const name = 'health-privacy';
export const inject = ['healthVault', 'healthOmics'];

export const Config: Schema<Config> = Schema.object({
  /** The blind relay: drop boxes, SHL hosting, chat, vouchers. `LIFEMESH_RELAY_URL` overrides it. */
  relayUrl: Schema.string().default(process.env['LIFEMESH_RELAY_URL'] ?? 'https://relay.lifemesh.org'),
  /** The Privacy Pass issuer when it is not the relay itself. */
  privacyPassIssuerUrl: Schema.string().default(''),
  /** An unrelated origin for voucher redemption (docs/04 §6.2 step 4); the relay when empty. */
  redemptionBaseUrl: Schema.string().default(''),
  /** Override the demand's `dap_leader_url` / `dap_helper_url` (e.g. the relay's proxy). */
  dapLeaderUrl: Schema.string().default(''),
  dapHelperUrl: Schema.string().default(''),
  /** Send queued counting reports in the background. */
  autoCount: Schema.boolean().default(false),
  countingIntervalSeconds: Schema.number().default(60),
  /** Poll the relay for delivery acknowledgements, voucher signatures and returned reports. */
  autoReconcile: Schema.boolean().default(false),
  reconcileIntervalMinutes: Schema.number().default(15),
  /** Outbound consent needs a fresh passphrase (docs/04 §1.3: 生物识别/口令验证并端到端加密发送). */
  requireReauth: Schema.boolean().default(true),
  reauthWindowSeconds: Schema.number().default(300),
  previewTtlMinutes: Schema.number().default(30),
  /** Local differential privacy per value for Compute-to-Data results. */
  c2dEpsilon: Schema.number().default(1),
});

export interface Config {
  relayUrl: string;
  privacyPassIssuerUrl: string;
  redemptionBaseUrl: string;
  dapLeaderUrl: string;
  dapHelperUrl: string;
  autoCount: boolean;
  countingIntervalSeconds: number;
  autoReconcile: boolean;
  reconcileIntervalMinutes: number;
  requireReauth: boolean;
  reauthWindowSeconds: number;
  previewTtlMinutes: number;
  c2dEpsilon: number;
}


/** Lossless JSON, the shape every tool's canonical output must have. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const SCENARIOS: ScenarioType[] = ['A_trial', 'B_rwd', 'C_longitudinal', 'D_compute', 'E_care_share'];
const str = (value: unknown): string => String(value ?? '');

export async function apply(ctx: CordisContext, config: Config): Promise<void> {
  const vault = ctx.healthVault as HealthVaultService;
  const omics = ctx.healthOmics as HealthOmicsService;
  const logger = ctx.logger('lifemesh-health-privacy');
  const paths = dataPaths(vault.dataDir);
  const relayUrl = (process.env['LIFEMESH_RELAY_URL'] ?? config.relayUrl).replace(/\/+$/, '');
  const store = new PrivacyStateStore(path.join(paths.root, 'privacy', 'state.json'), () => (vault.isUnlocked() ? vault.keys.mvk : undefined));
  await store.load();

  const service = new PrivacyExchangeService(
    {
      vault,
      omics,
      // Only an explicit in-process rehearsal binding can permit traffic.
      // It cannot be populated by the configuration schema or a web request.
      rehearsal: ctx.get('healthExchangeRehearsal') as LocalRehearsal | undefined,
      // Resolved on every use: the copilot and omics plugins may load after this one.
      get firewall() {
        return ctx.get('healthFirewall') as HealthPrivacyFirewallService | undefined;
      },
      get sidecar() {
        return ctx.get('healthSidecar') as SidecarService | undefined;
      },
      store,
      paths,
      logger: logger as never,
    },
    {
      relayBaseUrl: relayUrl,
      privacyPassIssuerUrl: (process.env['LIFEMESH_PRIVACY_PASS_ISSUER_URL'] || config.privacyPassIssuerUrl || relayUrl).replace(/\/+$/, ''),
      ...(config.redemptionBaseUrl ? { redemptionBaseUrl: config.redemptionBaseUrl } : {}),
      ...(config.dapLeaderUrl ? { dapLeaderUrl: config.dapLeaderUrl } : {}),
      ...(config.dapHelperUrl ? { dapHelperUrl: config.dapHelperUrl } : {}),
    },
    { requireReauth: config.requireReauth, reauthWindowSeconds: config.reauthWindowSeconds, previewTtlMinutes: config.previewTtlMinutes, c2dEpsilon: config.c2dEpsilon },
  );
  ctx.provide('healthPrivacy', service);
  ctx.effect(() => () => {
    for (const room of service.chatSessions()) service.closeChat(room.roomToken);
  });

  const locked = (what: string): void => requireUnlocked(!vault.isUnlocked(), what);
  const profileOf = (value: unknown): string => {
    const id = str(value) || vault.getActiveProfileId();
    if (!id) throw new HttpError(400, 'profile_id is required', 'missing_profile');
    return id;
  };
  /** A remote server may echo credentials in its diagnostic strings. */
  const through = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof RelayClientError) throw new HttpError(error.status >= 500 ? 502 : error.status, '中继未确认本次请求。', 'relay_refused');
      throw error;
    }
  };


  // ---- background: counting and reconciliation -------------------------------------------------------------
  const schedule = (run: () => Promise<void>, everyMs: () => number): void => {
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    const tick = async (): Promise<void> => {
      if (stopped || !vault.passive) return;
      try {
        await vault.passive(run);
      } catch {
        logger.warn('scheduled privacy task failed');
      }
      if (stopped) return;
      timer = setTimeout(() => void tick(), everyMs());
      timer.unref?.();
    };
    timer = setTimeout(() => void tick(), 3_000);
    timer.unref?.();
    ctx.effect(() => () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    });
  };
  if (config.autoCount && service.status().rehearsal) {
    schedule(async () => {
      if (vault.isUnlocked()) await service.pumpCounting();
    }, () => Math.max(5, config.countingIntervalSeconds) * 1000);
  }
  if (config.autoReconcile && service.status().rehearsal) {
    schedule(async () => {
      if (vault.isUnlocked()) await service.reconcile();
    }, () => Math.max(1, config.reconcileIntervalMinutes) * 60_000);
  }

  // ---- JSON routes for the Exchange and Value & Audit workspaces ---------------------------------------------
  const registerLocal = (scope: CordisContext, route: JsonRoute) => registerJsonRoute(scope, {
    ...route,
    handler: req => {
      requireLocalRequest(req);
      return route.handler(req);
    },
  });
  ctx.effect(() => registerWhenWebServer(ctx, (scope) => {
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/status',
        methods: ['GET'],
        handler: async () => ({ ...service.status(), ...(vault.isUnlocked() ? { grants: await service.listGrants(), chats: service.chatSessions() } : { grants: [], chats: [] }) }),
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/authorize',
        methods: ['POST'],
        handler: async (req) => {
          locked('consent confirmation');
          const body = (req.body ?? {}) as { passphrase?: unknown; approval?: Approval };
          if (typeof body.passphrase !== 'string' || !body.passphrase) throw new HttpError(400, 'body must be {"passphrase": string}', 'invalid_body');
          return service.authorizeConsent(body.passphrase, body.approval);
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/preview',
        methods: ['POST'],
        handler: async (req) => {
          locked('the de-identified preview');
          const body = (req.body ?? {}) as { profile_id?: string; demand_id?: string; contact?: { phone?: string; email?: string }; resource_uids?: string[] };
          if (!body.demand_id) throw new HttpError(400, 'body must include demand_id', 'invalid_body');
          return through(() => service.buildDeidentifiedPreview(profileOf(body.profile_id), body.demand_id!, { resourceUids: body.resource_uids, contact: body.contact }));
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/consent',
        methods: ['POST'],
        handler: async (req) => {
          locked('consent');
          const body = (req.body ?? {}) as { profile_id?: string; demand_id?: string; scenario_type?: string; preview_id?: string; genomic_risk_confirmation?: string; contact?: { phone?: string; email?: string }; resource_uids?: string[] };
          if (!body.demand_id || !body.preview_id || !SCENARIOS.includes(body.scenario_type as ScenarioType)) throw new HttpError(400, 'body must include demand_id, preview_id and a valid scenario_type', 'invalid_body');
          return through(() => service.executeConsentGrant(profileOf(body.profile_id), body.demand_id!, body.scenario_type as ScenarioType, body.preview_id!, { genomicRiskConfirmation: body.genomic_risk_confirmation, contact: body.contact, resourceUids: body.resource_uids }));
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/grants',
        methods: ['GET'],
        handler: async (req) => {
          locked('grants');
          const profileId = req.query.get('profile_id') ?? undefined;
          return { grants: await service.listGrants(profileId), wallet: vault.getActiveProfileId() || profileId ? await service.walletBalance(profileId ?? vault.getActiveProfileId()!) : null };
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/revoke',
        methods: ['POST'],
        handler: async (req) => {
          locked('revocation');
          const body = (req.body ?? {}) as { grant_id?: string };
          if (!body.grant_id) throw new HttpError(400, 'body must include grant_id', 'invalid_body');
          await service.revokeConsentGrant(body.grant_id);
          return { revoked: body.grant_id, pendingRevokes: service.status().pendingRevokes };
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/kill-switch',
        methods: ['POST'],
        handler: async (req) => {
          locked('the Kill Switch');
          const body = (req.body ?? {}) as { profile_id?: string };
          return service.killAllActiveGrants(body.profile_id || undefined);
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/resume',
        methods: ['POST'],
        handler: async () => {
          locked('outbound sharing');
          await service.resumeOutbound();
          return service.status();
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/shl',
        methods: ['GET', 'POST'],
        handler: async (req) => {
          locked('SMART Health Links');
          if (req.method === 'GET') {
            const grantId = req.query.get('grant_id') ?? '';
            if (!grantId) throw new HttpError(400, 'grant_id is required', 'invalid_body');
            return { link: await service.shlLink(grantId) };
          }
          const body = (req.body ?? {}) as { profile_id?: string; preview_id?: string; resource_uids?: unknown[]; expires_hours?: number; require_passcode?: boolean; label?: string };
          if (!Array.isArray(body.resource_uids) || !body.resource_uids.length) throw new HttpError(400, 'body must include resource_uids', 'invalid_body');
          const input = { profileId: profileOf(body.profile_id), resourceUids: body.resource_uids.map(str),
            expiresHours: Number(body.expires_hours ?? 24), requirePasscode: body.require_passcode !== false, ...(body.label ? { label: body.label } : {}) };
          if (!body.preview_id) return service.buildCarePreview(input);
          return through(() => service.createCareShl(input, body.preview_id));
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/wallet',
        methods: ['GET'],
        handler: async (req) => {
          locked('the wallet');
          const profileId = req.query.get('profile_id') ?? vault.getActiveProfileId() ?? '';
          return { wallet: profileId ? await service.walletBalance(profileId) : null, vouchers: await service.listVouchers(profileId || undefined) };
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/redeem',
        methods: ['POST'],
        handler: async (req) => {
          locked('voucher redemption');
          const body = (req.body ?? {}) as { voucher_id?: string; payout?: { type?: string; target?: string } };
          if (!body.voucher_id || !body.payout) throw new HttpError(400, 'body must be {"voucher_id", "payout": {type, target}}', 'invalid_body');
          return through(() => service.redeemBlindedVoucher(body.voucher_id!, { type: body.payout!.type, target: body.payout!.target }));
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/chat/open',
        methods: ['POST'],
        handler: async (req) => {
          locked('the blind chat');
          const body = (req.body ?? {}) as { profile_id?: string; demand_id?: string };
          if (!body.demand_id) throw new HttpError(400, 'body must include demand_id', 'invalid_body');
          const room = await through(() => service.openBlindChat(profileOf(body.profile_id), body.demand_id!));
          return { roomToken: room.roomToken, nickname: room.nickname, inviteCode: room.inviteCode, expiresAt: room.expiresAt, relayWsUrl: room.relayWsUrl, publicKey: room.publicKeyB64Url };
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/chat/sessions',
        methods: ['GET'],
        handler: async () => ({ sessions: service.chatSessions() }),
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/chat/bind',
        methods: ['POST'],
        handler: async (req) => {
          const body = (req.body ?? {}) as { room_token?: string; invite_code?: string };
          if (!body.room_token || !body.invite_code) throw new HttpError(400, 'body must include room_token and invite_code', 'invalid_body');
          return service.bindChatPeer(body.room_token, body.invite_code);
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/chat/send',
        methods: ['POST'],
        handler: async (req) => {
          const body = (req.body ?? {}) as { room_token?: string; text?: string };
          if (!body.room_token || typeof body.text !== 'string') throw new HttpError(400, 'body must include room_token and text', 'invalid_body');
          return service.sendChatMessage(body.room_token, body.text);
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/chat/close',
        methods: ['POST'],
        handler: async (req) => {
          const body = (req.body ?? {}) as { room_token?: string };
          if (!body.room_token) throw new HttpError(400, 'body must include room_token', 'invalid_body');
          service.closeChat(body.room_token);
          return { closed: body.room_token };
        },
      }),
    );
    scope.effect(() =>
      registerSseRoute(scope, '/api/lifemesh/privacy/chat/messages', (req, sse) => {
        requireLocalRequest(req);
        const roomToken = req.url.searchParams.get('room_token') ?? '';
        const session = service.chat(roomToken);
        if (!session) {
          sse.write('error', { code: 'chat_not_found' });
          sse.close();
          return;
        }
        const off = service.onChatMessage(roomToken, (event) => sse.write('message', event));
        sse.write('ready', { roomToken });
        return off;
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/c2d/prepare',
        methods: ['POST'],
        handler: async (req) => {
          locked('Compute-to-Data');
          const body = (req.body ?? {}) as { profile_id?: string; demand_id?: string };
          if (!body.demand_id) throw new HttpError(400, 'body must include demand_id', 'invalid_body');
          return through(() => service.prepareComputeToData(profileOf(body.profile_id), body.demand_id!));
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/c2d/send',
        methods: ['POST'],
        handler: async (req) => {
          locked('Compute-to-Data');
          const body = (req.body ?? {}) as { profile_id?: string; demand_id?: string; preview?: Array<Record<string, unknown>> };
          if (!body.demand_id) throw new HttpError(400, 'body must include demand_id', 'invalid_body');
          const profileId = profileOf(body.profile_id);
          if (!Array.isArray(body.preview) || !body.preview.length) throw new HttpError(400, '缺少要确认的预览行。', 'invalid_body');
          return through(() => service.sendComputeToDataResult(profileId, body.demand_id!, body.preview!));
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/reconcile',
        methods: ['POST'],
        handler: async () => {
          locked('reconciliation');
          return service.reconcile();
        },
      }),
    );
    scope.effect(() =>
      registerLocal(scope, {
        path: '/api/lifemesh/privacy/counting',
        methods: ['GET', 'POST'],
        handler: async (req) => {
          // POST sends what is due now (GET only reports).
          if (req.method === 'POST') {
            locked('anonymous counting');
            await service.pumpCounting();
          }
          return service.countingStatus();
        },
      }),
    );
  }), 'privacy: routes');
}

export type { PrivacyExchangeService };
export default { name, inject, Config, apply };
