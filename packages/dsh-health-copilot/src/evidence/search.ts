/**
 * Medical evidence search (docs/02 tool 11): PubMed (NCBI E-utilities),
 * bioRxiv/medRxiv preprints (Europe PMC), ClinicalTrials.gov, FDA drug labels
 * (openFDA) and CPIC dosing guidance (CPIC API). Only the query string leaves
 * the device — the tool layer refuses to send one that contains identifiers.
 * Every item carries a citation key (`[PMID:…]`, `[DOI:…]`, `[NCT:…]`) so the
 * answer can be referenced line by line.
 */

export type EvidenceSource = 'pubmed' | 'biorxiv' | 'clinicaltrials' | 'fda_label' | 'cpic';

export interface EvidenceItem {
  source: EvidenceSource;
  /** PMID, DOI, NCT id, label set id or CPIC recommendation id. */
  id: string;
  title: string;
  year?: number;
  journal?: string;
  authors?: string[];
  url: string;
  abstract?: string;
  extra?: Record<string, unknown>;
  /** Ready-to-paste reference marker, e.g. `[PMID:12345678]`. */
  citation: string;
}

export interface EvidenceSearchOptions {
  query: string;
  sources?: EvidenceSource[];
  maxResults?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** NCBI asks API users to identify themselves. */
  email?: string;
  /** Endpoints, overridable for tests and mirrors. */
  endpoints?: Partial<Record<EvidenceSource, string>>;
}

export const EVIDENCE_ENDPOINTS: Record<EvidenceSource, string> = {
  pubmed: 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils',
  biorxiv: 'https://www.ebi.ac.uk/europepmc/webservices/rest',
  clinicaltrials: 'https://clinicaltrials.gov/api/v2/studies',
  fda_label: 'https://api.fda.gov/drug/label.json',
  cpic: 'https://api.cpicpgx.org/v1',
};

export const ALL_SOURCES: EvidenceSource[] = ['pubmed', 'biorxiv', 'clinicaltrials', 'fda_label', 'cpic'];

export interface EvidenceSearchResult {
  query: string;
  items: EvidenceItem[];
  errors: Array<{ source: EvidenceSource; message: string }>;
}

type Json = Record<string, unknown>;

function clip(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean ? (clean.length > max ? `${clean.slice(0, max)}…` : clean) : undefined;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

interface Client {
  get(url: string): Promise<Response>;
}

async function getJson(client: Client, url: string): Promise<unknown> {
  const response = await client.get(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
  return response.json();
}

async function searchPubmed(query: string, limit: number, client: Client, base: string, email?: string): Promise<EvidenceItem[]> {
  const identity = email ? `&email=${encodeURIComponent(email)}` : '';
  const search = (await getJson(client, `${base}/esearch.fcgi?db=pubmed&retmode=json&sort=relevance&retmax=${limit}&tool=lifemesh${identity}&term=${encodeURIComponent(query)}`)) as { esearchresult?: { idlist?: string[] } };
  const ids = search.esearchresult?.idlist ?? [];
  if (!ids.length) return [];
  const [summary, abstracts] = await Promise.all([
    getJson(client, `${base}/esummary.fcgi?db=pubmed&retmode=json&tool=lifemesh${identity}&id=${ids.join(',')}`) as Promise<{ result?: Record<string, unknown> }>,
    client.get(`${base}/efetch.fcgi?db=pubmed&retmode=xml&rettype=abstract&tool=lifemesh${identity}&id=${ids.join(',')}`).then(async (r) => (r.ok ? r.text() : '')),
  ]);
  const abstractByPmid = new Map<string, string>();
  for (const article of abstracts.split('<PubMedArticle>').slice(1)) {
    const pmid = /<PMID[^>]*>(\d+)<\/PMID>/.exec(article)?.[1];
    if (!pmid) continue;
    const parts = [...article.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/g)].map((m) => {
      const label = /Label="([^"]+)"/.exec(m[1]!)?.[1];
      const text = decodeEntities(m[2]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      return label ? `${label}: ${text}` : text;
    });
    if (parts.length) abstractByPmid.set(pmid, parts.join(' '));
  }
  const result = summary.result ?? {};
  return ids.map((pmid) => {
    const entry = result[pmid] as Json | undefined;
    const articleids = (entry?.articleids as Array<{ idtype: string; value: string }> | undefined) ?? [];
    const doi = articleids.find((a) => a.idtype === 'doi')?.value;
    const year = Number((entry?.pubdate as string | undefined)?.match(/\d{4}/)?.[0]) || undefined;
    return {
      source: 'pubmed',
      id: pmid,
      title: String(entry?.title ?? ''),
      ...(year ? { year } : {}),
      journal: entry?.fulljournalname as string | undefined,
      authors: ((entry?.authors as Array<{ name: string }> | undefined) ?? []).map((a) => a.name),
      url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      ...(abstractByPmid.has(pmid) ? { abstract: abstractByPmid.get(pmid) } : {}),
      ...(doi ? { extra: { doi } } : {}),
      citation: `[PMID:${pmid}]`,
    };
  });
}

