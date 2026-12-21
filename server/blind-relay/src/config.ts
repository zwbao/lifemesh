/**
 * Blind relay configuration (docs/05 §4). Everything that touches the outside
 * world — registry lookups, object storage, witnesses, the optional LLM used by
 * the CQL compiler — is injectable so the whole relay runs in-process in tests.
 */
import { randomBytes } from 'node:crypto';
import { fromBase64Url, toBase64Url } from '@lifemesh/dsh-health-core/crypto';

export interface S3Options {
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  forcePathStyle?: boolean;
  /** How long a chunk upload / download URL stays valid. */
  presignTtlSeconds?: number;
}

export interface RelayConfig {
  /** Identifier of this transparency log, recorded in every inclusion proof. */
  logId: string;
  store: 'memory' | 'postgres';
  databaseUrl?: string;
  blobs: 'memory' | 'filesystem' | 's3';
  blobFsDir?: string;
  s3?: S3Options;
  /** 32-byte Ed25519 seeds for the transparency log and for platform manifest signatures. */
  logKeySeed: Uint8Array;
  platformKeySeed: Uint8Array;
  /** Bearer token for human review, org approval and key rotation. */
  adminToken: string;
  /** Dev / mirror mode: KYB is accepted as submitted and clean reviews publish without a human. */
  autoKyb: boolean;
  autoPublish: boolean;
  /** External base URL, used for SHL manifests and same-origin chunk downloads. */
  publicBaseUrl: string;
  registry: { fetchImpl?: typeof fetch; ctgovBaseUrl: string; cacheTtlMs: number; timeoutMs: number };
  /** Docs/04 §4.2: ciphertext is burned 48 h after commit, a drop is auto-accepted after 72 h without an ack. */
  dropTtlHours: number;
  autoAcceptHours: number;
  maxDropBytes: number;
  maxDropChunks: number;
  shl: { defaultTtlHours: number; maxTtlHours: number; defaultMaxReads: number };
  chat: { ttlMinutes: number; maxFrameBytes: number; maxRoomsPerMinute: number };
  /** Read-only witnesses that counter-sign every new tree head (split-view defence). */
  witnesses: string[];
  /** Browser origins allowed to call the API (the B-end portal is a static app on its own origin); `*` or a list. */
  corsOrigins: string[];
  sthIntervalMs: number;
  /** Python used for the R6 AST audit and dry-run; defaults to `python3`. */
  pythonPath: string;
  sidecarSrcDir?: string;
  /** When false the R6 dry-run is skipped and the demand is flagged for manual review. */
  sandboxDryRun: boolean;
  /** R5: cosine similarity over title/summary/criteria; a near-identical demand differing in one eligibility condition freezes the org. */
  similarity: { windowDays: number; semanticThreshold: number; maxSimilarSubmissions: number; freezeHours: number };
  llm?: { endpoint: string; apiKey?: string; model: string };
  /** DAP Leader that aggregates the anonymous counts behind the feasibility dashboard; undefined turns the DAP routes off. */
  dapLeaderUrl?: string;
  /** Optional public, offline-signed, data-only artifact. No signing key on the relay. */
  catalog?: { file: string; publicKey: string; channel: string };
  /** Operator token for the Leader's internal API (task registration, reading a collection). */
  dapAdminToken?: string;
  /** Privacy Pass issuer (docs/03 §5): one demand epoch is one batch window. */
  privacyPass: { epochSeconds: number; maxPerOriginPerEpoch: number };
  now?: () => Date;
  logger?: RelayLogger;
}

export interface RelayLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export const quietLogger: RelayLogger = { info() {}, warn() {}, error() {} };

type RelayDefaults = Pick<RelayConfig, 'store' | 'blobs' | 'autoKyb' | 'autoPublish' | 'publicBaseUrl' | 'registry' | 'dropTtlHours' | 'autoAcceptHours' | 'maxDropBytes' | 'maxDropChunks' | 'shl' | 'chat' | 'witnesses' | 'corsOrigins' | 'sthIntervalMs' | 'pythonPath' | 'sandboxDryRun' | 'similarity' | 'privacyPass'>;

