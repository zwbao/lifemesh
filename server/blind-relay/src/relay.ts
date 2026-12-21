/**
 * Relay core: wires store, blobs, keys, transparency log and the services,
 * and implements the one write path into the log — `publish`.
 */
import { randomUUID } from 'node:crypto';
import { MemoryBlobStore, FilesystemBlobStore, S3BlobStore, type BlobStore } from './blob/blob-store.ts';
import { resolveConfig, type RelayConfig } from './config.ts';
import { CtGovRegistry } from './review/r1.ts';
import { RelayKeys } from './signing.ts';
import { MemoryRelayStore } from './store/memory-store.ts';
import { PostgresRelayStore } from './store/postgres-store.ts';
import type { RelayStore, SubmissionRecord } from './store/types.ts';
import { TransparencyLog, publishManifest } from './tlog.ts';
import { VoucherIssuer } from './services/escrow.ts';
import { DropboxService } from './services/dropbox.ts';
import { ShlService } from './services/shl.ts';
import { BlindChatRelay } from './services/chat.ts';
import { PrivacyPassIssuer } from './services/privacy-pass.ts';

export interface RelayRuntime {
  config: RelayConfig;
  store: RelayStore;
  blobs: BlobStore;
  keys: RelayKeys;
  tlog: TransparencyLog;
  registry: CtGovRegistry;
  issuer: VoucherIssuer;
  dropbox: DropboxService;
  shl: ShlService;
  chat: BlindChatRelay;
  /** RFC 9578 Blind-RSA issuer for the anonymous counting line (docs/03 §5). */
  privacyPass: PrivacyPassIssuer;
  publish(record: SubmissionRecord, note?: string): Promise<SubmissionRecord>;
  runSweeps(): Promise<{ expired_drops: number; auto_accepted_drops: number; expired_returns: number; shl_expired: number; chat_rooms_expired: number }>;
  close(): Promise<void>;
}

export async function createRuntime(configInput: Parameters<typeof resolveConfig>[0], injected: { store?: RelayStore; blobs?: BlobStore } = {}): Promise<RelayRuntime> {
  const config = resolveConfig(configInput);
  const store = injected.store ?? (config.store === 'postgres' ? new PostgresRelayStore(config.databaseUrl ?? '') : new MemoryRelayStore());
  if (store instanceof PostgresRelayStore) await store.migrate();
  const blobs = injected.blobs ?? (config.blobs === 's3' && config.s3 ? new S3BlobStore(config.s3) : config.blobs === 'filesystem' && config.blobFsDir ? new FilesystemBlobStore(config.blobFsDir, config.publicBaseUrl) : new MemoryBlobStore(config.publicBaseUrl));
  const keys = new RelayKeys(config.logKeySeed, config.platformKeySeed);
  const tlog = new TransparencyLog(store, keys, config);
  await tlog.load();
  const registry = new CtGovRegistry(config.registry.ctgovBaseUrl, config.registry.fetchImpl ?? fetch, config.registry.cacheTtlMs, config.registry.timeoutMs);
  const issuer = new VoucherIssuer(store);
  const dropbox = new DropboxService(store, blobs, config, issuer);
  const shl = new ShlService(store, blobs, config);
  const chat = new BlindChatRelay(config, (event, fields) => config.logger?.info(`chat.${event}`, fields));
  const privacyPass = new PrivacyPassIssuer(store, { epochSeconds: config.privacyPass.epochSeconds, maxPerOriginPerEpoch: config.privacyPass.maxPerOriginPerEpoch, publicBaseUrl: config.publicBaseUrl, ...(config.now ? { now: config.now } : {}), logger: config.logger });

  const publish = async (record: SubmissionRecord, note?: string): Promise<SubmissionRecord> => {
    const signed = await publishManifest(record.manifest, tlog, keys);
    const now = config.now!().toISOString();
    const updated: SubmissionRecord = { ...record, status: 'published', manifest: signed, signed_manifest: signed, published_at: now, updated_at: now, leaf_index: signed.transparency_proof.leaf_index, ...(note ? { review_note: note } : {}) };
    await store.submissions.update(updated);
    void tlog.notifyWitnesses().catch((error: unknown) => config.logger?.warn('witness notification failed', { error: String(error) }));
    // The demand's counting task is registered on the DAP Leader so devices can report against it right away.
    void registerDapTask(updated).catch((error: unknown) => config.logger?.warn('DAP task registration failed', { error: String(error) }));
    return updated;
  };

  /** `PUT <leader>/internal/tasks` for a published demand's `dap_task_id`; a no-op without a configured Leader. */
  const registerDapTask = async (record: SubmissionRecord): Promise<void> => {
    const leader = config.dapLeaderUrl?.replace(/\/+$/, '');
    const taskId = record.manifest.crypto?.dap_task_id;
    if (!leader || !taskId || !config.dapAdminToken) return;
    const response = await fetch(`${leader}/internal/tasks`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.dapAdminToken}` },
      body: JSON.stringify({ task_id: taskId, demand_id: record.demand_id, org_id: record.org_id }),
    });
    if (!response.ok) throw new Error(`leader responded ${response.status}`);
  };

  const runSweeps = async () => {
    const drops = await dropbox.sweep();
    const shlExpired = await shl.sweep();
    return { expired_drops: drops.expired, auto_accepted_drops: drops.autoAccepted, expired_returns: drops.expiredReturns, shl_expired: shlExpired, chat_rooms_expired: chat.sweep() };
  };

  return {
    config,
    store,
    blobs,
    keys,
    tlog,
    registry,
    issuer,
    dropbox,
    shl,
    chat,
    privacyPass,
    publish,
    runSweeps,
    async close() {
      chat.close();
      await blobs.close();
      await store.close();
    },
  };
}

export const newSubmissionId = (): string => `sub_${randomUUID().replaceAll('-', '')}`;
