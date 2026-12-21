/**
 * `dsh-health-copilot` — the personal health assistant plugin (docs/02 §1–2).
 *
 *   • Native agent tools over the encrypted vault;
 *   • model access inherited from the host: nothing here talks to a vendor
 *     SDK, every call goes through `ctx.llm`;
 *   • the bidirectional Presidio privacy firewall on the `llm/stream`
 *     waterfall (bypass for loopback endpoints, pseudonymise otherwise);
 *   • non-SaMD guardrails: mandatory triage before each turn, a rewrite hook
 *     when the model tells the user to stop or change a prescription.
 */
import { readFileSync } from 'node:fs';
import type {} from '@deepseek-ai/dsh-agent';
import type { Context as CordisContext } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { HttpError, requireLocalRequest, activeModelSelection, classifyEndpoint, registerJsonRoute, registerSseRoute, registerWhenWebServer } from '@lifemesh/dsh-health-core/host';
import type { HealthPrivacyExchangeService, HealthVaultService, SidecarService } from '@lifemesh/dsh-health-core/contracts';
import { DISCLAIMER } from './guard/nonsamd.ts';
import { collectSensitiveTerms, installNonSaMdGuard, installTriageGuard, PLUGIN, SensitiveTerms } from './guard/hooks.ts';
import { PrivacyFirewall, type FirewallEvent } from './firewall/service.ts';
import { PUBLIC_CONTEXT } from './public-context.ts';
import { installFirewallHook } from './firewall/hook.ts';
import { PUBLIC_TOOLS, createStudyTools } from './tools/study.ts';

export const name = 'health-copilot';
export const inject = ['healthVault', 'tools', 'systemPrompt'];

export const Config: Schema<Config> = Schema.object({
  /** Disabled firewall suspends remote model access. */
  firewall: Schema.boolean().default(true),
  /** Legacy field retained for loading old profiles. Network endpoints are not local. */
  trustPrivateNetwork: Schema.boolean().default(false),
  /** Legacy field retained for loading old profiles. Withhold remote attachments. */
  allowRemoteAttachments: Schema.boolean().default(false),
  /** When the Presidio sidecar is unreachable: keep going with the local detectors, or refuse the request. */
  onPresidioUnavailable: Schema.union(['degrade', 'block']).default('degrade'),
  /** Write `PII_FIREWALL` events to the vault audit log. */
  auditFirewall: Schema.boolean().default(true),
  /** Contact passed to NCBI E-utilities (etiquette; optional). */
  evidenceEmail: Schema.string().default(''),
});

export interface Config {
  firewall: boolean;
  trustPrivateNetwork: boolean;
  allowRemoteAttachments: boolean;
  onPresidioUnavailable: 'degrade' | 'block';
  auditFirewall: boolean;
  evidenceEmail: string;
}

export const COPILOT_PROMPT = [
  '## LifeMesh',
  PUBLIC_CONTEXT,
  'For a personal analysis use health_discover for public capabilities, then health_compute to propose a local check. Propose an answerable analysis when possible. A local inventory is useful for open discovery only. It never sends data back to you. Do not use this for general advice, explicit no-tool requests or self-report only. Stop after the receipt or an unsupported request. Never search files, run commands, ask for secrets, or assume consent.',
  'Answer in the user’s language. Distinguish user reports, verified evidence, hypotheses and unknowns. Never invent a result or UI. Keep placeholders intact. No causal claims from correlation, diagnosis or prescription changes.',
  DISCLAIMER.zh,
].join('\n');

export function validateToolSchemas():string[] {
  const names=createStudyTools(()=>{throw new Error('Unexpected request during schema validation')}).map(t=>t.name);
  if(names.length!==PUBLIC_TOOLS.length||PUBLIC_TOOLS.some(t=>!names.includes(t)))throw new Error('Incomplete public registry');
  return names;
}

