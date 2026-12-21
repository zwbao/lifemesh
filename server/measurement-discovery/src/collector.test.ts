import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyCatalog } from '@lifemesh/dsh-health-core/catalog';
import { signVocabulary, verifyVocabulary, type Report } from '@lifemesh/dsh-health-core/catalog/discovery';
import { collector, Counter, DAY, WINDOW } from './collector.ts';
import { dictionary, fixture, now } from './fixtures.test-support.ts';
import { keyId } from './files.ts';

const teardown: (() => void)[] = [];
afterEach(() => { while (teardown.length) teardown.pop()!(); });
function counter(limit = 100) {
  const c = new Counter(':memory:', limit);
  teardown.push(() => c.close());
  return c;
}
function post(data: unknown, extra: Record<string, string> = {}) {
  return { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(data) };
}

describe('compatibility collector', () => {
  it('separates artifact types and channels, rejects stale or ambiguous vocabularies', async () => {
    const { v, author, publisher, token } = await fixture();
    await expect(verifyCatalog(v.text, keyId(author))).rejects.toMatchObject({ code: 'signature' });
    await expect(verifyVocabulary(token, keyId(publisher), 'pilot', now)).rejects.toMatchObject({ code: 'signature' });
    await expect(verifyVocabulary(v.text, keyId(author), 'other', now)).rejects.toMatchObject({ code: 'channel' });
    await expect(verifyVocabulary(v.text, keyId(author), 'pilot', new Date('2028-01-01'))).rejects.toMatchObject({ code: 'expired' });
    expect(() => signVocabulary({ ...dictionary, units: ['%', '%'] }, author)).toThrow();
    expect(() => signVocabulary({ ...dictionary, script: 'x' }, author)).toThrow();
    expect(() => signVocabulary({ ...dictionary, markers: [dictionary.markers[0], dictionary.markers[0]] }, author)).toThrow();
    const c = counter();
    c.activate(v);
    expect(() => c.activate({ ...v, digest: '1'.repeat(64) })).toThrow(/rollback/);
    expect(() => c.activate({ ...v, body: { ...v.body, version: 0 } })).toThrow(/rollback/);
  });

  it('rejects payload extensions, untrusted tuples, mixed credentials and oversized bodies without reflecting data', async () => {
    const { v, report } = await fixture();
    const app = collector(counter(), v, () => now);
    expect(await (await app.request('/v1/vocabulary.jws')).text()).toBe(v.text);
    for (const path of ['/v1/reports','/v1/queue','/v1/admin','/v1/measurements/catalog.jws']) {
      expect((await app.request(path)).status).toBe(404);
    }
    const good = report();
    for (const invalid of [{ ...good, filename: 'PRIVATE' }, { ...good, nonce: 'PRIVATE' }, { ...good, signal: { ...good.signal, value: 75 } },
      report({ unit: 'PRIVATE' }), report({ unit: '%' }), report({ marker: 'personal.name' }), report({ source: 'fhir' }), report({ context: 'example.c' }),
      report({ marker: 'loinc.100-0', context: 'as-coded', source: 'fhir' }), report({ marker: 'loinc.55423-8', context: 'as-coded', source: 'fhir' })]) {
      const res = await app.request('/v1/reports', post(invalid));
      expect(res.status).toBe(400);
      expect(await res.text()).toBe('');
    }
    expect((await app.request('/v1/reports?acct=x', post(good))).status).toBe(400);
    expect((await app.request('/v1/reports', post(good, { origin: 'https://untrusted.invalid' }))).status).toBe(400);
    expect((await app.request('/v1/reports', post(good, { 'content-type': 'text/plain' }))).status).toBe(415);
    expect((await app.request('/v1/reports', post('x'.repeat(900)))).status).toBe(413);
    expect((await app.request('/v1/reports', post({ ...good, vocabulary: '1'.repeat(64) }))).status).toBe(409);
    expect((await app.request('/v1/reports', post(report({ marker: 'loinc.2345-7', source: 'fhir', context: 'as-coded', unit: 'mg/dL' })))).status).toBe(204);
  });

  it('deduplicates concurrent retries, suppresses rare cells, separates variants and enforces a daily cap', async () => {
    const { v, report } = await fixture();
    const c = counter(5);
    const app = collector(c, v, () => now);
    const send = async (r: Report) => (await app.request('/v1/reports', post(r))).status;
    const first = report();
    expect(new Set(await Promise.all(Array.from({ length: 15 }, () => send(first))))).toEqual(new Set([204]));
    expect(await send(report())).toBe(204);
    expect(await send(report({ context: 'watch.5m' }))).toBe(204);
    expect(await send(report({ marker: 'qz', context: 'example.c', unit: 'mg/dL' }))).toBe(204);
    expect(c.eligible(v, now, 3)).toEqual([]);
    expect(() => c.eligible(v, now, 1)).toThrow();
    expect(await send(report())).toBe(204);
    expect(await send(first)).toBe(204);
    expect(await send(report())).toBe(429);
    expect(c.eligible(v, now, 3)).toMatchObject([{ reports: 3, signal: first.signal }]);
    expect(c.eligible(v, now)).toEqual([]);
  });

  it('survives restart, stores no original nonce, prunes after 30 UTC dates and stops on expiry', async () => {
    const { v, report } = await fixture();
    const tmp = mkdtempSync(join(tmpdir(), 'lm-discovery-'));
    teardown.push(() => rmSync(tmp, { recursive: true, force: true }));
    const file = join(tmp,'counts.sqlite');
    const first = report();
    let c = new Counter(file);
    c.activate(v);
    for (const r of [first, report(), report()]) c.add(v,r,now);
    c.close();
    expect(readFileSync(file).includes(first.nonce)).toBe(false);
    c = new Counter(file);
    teardown.push(() => c.close());
    let when = now;
    const app = collector(c,v,() => when);
    c.add(v,first,now);
    expect(c.eligible(v, now, 3)[0]?.reports).toBe(3);
    when = new Date(now.getTime() + DAY * WINDOW);
    expect(c.eligible(v, when, 3)).toEqual([]);
    when = new Date('2027-01-01');
    expect((await app.request('/v1/vocabulary.jws')).status).toBe(503);
    expect((await app.request('/v1/reports', post(first))).status).toBe(503);
  });
});
