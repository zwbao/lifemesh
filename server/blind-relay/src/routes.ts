/**
 * HTTP + WebSocket surface of the relay (docs/05 §4.1–4.4).
 *
 *   /v1/demands, /v1/tlog     public, no identity
 *   /v1/dropbox, /v1/shl      public, bearer-style receipt / management tokens (hashes stored)
 *   /v1/chat                  WebSocket relay of ciphertext frames
 *   /v1/vouchers/redeem       anonymous settlement exit
 *   /v1/portal/*              organisations: every request signed with the key behind the org's did:key
 *   /v1/admin/*               relay operators: human review, KYB approval
 */
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { checkValidity, MAX_CATALOG_BYTES, verifyCatalog } from '@lifemesh/dsh-health-core/catalog';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { canonicalJson, concat, ed25519FromDidKey, ed25519Sign, ed25519ToBase64Url, fromBase64Url, fromHex, toBase64Url, utf8 } from '@lifemesh/dsh-health-core/crypto';
import { DAP_CONTENT_TYPES, PRIVACY_PASS_DIRECTORY_PATH, PRIVACY_PASS_REQUEST_MEDIA_TYPE, PRIVACY_PASS_REQUEST_MEDIA_TYPE_ALIAS, PRIVACY_PASS_RESPONSE_MEDIA_TYPE } from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import type { HpkeEnvelope } from '@lifemesh/dsh-health-core/crypto';
import { VOUCHER_DENOMINATIONS_CENTS, isVoucherDenomination, type BlindedVoucherToken } from '@lifemesh/dsh-health-core/crypto/blind-voucher';
import { compileNaturalLanguage, auditCompiled, refineWithLlm } from './portal/compile.ts';
import { RESUMABLE, demandFingerprint, reviewR4, reviewSubmission } from './review/pipeline.ts';
import { cors } from 'hono/cors';
import { PORTAL_HEADERS, portalSigningBytes, verifyOrgSignature } from './signing.ts';
import type { FeasibilityEstimate } from '@lifemesh/dsh-health-core/contracts';
import type { RelayRuntime } from './relay.ts';
import { newSubmissionId } from './relay.ts';
import type { OrgRecord, ReviewReport, SubmissionEnvelope, SubmissionRecord } from './store/types.ts';
import { SHL_VIEWER_HTML } from './shl-viewer.ts';
import { RelayError } from './services/dropbox.ts';
import { depositEscrow } from './services/escrow.ts';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(
    status: number,
    message: string,
    code = 'bad_request',
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

/** The caller's network address, as the reverse proxy reports it or as the socket shows it. */
function peerAddress(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return forwarded;
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return incoming?.socket?.remoteAddress || 'unknown';
}
const iso = (d: Date) => d.toISOString();

/** Verifies the did:key signature on a portal request and returns the organisation. */
async function requireOrg(c: Context, runtime: RelayRuntime): Promise<string> {
  // Request headers come off `c.req`; `c.header()` is the response-header accessor.
  const orgId = c.req.header(PORTAL_HEADERS.org) ?? '';
  const timestamp = c.req.header(PORTAL_HEADERS.timestamp) ?? '';
  const nonce = c.req.header(PORTAL_HEADERS.nonce) ?? '';
  const signature = c.req.header(PORTAL_HEADERS.signature) ?? '';
  const org = orgId ? await runtime.store.orgs.get(orgId) : undefined;
  if (!org) throw new HttpError(401, '机构未完成 KYB 或 org id 无效', 'unknown_org');
  const ts = Date.parse(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60_000) throw new HttpError(401, '时间戳偏离超过 5 分钟', 'stale_timestamp');
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(nonce)) throw new HttpError(401, 'nonce 格式无效', 'bad_nonce');
  const pathWithQuery = new URL(c.req.url).pathname + (new URL(c.req.url).search || '');
  const rawBody = c.req.method === 'GET' || c.req.method === 'DELETE' ? '' : await c.req.text();
  if (!verifyOrgSignature(orgId, portalSigningBytes(c.req.method, pathWithQuery, rawBody, timestamp, nonce), signature)) throw new HttpError(401, '机构签名无效', 'bad_signature');
  if (!(await runtime.store.nonces.putOnce(`${orgId}:${nonce}`, iso(new Date(ts + 10 * 60_000))))) throw new HttpError(409, 'nonce 已使用（重放）', 'replayed_nonce');
  // The body was consumed above; Hono caches the parsed text for the handler.
  c.set('rawBody', rawBody);
  return orgId;
}

function requireAdmin(c: Context, runtime: RelayRuntime): void {
  const auth = c.req.header('authorization') ?? '';
  if (auth !== `Bearer ${runtime.config.adminToken}`) throw new HttpError(401, '需要管理员令牌', 'admin_required');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON', 'invalid_json');
  }
}