async function searchBiorxiv(query: string, limit: number, client: Client, base: string): Promise<EvidenceItem[]> {
  const url = `${base}/search?query=${encodeURIComponent(`(${query}) AND (SRC:PPR) AND (biorxiv OR medrxiv)`)}&format=json&resultType=core&pageSize=${limit}`;
  const json = (await getJson(client, url)) as { resultList?: { result?: Json[] } };
  return (json.resultList?.result ?? []).map((entry) => {
    const doi = String(entry.doi ?? entry.id ?? '');
    const id = doi || String(entry.id ?? '');
    return {
      source: 'biorxiv',
      id,
      title: String(entry.title ?? ''),
      ...(entry.pubYear ? { year: Number(entry.pubYear) } : {}),
      journal: entry.journalTitle as string | undefined,
      authors: String(entry.authorString ?? '').split(', ').filter(Boolean),
      url: doi ? `https://doi.org/${doi}` : `https://europepmc.org/article/PPR/${entry.id}`,
      ...(entry.abstractText ? { abstract: clip(String(entry.abstractText), 2000) } : {}),
      extra: { source: entry.source, firstPublished: entry.firstPublicationDate },
      citation: doi ? `[DOI:${doi}]` : `[PPR:${id}]`,
    };
  });
}

async function searchTrials(query: string, limit: number, client: Client, base: string): Promise<EvidenceItem[]> {
  const url = `${base}?query.term=${encodeURIComponent(query)}&pageSize=${limit}&format=json`;
  const json = (await getJson(client, url)) as { studies?: Json[] };
  return (json.studies ?? []).map((study) => {
    const protocol = (study.protocolSection ?? {}) as Json;
    const identification = (protocol.identificationModule ?? {}) as Json;
    const status = (protocol.statusModule ?? {}) as Json;
    const description = (protocol.descriptionModule ?? {}) as Json;
    const design = (protocol.designModule ?? {}) as Json;
    const conditions = (protocol.conditionsModule ?? {}) as Json;
    const interventions = (protocol.armsInterventionsModule ?? {}) as Json;
    const nctId = String(identification.nctId ?? '');
    const phases = (design.phases as string[] | undefined) ?? [];
    return {
      source: 'clinicaltrials',
      id: nctId,
      title: String(identification.briefTitle ?? ''),
      ...(status.startDateStruct ? { year: Number((status.startDateStruct as Json).year) || undefined } : {}),
      url: `https://clinicaltrials.gov/study/${nctId}`,
      ...(description.briefSummary ? { abstract: clip(String(description.briefSummary), 1200) } : {}),
      extra: { status: status.overallStatus, conditions: conditions.conditions, interventions: (interventions.interventions as Array<{ name: string }> | undefined)?.map((i) => i.name), phases, studyType: design.studyType },
      citation: `[NCT:${nctId}]`,
    };
  });
}

async function searchFdaLabels(query: string, limit: number, client: Client, base: string): Promise<EvidenceItem[]> {
  const url = `${base}?search=${encodeURIComponent(query)}&limit=${limit}`;
  const json = (await getJson(client, url)) as { results?: Json[] };
  return (json.results ?? []).map((label) => {
    const openfda = (label.openfda ?? {}) as Json;
    const brands = (openfda.brand_name as string[] | undefined) ?? [];
    const generics = (openfda.generic_name as string[] | undefined) ?? [];
    const setId = String(label.set_id ?? '');
    const effective = String(label.effective_time ?? '');
    const boxed = (label.boxed_warning as string[] | undefined) ?? [];
    const indications = (label.indications_and_usage as string[] | undefined) ?? [];
    const warnings = (label.warnings as string[] | undefined) ?? [];
    return {
      source: 'fda_label',
      id: setId,
      title: `${brands[0] ?? generics[0] ?? 'Drug label'} (${generics.join(', ')})`,
      ...(effective.length >= 4 ? { year: Number(effective.slice(0, 4)) } : {}),
      journal: 'FDA drug label (openFDA)',
      url: `https://api.fda.gov/drug/label/${setId}.json`,
      abstract: clip([boxed.length ? `BOXED WARNING: ${boxed.join(' ')}` : '', ...indications.slice(0, 1), ...warnings.slice(0, 1)].filter(Boolean).join(' '), 2000),
      extra: { brands, generics, manufacturer: (openfda.manufacturer_name as string[] | undefined)?.[0], boxedWarning: boxed.length > 0, effectiveTime: effective },
      citation: `[FDA:${setId.slice(0, 8).toUpperCase()}]`,
    };
  });
}

