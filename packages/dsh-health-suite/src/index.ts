/**
 * `@lifemesh/dsh-health-suite` — the aggregate entry (PRD docs/05 §2).
 *
 * One Loader row mounts the whole of LifeMesh: the vault, omics, ingest, copilot, autoresearch, matcher and
 * privacy plugins in dependency order, then the UI plugin. The package also carries the suite's browser half
 * (`./client`, generated from the UI's bundle), because dsh discovers browser halves only for Loader rows.
 *
 * Mounting a child is a Cordis `ctx.plugin`: the child's own `inject` list makes it wait for the services it
 * needs, and every child is disposed when the suite is.
 */
import { attachStorageBoundary } from './boundary.ts';
import Schema from '@deepseek-ai/schemastery';
import type { Context } from '@deepseek-ai/cordis';
import * as autoresearch from '@lifemesh/dsh-health-autoresearch';
import * as copilot from '@lifemesh/dsh-health-copilot';
import * as ingest from '@lifemesh/dsh-health-ingest';
import * as matcher from '@lifemesh/dsh-health-matcher';
import * as omics from '@lifemesh/dsh-health-omics';
import * as privacy from '@lifemesh/dsh-health-privacy';
import * as ui from '@lifemesh/dsh-health-ui';
import * as vault from '@lifemesh/dsh-health-vault';

export const name = 'lifemesh-health-suite';
export const inject = [] as const;

/** The child plugins in mount order; the key is what `disabled` and the per-plugin config objects refer to. */
export const CHILDREN = [
  ['vault', vault],
  ['omics', omics],
  ['ingest', ingest],
  ['copilot', copilot],
  ['research', autoresearch],
  ['matcher', matcher],
  ['privacy', privacy],
  ['ui', ui],
] as const;

export type ChildKey = (typeof CHILDREN)[number][0];
export type ChildConfig = Record<string, unknown>;

const configObject = () => Schema.dict(Schema.any()).description('Passed through to the plugin as its Loader config.');

export const Config = Schema.object({
  dataDir: Schema.string().description('Vault location; defaults to $LIFEMESH_DATA_DIR or <DSH_HOME>/lifemesh (the one place it is set for the whole suite).'),
  disabled: Schema.array(Schema.string()).default([]).description(`Child plugins to skip: ${CHILDREN.map(([key]) => key).join(', ')}.`),
  vault: configObject(),
  omics: configObject(),
  ingest: configObject(),
  copilot: configObject(),
  research: configObject(),
  matcher: configObject(),
  privacy: configObject(),
  ui: configObject(),
});

export interface SuiteConfig {
  dataDir?: string;
  disabled?: string[];
  vault?: ChildConfig;
  omics?: ChildConfig;
  ingest?: ChildConfig;
  copilot?: ChildConfig;
  research?: ChildConfig;
  matcher?: ChildConfig;
  privacy?: ChildConfig;
  ui?: ChildConfig;
}

/** The services each child provides, so the suite can tell which children are waiting on a skipped sibling. */
export const PROVIDES: Record<ChildKey, readonly string[]> = {
  vault: ['healthVault'],
  omics: ['healthOmics', 'healthSidecar'],
  ingest: ['healthIngest'],
  copilot: ['healthCopilot', 'healthPrivacyFirewall'],
  research: ['healthResearch'],
  matcher: ['healthMatcher'],
  privacy: ['healthPrivacy'],
  ui: ['healthUi'],
};

/** A loaded child: its key, the module and the fibre (a pending fibre when its services are not there yet). */
export interface MountedChild {
  key: ChildKey;
  plugin: Record<string, unknown>;
  config: Record<string, unknown>;
  fiber: { dispose(): Promise<void> };
}

/**
 * Mount every child that is not disabled. Returns the disposer that unmounts them in reverse order.
 * Children whose injected services never appear (a skipped dependency) stay pending and are disposed with the rest.
 */
export function registerLifeMeshSuite(ctx: Context, config: SuiteConfig = {}): () => Promise<void> {
  const guard=installBoundary(ctx,config);
  try {
    const stop=disposeChildren(mountChildren(ctx,config));
    return async()=>{await stop();guard()};
  }catch(error){
    // A partially mounted suite must keep the guard until the context is disposed.
    ctx.effect(()=>guard);
    throw error;
  }
}

function installBoundary(ctx:Context,config:SuiteConfig){
  const root=typeof config.vault?.dataDir==='string'?config.vault.dataDir:config.dataDir;
  return attachStorageBoundary(ctx,root,true);
}

export async function apply(ctx: Context, config: SuiteConfig = {}): Promise<void> {
  ctx.effect(()=>installBoundary(ctx,config), 'lifemesh-health-suite: storage boundary');
  const mounted = mountChildren(ctx, config);
  const dispose = disposeChildren(mounted);
  ctx.effect(() => dispose, 'lifemesh-health-suite: children');
  // The suite counts as loaded once every child that can load has loaded. A child waiting on a service the
  // host provides (tools, systemPrompt) or that a disabled sibling would have provided stays pending instead
  // of holding the whole row back.
  const mountable = new Set(mounted.flatMap((child) => PROVIDES[child.key]));
  const lifemeshServices = new Set(Object.values(PROVIDES).flat());
  const ready = mounted.filter((child) => ((child.plugin.inject as readonly string[] | undefined) ?? []).every((service) => !lifemeshServices.has(service) || mountable.has(service)));
  // Keep local access on error. The outer boundary stays attached even if the copilot fails: the vault and the other children must keep working without it.
  const outcomes = await Promise.allSettled(ready.map((child) => child.fiber));
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status !== 'rejected') continue;
    const child = ready[index]!;
    // A loader exception can contain paths or connection parameters.
    ctx.logger(name).error(`LifeMesh child ${child.key} failed to load. Local checks may be unavailable.`);
  }
  // Cordis publishes a child's services a tick after its body resolves; the suite counts as loaded only once
  // every service a mounted child provides is actually reachable.
  for (const deadline = Date.now() + 5_000; [...mountable].some((service) => ctx.get(service as never) === undefined) && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 5));
}

function mountChildren(ctx: Context, config: SuiteConfig): MountedChild[] {
  const skip = new Set(config.disabled ?? []);
  const mounted: MountedChild[] = [];
  for (const [key, plugin] of CHILDREN) {
    if (skip.has(key)) continue;
    const childConfig: Record<string, unknown> = { ...(config[key] ?? {}) };
    if (key === 'vault' && config.dataDir && childConfig.dataDir === undefined) childConfig.dataDir = config.dataDir;
    mounted.push({ key, plugin: plugin as unknown as Record<string, unknown>, config: childConfig, fiber: ctx.plugin(plugin as never, childConfig as never) });
  }
  return mounted;
}

function disposeChildren(mounted: MountedChild[]): () => Promise<void> {
  return async () => {
    for (const child of [...mounted].reverse()) await child.fiber.dispose();
  };
}

/**
 * The same plugin as a default export. Cordis reads `name`, `inject` and
 * `Config` off the object it is handed, so `import plugin from "…"` and
 * `import * as plugin from "…"` both work.
 */
export default { name, inject, Config, apply };
