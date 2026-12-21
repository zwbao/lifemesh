import { CatalogError, MAX_CATALOG_BYTES, type Catalog, checkHistory, type DefinitionHistory } from '@lifemesh/dsh-health-core/catalog';
import type { VaultDatabase } from '../database.ts';

export interface CatalogOptions {
  /** Fixed HTTPS artifact, or http on the loopback interface for integration tests. */
  url?: string;
  /** No peer checks until the active profile opts in. Read-only previews may be user-initiated. */
  discoveryOrigin?: string;
  discoveryPublicKey?: string;
  accept?: 'application/json' | 'application/jose';
  /** Public Ed25519 OKP JWK x parameter. Never downloaded from the feed. */
  publicKey?: string;
  channel?: string;
  autoUpdate?: boolean;
  intervalMinutes?: number;
  fetchImpl?: typeof fetch;
}

export function trustedFeed(options: CatalogOptions): URL | undefined {
  if (!options.url || !options.publicKey || !/^[A-Za-z0-9_-]{43}$/.test(options.publicKey)) return;
  let url: URL;
  try { url = new URL(options.url); } catch { return; }
  if (url.username || url.password || url.hash || url.search) return;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) return;
  return url;
}

/** Every client in a channel requests the same public object. No patient-dependent headers or URLs. */
export async function download(options: CatalogOptions, cancel: AbortSignal): Promise<string> {
  const url = trustedFeed(options);
  if (!url) throw new CatalogError('unconfigured');
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: 'GET', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
      signal: AbortSignal.any([cancel, AbortSignal.timeout(20_000)]),
      headers: { accept: options.accept ?? 'application/jose' },
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new CatalogError('network');
    }
    if (Number(response.headers.get('content-length')) > MAX_CATALOG_BYTES) {
      await response.body.cancel();
      throw new CatalogError('too_large');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((length += value.byteLength) > MAX_CATALOG_BYTES) {
          await reader.cancel();
          throw new CatalogError('too_large');
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks).toString('utf8').trim();
  } catch (error) {
    if (cancel.aborted) throw new CatalogError('interrupted');
    throw error instanceof CatalogError ? error : new CatalogError('network');
  }
}

/** Complete snapshots. Silent removals and reuse of withdrawn identities are rejected. */
export function validateTransition(db: VaultDatabase, catalog: Catalog): void {
  const history = db.prepare('SELECT * FROM lm_definition_history').all() as DefinitionHistory[];
  checkHistory(catalog, history);
}

export function saveHistory(db: VaultDatabase, catalog: Catalog): void {
  const keep = db.prepare(`INSERT INTO lm_definition_history(id,revision,definition,retired) VALUES(?,?,?,0)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, definition=excluded.definition`);
  const retire = db.prepare(`INSERT INTO lm_definition_history(id,revision,definition,retired) VALUES(?,0,'{}',1)
    ON CONFLICT(id) DO UPDATE SET retired=1`);
  for (const def of catalog.definitions) keep.run(def.id, def.revision, JSON.stringify(def));
  for (const id of catalog.withdrawn) retire.run(id);
}