async function searchCpic(query: string, limit: number, client: Client, base: string): Promise<EvidenceItem[]> {
  // Resolve the drug first (CPIC drug id), then pull its guideline recommendations;
  // fall back to a direct name filter when the lookup finds nothing.
  let rows: Json[] = [];
  let failure: unknown;
  try {
    const drugs = (await getJson(client, `${base}/drug?name=${encodeURIComponent(query)}`)) as Json[];
    const drug = (Array.isArray(drugs) ? drugs[0] : undefined) as Json | undefined;
    const drugId = String(drug?.drugid ?? '');
    if (drugId) rows = ((await getJson(client, `${base}/recommendation?drugid=${encodeURIComponent(drugId)}`)) as Json[]) ?? [];
  } catch (error) {
    failure = error;
  }
  if (!rows.length) {
    try {
      const direct = (await getJson(client, `${base}/recommendation?drug.name=${encodeURIComponent(query)}`)) as Json[];
      rows = Array.isArray(direct) ? direct : [];
    } catch (error) {
      if (failure) throw failure;
      throw error;
    }
  }
  const seen = new Set<string>();
  const out: EvidenceItem[] = [];
  for (const row of rows) {
    const drug = (row.drug ?? {}) as Json;
    const gene = (row.gene ?? {}) as Json;
    const guideline = (row.guideline ?? {}) as Json;
    const phenotype = (row.phenotype ?? {}) as Json;
    const recommendation = (row.recommendation ?? {}) as Json;
    const key = `${gene.symbol as string}:${phenotype.genotypephenotype as string}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      source: 'cpic',
      id: `${drug.drugid ?? ''}:${gene.symbol ?? ''}:${phenotype.genotypephenotype ?? ''}`,
      title: `${drug.name as string} — ${gene.symbol as string} ${phenotype.genotypephenotype as string}`,
      ...(guideline.year ? { year: Number(guideline.year) } : {}),
      journal: `CPIC guideline${guideline.name ? `: ${guideline.name as string}` : ''}`,
      url: String(guideline.url ?? 'https://cpicpgx.org/'),
      abstract: clip(String(recommendation.recommendation ?? ''), 1500),
      extra: { classification: recommendation.classification, evidence: (row.evidence as Json | undefined)?.code, comments: row.comments },
      citation: `[CPIC:${gene.symbol as string}:${phenotype.genotypephenotype as string}]`,
    });
    if (out.length >= limit) break;
  }
  return out;
}

const SEARCHERS: Record<EvidenceSource, (query: string, limit: number, client: Client, base: string, email?: string) => Promise<EvidenceItem[]>> = {
  pubmed: searchPubmed,
  biorxiv: searchBiorxiv,
  clinicaltrials: searchTrials,
  fda_label: searchFdaLabels,
  cpic: searchCpic,
};

export async function searchEvidence(options: EvidenceSearchOptions): Promise<EvidenceSearchResult> {
  const query = options.query.trim();
  if (!query) return { query, items: [], errors: [] };
  const sources = options.sources?.length ? options.sources : ALL_SOURCES;
  const limit = Math.max(1, Math.min(options.maxResults ?? 8, 50));
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const client: Client = {
    get: (url) => fetchImpl(url, { headers: { accept: 'application/json, text/xml;q=0.9, */*;q=0.8', 'user-agent': 'lifemesh-health-copilot/1.0' }, signal: AbortSignal.timeout(timeoutMs) }),
  };
  const endpoints = { ...EVIDENCE_ENDPOINTS, ...options.endpoints };
  const items: EvidenceItem[] = [];
  const errors: Array<{ source: EvidenceSource; message: string }> = [];
  await Promise.all(
    sources.map(async (source) => {
      try {
        items.push(...(await SEARCHERS[source](query, limit, client, endpoints[source]!, options.email)));
      } catch (error) {
        errors.push({ source, message: error instanceof Error ? error.message : String(error) });
      }
    }),
  );
  const order = new Map(sources.map((s, i) => [s, i]));
  return { query, items: items.sort((a, b) => order.get(a.source)! - order.get(b.source)! || (b.year ?? 0) - (a.year ?? 0)), errors };
}
