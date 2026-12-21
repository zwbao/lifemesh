/**
 * R1 — organisation and ethics authenticity (docs/03 §2.1).
 *
 *   • the manifest's publisher must be a KYB-verified org and may not claim a
 *     trust grade above the one the relay verified;
 *   • a declared registry id is checked live against ClinicalTrials.gov API v2
 *     (status RECRUITING / NOT_YET_RECRUITING, sponsor consistent). ChiCTR and
 *     the EU registries expose no machine-readable API, so those ids are
 *     format-checked and held for a human instead of being waved through.
 */
import { GRADE_RANK, type DemandManifest, type KybTrustGrade } from '@lifemesh/dsh-health-core/contracts';
import type { OrgRecord, ReviewDecision } from '../store/types.ts';

export interface RegistryStudy {
  registry: 'ctgov' | 'chictr' | 'euct' | 'isrctn';
  status?: string;
  sponsor?: string;
  collaborators?: string[];
  title?: string;
}

export interface RegistryLookup {
  lookup(registryId: string): Promise<RegistryStudy | { error: string }>;
}

/** Statuses that mean "still enrolling" for the purpose of a recruitment demand. */
export const RECRUITING_STATUSES = new Set(['RECRUITING', 'NOT_YET_RECRUITING']);

export function registryOf(id: string): RegistryStudy['registry'] | undefined {
  if (/^NCT\d{8}$/.test(id)) return 'ctgov';
  if (/^ChiCTR\d{10}$/.test(id)) return 'chictr';
  if (/^EUCT-[0-9-]+$/.test(id)) return 'euct';
  if (/^ISRCTN[0-9]+$/.test(id)) return 'isrctn';
  return undefined;
}

/** ClinicalTrials.gov API v2 client with a small TTL cache; `fetchImpl` is injectable. */
export class CtGovRegistry implements RegistryLookup {
  private readonly cache = new Map<string, { at: number; result: RegistryStudy | { error: string } }>();

  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;

  constructor(
    baseUrl: string,
    fetchImpl: typeof fetch = fetch,
    cacheTtlMs = 3_600_000,
    timeoutMs = 12_000,
  ) {
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
    this.cacheTtlMs = cacheTtlMs;
    this.timeoutMs = timeoutMs;
  }

  async lookup(registryId: string): Promise<RegistryStudy | { error: string }> {
    const cached = this.cache.get(registryId);
    if (cached && Date.now() - cached.at < this.cacheTtlMs) return cached.result;
    const result = await this.fetch(registryId);
    this.cache.set(registryId, { at: Date.now(), result });
    return result;
  }

