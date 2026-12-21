/**
 * `@lifemesh/dsh-health-ui` — the LifeMesh workspaces (PRD docs/PRD-Master §4.1) as a dsh plugin.
 *
 * Two halves, one package:
 *
 * - the **host half** (`apply`, this file) registers `/api/lifemesh/ui/*` — the data facade over the
 *   vault / ingest / omics services that have no routes of their own — and serves the no-build web app
 *   (six workspaces) under `/lifemesh/`;
 * - the **browser half** (`./client.js`, declared through `dsh.client` and `exports["./client"]`) seats
 *   that app in the dsh Web UI: a `LifeMesh` row in the left sidebar's global panel list and the matching
 *   main panel, which hosts the app in a same-origin frame.
 *
 * Everything that already has routes (matcher, privacy, research, copilot) is consumed by the app directly.
 */
import Schema from '@deepseek-ai/schemastery';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@lifemesh/dsh-health-core/contracts';
import { activeModelSelection, LIFEMESH_VERSION, registerJsonRoute, registerWhenWebServer, streamText, userTextMessage } from '@lifemesh/dsh-health-core/host';
import { buildUiRoutes, KEY_LOINC, PGX_GENES, WEARABLE_METRICS, type UiDeps } from './facade.ts';
import { defaultWebDir, registerStaticApp } from './static.ts';

export const name = 'health-ui';
export const inject = ['healthVault'] as const;

/** Version reported by `GET /api/lifemesh/ui/manifest` and drawn in the app footer. */
export const APP_VERSION = LIFEMESH_VERSION;

export const Config = Schema.object({
  mountPath: Schema.string().default('/lifemesh').description('URL prefix for the standalone app (no trailing slash).'),
  webDir: Schema.string().description('Directory holding index.html and the ES modules; defaults to the package\'s src/web.'),
});

export type UiConfig = { mountPath?: string; webDir?: string };

export interface HealthUiService {
  readonly mountPath: string;
  readonly routePaths: readonly string[];
  readonly keyLabs: readonly string[];
  readonly wearableMetrics: readonly string[];
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    healthUi: HealthUiService;
  }
}

export async function apply(ctx: Context, config: UiConfig = {}): Promise<void> {
  const vault = ctx.healthVault;
  const mountPath = (config.mountPath ?? '/lifemesh').replace(/\/+$/, '');
  // Sibling plugins are looked up on every use, not captured at mount time: inside the suite they may still be loading.
  // Query the registered provider list only. Do not trigger model discovery,
  // ask for credentials or send a probe when the plugin opens.
  const selection = () => {
    if(process.env.LIFEMESH_CHAT_DISABLED==='1')return;
    try {
      const selected=activeModelSelection(ctx);
      const llm=ctx.get('llm');
      if(!selected||!llm)return;
      if(typeof llm.listProviders==='function'&&!llm.listProviders().some(p=>p.id===selected.provider))return;
      return {provider:selected.provider,model:selected.model};
    } catch {return;}
  };
  const routes = buildUiRoutes({
    vault,
    dataDir: vault.statusDetail().dataDir,
    appVersion: APP_VERSION,
    mountPath,
    adapterHost: {
      selection,
      async solve(prompt, expected, cancel) {
        const current = selection();
        if (!current || current.provider !== expected.provider || current.model !== expected.model || cancel.aborted) {
          throw new Error('selection_changed');
        }
        // Use an advertised non-reasoning mode for a bounded column binding.
        // This is per-call; neither the provider/model nor the user's normal
        // chat effort is changed. Older runtimes may not declare efforts.
        const llm=ctx.get('llm');
        const signal=AbortSignal.any([cancel,AbortSignal.timeout(60_000)]);
        const info=await llm?.resolveModelInfo?.(expected.provider,expected.model,signal).catch(()=>undefined);
        const simple=info?.reasoning?.efforts.find(e=>/^(?:none|off|disabled|non[-_]?thinking)$/i.test(e.id));
        if(signal.aborted)throw new Error('selection_changed');
        // One request, no chat history, tools, follow-ups or JSON repair.
        const result = await streamText(ctx,{
          provider:expected.provider, model:expected.model, temperature:0,
          ...(simple ? {reasoningEffort:simple.id,maxTokens:640} : {maxTokens:1536}),
          messages:[userTextMessage(prompt,'lifemesh')], signal,
        });
        const u=result.usage;
        const tokens=u?.totalTokens ?? (u ? u.inputTokens+u.outputTokens+(u.cacheReadTokens??0)+(u.cacheWriteTokens??0) : undefined);
        return {text:result.text,tokens,truncated:result.finishKind==='max-tokens'};
      },
    },
    get ingest() {
      return ctx.get('healthIngest');
    },
    get omics() {
      return ctx.get('healthOmics');
    },
    get matcher() {
      return ctx.get('healthMatcher');
    },
    get sidecar() {
      return ctx.get('healthSidecar');
    },
    get firewall() {
      return ctx.get('healthPrivacyFirewall');
    },
    get privacy() {
      return ctx.get('healthPrivacy');
    },
    get available() {
      return { copilot: Boolean(ctx.get('healthCopilot')), modelSelected: !!selection(), privacy: Boolean(ctx.get('healthPrivacy')), research: Boolean(ctx.get('healthResearch')) };
    },
  });
  const routePaths = routes.map((route) => route.path);
  ctx.provide('healthUi', { mountPath, routePaths, keyLabs: KEY_LOINC, wearableMetrics: WEARABLE_METRICS } satisfies HealthUiService);

  // The web server may mount after this plugin (or never, in a headless profile): register once it is there.
  ctx.effect(
    () =>
      registerWhenWebServer(ctx, (scope) => {
        for (const route of routes) scope.effect(() => registerJsonRoute(scope, route), `health-ui: ${route.path}`);
        scope.effect(() => registerStaticApp(scope, { mountPath, ...(config.webDir ? { webDir: config.webDir } : { webDir: defaultWebDir() }) }), 'health-ui: app');
      }),
    'health-ui: routes',
  );
}

export { buildUiRoutes, registerStaticApp, defaultWebDir, KEY_LOINC, PGX_GENES, WEARABLE_METRICS };
export type { UiDeps };
/**
 * The same plugin as a default export. Cordis reads `name`, `inject` and
 * `Config` off the object it is handed, so `import plugin from "…"` and
 * `import * as plugin from "…"` both work.
 */
export default { name, inject, Config, apply };
