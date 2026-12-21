/**
 * ClinicalTrials.gov API v2 client (docs/03 §2.1 R1, §2.2). Only the protocol
 * section is used. `fetchImpl` is injectable so the relay's R1 lookup and the
 * mirror worker run against recorded answers in tests.
 *
 *   const client = new CtGovStudyClient();
 *   for await (const study of client.search({ updatedSince: '2026-12-18' })) …
 */

export type Fetch = typeof fetch;

export interface DateStruct {
  date?: string;
  type?: string;
}

/** The slice of a study's `protocolSection` LifeMesh reads; unknown fields are kept out of the types but may be present. */
export interface ProtocolSection {
  identificationModule: { nctId: string; briefTitle: string; officialTitle?: string; orgStudyIdInfo?: { id?: string } };
  statusModule: { overallStatus: string; whyStopped?: string; lastUpdatePostDateStruct?: DateStruct; studyFirstPostDateStruct?: DateStruct; startDateStruct?: DateStruct; primaryCompletionDateStruct?: DateStruct };
  sponsorCollaboratorsModule?: { leadSponsor?: { name?: string; class?: string }; collaborators?: Array<{ name?: string; class?: string }> };
  descriptionModule?: { briefSummary?: string; detailedDescription?: string };
  eligibilityModule?: { eligibilityCriteria?: string; sex?: string; minimumAge?: string; maximumAge?: string; healthyVolunteers?: boolean; stdAges?: string[] };
  conditionsModule?: { conditions?: string[]; keywords?: string[] };
  designModule?: { phases?: string[]; enrollmentInfo?: { count?: number; type?: string } };
  armsInterventionsModule?: { interventions?: Array<{ type?: string; name?: string; description?: string }> };
  outcomesModule?: { primaryOutcomes?: Array<{ measure?: string }> };
  contactsLocationsModule?: { locations?: Array<{ facility?: string; city?: string; country?: string; status?: boolean }> };
  [module: string]: unknown;
}

export interface CtGovStudy {
  protocolSection: ProtocolSection;
  derivedSection?: Record<string, unknown>;
  hasResults?: boolean;
}

export type StudyStatus = 'RECRUITING' | 'NOT_YET_RECRUITING' | 'ENROLLING_BY_INVITATION' | 'ACTIVE_NOT_RECRUITING' | 'COMPLETED' | 'TERMINATED' | 'WITHDRAWN' | 'SUSPENDED' | 'UNKNOWN' | (string & {});

/** Statuses for which a trial is still open to new patients (docs/03 §2.1 R1). */
export const OPEN_STATUSES: ReadonlySet<string> = new Set(['RECRUITING', 'NOT_YET_RECRUITING']);

export const isOpen = (status: string | undefined): boolean => !!status && OPEN_STATUSES.has(status);

export interface SearchParams {
  /** Only studies whose `LastUpdatePostDate` is on or after this day (`AREA[LastUpdatePostDate]RANGE[from,MAX]`). */
  updatedSince?: string;
  /** Restrict to these NCT ids (`AREA[NCTId](NCT… OR NCT…)`). */
  nctIds?: string[];
  /** Restrict to these overall statuses; by default every status is returned, which is how stopped trials are noticed. */
  statuses?: string[];
  sortBy?: 'LastUpdatePostDate:asc' | 'LastUpdatePostDate:desc' | 'StudyFirstPostDate:desc';
}

export interface CtGovStudyClientOptions {
  baseUrl?: string;
  fetchImpl?: Fetch;
  timeoutMs?: number;
  /** Page size for searches (the API caps at 1000; 200 keeps answers small). */
  pageSize?: number;
  /** Polite delay between page requests. */
  pageDelayMs?: number;
  userAgent?: string;
}

export class CtGovStudyClient {
  private readonly options: CtGovStudyClientOptions;
  constructor(options: CtGovStudyClientOptions = {}) {
    this.options = options;
  }

  private get fetchImpl(): Fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private get baseUrl(): string {
    return (this.options.baseUrl ?? 'https://clinicaltrials.gov/api/v2').replace(/\/+$/, '');
  }