async function submissionOf(runtime: RelayRuntime, idOrDemandId: string): Promise<SubmissionRecord> {
  const record = (await runtime.store.submissions.get(idOrDemandId)) ?? (await runtime.store.submissions.getByDemandId(idOrDemandId));
  if (!record) throw new HttpError(404, '需求不存在', 'unknown_demand');
  return record;
}

/** Human review decision → publish or close; publishing is the only path into the log. */
async function decideSubmission(runtime: RelayRuntime, record: SubmissionRecord, decision: 'approve' | 'reject', note: string, actor: string): Promise<SubmissionRecord> {
  if (!['pending_review', 'returned', 'suspended'].includes(record.status)) throw new HttpError(409, `当前状态 ${record.status} 不允许人工复核`, 'wrong_status');
  if (decision === 'reject') {
    const rejected: SubmissionRecord = { ...record, status: 'rejected', review_note: note, updated_at: iso(runtime.config.now!()) };
    await runtime.store.submissions.update(rejected);
    return rejected;
  }
  // A suspended demand is publishable the moment its escrow covers the incentive again.
  if (record.status === 'suspended' && (await reviewR4(record.manifest, runtime.store)).outcome !== 'pass') {
    throw new HttpError(409, '托管资金不足的挂起需求不能直接批准：请先补足托管资金', 'escrow_unfunded');
  }
  return runtime.publish(record, `${actor}: ${note}`);
}

type Variables = { rawBody: string; orgId: string };

