/**
 * `@lifemesh/dsh-health-ingest` — multi-modal ingestion with provenance tiers
 * and the 5-second human review queue. Provides `healthIngest`.
 */
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type {} from '@lifemesh/dsh-health-core/contracts';
import type { VaultService } from '@lifemesh/dsh-health-vault';
import type { OmicsService } from '@lifemesh/dsh-health-omics';
import { IngestService } from './service.ts';

export const name = 'health-ingest';
export const inject = ['healthVault', 'healthOmics', 'healthSidecar'] as const;

export const Config = Schema.object({
  llmExtraction: Schema.boolean().default(false).description('Deprecated and ignored. Document extraction uses only local rules.'),
  reviewWindowSeconds: Schema.number().min(0).default(5).description('The human confirmation window the review UI counts down.'),
  smartRedirectPort: Schema.number().min(0).default(0).description('Loopback port for the SMART on FHIR redirect (0 = ephemeral).'),
});

export type IngestConfig = {
  llmExtraction?: boolean;
  reviewWindowSeconds?: number;
  smartRedirectPort?: number;
};

export { IngestService, IngestError } from './service.ts';
export type { PendingReview, IngestOptions } from './service.ts';
export { ruleBasedExtractor, createLlmExtractor, confidenceGate, AUTO_COMMIT_GATE, parseLabValue, parseReferenceRange, buildObservationDraft } from './structured-extract.ts';
export type { FhirDraft, DraftExtractor } from './structured-extract.ts';
export { parseAppleHealthExport } from './apple-health.ts';
export { parseWearableCsv, parseDelimited } from './wearable-csv.ts';
export { detectHintType, listZipEntries, readZipEntry } from './hint.ts';
export { verifySmartHealthCard, verifySequencingManifest } from './shc.ts';
export { SmartOnFhirClient } from './smart-on-fhir.ts';

export async function apply(ctx: Context, config: IngestConfig = {}): Promise<void> {
  const vault: VaultService = ctx.healthVault as VaultService;
  if (config.llmExtraction) ctx.logger(name).warn('llmExtraction 已停用，文档仅在本机按规则提取。');
  const service = new IngestService(vault, ctx.healthOmics, ctx.healthSidecar, {
    ...(config.reviewWindowSeconds !== undefined ? { reviewWindowSeconds: config.reviewWindowSeconds } : {}),
    ...(config.smartRedirectPort !== undefined ? { smartRedirectPort: config.smartRedirectPort } : {}),
    logger: {
      info: (m) => ctx.logger(name).info(m),
      warn: (m) => ctx.logger(name).warn(m),
      error: (m) => ctx.logger(name).error(m),
    },
  });
  ctx.provide('healthIngest', service);
}

/**
 * The same plugin as a default export. Cordis reads `name`, `inject` and
 * `Config` off the object it is handed, so `import plugin from "…"` and
 * `import * as plugin from "…"` both work.
 */
export default { name, inject, Config, apply };
