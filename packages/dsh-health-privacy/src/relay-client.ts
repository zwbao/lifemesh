/**
 * The device's HTTP client for the blind relay (docs/04 §4.2, §5, §6; docs/05 §4.3): drop boxes,
 * SMART Health Link hosting, voucher denomination keys and redemption, chat rooms, and the audited
 * Compute-to-Data script. Every request is anonymous — the relay knows an IP and nothing else — and
 * the only credentials are the receipt, management and voucher tokens this device generated itself.
 */
import type { HpkeEnvelope } from '@lifemesh/dsh-health-core/crypto';
import type { BlindedVoucherRequest, BlindedVoucherToken, VoucherPublicInfo } from '@lifemesh/dsh-health-core/crypto/blind-voucher';

export class RelayClientError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(
    status: number,
    message: string,
    code = 'relay_error',
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = 'RelayClientError';
  }
}

export interface RelayKeyInfo {
  log_id: string;
  log_key: string;
  platform_key: string;
}

export interface InitDropInput {
  demand_id: string;
  drop_id: string;
  chunk_count: number;
  total_ciphertext_bytes: number;
  blinded_voucher_req?: BlindedVoucherRequest;
}

export interface InitDropResponse {
  drop_id: string;
  upload_urls: string[];
  drop_receipt_token: string;
  chunk_keys: string[];
}

export interface DropStatus {
  status: 'initialized' | 'committed' | 'accepted_burned' | 'rejected_burned' | 'expired_burned' | 'revoked_by_sender';
  blinded_voucher_sig?: string;
  return_of_results_hpke_envelope?: HpkeEnvelope;
  return_of_results_download_urls?: string[];
  ack_reason?: string;
}

export interface ShlCreateInput {
  jwe: string;
  content_type?: string;
  ttl_hours?: number;
  max_reads?: number;
  passcode?: string;
  label?: string;
}

export interface ShlCreateResponse {
  manifest_id: string;
  manifest_url: string;
  management_token: string;
  exp: number;
}

export interface ComputeScriptResponse {
  demand_id: string;
  script: string;
  script_sha256: string;
  dp_clip_bound?: number;
  /** The platform's Ed25519 signature over `lifemesh:compute-script:v1 ‖ demand_id ‖ sha256(script)`. */
  platform_ed25519_sig: string;
}

const jsonHeaders = { 'content-type': 'application/json', accept: 'application/json' } as const;