export function buildApp(runtime: RelayRuntime): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();
  const { config } = runtime;

  // The B-end portal is a static app on its own origin. Requests carry a did:key signature instead of cookies, so
  // cross-origin access is safe; which origins may call is the operator's choice (`*` by default).
  const allowedOrigins = new Set(config.corsOrigins);
  app.use(
    '*',
    cors({
      origin: allowedOrigins.has('*') ? '*' : (origin) => (origin && allowedOrigins.has(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowHeaders: [...Object.values(PORTAL_HEADERS), 'authorization', 'content-type', 'x-drop-receipt-token', 'x-shl-management-token', 'x-shl-passcode', 'x-lifemesh-device-key', 'x-lifemesh-epoch', 'x-lifemesh-liveness', 'x-lifemesh-device-signature'],
      exposeHeaders: ['location', 'content-disposition'],
      maxAge: 3600,
    }),
  );

  app.onError((error, c) => {
    if (error instanceof RelayError || error instanceof HttpError) return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
    config.logger?.error('unhandled', { error: error instanceof Error ? error.stack ?? error.message : String(error) });
    return c.json({ error: { code: 'internal', message: 'internal relay error' } }, 500);
  });

  // ---- public: keys, health, transparency log, sync ----
  app.get('/healthz', (c) => c.json({ ok: true, tree_size: runtime.tlog.size, store: config.store, blobs: runtime.blobs.backend }));
  app.get('/v1/measurements/catalog.jws', async (c) => {
    const feed = config.catalog;
    if (!feed) return c.notFound();
    try {
      // Open once so an atomic file replacement cannot mix two releases.
      const handle = await open(feed.file, 'r');
      let signed: string;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_CATALOG_BYTES) throw new Error();
        signed = (await handle.readFile('utf8')).trim();
      } finally { await handle.close(); }
      const catalog = await verifyCatalog(signed, feed.publicKey);
      const now = config.now!();
      checkValidity(catalog, feed.channel, now);
      const ttl = Math.min(300, Math.floor((Date.parse(catalog.expiresAt) - now.getTime()) / 1000));
      return c.body(signed, 200, { 'Content-Type': 'application/jose', 'Cache-Control': `public, max-age=${ttl}, must-revalidate`, 'X-Content-Type-Options': 'nosniff' });
    } catch {
      return c.json({ error: { code: 'catalog_unavailable' } }, 503, { 'Cache-Control': 'no-store' });
    }
  });
  app.get('/v1/keys', (c) => c.json({ log_id: config.logId, log_key: runtime.keys.logPublicKey, platform_key: runtime.keys.platformPublicKey, algorithms: { signature: 'Ed25519', tree: 'RFC6962-SHA256' } }));

  // ---- anonymous counting (docs/03 §5, docs/05 §4.2): no account, no identity ----
  // The RFC 9578 issuer directory: one blind-RSA key per demand epoch.
  app.get(PRIVACY_PASS_DIRECTORY_PATH, async (c) => {
    const directory = await runtime.privacyPass.directory();
    return c.json(directory, 200, { 'cache-control': 'no-store' });
  });
  app.post('/v1/privacy-pass/token-request', async (c) => {
    const contentType = c.req.header('content-type') ?? '';
    if (![PRIVACY_PASS_REQUEST_MEDIA_TYPE, PRIVACY_PASS_REQUEST_MEDIA_TYPE_ALIAS].some((type) => contentType.startsWith(type))) throw new HttpError(415, `send ${PRIVACY_PASS_REQUEST_MEDIA_TYPE}`, 'unsupported_media_type');
    const issued = await runtime.privacyPass.issue({
      body: new Uint8Array(await c.req.arrayBuffer()),
      deviceKey: c.req.header('x-lifemesh-device-key') ?? '',
      epoch: Number(c.req.header('x-lifemesh-epoch')),
      declaration: c.req.header('x-lifemesh-liveness') ?? '',
      signature: c.req.header('x-lifemesh-device-signature') ?? '',
      origin: peerAddress(c),
    });
    return new Response(new Uint8Array(issued), { status: 200, headers: { 'content-type': PRIVACY_PASS_RESPONSE_MEDIA_TYPE, 'cache-control': 'no-store' } });
  });
  // The DAP upload, proxied to the Leader with the ticket intact: one origin serves the whole counting line.
  app.put('/v1/dap/tasks/:taskId/reports', async (c) => {
    const leader = config.dapLeaderUrl?.replace(/\/+$/, '');
    if (!leader) throw new HttpError(503, '匿名计数聚合器未配置', 'dap_unavailable');
    const body = new Uint8Array(await c.req.arrayBuffer());
    const upstream = await fetch(`${leader}/tasks/${encodeURIComponent(c.req.param('taskId'))}/reports`, {
      method: 'PUT',
      headers: { 'content-type': DAP_CONTENT_TYPES.report, ...(c.req.header('authorization') ? { authorization: c.req.header('authorization')! } : {}) },
      body,
    });
    return new Response(upstream.body, { status: upstream.status, headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' } });
  });

  app.get('/v1/tlog/sth', (c) => c.json(runtime.tlog.currentSth()));
  app.get('/v1/tlog/consistency', (c) => {
    const first = Number(c.req.query('first'));
    const second = Number(c.req.query('second'));
    if (!Number.isInteger(first) || !Number.isInteger(second) || first < 0 || second < first) throw new HttpError(400, 'first/second 必须是非负整数且 second ≥ first', 'bad_range');
    try {
      return c.json({ first, second, consistency_path: runtime.tlog.consistencyProof(first, second), signed_tree_head: runtime.tlog.currentSth() });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error), 'bad_range');
    }
  });
  app.get('/v1/tlog/witnesses', async (c) => c.json({ tree_size: runtime.tlog.size, receipts: await runtime.store.witnesses.list(runtime.tlog.size) }));
  app.get('/v1/tlog/leaves', async (c) => {
    const leaves = await runtime.store.tlog.leaves();
    const from = Math.max(0, Number(c.req.query('from') ?? 0));
    const to = Math.min(leaves.length, Number(c.req.query('to') ?? leaves.length));
    return c.json(leaves.slice(from, to));
  });

  // `cursor` is the next leaf index to return (0 = from the beginning); `next_cursor` is where the next page starts.
  app.get('/v1/demands/sync', async (c) => {
    const cursor = Number(c.req.query('cursor') ?? 0);
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 100)));
    if (!Number.isInteger(cursor) || cursor < 0) throw new HttpError(400, 'cursor 必须是非负整数', 'bad_cursor');
    const records = await runtime.store.submissions.listPublishedSince(cursor, limit);
    const now = runtime.config.now!().toISOString();
    const items = records.filter((record) => record.signed_manifest && record.manifest.expires_at > now).map((record) => record.signed_manifest);
    const revoked = (await runtime.store.submissions.listRevoked()).map((record) => record.demand_id);
    const nextCursor = records.length ? records.at(-1)!.leaf_index! + 1 : cursor;
    return c.json({ items, latest_sth: runtime.tlog.currentSth(), next_cursor: nextCursor, revoked_demand_ids: revoked });
  });
  app.get('/v1/demands/:demand_id', async (c) => {
    const record = await submissionOf(runtime, c.req.param('demand_id'));
    if (record.status !== 'published' || !record.signed_manifest) throw new HttpError(404, '需求未发布', 'unknown_demand');
    return c.json({ manifest: record.signed_manifest });
  });
  // The Compute-to-Data script exactly as R6 audited it, countersigned by the platform key (docs/04 §1.5 step 1):
  // a device verifies sha256(script) against the manifest, the organisation's signature when present, and this one.
  app.get('/v1/demands/:demand_id/compute-script', async (c) => {
    const record = await submissionOf(runtime, c.req.param('demand_id'));
    if (record.status !== 'published' || !record.signed_manifest) throw new HttpError(404, '需求未发布', 'unknown_demand');
    const script = record.envelope?.compute_script;
    if (!script) throw new HttpError(404, '该需求没有计算脚本', 'no_compute_script');
    const hash = sha256Hex(script);
    return c.json({
      demand_id: record.demand_id,
      script,
      script_sha256: hash,
      ...(record.envelope.dp_clip_bound !== undefined ? { dp_clip_bound: record.envelope.dp_clip_bound } : {}),
      platform_ed25519_sig: toBase64Url(ed25519Sign(runtime.keys.platformKeyPair.seed, concat(utf8('lifemesh:compute-script:v1'), utf8(record.demand_id), fromHex(hash)))),
    });
  });

  // ---- blobs (same-origin upload / download for the memory and filesystem backends) ----
  const signer = runtime.blobs.signer; // undefined for S3, where pre-signed URLs replace same-origin tokens
  app.all('/v1/blobs/:key{.+}', async (c) => {
    if (!signer) throw new HttpError(404, '该部署使用预签名 URL 访问对象存储', 'no_same_origin_blobs');
    const key = c.req.param('key');
    const token = c.req.query('token') ?? '';
    if (c.req.method === 'PUT') {
      if (!signer.verify(key, 'put', token)) throw new HttpError(403, '上传令牌无效或过期', 'bad_upload_token');
      const body = new Uint8Array(await c.req.arrayBuffer());
      if (body.byteLength > config.maxDropBytes) throw new HttpError(413, '对象超过上限', 'too_large');
      await runtime.blobs.put(key, body);
      return c.json({ ok: true, bytes: body.byteLength });
    }
    if (c.req.method === 'GET') {
      if (!signer.verify(key, 'get', token)) throw new HttpError(403, '下载令牌无效或过期', 'bad_download_token');
      return new Response(new Uint8Array(await runtime.blobs.get(key)), { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
    }
    throw new HttpError(405, 'method not allowed', 'method_not_allowed');
  });

  // ---- drop boxes ----
  const receiptHeader = (c: Context) => c.req.header('x-drop-receipt-token') ?? undefined;
  app.post('/v1/dropbox/init', async (c) => {
    const body = parseJson(await c.req.text()) as { demand_id?: string; drop_id?: string; chunk_count?: number; total_ciphertext_bytes?: number; blinded_voucher_req?: unknown };
    if (typeof body.demand_id !== 'string') throw new HttpError(400, 'demand_id 必填', 'missing_demand');
    return c.json(await runtime.dropbox.init({ demand_id: body.demand_id, ...(typeof body.drop_id === 'string' ? { drop_id: body.drop_id } : {}), chunk_count: Number(body.chunk_count), total_ciphertext_bytes: Number(body.total_ciphertext_bytes), ...(body.blinded_voucher_req ? { blinded_voucher_req: body.blinded_voucher_req as never } : {}) }), 201);
  });
  app.post('/v1/dropbox/:drop_id/commit', async (c) => {
    const body = parseJson(await c.req.text()) as { hpke_envelope_json?: HpkeEnvelope };
    if (!body.hpke_envelope_json) throw new HttpError(400, 'hpke_envelope_json 必填', 'missing_envelope');
    return c.json(await runtime.dropbox.commit(c.req.param('drop_id'), receiptHeader(c), body.hpke_envelope_json));
  });
  app.get('/v1/dropbox/:drop_id/status', async (c) => c.json(await runtime.dropbox.status(c.req.param('drop_id'), receiptHeader(c))));
  // The Kill Switch's anonymous termination receipt (docs/04 §1.4): the receipt token identifies the depositor and nothing else.
  app.delete('/v1/dropbox/:drop_id', async (c) => c.json(await runtime.dropbox.terminate(c.req.param('drop_id'), receiptHeader(c))));

  // ---- SMART Health Links ----
  app.post('/v1/shl/create', async (c) => {
    const body = parseJson(await c.req.text()) as { jwe?: string; content_type?: string; ttl_hours?: number; max_reads?: number; passcode?: string; label?: string };
    const created = await runtime.shl.create({ jwe: body.jwe ?? '', content_type: body.content_type, ttl_hours: body.ttl_hours, max_reads: body.max_reads, passcode: body.passcode, label: body.label });
    return c.json(created, 201);
  });
  app.get('/v1/shl/:manifest_id/manifest', async (c) => c.json(await runtime.shl.manifest(c.req.param('manifest_id'))));
  app.get('/v1/shl/:manifest_id/files/:index', async (c) => {
    if (c.req.param('index') !== '0') throw new HttpError(404, '文件不存在', 'unknown_file');
    const file = await runtime.shl.file(c.req.param('manifest_id'), c.req.header('x-shl-passcode') ?? undefined);
    return new Response(new Uint8Array(file.data), { headers: { 'content-type': file.contentType, 'cache-control': 'no-store', 'x-shl-reads-left': String(file.readsLeft) } });
  });
  app.delete('/v1/shl/:manifest_id', async (c) => c.json(await runtime.shl.revoke(c.req.param('manifest_id'), c.req.header('x-shl-management-token'))));
  app.get('/shl', (c) => c.html(SHL_VIEWER_HTML));

  // ---- escrow: published denomination keys (what a client blinds against) and the anonymous settlement exit ----
  app.get('/v1/vouchers/keys', async (c) => c.json({ denominations: await Promise.all(VOUCHER_DENOMINATIONS_CENTS.map((amount) => runtime.issuer.publicInfo(amount))) }));
  app.get('/v1/vouchers/keys/:amount_usd_cents', async (c) => {
    const amount = Number(c.req.param('amount_usd_cents'));
    if (!isVoucherDenomination(amount)) throw new HttpError(404, '该面额不存在', 'unknown_denomination');
    return c.json(await runtime.issuer.publicInfo(amount));
  });
  app.post('/v1/vouchers/redeem', async (c) => {
    // docs/05 §4.3: `{ denomination_id, v_secret, voucher_sig, payout_target }`; a nested `voucher` object is accepted too.
    const body = parseJson(await c.req.text()) as Partial<BlindedVoucherToken> & { voucher?: BlindedVoucherToken; payout_target?: string };
    const nested = body.voucher;
    const flatAmount = typeof body.denomination_id === 'string' ? Number(/^usd-(\d+)$/.exec(body.denomination_id)?.[1]) : NaN;
    const voucher: BlindedVoucherToken | undefined = nested
      ? { denomination_id: nested.denomination_id, amount_usd_cents: nested.amount_usd_cents, v_secret: nested.v_secret, voucher_sig: nested.voucher_sig }
      : body.v_secret && body.voucher_sig && Number.isInteger(flatAmount)
        ? { denomination_id: body.denomination_id!, amount_usd_cents: flatAmount, v_secret: body.v_secret, voucher_sig: body.voucher_sig }
        : undefined;
    if (!voucher || typeof body.payout_target !== 'string' || !body.payout_target.trim()) throw new HttpError(400, '需要 denomination_id / v_secret / voucher_sig 与 payout_target', 'missing_voucher');
    const result = await runtime.issuer.redeem(voucher);
    if (!result.ok) throw new HttpError(422, result.reason, 'voucher_rejected');
    config.logger?.info('voucher redeemed', { amount_usd_cents: result.amount_usd_cents });
    return c.json({ status: 'queued', payout_reference: result.payout_reference, amount_usd_cents: result.amount_usd_cents });
  });

  // ---- blind chat rooms ----
  app.post('/v1/chat/rooms', (c) => {
    const room = runtime.chat.createRoom();
    if (!room.room_token) throw new HttpError(429, '本分钟房间创建数已达上限', 'rate_limited');
    return c.json(room, 201);
  });

  // ---- portal: KYB (signed by the key inside the payload, so no prior org record is needed) ----
  app.post('/v1/portal/orgs/kyb', async (c) => {
    const raw = await c.req.text();
    const body = parseJson(raw) as { org?: Record<string, unknown>; kyb_signature?: string };
    const org = body.org ?? {};
    const orgId = String(org['org_id'] ?? '');
    const key = ed25519FromDidKey(orgId);
    if (!key) throw new HttpError(400, 'org_id 必须是 Ed25519 did:key（did:key:z6Mk…）', 'bad_did');
    for (const field of ['org_name', 'org_type', 'kyb_trust_grade', 'hpke_x25519_pubkey', 'ethics_attestation']) if (!org[field]) throw new HttpError(400, `org.${field} 必填`, 'missing_field');
    if (!verifyOrgSignature(orgId, canonicalJson(org), String(body.kyb_signature ?? ''))) throw new HttpError(401, 'kyb_signature 无效：须用 org_id 对应的 did:key 私钥签名 org 对象的规范 JSON', 'bad_signature');
    let hpkeLength = 0;
    try {
      hpkeLength = fromBase64Url(String(org['hpke_x25519_pubkey'])).length;
    } catch {
      throw new HttpError(400, 'hpke_x25519_pubkey 必须是 base64url', 'bad_hpke_key');
    }
    if (hpkeLength !== 32) throw new HttpError(400, 'hpke_x25519_pubkey 必须是 32 字节 X25519 公钥的 base64url', 'bad_hpke_key');
    if (!['pharma', 'cro', 'academic_hospital', 'research_institute', 'biotech', 'public_health', 'public_trial_mirror'].includes(String(org['org_type']))) throw new HttpError(400, 'org_type 无效', 'bad_org_type');
    if (!['A+', 'A', 'B'].includes(String(org['kyb_trust_grade']))) throw new HttpError(400, 'kyb_trust_grade 必须是 A+ / A / B', 'bad_grade');
    const ethics = (org['ethics_attestation'] ?? {}) as Record<string, unknown>;
    for (const field of ['irb_or_ec_id', 'issuing_board', 'dua_sha256', 'dua_url']) if (!ethics[field]) throw new HttpError(400, `ethics_attestation.${field} 必填`, 'missing_field');
    if (!/^[a-f0-9]{64}$/.test(String(ethics['dua_sha256']))) throw new HttpError(400, 'dua_sha256 必须是 64 位小写十六进制', 'bad_dua_hash');
    const existing = await runtime.store.orgs.get(orgId);
    const record: OrgRecord = {
      org_id: orgId,
      org_name: String(org['org_name']).slice(0, 200),
      org_type: org['org_type'] as OrgRecord['org_type'],
      kyb_trust_grade: String(org['kyb_trust_grade']) as OrgRecord['kyb_trust_grade'],
      did_public_key: ed25519ToBase64Url(key),
      hpke_x25519_pubkey: String(org['hpke_x25519_pubkey']),
      ...(typeof org['registry_id'] === 'string' && org['registry_id'] ? { registry_id: org['registry_id'] } : {}),
      ethics_attestation: ethics as unknown as OrgRecord['ethics_attestation'],
      // A re-registration refreshes the details but never resets the review state: the mirror worker registers before
      // every run, and an organisation an admin approved (or suspended) must stay that way.
      status: existing?.status ?? (config.autoKyb ? 'verified' : 'pending'),
      risk_points: existing?.risk_points ?? 0,
      created_at: existing?.created_at ?? iso(config.now!()),
      ...(typeof org['contact'] === 'string' ? { contact: org['contact'] } : {}),
    };
    await runtime.store.orgs.upsert(record);
    return c.json({ org_id: record.org_id, status: record.status }, 201);
  });

  // ---- portal: everything below needs a verified organisation signature ----
  // Registered after the KYB route, so KYB itself is exempt; every later portal route passes through here.
  app.use('/v1/portal/*', async (c, next) => {
    const orgId = await requireOrg(c, runtime);
    const org = await runtime.store.orgs.get(orgId);
    if (org?.status === 'pending') throw new HttpError(403, 'KYB 尚未通过', 'kyb_pending');
    c.set('orgId', orgId);
    await next();
  });

  app.post('/v1/portal/demands/compile-cql', async (c) => {
    const body = parseJson(c.get('rawBody')) as { natural_language?: string; scenario_type?: string; id?: string };
    if (!body.natural_language?.trim()) throw new HttpError(400, 'natural_language 必填', 'missing_text');
    const result = await refineWithLlm(compileNaturalLanguage({ natural_language: body.natural_language, scenario_type: body.scenario_type as never, id: body.id }), { natural_language: body.natural_language }, config);
    return c.json({ ...result, audit: auditCompiled(result) });
  });

  app.post('/v1/portal/demands', async (c) => {
    const envelope = parseJson(c.get('rawBody')) as SubmissionEnvelope;
    if (!envelope.manifest) throw new HttpError(400, 'manifest 必填', 'missing_manifest');
    const org = await runtime.store.orgs.get(c.get('orgId'));
    const demandId = String(envelope.manifest.demand_id ?? '');
    const now = iso(config.now!());
    // A returned / suspended / rejected demand comes back under the same id and keeps its review trail.
    const previous = demandId ? await runtime.store.submissions.getByDemandId(demandId) : undefined;
    // A published demand submitted again with identical content is a replay, not a new version — the mirror worker
    // (docs/03 §2.2) compiles registry records deterministically, so a re-run after losing its state file sends
    // exactly what is already in the log. Answer with the published record and touch nothing; anything else that
    // reuses a published or revoked id goes to review, where R1 rejects it.
    if (previous && previous.status === 'published' && previous.org_id === c.get('orgId') && org?.status === 'verified' && previous.signed_manifest && verifyOrgSignature(org.org_id, canonicalJson(envelope.manifest), String(envelope.org_signature ?? '')) && demandFingerprint(previous.manifest) === demandFingerprint(envelope.manifest)) {
      return c.json({ submission_id: previous.submission_id, demand_id: demandId, status: 'published', idempotent: true, review: previous.review, manifest: previous.signed_manifest });
    }
    const resubmitted = !!previous && RESUMABLE.has(previous.status);
    const submissionId = resubmitted ? previous.submission_id : newSubmissionId();
    const record: SubmissionRecord = {
      submission_id: submissionId,
      demand_id: demandId,
      org_id: c.get('orgId'),
      manifest: envelope.manifest,
      envelope: { org_signature: String(envelope.org_signature ?? ''), compute_script: envelope.compute_script, dp_clip_bound: envelope.dp_clip_bound },
      status: 'pending_review',
      review: null,
      ...(resubmitted ? { created_at: previous.created_at, review_history: [...(previous.review_history ?? []), ...(previous.review ? [previous.review] : [])] } : { created_at: now }),
      updated_at: now,
    };
    const review = await reviewSubmission(envelope, org, { config, store: runtime.store, registry: runtime.registry, now: config.now!() });
    review.submission_id = submissionId;
    record.review = review;
    if (review.risk_points_added) await runtime.store.orgs.addRiskPoints(record.org_id, review.risk_points_added);
    const statusOf: Record<ReviewReport['final'], SubmissionRecord['status']> = { rejected: 'rejected', frozen: 'frozen', suspended: 'suspended', returned: 'returned', pending_review: 'pending_review', publish: config.autoPublish ? 'published' : 'pending_review' };
    const status = statusOf[review.final];
    if (status === 'published') {
      const published = await runtime.publish(record, 'auto: 全部风控通过');
      return c.json({ submission_id: submissionId, demand_id: record.demand_id, status, review, manifest: published.signed_manifest }, 201);
    }
    await runtime.store.submissions.update({ ...record, status });
    return c.json({ submission_id: submissionId, demand_id: record.demand_id, status, review }, status === 'rejected' ? 200 : 201);
  });

  app.get('/v1/portal/demands/:id', async (c) => {
    const record = await submissionOf(runtime, c.req.param('id'));
    if (record.org_id !== c.get('orgId')) throw new HttpError(404, '需求不存在', 'unknown_demand');
    return c.json({ submission: record });
  });
  app.post('/v1/portal/demands/:id/revoke', async (c) => {
    const record = await submissionOf(runtime, c.req.param('id'));
    if (record.org_id !== c.get('orgId')) throw new HttpError(404, '需求不存在', 'unknown_demand');
    if (record.status !== 'published') throw new HttpError(409, '仅已发布的需求可撤销', 'wrong_status');
    const revoked: SubmissionRecord = { ...record, status: 'revoked', updated_at: iso(config.now!()) };
    await runtime.store.submissions.update(revoked);
    return c.json({ demand_id: record.demand_id, status: 'revoked' });
  });
  app.get('/v1/portal/demands/:id/feasibility', async (c) => {
    const record = await submissionOf(runtime, c.req.param('id'));
    if (record.org_id !== c.get('orgId')) throw new HttpError(404, '需求不存在', 'unknown_demand');
    let estimate = (await runtime.store.feasibility.get(record.demand_id))?.estimate ?? null;
    let storedAt = (await runtime.store.feasibility.get(record.demand_id))?.stored_at ?? null;
    // With a DAP Leader configured, the estimate is the latest batch it released: noised, k-anonymised, ε-charged.
    const leader = config.dapLeaderUrl?.replace(/\/+$/, '');
    const taskId = record.manifest.crypto?.dap_task_id;
    if (leader && taskId && config.dapAdminToken) {
      try {
        const response = await fetch(`${leader}/internal/tasks/${encodeURIComponent(taskId)}/collections/latest`, { headers: { authorization: `Bearer ${config.dapAdminToken}` } });
        if (response.ok) {
          const collection = (await response.json()) as { estimate: FeasibilityEstimate | undefined; collected_at?: string };
          if (collection.estimate) {
            estimate = { ...collection.estimate, demand_id: record.demand_id };
            storedAt = collection.collected_at ?? storedAt;
          }
        }
      } catch (error) {
        config.logger?.warn('feasibility: the DAP Leader did not answer', { error: String(error) });
      }
    }
    return c.json({ demand_id: record.demand_id, estimate, stored_at: storedAt });
  });
  app.get('/v1/portal/demands/:id/drops', async (c) => {
    const record = await submissionOf(runtime, c.req.param('id'));
    if (record.org_id !== c.get('orgId')) throw new HttpError(404, '需求不存在', 'unknown_demand');
    const drops = await runtime.dropbox.listForOrg(record.demand_id, record.org_id);
    return c.json({ drops: await Promise.all(drops.map(async (drop) => ({ ...drop, chunk_download_urls: await Promise.all(Array.from({ length: drop.envelope?.chunk_count ?? 0 }, (_, index) => runtime.dropbox.chunkDownloadUrl(drop.drop_id, record.org_id, index))) }))) });
  });
  app.post('/v1/portal/drops/:drop_id/ack', async (c) => {
    const body = parseJson(c.get('rawBody')) as { status?: string; reason?: string };
    if (body.status !== 'ACCEPTED' && body.status !== 'REJECTED') throw new HttpError(400, 'status 必须是 ACCEPTED 或 REJECTED', 'bad_ack');
    const drop = await runtime.store.drops.get(c.req.param('drop_id'));
    if (!drop || drop.org_id !== c.get('orgId')) throw new HttpError(404, '投递不存在', 'unknown_drop');
    return c.json(await runtime.dropbox.ack(drop.drop_id, drop.org_id, { status: body.status, reason: body.reason }));
  });
  app.post('/v1/portal/drops/:drop_id/return-results/init', async (c) => {
    const body = parseJson(c.get('rawBody')) as { chunk_count?: number };
    return c.json({ upload_urls: await runtime.dropbox.initReturn(c.req.param('drop_id'), c.get('orgId'), Number(body.chunk_count)) }, 201);
  });
  app.post('/v1/portal/drops/:drop_id/return-results', async (c) => {
    const body = parseJson(c.get('rawBody')) as { hpke_envelope_json?: HpkeEnvelope };
    const envelope = body.hpke_envelope_json;
    if (!envelope?.hpke_encapsulated_key || !envelope?.hpke_sealed_header || !envelope?.demand_id) throw new HttpError(400, 'hpke_envelope_json 不完整', 'bad_envelope');
    return c.json(await runtime.dropbox.attachReturn(c.req.param('drop_id'), c.get('orgId'), envelope));
  });
  // The client confirms it pulled the report; the ciphertext is erased at once (receipt token, no identity).
  app.delete('/v1/dropbox/:drop_id/return-results', async (c) => c.json(await runtime.dropbox.burnReturn(c.req.param('drop_id'), c.req.header('x-drop-receipt-token'))));
  app.post('/v1/portal/escrow/deposits', async (c) => {
    const body = parseJson(c.get('rawBody')) as { commitment_id?: string; amount_usd_cents?: number };
    try {
      await depositEscrow(runtime.store, { commitment_id: String(body.commitment_id), org_id: c.get('orgId'), amount_usd_cents: Number(body.amount_usd_cents) });
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error), 'bad_deposit');
    }
    const escrow = await runtime.store.escrow.get(String(body.commitment_id));
    return c.json({ commitment_id: body.commitment_id, locked_usd_cents: escrow?.locked_cents }, 201);
  });

  // ---- admin ----
  app.post('/v1/admin/orgs/:org_id/approve', async (c) => {
    requireAdmin(c, runtime);
    const body = parseJson(await c.req.text()) as { kyb_trust_grade?: string; decision?: 'approve' | 'reject' };
    const org = await runtime.store.orgs.get(c.req.param('org_id'));
    if (!org) throw new HttpError(404, '机构不存在', 'unknown_org');
    if (body.decision === 'reject') {
      await runtime.store.orgs.setStatus(org.org_id, 'suspended');
      return c.json({ org_id: org.org_id, status: 'suspended' });
    }
    const grade = body.kyb_trust_grade && ['A+', 'A', 'B'].includes(body.kyb_trust_grade) ? body.kyb_trust_grade : org.kyb_trust_grade;
    const approved = { ...org, status: 'verified' as const, kyb_trust_grade: grade as typeof org.kyb_trust_grade };
    await runtime.store.orgs.upsert(approved);
    return c.json({ org_id: org.org_id, status: approved.status, kyb_trust_grade: approved.kyb_trust_grade });
  });
  app.post('/v1/admin/orgs/:org_id/unfreeze', async (c) => {
    requireAdmin(c, runtime);
    await runtime.store.orgs.setStatus(c.req.param('org_id'), 'verified');
    return c.json({ org_id: c.req.param('org_id'), status: 'verified' });
  });
  app.post('/v1/admin/submissions/:id/review', async (c) => {
    requireAdmin(c, runtime);
    const body = parseJson(await c.req.text()) as { decision?: string; note?: string };
    if (body.decision !== 'approve' && body.decision !== 'reject') throw new HttpError(400, 'decision 必须是 approve 或 reject', 'bad_decision');
    if (!body.note?.trim()) throw new HttpError(400, '复核必须填写备注', 'note_required');
    const record = await submissionOf(runtime, c.req.param('id'));
    return c.json({ submission: await decideSubmission(runtime, record, body.decision, body.note, 'admin') });
  });
  app.get('/v1/admin/submissions', async (c) => {
    requireAdmin(c, runtime);
    return c.json({ submissions: await runtime.store.submissions.list() });
  });

  return app;
}
