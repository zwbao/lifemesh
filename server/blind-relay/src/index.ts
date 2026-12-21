/**
 * `@lifemesh/blind-relay` — zero-knowledge relay server.
 *
 *   import { createRuntime, startRelayServer } from '@lifemesh/blind-relay';
 *   const runtime = await createRuntime({ store: 'postgres', databaseUrl: process.env.DATABASE_URL });
 *   const server = await startRelayServer(runtime, { port: 8787 });
 */
import { createRuntime, type RelayRuntime } from './relay.ts';
import { buildApp } from './routes.ts';

export { createRuntime, newSubmissionId, type RelayRuntime } from './relay.ts';
export { startRelayServer, type ServeOptions } from './serve.ts';
export { fetchKeys, fetchSync, syncAndVerify, verifyPublishedManifest, verifyHeadChains, HeadTracker, portalHeaders, type RelayKeyInfo, type SyncPage, type ManifestVerification, type OrgIdentity } from './client.ts';
export { buildApp } from './routes.ts';
export { resolveConfig, configFromEnv, defaultRelayConfig, quietLogger, type RelayConfig, type RelayConfigInput, type RelayLogger } from './config.ts';
export { MemoryRelayStore } from './store/memory-store.ts';
export { PostgresRelayStore, SCHEMA_SQL } from './store/postgres-store.ts';
export { MemoryBlobStore, FilesystemBlobStore, S3BlobStore, BlobTokenSigner, type BlobStore } from './blob/blob-store.ts';
export { TransparencyLog, publishManifest, type InclusionProof } from './tlog.ts';
export { RelayKeys, verifyPlatformSignature, verifyOrgSignature, portalSigningBytes, PORTAL_HEADERS } from './signing.ts';
export { DEMAND_MANIFEST_SCHEMA, validateManifestDraft, assertManifest } from './review/schema.ts';
export { reviewSubmission, verdictOf, reviewR4, demandFingerprint, RESUMABLE } from './review/pipeline.ts';
export { CtGovRegistry, sponsorMatches, normaliseOrgName, RECRUITING_STATUSES } from './review/r1.ts';
export { reviewR2, regionsSpan } from './review/r2.ts';
export { auditCql, reviewR3, unlinkedRareCount, COMMON_VARIANTS, RARE_MAF, walkElm } from './review/r3.ts';
export { reviewR5, embed, cosine, structuralDiff } from './review/r5.ts';
export { reviewR6, staticAudit, dryRun, sha256Hex } from './review/r6.ts';
export { compileNaturalLanguage, refineWithLlm, auditCompiled, splitCriteria, isSexRestriction, analyzeEligibility, CONDITION_LEXICON } from './portal/compile.ts';
export { DropboxService, validateEnvelope, RelayError, chunkKey, returnChunkKey, clientDropId, DROP_ID_PATTERN } from './services/dropbox.ts';
export { ShlService } from './services/shl.ts';
export { BlindChatRelay, CHAT_PATH } from './services/chat.ts';
export { VoucherIssuer, depositEscrow, reserveEscrow } from './services/escrow.ts';
export type * from './store/types.ts';
