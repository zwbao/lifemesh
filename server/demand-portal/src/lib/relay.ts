/**
 * Typed access to the relay's B-end portal API (docs/05 §4.4). Every portal
 * request is signed with the organisation's did:key over method, path, body
 * hash, timestamp and nonce (`portalHeaders`), so a relay never sees a plain
 * session token and a stolen request cannot be replayed.
 *
 * The class is isomorphic: the browser app and the Node tests use the same code
 * against a real relay.
 */
import type { FeasibilityEstimate } from '@lifemesh/dsh-health-core/contracts';
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';
import { portalHeaders, verifyHeadChains, verifyPublishedManifest, type RelayKeyInfo } from '@lifemesh/blind-relay/client';
import { canonicalJson, fromBase64Url, verifySignedTreeHead } from '@lifemesh/dsh-health-core/crypto';
import type { DropRecord, ReviewReport, SubmissionRecord } from '@lifemesh/blind-relay/types';
import type { HpkeEnvelope, SignedTreeHead } from '@lifemesh/dsh-health-core/crypto';
import { kybEnvelope, orgSign, type OrgWallet } from './wallet.ts';

export type PortalFetch = typeof fetch;

/** A non-2xx answer from the relay, with the relay's machine-readable `error.code`. */
export class RelayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly path: string;
  constructor(
    status: number,
    code: string,
    message: string,
    path: string,
  ) {
    super(`HTTP ${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
    this.path = path;
    this.name = 'RelayError';
  }
}

export interface CompileAnswer {
  stage1_cql_elm: Record<string, unknown>;
  stage1_omics_probes: { logic_operator: 'AND' | 'OR'; clauses: Array<Record<string, unknown>> };
  stage2_llm_criteria: Array<{ criterion_id: string; type: 'inclusion' | 'exclusion'; text: string; weight: number; mandatory?: boolean }>;
  warnings: string[];
  unparsed: string[];
  /** R3's audit of the compiled ELM: `rejected` entries mean the draft cannot be submitted as it stands. */
  audit: { rejected: string[]; manual: string[] };
}

export interface SubmitAnswer {
  submission_id: string;
  demand_id: string;
  status: SubmissionRecord['status'];
  review: ReviewReport | null;
  /** Present when published (or replayed): the platform-signed manifest as written to the log. */
  manifest?: DemandManifest;
  /** True when the relay recognised an identical re-submission of a published demand. */
  idempotent?: boolean;
}

export interface FeasibilityAnswer {
  demand_id: string;
  estimate: FeasibilityEstimate | null;
  stored_at: string | null;
}

export interface DropListing extends DropRecord {
  chunk_download_urls: string[];
}

export interface AckAnswer {
  status: string;
  voucher_issued?: boolean;
}

export interface SubmitExtras {
  compute_script?: string;
  dp_clip_bound?: number;
}

export class PortalClient {
  private readonly fetchImpl: PortalFetch;

  readonly wallet: OrgWallet;
  readonly relayUrl: string;

  constructor(
    wallet: OrgWallet,
    relayUrl: string,
    fetchImpl: PortalFetch = fetch,
  ) {
    this.wallet = wallet;
    this.relayUrl = relayUrl;
    // Browsers require `window.fetch` to be called on `window`; a class field would be invoked on the client instance.
    this.fetchImpl = (input, init) => fetchImpl(input, init);
  }

  private get base(): string {
    return this.relayUrl.replace(/\/+$/, '');
  }

  private async call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, signed = true): Promise<T> {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers: Record<string, string> = { accept: 'application/json', ...(raw ? { 'content-type': 'application/json' } : {}), ...(signed ? portalHeaders({ did: this.wallet.orgId, seed: this.wallet.seed }, method, path, raw) : {}) };
    const response = await this.fetchImpl(`${this.base}${path}`, { method, headers, ...(body === undefined ? {} : { body: raw }) });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { error: { code: 'non_json', message: text.slice(0, 300) } };
    }
    if (!response.ok) {
      const error = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
      throw new RelayError(response.status, error?.code ?? 'http_error', error?.message ?? response.statusText, path);
    }
    return parsed as T;
  }

  // ---- public, unauthenticated -----------------------------------------------------------

  async health(): Promise<{ ok: boolean; tree_size: number }> {
    return this.call<{ ok: boolean; tree_size: number }>('GET', '/healthz', undefined, false);
  }

  async keys(): Promise<RelayKeyInfo> {
    const info = await this.call<RelayKeyInfo>('GET', '/v1/keys', undefined, false);
    if (typeof info.log_key !== 'string' || typeof info.platform_key !== 'string') throw new Error('中继返回的公钥信息格式不正确');
    return info;
  }

  /** Newest signed tree head, verified against the relay's published log key. */
  async latestVerifiedHead(): Promise<{ tree_size: number; timestamp: string; root_hash: string }> {
    const [keys, head] = await Promise.all([this.keys(), this.call<SignedTreeHead>('GET', '/v1/tlog/sth', undefined, false)]);
    if (!verifySignedTreeHead(head, fromBase64Url(keys.log_key))) throw new Error('最新的签名树头无法用中继公布的日志公钥验证');
    return head;
  }

  // ---- KYB -------------------------------------------------------------------------------

  /** Registers (or refreshes) the organisation. Unauthenticated by design: the did:key signature *is* the identity. */
  async submitKyb(): Promise<{ org_id: string; status: string }> {
    return this.call<{ org_id: string; status: string }>('POST', '/v1/portal/orgs/kyb', kybEnvelope(this.wallet), false);
  }

  // ---- demands ---------------------------------------------------------------------------

  async compile(input: { natural_language: string; scenario_type?: string; id?: string }): Promise<CompileAnswer> {
    return this.call<CompileAnswer>('POST', '/v1/portal/demands/compile-cql', input);
  }

  /** The organisation's signature covers the canonical JSON of the manifest exactly as sent; the compute script travels beside it. */
  async submitDemand(manifest: DemandManifest, extras: SubmitExtras = {}): Promise<SubmitAnswer> {
    const org_signature = orgSign(this.wallet, canonicalJson(manifest));
    return this.call<SubmitAnswer>('POST', '/v1/portal/demands', { manifest, org_signature, ...(extras.compute_script ? { compute_script: extras.compute_script, dp_clip_bound: extras.dp_clip_bound ?? 1 } : {}) });
  }

  async submission(id: string): Promise<{ submission: SubmissionRecord }> {
    return this.call<{ submission: SubmissionRecord }>('GET', `/v1/portal/demands/${encodeURIComponent(id)}`);
  }

  async revoke(demandId: string): Promise<{ demand_id: string; status: string }> {
    return this.call<{ demand_id: string; status: string }>('POST', `/v1/portal/demands/${encodeURIComponent(demandId)}/revoke`);
  }

  async feasibility(demandId: string): Promise<FeasibilityAnswer> {
    return this.call<FeasibilityAnswer>('GET', `/v1/portal/demands/${encodeURIComponent(demandId)}/feasibility`);
  }

  async drops(demandId: string): Promise<DropListing[]> {
    return (await this.call<{ drops: DropListing[] }>('GET', `/v1/portal/demands/${encodeURIComponent(demandId)}/drops`)).drops;
  }

  // ---- drops -----------------------------------------------------------------------------

  async ack(dropId: string, status: 'ACCEPTED' | 'REJECTED', reason?: string): Promise<AckAnswer> {
    return this.call<AckAnswer>('POST', `/v1/portal/drops/${encodeURIComponent(dropId)}/ack`, { status, ...(reason ? { reason } : {}) });
  }

  /** Locks escrow for an incentivised demand (docs/03 §2.1 R4): 1.25 × per-participant amount × funded participants must be covered. */
  async depositEscrow(commitmentId: string, amountUsdCents: number): Promise<{ commitment_id: string; locked_usd_cents: number }> {
    return this.call<{ commitment_id: string; locked_usd_cents: number }>('POST', '/v1/portal/escrow/deposits', { commitment_id: commitmentId, amount_usd_cents: amountUsdCents });
  }

  /** Upload slots for an encrypted return-of-results report (one per chunk). */
  async initReturn(dropId: string, chunkCount: number): Promise<string[]> {
    return (await this.call<{ upload_urls: string[] }>('POST', `/v1/portal/drops/${encodeURIComponent(dropId)}/return-results/init`, { chunk_count: chunkCount })).upload_urls;
  }

  /** Uploads the chunks (unsigned: the URLs carry single-use tokens) and attaches the envelope. */
  async attachReturn(dropId: string, envelope: HpkeEnvelope, chunks: Uint8Array[], uploadUrls: string[]): Promise<{ attached: boolean }> {
    if (uploadUrls.length !== chunks.length) throw new Error('上传地址数量与分片数量不一致');
    for (const [index, url] of uploadUrls.entries()) {
      // `Uint8Array` is a valid fetch body everywhere; the cast only reconciles the DOM's `BufferSource` variance.
      const response = await this.fetchImpl(url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: chunks[index] as unknown as BodyInit });
      if (!response.ok) throw new RelayError(response.status, 'upload_failed', `分片 ${index} 上传失败`, new URL(url).pathname);
    }
    return this.call<{ attached: boolean }>('POST', `/v1/portal/drops/${encodeURIComponent(dropId)}/return-results`, { hpke_envelope_json: envelope });
  }

  // ---- transparency log ------------------------------------------------------------------

  /**
   * Checks that a published manifest of ours is really in the log: platform signature, inclusion
   * proof under the embedded head, that head's signature, and a consistency proof from that head
   * to the newest one (so the relay cannot have shown us a leaf it later dropped).
   */
  async verifyInLog(manifest: DemandManifest, pinned?: RelayKeyInfo): Promise<{ ok: boolean; reasons: string[]; latestTreeSize: number }> {
    const keys = pinned ?? (await this.keys());
    const reasons = [...verifyPublishedManifest(manifest, keys).reasons];
    const latest = await this.call<SignedTreeHead>('GET', '/v1/tlog/sth', undefined, false);
    const proof = manifest.transparency_proof;
    if (reasons.length === 0 && proof && proof.tree_size < latest.tree_size) {
      const consistency = await this.call<{ consistency_path: string[] }>('GET', `/v1/tlog/consistency?first=${proof.tree_size}&second=${latest.tree_size}`, undefined, false);
      const chained = verifyHeadChains(proof, latest, consistency.consistency_path);
      if (!chained.ok) reasons.push(`与最新树头的一致性证明无效：${chained.reason}`);
    }
    return { ok: reasons.length === 0, reasons, latestTreeSize: latest.tree_size };
  }
}
