import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { signCatalog, verifyCatalog } from '@lifemesh/dsh-health-core/catalog';
import { configFromEnv } from './config.ts';
import { createRuntime } from './relay.ts';
import { buildApp } from './routes.ts';

it('publishes only the reviewed offline artifact for the configured channel, with no patient context', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-feed-'));
  const file = join(root, 'release.jws');
  const key = generateKeyPairSync('ed25519');
  const pub = key.publicKey.export({ format: 'jwk' }).x!;
  const fixture = JSON.parse(await readFile(new URL('../../../examples/measurements/catalog.json', import.meta.url), 'utf8'));
  const signed = await signCatalog(fixture, key.privateKey);
  let now = new Date(fixture.issuedAt);
  const runtime = await createRuntime({ now: () => now });
  const route = '/v1/measurements/catalog.jws';
  const get = () => buildApp(runtime).request(route);
  try {
    expect((await get()).status).toBe(404);
    const { catalog } = configFromEnv({ LIFEMESH_RELAY_CATALOG_FILE: file, LIFEMESH_RELAY_CATALOG_PUBLIC_KEY: pub });
    runtime.config.catalog = catalog!;
    await writeFile(file, signed);
    expect((await get()).status).toBe(503);
    runtime.config.catalog.channel = 'pilot';
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/jose');
    expect(await verifyCatalog(await response.text(), pub)).toEqual(fixture);
    now = new Date(fixture.expiresAt);
    expect((await get()).status).toBe(503);
    now = new Date(fixture.issuedAt);
    await writeFile(file, 'bad');
    const error = await get();
    expect(error.status).toBe(503);
    expect(await error.text()).not.toContain(root);
  } finally { await runtime.close(); await rm(root, { recursive: true, force: true }); }
});