export class RelayClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  constructor(
    baseUrl: string,
    fetchImpl: typeof fetch = fetch,
    timeoutMs = 60_000,
  ) {
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  /** Base URL for an endpoint that may live on another origin (the settlement exit); same origin by default. */
  url(path: string, base: string = this.baseUrl): string {
    return `${base.replace(/\/+$/, '')}${path}`;
  }

  async request(method: string, path: string, init: { body?: unknown; headers?: Record<string, string>; base?: string; timeoutMs?: number } = {}): Promise<Response> {
    const isBody = method === 'GET' || method === 'DELETE' || init.body === undefined ? undefined : init.body;
    const response = await this.fetchImpl(this.url(path, init.base), {
      method,
      redirect: 'error',
      headers: { ...(isBody instanceof Uint8Array ? { 'content-type': 'application/octet-stream' } : isBody === undefined ? {} : jsonHeaders), ...(init.headers ?? {}) },
      ...(isBody === undefined ? {} : { body: isBody instanceof Uint8Array ? new Uint8Array(isBody) : JSON.stringify(isBody) }),
      signal: AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs),
    });
    return response;
  }

  async json<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, base?: string): Promise<T> {
    const response = await this.request(method, path, { body, headers, base });
    if (!response.ok) throw await relayError(response);
    return (await response.json()) as T;
  }

  // ---- keys ----

  async keys(): Promise<RelayKeyInfo> {
    return this.json<RelayKeyInfo>('GET', '/v1/keys');
  }

  // ---- drop boxes (docs/04 §4.2) ----

  async initDrop(input: InitDropInput): Promise<InitDropResponse> {
    return this.json<InitDropResponse>('POST', '/v1/dropbox/init', input);
  }

  /** PUTs each ciphertext chunk to its (pre-signed or tokenised) upload URL. */
  private chunkUrl(url: string, key: string): string {
    const target = new URL(url);
    if (target.origin !== new URL(this.baseUrl).origin || target.username || target.password ||
        target.pathname !== '/v1/blobs/' + key || target.hash) {
      throw new RelayClientError(422, '分片地址未通过本机验证。', 'invalid_destination');
    }
    return target.href;
  }

  async putChunks(urls: string[], chunks: Uint8Array[], dropId: string, ensureCurrent: () => Promise<void>): Promise<void> {
    if (urls.length !== chunks.length) throw new Error('the relay returned a different number of upload URLs than chunks');
    for (const [index, url] of urls.entries()) {
      const target = this.chunkUrl(url, 'drops/' + dropId + '/' + index + '.chunk');
      await ensureCurrent();
      const response = await this.fetchImpl(target, { method: 'PUT', redirect: 'error', body: new Uint8Array(chunks[index]!), headers: { 'content-type': 'application/octet-stream' }, signal: AbortSignal.timeout(this.timeoutMs) });
      if (!response.ok) throw await relayError(response);
      await response.arrayBuffer().catch(() => undefined);
    }
  }

  async commitDrop(dropId: string, receiptToken: string, envelope: HpkeEnvelope): Promise<{ status: string; expires_at: string }> {
    return this.json('POST', `/v1/dropbox/${encodeURIComponent(dropId)}/commit`, { hpke_envelope_json: envelope }, { 'x-drop-receipt-token': receiptToken });
  }

  async dropStatus(dropId: string, receiptToken: string): Promise<DropStatus> {
    return this.json('GET', `/v1/dropbox/${encodeURIComponent(dropId)}/status`, undefined, { 'x-drop-receipt-token': receiptToken });
  }

  /** Anonymous termination receipt (docs/04 §1.4 Kill Switch): the receipt token proves it is the depositor. */
  async terminateDrop(dropId: string, receiptToken: string): Promise<{ status: string }> {
    return this.json('DELETE', `/v1/dropbox/${encodeURIComponent(dropId)}`, undefined, { 'x-drop-receipt-token': receiptToken });
  }

  async fetchChunks(urls: string[], dropId: string, ensureCurrent: () => Promise<void>): Promise<Uint8Array[]> {
    const chunks: Uint8Array[] = [];
    for (const [index, url] of urls.entries()) {
      const target = this.chunkUrl(url, 'returns/' + dropId + '/' + index + '.chunk');
      await ensureCurrent();
      const response = await this.fetchImpl(target, { redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) });
      if (!response.ok) throw await relayError(response);
      chunks.push(new Uint8Array(await response.arrayBuffer()));
    }
    return chunks;
  }

  async burnReturn(dropId: string, receiptToken: string): Promise<{ deleted: true }> {
    return this.json('DELETE', `/v1/dropbox/${encodeURIComponent(dropId)}/return-results`, undefined, { 'x-drop-receipt-token': receiptToken });
  }

  // ---- SMART Health Links (docs/04 §5) ----

  async createShl(input: ShlCreateInput): Promise<ShlCreateResponse> {
    return this.json('POST', '/v1/shl/create', input);
  }

  async revokeShl(manifestId: string, managementToken: string): Promise<{ deleted: true }> {
    return this.json('DELETE', `/v1/shl/${encodeURIComponent(manifestId)}`, undefined, { 'x-shl-management-token': managementToken });
  }

  // ---- vouchers (docs/04 §6.2) ----

  async voucherKey(amountUsdCents: number): Promise<VoucherPublicInfo> {
    return this.json('GET', `/v1/vouchers/keys/${amountUsdCents}`);
  }

  /** The settlement exit; `base` lets the caller route it through an unrelated session/origin. */
  async redeemVoucher(token: BlindedVoucherToken, payoutTarget: string, base?: string): Promise<{ status: string; payout_reference: string; amount_usd_cents: number }> {
    return this.json('POST', '/v1/vouchers/redeem', { ...token, payout_target: payoutTarget }, {}, base);
  }

  // ---- blind chat (docs/04 §1.2) ----

  async createChatRoom(): Promise<{ room_token: string; expires_at: string }> {
    return this.json('POST', '/v1/chat/rooms', {});
  }

  /** The Compute-to-Data script exactly as the platform audited it (docs/04 §1.5 step 1). */
  async computeScript(demandId: string): Promise<ComputeScriptResponse> {
    return this.json('GET', `/v1/demands/${encodeURIComponent(demandId)}/compute-script`);
  }
}

async function relayError(response: Response): Promise<RelayClientError> {
  const text = await response.text();
  let code = 'relay_error';
  let message = `the relay responded ${response.status}`;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
    if (parsed.error?.code) code = parsed.error.code;
    if (parsed.error?.message) message = parsed.error.message;
  } catch {
    if (text.trim()) message = text.slice(0, 200);
  }
  return new RelayClientError(response.status, message, code);
}

/** The relay's WebSocket chat endpoint for a room. */
export function chatWsUrl(relayBaseUrl: string, roomToken: string): string {
  return `${relayBaseUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/v1/chat/blind/${encodeURIComponent(roomToken)}`;
}
