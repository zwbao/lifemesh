/**
 * LifeMesh without dsh: the suite booted on a plain Cordis context with just the two dsh services the
 * plugins inject (`systemPrompt`, `tools`). This is what the standalone `dsh-health` binary and the tests
 * run on; inside dsh the same services come from the Loader tree instead.
 */
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import type { SecretStore } from '@lifemesh/dsh-health-vault';
import { VaultService } from '@lifemesh/dsh-health-vault';
import suite, { Config, type SuiteConfig } from '@lifemesh/dsh-health-suite';
import type { Services } from './services.ts';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

export interface HeadlessOptions {
  /** Vault location; defaults to `$LIFEMESH_DATA_DIR` or `<DSH_HOME>/lifemesh`. */
  dataDir?: string;
  /** Replace the OS keychain store (tests pass an in-memory store so they never touch the user's keychain). */
  secretStore?: SecretStore;
  relayUrl?: string;
  /** Sidecar options passed to the omics plugin. */
  omics?: Record<string, unknown>;
  /** Whether background work may run (the standalone CLI turns it off: a command runs, then exits). */
  background?: boolean;
}

export interface Headless {
  ctx: Context;
  services: Services;
  dispose(): Promise<void>;
}

export async function bootHeadless(options: HeadlessOptions = {}): Promise<Headless> {
  const ctx = new Context();
  const disposers: Array<() => Promise<void> | void> = [];
  const promptFiber = ctx.plugin(SystemPrompt);
  await promptFiber;
  const toolsFiber = ctx.plugin(ToolRuntime);
  await toolsFiber;
  disposers.push(() => toolsFiber.dispose(), () => promptFiber.dispose());
  const paths = dataPaths(resolveDataDir(options.dataDir));
  await ensureDataDirs(paths);
  // The vault is built here rather than mounted from the suite so the CLI controls its secret store and
  // never auto-locks in the middle of a command.
  const vault = new VaultService({ paths, autoLockMinutes: 0, ...(options.secretStore ? { secretStore: options.secretStore } : {}), logger: quiet });
  disposers.push(ctx.provide('healthVault', vault));
  const relay = options.relayUrl ?? process.env.LIFEMESH_RELAY_URL ?? 'https://relay.lifemesh.org';
  const background = options.background ?? false;
  // No dsh host here, so nothing that needs `ctx.llm` is switched on: extraction is rule-based and the
  // research / matcher stages fall back to their deterministic templates.
  const config: SuiteConfig = {
    dataDir: paths.root,
    // `vault` is provided above; the UI needs a web server a headless run has not.
    disabled: ['vault', 'ui'],
    omics: {
      // A command runs and exits: never leave a sidecar idling behind it.
      idleShutdownMinutes: 0,
      ...(process.env.LIFEMESH_SIDECAR_PYTHON ? { python: process.env.LIFEMESH_SIDECAR_PYTHON } : {}),
      ...(process.env.LIFEMESH_SIDECAR_DIR ? { sidecarDir: process.env.LIFEMESH_SIDECAR_DIR } : {}),
      ...(options.omics ?? {}),
    },
    ingest: { llmExtraction: false },
    copilot: { firewall: true },
    research: { useHostModel: false },
    matcher: { autoSync: background, autoEvaluate: background, useHostModel: false, relayUrl: relay },
    privacy: { autoCount: background, autoReconcile: background, relayUrl: relay },
  };
  const fiber = ctx.plugin(suite, Config(config as never));
  await fiber;
  disposers.push(() => fiber.dispose(), () => vault.lock().catch(() => undefined));
  return {
    ctx,
    services: {
      vault,
      ingest: must<Services['ingest']>(ctx, 'healthIngest'),
      omics: must<Services['omics']>(ctx, 'healthOmics'),
      research: must<Services['research']>(ctx, 'healthResearch'),
      matcher: must<Services['matcher']>(ctx, 'healthMatcher'),
      privacy: must<Services['privacy']>(ctx, 'healthPrivacy'),
      firewall: ctx.get('healthPrivacyFirewall'),
      sidecar: ctx.get('healthSidecar'),
    },
    dispose: async () => {
      for (const disposer of disposers.reverse()) await disposer();
    },
  };
}

// The suite's `apply` returns only once every child service is reachable, so these cannot be missing here.
const must = <T>(ctx: Context, name: string): T => {
  const service = ctx.get(name) as T | undefined;
  if (service === undefined) throw new Error(`LifeMesh service ${name} did not load`);
  return service;
};

export function resolveDataDir(explicit?: string): string {
  if (explicit) return explicit;
  const fromEnv = process.env.LIFEMESH_DATA_DIR?.trim();
  if (fromEnv) return fromEnv;
  const home = process.env.DSH_HOME?.trim();
  if (home) return `${home.replace(/\/+$/, '')}/lifemesh`;
  throw new Error('no data directory: set LIFEMESH_DATA_DIR or DSH_HOME');
}