  /** One study by NCT id; undefined when the registry has no such study. */
  async get(nctId: string, fields?: string[]): Promise<CtGovStudy | undefined> {
    if (!/^NCT\d{8}$/.test(nctId)) return undefined;
    const query = fields?.length ? `?fields=${fields.map(encodeURIComponent).join(',')}` : '';
    const response = await this.fetchImpl(`${this.baseUrl}/studies/${encodeURIComponent(nctId)}${query}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`ClinicalTrials.gov: GET /studies/${nctId} → ${response.status} ${await response.text()}`);
    return (await response.json()) as CtGovStudy;
  }

  /** Pages through a search; yields every matching study. */
  async *search(params: SearchParams, limits: { maxPages?: number } = {}): AsyncGenerator<CtGovStudy, { totalCount?: number; pages: number }> {
    const pageSize = this.options.pageSize ?? 200;
    let pageToken: string | undefined;
    let pages = 0;
    let totalCount: number | undefined;
    const maxPages = limits.maxPages ?? 50;
    let retries = 0;
    while (pages < maxPages) {
      const query = new URLSearchParams({ pageSize: String(pageSize), countTotal: 'true', sort: params.sortBy ?? 'LastUpdatePostDate:asc' });
      if (params.updatedSince) query.set('filter.advanced', `AREA[LastUpdatePostDate]RANGE[${params.updatedSince},MAX]`);
      if (params.nctIds?.length) query.set('filter.advanced', `AREA[NCTId](${params.nctIds.join(' OR ')})`);
      if (params.statuses?.length) query.set('filter.overallStatus', params.statuses.join(','));
      if (pageToken) query.set('pageToken', pageToken);
      const response = await this.fetchImpl(`${this.baseUrl}/studies?${query}`, { headers: this.headers(), signal: AbortSignal.timeout(this.options.timeoutMs ?? 60_000) });
      if (response.status === 429) {
        // Rate limited: wait as long as the registry asks (capped) and ask for the same page again.
        if (++retries > 5) throw new Error('ClinicalTrials.gov: GET /studies → 429 repeated five times');
        const seconds = Math.min(60, Math.max(1, Number(response.headers.get('retry-after') ?? '5')));
        await new Promise((done) => setTimeout(done, seconds * 1000));
        continue;
      }
      retries = 0;
      if (!response.ok) throw new Error(`ClinicalTrials.gov: GET /studies → ${response.status} ${(await response.text()).slice(0, 200)}`);
      const page = (await response.json()) as { studies?: CtGovStudy[]; nextPageToken?: string; totalCount?: number };
      totalCount = page.totalCount;
      pages += 1;
      for (const study of page.studies ?? []) yield study;
      pageToken = page.nextPageToken;
      if (!pageToken) break;
      if (this.options.pageDelayMs !== 0) await new Promise((done) => setTimeout(done, this.options.pageDelayMs ?? 100));
    }
    return { totalCount, pages };
  }

  private headers(): Record<string, string> {
    return { accept: 'application/json', 'user-agent': this.options.userAgent ?? 'LifeMesh-Relay/1.0 (trial mirror; contact: opensource@lifemesh.org)' };
  }
}

const day = /^\d{4}-\d{2}-\d{2}$/;

/** The registry's `YYYY-MM-DD` dates; undefined when absent or malformed. */
export function dateOf(value?: DateStruct): string | undefined {
  return value?.date && day.test(value.date) ? value.date : undefined;
}

/** "18 Years" / "65 Years" / "12 Months" → years (rounded down); anything else is undefined. */
export function ageInYears(value: string | undefined): number | undefined {
  const match = /^\s*(\d+)\s*(years?|yrs?|y|months?|mo|weeks?|days?|d)\b/i.exec(value ?? '');
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  if (unit.startsWith('y')) return amount;
  if (unit.startsWith('mo')) return Math.floor(amount / 12);
  if (unit.startsWith('w')) return Math.floor(amount / 52);
  return amount >= 365 ? Math.floor(amount / 365) : 0;
}

/** ISO 3166-1 alpha-2 code for a country name as the registry spells it ("United States", "Korea, Republic of"). */
export function countryIso2(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const key = name.trim().toLowerCase();
  const cache = countryNameIndex();
  return cache.direct[key] ?? cache.aliases[key];
}

let index: { direct: Record<string, string>; aliases: Record<string, string> } | undefined;

function countryNameIndex(): { direct: Record<string, string>; aliases: Record<string, string> } {
  if (index) return index;
  const direct: Record<string, string> = {};
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  for (let a = 65; a <= 90; a += 1) {
    for (let b = 65; b <= 90; b += 1) {
      const code = String.fromCharCode(a) + String.fromCharCode(b);
      const name = names.of(code);
      if (name && name !== code && !/Invalid/.test(name)) direct[name.toLowerCase()] = code;
    }
  }
  // Registry spellings that differ from CLDR.
  const aliases: Record<string, string> = {
    'united states': 'US', 'usa': 'US', 'u.s.a.': 'US', 'uk': 'GB', 'england': 'GB', 'scotland': 'GB', 'wales': 'GB', 'northern ireland': 'GB',
    'korea, republic of': 'KR', 'south korea': 'KR', 'republic of korea': 'KR', "korea, democratic people's republic of": 'KP', 'north korea': 'KP',
    'russian federation': 'RU', 'russia': 'RU', 'iran, islamic republic of': 'IR', 'iran': 'IR', 'venezuela, bolivarian republic of': 'VE', 'venezuela': 'VE',
    'bolivia, plurinational state of': 'BO', 'bolivia': 'BO', 'viet nam': 'VN', 'vietnam': 'VN', 'syrian arab republic': 'SY', 'syria': 'SY',
    'taiwan, province of china': 'TW', 'taiwan': 'TW', 'moldova, republic of': 'MD', 'moldova': 'MD', 'tanzania, united republic of': 'TZ', 'tanzania': 'TZ',
    'czechia': 'CZ', 'czech republic': 'CZ', 'hong kong sar': 'HK', 'hong kong': 'HK', 'macao sar': 'MO', 'macau': 'MO', 'china': 'CN', "people's republic of china": 'CN',
    'türkiye': 'TR', 'turkey': 'TR', 'palestine, state of': 'PS', 'palestine': 'PS', 'isle of man': 'IM', 'kosovo': 'XK', 'holy see (vatican city state)': 'VA', 'vatican city': 'VA',
    'micronesia, federated states of': 'FM', 'lao people\'s democratic republic': 'LA', 'laos': 'LA', 'brunei darussalam': 'BN', 'brunei': 'BN',
    'congo, the democratic republic of the': 'CD', 'democratic republic of the congo': 'CD', 'congo': 'CG', 'republic of the congo': 'CG',
    'egypt, arab republic of': 'EG', 'gambia, the': 'GM', 'the bahamas': 'BS', 'bahamas': 'BS', 'trinidad and tobago': 'TT', 'saint kitts and nevis': 'KN', 'st. kitts and nevis': 'KN',
  };
  index = { direct, aliases };
  return index;
}
