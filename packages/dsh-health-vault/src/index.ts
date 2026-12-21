/**
 * `@lifemesh/dsh-health-vault` — the M1 encrypted vault as a dsh plugin.
 * Provides the `healthVault` service every other LifeMesh plugin depends on.
 */
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type {} from '@lifemesh/dsh-health-core/contracts';
import { dataPaths, ensureDataDirs, resolveDataDir } from '@lifemesh/dsh-health-core/host';
import { VaultService } from './service.ts';

export const name = 'health-vault';
export const inject = [] as const;

export const Config = Schema.object({
  dataDir: Schema.string().description('Vault location; defaults to $LIFEMESH_DATA_DIR or <DSH_HOME>/lifemesh.'),
  autoLockMinutes: Schema.number().min(0).default(30).description('Idle minutes before the vault re-locks (0 disables).'),
  sensitiveAuthMinutes: Schema.number().min(0).default(5).description('How long a re-authentication authorises sensitive actions.'),
  discoveryOrigin: Schema.string().description('Optional origin for user-requested compatibility previews and feedback.'),
  discoveryPublicKey: Schema.string().description('Pinned public JWK x for the public discovery vocabulary.'),
  catalogUrl: Schema.string().description('Public signed catalog URL. HTTPS, or loopback HTTP for development.'),
  catalogPublicKey: Schema.string().description('Trusted Ed25519 public JWK x, installed independently of the update server.'),
  catalogChannel: Schema.string().description('Release channel (default stable).'),
  catalogAutoUpdate: Schema.boolean().description('On by default only when the feed and key are configured.'),
  catalogIntervalMinutes: Schema.number().min(1).max(1440).description('Check interval while unlocked (default 360 minutes).'),
  embeddingEndpoint: Schema.string().description('Optional OpenAI-compatible /v1/embeddings base URL (e.g. a local Ollama). Default: offline hashing embedder.'),
  embeddingModel: Schema.string().default('bge-m3'),
});

export type VaultConfig = {
  dataDir?: string;
  autoLockMinutes?: number;
  sensitiveAuthMinutes?: number;
  discoveryOrigin?: string;
  discoveryPublicKey?: string;
  catalogUrl?: string;
  catalogPublicKey?: string;
  catalogChannel?: string;
  catalogAutoUpdate?: boolean;
  catalogIntervalMinutes?: number;
  embeddingEndpoint?: string;
  embeddingModel?: string;
};

export { VaultService, VaultError } from './service.ts';
export { validateFhirResource } from './validate.ts';
export { memorySecretStore, osSecretStore } from './keychain.ts';
export type { CatalogOptions } from './catalog/updates.ts';
export type { SecretStore } from './keychain.ts';
export type { VaultServiceOptions, VaultStatusDetail } from './service.ts';

export async function apply(ctx: Context, config: VaultConfig = {}): Promise<void> {
  const paths = dataPaths(path.resolve(config.dataDir ? config.dataDir : resolveDataDir()));
  await ensureDataDirs(paths);
  const service = new VaultService({
    paths,
    catalog: {
      discoveryOrigin: config.discoveryOrigin ?? process.env.LIFEMESH_DISCOVERY_ORIGIN,
      discoveryPublicKey: config.discoveryPublicKey ?? process.env.LIFEMESH_DISCOVERY_PUBLIC_KEY,
      url: config.catalogUrl ?? process.env.LIFEMESH_CATALOG_URL,
      publicKey: config.catalogPublicKey ?? process.env.LIFEMESH_CATALOG_PUBLIC_KEY,
      channel: config.catalogChannel ?? process.env.LIFEMESH_CATALOG_CHANNEL,
      autoUpdate: config.catalogAutoUpdate ?? process.env.LIFEMESH_CATALOG_AUTO_UPDATE !== '0',
      intervalMinutes: config.catalogIntervalMinutes,
    },
    ...(config.autoLockMinutes !== undefined ? { autoLockMinutes: config.autoLockMinutes } : {}),
    ...(config.sensitiveAuthMinutes !== undefined ? { sensitiveAuthMinutes: config.sensitiveAuthMinutes } : {}),
    embedding: config.embeddingEndpoint ? { endpoint: config.embeddingEndpoint, model: config.embeddingModel ?? 'bge-m3' } : 'hash',
    logger: ctx.logger(name),
  });
  ctx.provide('healthVault', service);
  // Lock (and so close the SQLCipher handle) before the plugin unloads.
  ctx.effect(() => () => void service.lock('manual'), name);
}

/**
 * The same plugin as a default export. Cordis reads `name`, `inject` and
 * `Config` off the object it is handed, so `import plugin from "…"` and
 * `import * as plugin from "…"` both work.
 */
export default { name, inject, Config, apply };
