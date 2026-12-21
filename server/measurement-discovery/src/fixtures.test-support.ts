import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseCatalog, signCatalog } from '@lifemesh/dsh-health-core/catalog';
import { parseVocabulary, REPORT_TYPE, signVocabulary, type Report, type Signal } from '@lifemesh/dsh-health-core/catalog/discovery';
import { DAY, loadVocabulary, WINDOW } from './collector.ts';
import { loadBase } from './consensus.ts';
import { keyId } from './files.ts';

export const signer = () => generateKeyPairSync('ed25519').privateKey;
export const now = new Date('2026-07-10T10:00:00Z');
export const initial = parseCatalog(JSON.parse(readFileSync(new URL('../../../examples/measurements/catalog.json', import.meta.url), 'utf8')));
export const dictionary = parseVocabulary(JSON.parse(readFileSync(new URL('../../../examples/discovery/vocabulary.json', import.meta.url), 'utf8')));
export const signal: Signal = { source: 'table', marker: 'steps', context: 'clip.60s', unit: '{steps}' };
const throughDay = Math.floor(now.getTime() / DAY);
export const cluster = { signal, reports: 3, threshold: 3, throughDay, fromDay: throughDay - WINDOW + 1 };
export async function fixture() {
  const author = signer(), publisher = signer();
  const token = await signCatalog(initial, publisher);
  const base = await loadBase(token, keyId(publisher), 'pilot', now);
  const v = await loadVocabulary(await signVocabulary(dictionary, author), keyId(author), 'pilot', now);
  const report = (patch: Partial<Signal> = {}): Report =>
    ({ format: REPORT_TYPE, vocabulary: v.digest, nonce: randomUUID(), signal: { ...signal, ...patch } });
  return { author, publisher, token, base, v, report };
}

