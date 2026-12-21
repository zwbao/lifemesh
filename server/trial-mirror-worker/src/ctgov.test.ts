import { describe, expect, it } from 'vitest';
import { ageInYears, countryIso2, CtGovStudyClient, dateOf, isOpen, type CtGovStudy } from './ctgov.ts';
import { FakeRegistry, fixture } from './test-registry.ts';

const recruiting = fixture<CtGovStudy>('NCT07931703.json');
const second = fixture<CtGovStudy>('NCT07222527.json');
const third = fixture<CtGovStudy>('NCT06867107.json');
const terminated = fixture<CtGovStudy>('NCT03827486.json');

/** Drains the generator and keeps its return value (`for await` discards it). */
const collect = async (client: CtGovStudyClient, params: Parameters<CtGovStudyClient['search']>[0], limits?: { maxPages?: number }) => {
  const iterator = client.search(params, limits);
  const studies: CtGovStudy[] = [];
  let step = await iterator.next();
  while (!step.done) {
    studies.push(step.value);
    step = await iterator.next();
  }
  return { studies, info: step.value };
};

describe('ClinicalTrials.gov API v2 client', () => {
  it('pages through an incremental LastUpdatePostDate search and reports the total', async () => {
    const registry = new FakeRegistry([recruiting, second, third, terminated]);
    const client = new CtGovStudyClient({ baseUrl: registry.baseUrl, fetchImpl: registry.fetch, pageDelayMs: 0 });
    const { studies, info } = await collect(client, { updatedSince: '2026-12-18' });
    // Same LastUpdatePostDate for all four: the registry's ascending order keeps insertion order.
    expect(studies.map((s) => s.protocolSection.identificationModule.nctId)).toEqual(['NCT07931703', 'NCT07222527', 'NCT06867107', 'NCT03827486']);
    expect(info).toEqual({ totalCount: 4, pages: 2 });
    const first = new URL(registry.requests[0]!, registry.baseUrl);
    expect(first.pathname).toBe('/api/v2/studies');
    expect(first.searchParams.get('filter.advanced')).toBe('AREA[LastUpdatePostDate]RANGE[2026-12-18,MAX]');
    expect(first.searchParams.get('pageSize')).toBe('200');
    expect(first.searchParams.get('countTotal')).toBe('true');
    expect(first.searchParams.get('sort')).toBe('LastUpdatePostDate:asc');
    expect(first.searchParams.get('pageToken')).toBeNull();
    expect(new URL(registry.requests[1]!, registry.baseUrl).searchParams.get('pageToken')).toBe(Buffer.from('2', 'utf8').toString('base64url'));
  });

  it('narrows a search by NCT ids and by status, and honours maxPages', async () => {
    const registry = new FakeRegistry([recruiting, second, third, terminated]);
    const client = new CtGovStudyClient({ baseUrl: registry.baseUrl, fetchImpl: registry.fetch, pageDelayMs: 0 });
    expect((await collect(client, { nctIds: ['NCT07931703', 'NCT03827486'] })).studies.map((s) => s.protocolSection.identificationModule.nctId)).toEqual(['NCT07931703', 'NCT03827486']);
    expect(new URL(registry.requests.at(-1)!, registry.baseUrl).searchParams.get('filter.advanced')).toBe('AREA[NCTId](NCT07931703 OR NCT03827486)');
    const stopped = await collect(client, { statuses: ['TERMINATED'] });
    expect(stopped.studies).toHaveLength(1);
    expect(stopped.info.totalCount).toBe(1);
    expect(new URL(registry.requests.at(-1)!, registry.baseUrl).searchParams.get('filter.overallStatus')).toBe('TERMINATED');
    const onePage = await collect(client, { updatedSince: '2026-12-18' }, { maxPages: 1 });
    expect(onePage.studies).toHaveLength(2);
    expect(onePage.info).toEqual({ totalCount: 4, pages: 1 });
    // A window that no record falls into is an empty search, not an error.
    const empty = await collect(client, { updatedSince: '2026-12-19' });
    expect(empty).toEqual({ studies: [], info: { totalCount: 0, pages: 1 } });
  });

  it('waits for retry-after on 429 and surfaces other failures', async () => {
    const registry = new FakeRegistry([recruiting]);
    const client = new CtGovStudyClient({ baseUrl: registry.baseUrl, fetchImpl: registry.fetch, pageDelayMs: 0 });
    registry.failNext(429, { 'retry-after': '0' });
    expect((await collect(client, { updatedSince: '2026-12-18' })).studies).toHaveLength(1);
    expect(registry.requests).toHaveLength(2);
    registry.failNext(503);
    await expect(collect(client, { updatedSince: '2026-12-18' })).rejects.toThrow(/503/);
  });

  it('fetches one study by NCT id and reports an unknown one as undefined', async () => {
    const registry = new FakeRegistry([recruiting]);
    const client = new CtGovStudyClient({ baseUrl: registry.baseUrl, fetchImpl: registry.fetch });
    const found = await client.get('NCT07931703', ['protocolSection.identificationModule']);
    expect(found?.protocolSection.identificationModule.nctId).toBe('NCT07931703');
    expect(registry.requests[0]).toBe('/api/v2/studies/NCT07931703?fields=protocolSection.identificationModule');
    expect(await client.get('NCT00000000')).toBeUndefined();
    // Malformed ids never reach the registry at all.
    expect(await client.get('nct7931703')).toBeUndefined();
    expect(registry.requests).toHaveLength(2);
  });

  it('reads registry dates, ages and countries', () => {
    expect(dateOf({ date: '2026-12-18', type: 'ACTUAL' })).toBe('2026-12-18');
    expect(dateOf({ date: '2026-12', type: 'ACTUAL' })).toBeUndefined();
    expect(dateOf(undefined)).toBeUndefined();
    expect(ageInYears('18 Years')).toBe(18);
    expect(ageInYears('65 Years')).toBe(65);
    expect(ageInYears('6 Months')).toBe(0);
    expect(ageInYears('18 Months')).toBe(1);
    expect(ageInYears('Child')).toBeUndefined();
    expect(ageInYears(undefined)).toBeUndefined();
    expect(recruiting.protocolSection.eligibilityModule?.minimumAge).toBe('18 Years');
    // CLDR names plus the registry's own spellings.
    expect(countryIso2('United States')).toBe('US');
    expect(countryIso2('Korea, Republic of')).toBe('KR');
    expect(countryIso2('China')).toBe('CN');
    expect(countryIso2('Viet Nam')).toBe('VN');
    expect(countryIso2('Russian Federation')).toBe('RU');
    expect(countryIso2('Türkiye')).toBe('TR');
    expect(countryIso2('Narnia')).toBeUndefined();
    expect(countryIso2(undefined)).toBeUndefined();
    for (const location of recruiting.protocolSection.contactsLocationsModule?.locations ?? []) expect(countryIso2(location.country)).toMatch(/^[A-Z]{2}$/);
  });

  it('treats only RECRUITING and NOT_YET_RECRUITING as open', () => {
    expect(isOpen('RECRUITING')).toBe(true);
    expect(isOpen('NOT_YET_RECRUITING')).toBe(true);
    expect(isOpen('ENROLLING_BY_INVITATION')).toBe(false);
    expect(isOpen('ACTIVE_NOT_RECRUITING')).toBe(false);
    expect(isOpen('TERMINATED')).toBe(false);
    expect(isOpen(undefined)).toBe(false);
  });
});