/** PRD defaults for every optional field. */
export function defaultRelayConfig(): RelayDefaults {
  return {
    store: 'memory',
    blobs: 'memory',
    autoKyb: false,
    autoPublish: false,
    publicBaseUrl: 'http://127.0.0.1:8787',
    registry: { ctgovBaseUrl: 'https://clinicaltrials.gov/api/v2', cacheTtlMs: 3_600_000, timeoutMs: 12_000 },
    dropTtlHours: 48,
    autoAcceptHours: 72,
    maxDropBytes: 256 * 1024 * 1024,
    maxDropChunks: 64,
    shl: { defaultTtlHours: 24, maxTtlHours: 24 * 14, defaultMaxReads: 3 },
    chat: { ttlMinutes: 30, maxFrameBytes: 64 * 1024, maxRoomsPerMinute: 5 },
    witnesses: [],
    // Every request is signed with a did:key and no cookies exist, so any origin may call the API by default.
    corsOrigins: ['*'],
    sthIntervalMs: 60_000,
    pythonPath: 'python3',
    sandboxDryRun: true,
    similarity: { windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 20, freezeHours: 72 },
    privacyPass: { epochSeconds: 900, maxPerOriginPerEpoch: 200 },
  };
}

type NestedKeys = 'registry' | 'shl' | 'chat' | 'similarity' | 'privacyPass';
/** Every field is optional; nested sections may be given partially. */
export type RelayConfigInput = Partial<Omit<RelayConfig, NestedKeys>> & {
    registry?: Partial<RelayConfig['registry']>;
    shl?: Partial<RelayConfig['shl']>;
    chat?: Partial<RelayConfig['chat']>;
    similarity?: Partial<RelayConfig['similarity']>;
    privacyPass?: Partial<RelayConfig['privacyPass']>;
  };

/** Fill every optional field with its PRD default and generate keys that were not supplied. */
export function resolveConfig(input: RelayConfigInput): RelayConfig {
  const defaults = defaultRelayConfig();
  const merged = { ...defaults, ...input } as RelayConfig;
  merged.registry = { ...defaults.registry, ...(input.registry ?? {}) };
  merged.shl = { ...defaults.shl, ...(input.shl ?? {}) };
  merged.chat = { ...defaults.chat, ...(input.chat ?? {}) };
  merged.similarity = { ...defaults.similarity, ...(input.similarity ?? {}) };
  merged.privacyPass = { ...defaults.privacyPass, ...(input.privacyPass ?? {}) };
  if (!merged.corsOrigins?.length) merged.corsOrigins = ['*'];
  merged.logId ??= 'lifemesh-tlog-2026';
  merged.logKeySeed ??= new Uint8Array(randomBytes(32));
  merged.platformKeySeed ??= new Uint8Array(randomBytes(32));
  merged.adminToken ??= toBase64Url(new Uint8Array(randomBytes(32)));
  merged.logger ??= quietLogger;
  merged.now ??= () => new Date();
  return merged;
}