export async function apply(ctx: CordisContext, config: Config): Promise<void> {
  const vault = ctx.healthVault as HealthVaultService;
  const sidecar = ctx.get('healthSidecar') as SidecarService | undefined;
  const logger = ctx.logger('lifemesh-health-copilot');
  const terms = new SensitiveTerms(vault);
  ctx.effect(()=>{
    const suspend=vault.on('lock',()=>terms.clear());
    return ()=>{suspend();terms.clear();};
  });
  const alerts: Array<Record<string, unknown>> = [];
  const alertListeners = new Set<(alert: Record<string, unknown>) => void>();

  // ---- privacy firewall (docs/02 §1.2) ----
  const firewall = new PrivacyFirewall(
    {
      logger,
      ...(sidecar ? { sidecar } : {}),
      classify: (selection) => classifyEndpoint(ctx, selection, { trustPrivateNetwork: false }),
      activeModel: () => activeModelSelection(ctx),
      knownTerms: () => terms.get(),
      outboundPaused: () => (ctx.get('healthPrivacy') as HealthPrivacyExchangeService | undefined)?.status?.().outboundPaused !== false,
      ...(config.auditFirewall
        ? {
            audit: async (event: FirewallEvent) => {
              if (!vault.isUnlocked()) return;
              await vault.passive?.(()=>vault.appendAuditEvent('PII_FIREWALL','firewall',{
                entityCount:event.entityCount,entityTypes:event.entityTypes,withheldBlocks:event.withheldBlocks,degraded:event.degraded
              }).catch(()=>undefined));
            },
          }
        : {}),
      onLock: (listener) => vault.on('lock', listener),
    },
    { enabled: config.firewall, trustPrivateNetwork: false, remoteAttachments:'block', onPresidioUnavailable: config.onPresidioUnavailable, audit: config.auditFirewall },
  );
  // The PRD's name (docs/05 §2) comes first; `healthPrivacyFirewall` stays as the alias the other packages read.
  ctx.provide('healthFirewall', firewall);
  ctx.provide('healthPrivacyFirewall', firewall);
  ctx.effect(() => installFirewallHook(ctx, firewall));

  const onAlert=(alert:Record<string,unknown>)=>{
    alerts.push(alert);
    if(alerts.length>200)alerts.shift();
    for(const listener of alertListeners)listener(alert);
  };

  // DSH owns skill discovery. This optional entry point has no access to the vault or the model.
  // The identical SKILL.md ships in the offline suite and is discoverable in a project checkout.
  ctx.effect(() => {
    const fiber = ctx.inject(['skills'], scope => {
      const registry = scope.get('skills') as { register(s: {name:string;source:string;description:string;content:string}): () => void };
      for (const file of ['./skills/lifemesh-adapt/SKILL.md','../../../.dsh/skills/lifemesh-adapt/SKILL.md']) {
        let doc:string;
        try { doc = readFileSync(new URL(file,import.meta.url),'utf8'); } catch { continue; }
        const parts = /^---\nname: lifemesh-adapt\ndescription: ([^\n]+)\n---\n([\s\S]+)$/.exec(doc.replaceAll('\r',''));
        if (!parts) continue;
        scope.effect(() => registry.register({ name:'lifemesh-adapt',source:'runtime',description:parts[1]!,content:parts[2]!.trim() }));
        break;
      }
    });
    return async () => { await fiber.dispose(); };
  });

  // ---- native tools ----
  for (const tool of createStudyTools((session,task)=>{
    if(!vault.studies)throw new Error('Local checks are unavailable');
    return vault.studies.propose(session,task);
  })) {
    ctx.effect(() => ctx.tools.register(tool));
  }
  ctx.effect(() => ctx.systemPrompt.section({ name: 'lifemesh-health-copilot', order: 4500, text: COPILOT_PROMPT }));

  // ---- guardrails on the agent loop ----
  const guardDeps = { vault, firewall, logger, onAlert };
  ctx.effect(() => installTriageGuard(ctx, guardDeps));
  ctx.effect(() => installNonSaMdGuard(ctx, guardDeps));

  // ---- sidebar / UI surface (the UI plugin subscribes to these) ----
  const copilot: HealthCopilotService = {
    toolNames: PUBLIC_TOOLS,
    firewall,
    collectSensitiveTerms: () => collectSensitiveTerms(vault),
    onAlert(listener: (alert: Record<string, unknown>) => void): () => void {
      alertListeners.add(listener);
      return () => alertListeners.delete(listener);
    },
    recentAlerts(): Array<Record<string, unknown>> {
      return [...alerts];
    },
  };
  // Device-level counters only. Never forward chat IDs, service URLs, identity types,
  // user text or alert payloads to the activity view, including its live stream.
  const activity = (e: Omit<FirewallEvent,'mode'>) => ({
    at:e.at, provider:e.provider, model:e.model, entityCount:e.entityCount, withheldBlocks:e.withheldBlocks,
    degraded:e.degraded, statementOnly:e.entityTypes.includes('NO_LOOKUP'),
    blocked:e.entityTypes.includes('PRESIDIO_UNAVAILABLE'),
  });
  const counters = () => {
    const {lastRedaction, ...counts} = firewall.stats();
    return {...counts, ...(lastRedaction && vault.isUnlocked() ? {lastRedaction:activity(lastRedaction)} : {})};
  };
  ctx.provide('healthCopilot', copilot);
  ctx.effect(() => registerWhenWebServer(ctx, (scope) => {
    scope.effect(() =>
      registerJsonRoute(scope, {
        path: '/api/lifemesh/copilot/firewall',
        methods: ['GET', 'POST'],
        handler: async (req) => {
          if (req.method === 'GET') {
            const target=await firewall.classifyActiveModel().catch(()=>undefined);
            return { stats: counters(), endpoint:target ? { provider:target.provider, model:target.model, isLocal:target.isLocal } : {}, options: { trustPrivateNetwork: false, allowRemoteAttachments:false, onPresidioUnavailable: config.onPresidioUnavailable } };
          }
          requireLocalRequest(req);
          const body = (req.body ?? {}) as { enabled?: boolean };
          if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'body must be {"enabled": boolean}', 'invalid_body');
          if(!body.enabled)throw new HttpError(403,'当前环境不允许关闭远程模型保护。','firewall_required');
          firewall.setEnabled(true);
          return { stats: counters() };
        },
      }),
    );
    scope.effect(() =>
      registerSseRoute(scope, '/api/lifemesh/copilot/events', (_req, sse) => {
        const offFirewall = firewall.onEvent((event) => { if (vault.isUnlocked()) sse.write('firewall', activity(event)); });
        const offAlert = copilot.onAlert(() => { if (vault.isUnlocked()) sse.write('alert', {at:new Date().toISOString()}); });
        sse.write('ready', { stats: counters() });
        return () => {
          offFirewall();
          offAlert();
        };
      }),
    );
  }), 'copilot: routes');
}

export interface HealthCopilotService {
  readonly toolNames: readonly string[];
  readonly firewall: PrivacyFirewall;
  collectSensitiveTerms(): Promise<Record<string, string[]>>;
  onAlert(listener: (alert: Record<string, unknown>) => void): () => void;
  recentAlerts(): Array<Record<string, unknown>>;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The privacy firewall under the name the other LifeMesh packages read it by; `healthFirewall` is its PRD name (docs/05 §2, declared by the core contracts). */
    healthPrivacyFirewall: PrivacyFirewall;
    healthCopilot: HealthCopilotService;
  }
}

/**
 * The same plugin as a default export. Cordis reads `name`, `inject` and
 * `Config` off the object it is handed, so `import plugin from "…"` and
 * `import * as plugin from "…"` both work.
 */
export default { name, inject, Config, apply };
