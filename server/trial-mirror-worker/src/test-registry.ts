/**
 * An in-memory ClinicalTrials.gov API v2 stand-in for tests. It answers the two
 * request shapes LifeMesh makes — paged `/studies?…` searches and single
 * `/studies/{NCT}` lookups — from the recorded fixtures, so the mirror worker
 * and the relay's R1 rule see the same registry.
 *
 *   const registry = new FakeRegistry([studyA, studyB]);
 *   new TrialMirrorWorker({ ctgov: { fetchImpl: registry.fetch, baseUrl: registry.baseUrl }, … });
 *   createRuntime({ registry: { fetchImpl: registry.fetch, ctgovBaseUrl: registry.baseUrl }, … });
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dateOf, type CtGovStudy } from './ctgov.ts';

export class FakeRegistry {
  readonly baseUrl = 'https://ctgov.test/api/v2';
  readonly studies = new Map<string, CtGovStudy>();
  /** NCT ids the single-study lookup answers with 404 although a search still lists them. */
  readonly lookupMisses = new Set<string>();
  /** Every request path + query the registry saw, in order. */
  readonly requests: string[] = [];
  /** Page size the fake server honours, regardless of what the client asks for (the real one caps at 1000). */
  pageSize = 2;
  /** Responses queued before the normal answers: `failNext(429, { 'retry-after': '0' })`. */
  private failures: Array<{ status: number; headers?: Record<string, string> }> = [];

  constructor(studies: CtGovStudy[] = []) {
    for (const study of studies) this.set(study);
  }

  /** Forgets every record, lookup miss, queued failure and recorded request. */
  reset(): void {
    this.studies.clear();
    this.lookupMisses.clear();
    this.requests.length = 0;
    this.failures.length = 0;
  }

  /** Adds or replaces a record (the map holds a copy, so tests can mutate their own object freely). */
  set(study: CtGovStudy): CtGovStudy {
    const copy = structuredClone(study);
    this.studies.set(copy.protocolSection.identificationModule.nctId, copy);
    return copy;
  }

  get(nctId: string): CtGovStudy | undefined {
    return this.studies.get(nctId);
  }

  failNext(status: number, headers?: Record<string, string>): void {
    this.failures.push({ status, headers });
  }

  readonly fetch: typeof fetch = async (input, _init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    this.requests.push(url.pathname + url.search);
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
    const failure = this.failures.shift();
    if (failure) return json(failure.status, { error: 'simulated' }, failure.headers);

    const single = /^\/api\/v2\/studies\/(NCT\d{8})$/.exec(url.pathname);
    if (single) {
      const study = this.lookupMisses.has(single[1]!) ? undefined : this.studies.get(single[1]!);
      return study ? json(200, study) : json(404, { message: `No study found for ${single[1]}` });
    }
    if (url.pathname === '/api/v2/studies') {
      const advanced = url.searchParams.get('filter.advanced') ?? '';
      const range = /^AREA\[LastUpdatePostDate\]RANGE\[(\d{4}-\d{2}-\d{2}),MAX\]$/.exec(advanced);
      const nctFilter = /^AREA\[NCTId\]\((.+)\)$/.exec(advanced);
      const statuses = (url.searchParams.get('filter.overallStatus') ?? '').split(',').filter(Boolean);
      let matches = [...this.studies.values()].filter((study) => {
        const section = study.protocolSection;
        if (range && (dateOf(section.statusModule.lastUpdatePostDateStruct) ?? '') < range[1]!) return false;
        if (nctFilter && !nctFilter[1]!.split(' OR ').includes(section.identificationModule.nctId)) return false;
        if (statuses.length && !statuses.includes(section.statusModule.overallStatus)) return false;
        return true;
      });
      matches.sort((a, b) => {
        const ordering = dateOf(a.protocolSection.statusModule.lastUpdatePostDateStruct) ?? '';
        const other = dateOf(b.protocolSection.statusModule.lastUpdatePostDateStruct) ?? '';
        return url.searchParams.get('sort') === 'LastUpdatePostDate:desc' ? other.localeCompare(ordering) : ordering.localeCompare(other);
      });
      const offset = Number(url.searchParams.get('pageToken') ? Buffer.from(url.searchParams.get('pageToken')!, 'base64url').toString('utf8') : 0);
      const page = matches.slice(offset, offset + this.pageSize);
      const next = offset + this.pageSize;
      return json(200, {
        studies: page,
        totalCount: matches.length,
        ...(next < matches.length ? { nextPageToken: Buffer.from(String(next), 'utf8').toString('base64url') } : {}),
      });
    }
    return json(404, { message: `No route for ${url.pathname}` });
  };
}

/** `deepStrictEqual`-safe JSON parse of a recorded fixture. */
export function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8')) as T;
}