/** `LIFEMESH_RELAY_*` environment variables; see README. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const defaults = defaultRelayConfig();
  const seed = (name: string): Uint8Array | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return undefined;
    let bytes: Uint8Array;
    try {
      bytes = fromBase64Url(raw);
    } catch {
      bytes = new Uint8Array();
    }
    if (bytes.length !== 32) throw new Error(`${name} must be a 32-byte base64url seed`);
    return bytes;
  };
  const bool = (name: string, fallback: boolean): boolean => {
    const raw = env[name];
    if (raw === undefined) return fallback;
    return ['1', 'true', 'yes'].includes(raw.toLowerCase());
  };
  const num = (name: string, fallback: number): number => {
    const raw = env[name];
    return raw === undefined || raw === '' ? fallback : Number(raw);
  };
  const s3 = env['LIFEMESH_RELAY_S3_BUCKET']
    ? { bucket: env['LIFEMESH_RELAY_S3_BUCKET'], region: env['LIFEMESH_RELAY_S3_REGION'] ?? 'us-east-1', endpoint: env['LIFEMESH_RELAY_S3_ENDPOINT'], accessKeyId: env['LIFEMESH_RELAY_S3_ACCESS_KEY_ID'], secretAccessKey: env['LIFEMESH_RELAY_S3_SECRET_ACCESS_KEY'], forcePathStyle: bool('LIFEMESH_RELAY_S3_FORCE_PATH_STYLE', false) }
    : undefined;
  return resolveConfig({
    logId: env['LIFEMESH_RELAY_LOG_ID'],
    store: (env['LIFEMESH_RELAY_STORE'] as RelayConfig['store']) ?? 'memory',
    databaseUrl: env['LIFEMESH_RELAY_DATABASE_URL'],
    blobs: (env['LIFEMESH_RELAY_BLOBS'] as RelayConfig['blobs']) ?? 'memory',
    blobFsDir: env['LIFEMESH_RELAY_BLOB_DIR'],
    s3,
    logKeySeed: seed('LIFEMESH_RELAY_LOG_KEY_SEED'),
    platformKeySeed: seed('LIFEMESH_RELAY_PLATFORM_KEY_SEED'),
    adminToken: env['LIFEMESH_RELAY_ADMIN_TOKEN'],
    autoKyb: bool('LIFEMESH_RELAY_AUTO_KYB', false),
    autoPublish: bool('LIFEMESH_RELAY_AUTO_PUBLISH', false),
    publicBaseUrl: env['LIFEMESH_RELAY_PUBLIC_URL'] ?? defaults.publicBaseUrl,
    registry: { ctgovBaseUrl: env['LIFEMESH_RELAY_CTGOV_URL'] ?? defaults.registry.ctgovBaseUrl },
    witnesses: (env['LIFEMESH_RELAY_WITNESSES'] ?? '').split(',').map((w) => w.trim()).filter(Boolean),
    corsOrigins: (env['LIFEMESH_RELAY_CORS_ORIGINS'] ?? '*').split(',').map((o) => o.trim()).filter(Boolean),
    pythonPath: env['LIFEMESH_SIDECAR_PYTHON'] ?? env['LIFEMESH_RELAY_PYTHON'] ?? 'python3',
    sidecarSrcDir: env['LIFEMESH_SIDECAR_SRC'],
    sandboxDryRun: bool('LIFEMESH_RELAY_SANDBOX_DRY_RUN', true),
    llm: env['LIFEMESH_RELAY_LLM_ENDPOINT'] ? { endpoint: env['LIFEMESH_RELAY_LLM_ENDPOINT'], apiKey: env['LIFEMESH_RELAY_LLM_KEY'], model: env['LIFEMESH_RELAY_LLM_MODEL'] ?? 'gpt-4o-mini' } : undefined,
    catalog: env['LIFEMESH_RELAY_CATALOG_FILE'] ? {
      file: env['LIFEMESH_RELAY_CATALOG_FILE'],
      publicKey: env['LIFEMESH_RELAY_CATALOG_PUBLIC_KEY'] ?? '',
      channel: env['LIFEMESH_RELAY_CATALOG_CHANNEL'] ?? 'stable',
    } : undefined,
    dapLeaderUrl: env['LIFEMESH_RELAY_DAP_LEADER_URL'],
    dapAdminToken: env['LIFEMESH_RELAY_DAP_ADMIN_TOKEN'],
    privacyPass: { epochSeconds: num('LIFEMESH_RELAY_PP_EPOCH_SECONDS', defaults.privacyPass.epochSeconds), maxPerOriginPerEpoch: num('LIFEMESH_RELAY_PP_MAX_PER_ORIGIN', defaults.privacyPass.maxPerOriginPerEpoch) },
  });
}