  private async fetch(nctId: string): Promise<RegistryStudy | { error: string }> {
    const url = `${this.baseUrl.replace(/\/+$/, '')}/studies/${encodeURIComponent(nctId)}?fields=protocolSection.identificationModule,protocolSection.statusModule,protocolSection.sponsorCollaboratorsModule`;
    try {
      const response = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs), headers: { accept: 'application/json', 'user-agent': 'LifeMesh-Relay/1.0' } });
      if (response.status === 404) return { error: `${nctId} 不存在于 ClinicalTrials.gov` };
      if (!response.ok) return { error: `ClinicalTrials.gov 返回 ${response.status}` };
      const json = (await response.json()) as { protocolSection?: Record<string, Record<string, unknown>> };
      const section = json.protocolSection;
      if (!section) return { error: `${nctId} 返回内容缺少 protocolSection` };
      const sponsorModule = (section['sponsorCollaboratorsModule'] ?? {}) as { leadSponsor?: { name?: string }; collaborators?: Array<{ name?: string }> };
      const leadSponsor = sponsorModule.leadSponsor?.name;
      const collaborators = (sponsorModule.collaborators ?? []).map((c) => c.name).filter((n): n is string => !!n);
      return {
        registry: 'ctgov',
        status: (section['statusModule'] as { overallStatus?: string } | undefined)?.overallStatus,
        sponsor: leadSponsor,
        ...(collaborators.length ? { collaborators } : {}),
        title: (section['identificationModule'] as { briefTitle?: string } | undefined)?.briefTitle,
      };
    } catch (error) {
      return { error: `ClinicalTrials.gov 查询失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }
}

const LEGAL_SUFFIX = /\b(?:inc|llc|ltd|limited|gmbh|sa|ag|nv|bv|plc|co|corp|corporation|company|llp|lp|foundation|trust|group|holdings)\b\.?|（[^）]*）|\([^)]*\)|公司|集团|基金会|有限责任/gi;

/** Lower-cased, punctuation-folded name without legal suffixes or whitespace, for sponsor comparisons. */
export function normaliseOrgName(name: string): string {
  return name
    .toLowerCase()
    .replace(LEGAL_SUFFIX, ' ')
    .replace(/[\s,.\-_&'’]/g, '')
    .trim();
}

const STOPWORDS = new Set(['the', 'of', 'and', 'for', 'at', 'in', 'de', 'la', 'der', 'und', '医院', '学院']);

function tokens(name: string): Set<string> {
  return new Set(
    name
      .toLowerCase()
      .replace(LEGAL_SUFFIX, ' ')
      .split(/[^\p{L}\p{N}]+/u)
      .filter((t) => t && !STOPWORDS.has(t)),
  );
}

/** Sponsor names match when one normalised form contains the other or most content tokens overlap. */
export function sponsorMatches(declared: string, registrySponsor: string | undefined, collaborators: string[] = []): boolean {
  if (!registrySponsor) return false;
  const a = normaliseOrgName(declared);
  const candidates = [registrySponsor, ...collaborators].map(normaliseOrgName);
  if (candidates.some((c) => c && (a === c || (a.length >= 6 && c.includes(a)) || (c.length >= 6 && a.includes(c))))) return true;
  const declaredTokens = tokens(declared);
  const overlap = (other: string) => {
    const t = tokens(other);
    let shared = 0;
    for (const token of declaredTokens) if (t.has(token)) shared += 1;
    return declaredTokens.size ? shared / declaredTokens.size : 0;
  };
  return [registrySponsor, ...collaborators].some((c) => overlap(c) >= 0.6);
}

export interface R1Input {
  manifest: DemandManifest;
  org: OrgRecord;
  registry: RegistryLookup;
}

export async function reviewR1(input: R1Input): Promise<ReviewDecision & { manualFlags: string[] }> {
  const { manifest, org, registry } = input;
  const reasons: string[] = [];
  const manualFlags: string[] = [];
  const details: Record<string, unknown> = {};
  let outcome: ReviewDecision['outcome'] = 'pass';

  if (manifest.publisher.org_id !== org.org_id) {
    reasons.push(`publisher.org_id (${manifest.publisher.org_id}) 与提交机构 (${org.org_id}) 不一致`);
    outcome = 'reject';
  }
  if (manifest.publisher.org_name !== org.org_name) reasons.push(`机构名称以 KYB 登记为准：${org.org_name}`);
  if (manifest.publisher.org_type !== org.org_type) reasons.push(`机构类型以 KYB 登记为准：${org.org_type}`);
  const claimed = GRADE_RANK[manifest.publisher.kyb_trust_grade as KybTrustGrade] ?? 0;
  const verified = GRADE_RANK[org.kyb_trust_grade] ?? 0;
  details.kyb_trust_grade = org.kyb_trust_grade;
  if (claimed > verified) {
    reasons.push(`KYB 等级虚报：声明 ${manifest.publisher.kyb_trust_grade}，已核实 ${org.kyb_trust_grade}`);
    outcome = 'reject';
  }
  const attestation = manifest.publisher.ethics_attestation;
  if (!attestation.irb_or_ec_id.trim() || !attestation.issuing_board.trim()) {
    reasons.push('缺少 IRB/伦理批件编号或签发机构');
    outcome = 'reject';
  }

  const registryId = manifest.publisher.registry_id;
  if (manifest.scenario_type === 'A_trial' && !registryId) {
    reasons.push('临床试验招募需求必须声明注册号（NCT/ChiCTR/EUCT/ISRCTN）');
    outcome = 'reject';
  }
  if (registryId) {
    const kind = registryOf(registryId);
    if (kind === 'ctgov') {
      const study = await registry.lookup(registryId);
      if ('error' in study) {
        reasons.push(study.error);
        outcome = 'reject';
        details.registry = { id: registryId, error: study.error };
      } else {
        details.registry = { id: registryId, status: study.status, sponsor: study.sponsor, title: study.title };
        if (!study.status || !RECRUITING_STATUSES.has(study.status)) {
          reasons.push(`${registryId} 当前状态为 ${study.status ?? '未知'}，非招募中（RECRUITING / NOT_YET_RECRUITING）`);
          outcome = 'reject';
        }
        // A public registry mirror publishes the sponsor's trial on the sponsor's behalf; it is matched by registry id, not by name.
        if (manifest.publisher.org_type !== 'public_trial_mirror' && !sponsorMatches(manifest.publisher.org_name, study.sponsor, study.collaborators ?? [])) {
          reasons.push(`申办方冲突：注册库申办方为“${study.sponsor ?? '未知'}”，与提交机构“${manifest.publisher.org_name}”不一致`);
          outcome = 'reject';
        }
      }
    } else if (kind === 'chictr' || kind === 'euct' || kind === 'isrctn') {
      // No public machine-readable registry API: the format is valid, a human confirms the rest.
      manualFlags.push(`${registryId} 来自 ${kind.toUpperCase()}，该注册库无公开机读接口，需人工核验招募状态与申办方`);
      details.registry = { id: registryId, registry: kind, verification: 'manual' };
    } else {
      reasons.push(`注册号格式无法识别：${registryId}`);
      outcome = 'reject';
    }
  }
  return { rule: 'R1', outcome, reasons, details: Object.keys(details).length ? details : undefined, manualFlags };
}
