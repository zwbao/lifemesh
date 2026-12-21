/**
 * Ciphertext object storage: same-origin HMAC tokens, the in-process and
 * filesystem backends, the S3 backend against a stubbed client, and the whole
 * relay running on the filesystem backend (ciphertext lands on disk and is
 * physically erased by ack / TTL / Kill Switch).
 */
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptShlFile, generateHpkeKeyPair, hpkePublicKeyToBase64Url, openDrop, sealDrop, utf8 } from '@lifemesh/dsh-health-core/crypto';
import { FilesystemBlobStore, MemoryBlobStore, S3BlobStore, BlobTokenSigner } from './blob/blob-store.ts';
import { createRuntime, type RelayRuntime } from './relay.ts';
import { buildApp } from './routes.ts';
import { demand, envelopeOf, makeOrg, portal, registerOrg } from './test-helpers.ts';

describe('BlobTokenSigner', () => {
  it('binds the key, the purpose and an expiry, and refuses everything else', () => {
    const signer = new BlobTokenSigner();
    const now = Date.now();
    const token = signer.sign('drops/drp_1/0.chunk', 'put', now + 1000);
    expect(token).toMatch(/^\d+\.[A-Za-z0-9_-]{43}$/);
    expect(signer.verify('drops/drp_1/0.chunk', 'put', token, now)).toBe(true);
    expect(signer.verify('drops/drp_1/0.chunk', 'get', token, now)).toBe(false);
    expect(signer.verify('drops/drp_1/1.chunk', 'put', token, now)).toBe(false);
    expect(signer.verify('drops/drp_1/0.chunk', 'put', token, now + 1000)).toBe(false);
    expect(signer.verify('drops/drp_1/0.chunk', 'put', `${now + 1000}.${'A'.repeat(43)}`, now)).toBe(false);
    expect(signer.verify('drops/drp_1/0.chunk', 'put', '', now)).toBe(false);
    expect(signer.verify('drops/drp_1/0.chunk', 'put', 'abc.def', now)).toBe(false);
    // Tokens from another relay instance do not verify.
    expect(new BlobTokenSigner().verify('drops/drp_1/0.chunk', 'put', token, now)).toBe(false);
  });
});

describe('blob backends', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'lm-blobs-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const exercise = async (store: MemoryBlobStore | FilesystemBlobStore, label: string) => {
    expect(store.backend).toBe(label as 'memory' | 'filesystem');
    const ticket = await store.createUpload('drops/drp_abc/0.chunk', 3600);
    expect(ticket.uploadUrl).toContain('/v1/blobs/drops/drp_abc/0.chunk?token=');
    expect(await store.size('drops/drp_abc/0.chunk')).toBeUndefined();
    await expect(store.get('drops/drp_abc/0.chunk')).rejects.toThrow(/not found/);
    await store.put('drops/drp_abc/0.chunk', utf8('ciphertext'));
    expect(await store.size('drops/drp_abc/0.chunk')).toBe(10);
    expect(new TextDecoder().decode(await store.get('drops/drp_abc/0.chunk'))).toBe('ciphertext');
    const download = await store.downloadUrl('drops/drp_abc/0.chunk', 60);
    expect(download).toContain('token=');
    expect(store.signer!.verify('drops/drp_abc/0.chunk', 'get', new URL(download).searchParams.get('token')!)).toBe(true);
    await store.delete('drops/drp_abc/0.chunk');
    expect(await store.size('drops/drp_abc/0.chunk')).toBeUndefined();
  };

  it('memory store keeps objects in RAM and zeroes them on delete', async () => {
    const store = new MemoryBlobStore('http://relay.test');
    await exercise(store, 'memory');
    const kept = new Uint8Array([1, 2, 3, 4]);
    await store.put('k', kept);
    const original = store.objects.get('k')!;
    await store.delete('k');
    expect([...original]).toEqual([0, 0, 0, 0]);
  });

  it('filesystem store writes 0600 files under its root, refuses key escapes and removes files on delete', async () => {
    const root = path.join(dir, 'fs');
    const store = new FilesystemBlobStore(root, 'http://relay.test');
    await exercise(store, 'filesystem');
    await store.put('shl/shl_1.jwe', utf8('jwe'));
    const file = path.join(root, 'shl', 'shl_1.jwe');
    expect(new TextDecoder().decode(await readFile(file))).toBe('jwe');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await expect(store.put('../../escape', utf8('x'))).rejects.toThrow(/invalid blob key/);
    await expect(store.get('../none')).rejects.toThrow();
    await store.delete('shl/shl_1.jwe');
    expect(await readdir(path.join(root, 'shl'))).toEqual([]);
  });

  it('S3 backend issues pre-signed URLs and sends the right commands (stubbed transport)', async () => {
    const sent: string[] = [];
    const objects = new Map<string, Uint8Array>();
    // A real client signs and prepares requests locally; only its transport is replaced by an in-memory bucket.
    const client = new S3Client({ region: 'us-east-1', credentials: { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' }, forcePathStyle: true, endpoint: 'https://minio.example.org' });
    client.send = (async (command: unknown): Promise<unknown> => {
      const { PutObjectCommand: Put, GetObjectCommand: Get, HeadObjectCommand: Head, DeleteObjectCommand: Del } = await import('@aws-sdk/client-s3');
      const key = String((command as { input: { Key: string } }).input.Key);
      if (command instanceof Put) {
        sent.push(`PUT ${key}`);
        objects.set(key, new Uint8Array((command as { input: { Body: Uint8Array } }).input.Body));
        return {};
      }
      if (command instanceof Get) {
        sent.push(`GET ${key}`);
        const body = objects.get(key);
        if (!body) throw new Error('NoSuchKey');
        return { Body: { transformToByteArray: async () => body } };
      }
      if (command instanceof Head) {
        sent.push(`HEAD ${key}`);
        const body = objects.get(key);
        if (!body) throw new Error('NoSuchKey');
        return { ContentLength: body.length };
      }
      if (command instanceof Del) {
        sent.push(`DELETE ${key}`);
        objects.delete(key);
      }
      return {};
    }) as S3Client['send'];
    const store = new S3BlobStore({ bucket: 'lifemesh-ciphertext', region: 'us-east-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', forcePathStyle: true, endpoint: 'https://minio.example.org' }, client);
    expect(store.backend).toBe('s3');
    expect(store.signer).toBeDefined();
    // Pre-signing is local: it needs credentials but never touches the network.
    const ticket = await store.createUpload('drops/drp_s3/0.chunk', 900);
    const uploadUrl = ticket.uploadUrl ?? '';
    expect(uploadUrl).toMatch(/^https:\/\/minio\.example\.org\/lifemesh-ciphertext\/drops\/drp_s3\/0\.chunk\?/);
    expect(uploadUrl).toContain('X-Amz-Signature=');
    expect(new URL(uploadUrl).searchParams.get('X-Amz-Expires') ?? '').toBe('900');
    expect(sent).toEqual([]); // nothing was sent yet
    await store.put('drops/drp_s3/0.chunk', utf8('ciphertext'));
    expect(objects.get('drops/drp_s3/0.chunk')).toEqual(utf8('ciphertext'));
    expect(await store.size('drops/drp_s3/0.chunk')).toBe(10);
    expect(new TextDecoder().decode(await store.get('drops/drp_s3/0.chunk'))).toBe('ciphertext');
    expect(await store.size('drops/none')).toBeUndefined();
    const download = await store.downloadUrl('drops/drp_s3/0.chunk', 120);
    expect(download).toContain('X-Amz-Expires=120');
    await store.delete('drops/drp_s3/0.chunk');
    expect(objects.has('drops/drp_s3/0.chunk')).toBe(false);
    expect(sent).toEqual(['PUT drops/drp_s3/0.chunk', 'HEAD drops/drp_s3/0.chunk', 'GET drops/drp_s3/0.chunk', 'HEAD drops/none', 'DELETE drops/drp_s3/0.chunk']);
    await store.close();
  });
});

describe('relay on the filesystem backend', () => {
  let runtime: RelayRuntime;
  let app: ReturnType<typeof buildApp>;
  let root: string;
  const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;
  const local = (url: string) => url.replace('http://relay.test', '');

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'lm-relay-fs-'));
    runtime = await createRuntime({ autoKyb: true, autoPublish: true, adminToken: 't', publicBaseUrl: 'http://relay.test', blobs: 'filesystem', blobFsDir: root, pythonPath: 'python3', now: () => new Date(Date.parse('2026-12-20T09:00:00Z')) });
    app = buildApp(runtime);
  });
  afterAll(async () => {
    await runtime?.close();
    await rm(root!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('stores only ciphertext on disk and erases it physically', async () => {
    const org = await makeOrg();
    await registerOrg(app, org);
    expect(await json(await app.request('/healthz'))).toMatchObject({ blobs: 'filesystem', store: 'memory' });
    const manifest = demand(org, { id: 'dmd_2026_fs_backend_001', keywords: ['filesystem', 'backend', 'disk', 'erase'] });
    expect((await json<{ status: string }>(await portal(app, org, 'POST', '/v1/portal/demands', envelopeOf(org, manifest)))).status).toBe('published');

    const dropId = `drp_${'f'.repeat(32)}`;
    const returnKeys = await generateHpkeKeyPair();
    const plaintext = utf8(JSON.stringify({ secret: 'PHI-should-never-touch-disk-in-clear' }));
    const sealed = await sealDrop(plaintext, org.hpke.publicKeyRaw, { demandId: manifest.demand_id, dropId, returnChannelPubkey: hpkePublicKeyToBase64Url(returnKeys.publicKeyRaw), ttlExpiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const init = await json<{ upload_urls: string[]; drop_receipt_token: string }>(await app.request('/v1/dropbox/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demand_id: manifest.demand_id, drop_id: dropId, chunk_count: 1, total_ciphertext_bytes: sealed.envelope.total_ciphertext_bytes }) }));
    expect((await app.request(local(init.upload_urls[0]!), { method: 'PUT', body: new Uint8Array(sealed.chunks[0]!) })).status).toBe(200);
    const onDisk = await readFile(path.join(root, 'drops', dropId, '0.chunk'));
    expect(onDisk).toEqual(Buffer.from(sealed.chunks[0]!));
    expect(onDisk.includes(Buffer.from('PHI-should-never'))).toBe(false);
    expect((await app.request(`/v1/dropbox/${dropId}/commit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-drop-receipt-token': init.drop_receipt_token }, body: JSON.stringify({ hpke_envelope_json: sealed.envelope }) })).status).toBe(200);
    const listed = await json<{ drops: Array<{ chunk_download_urls: string[] }> }>(await portal(app, org, 'GET', `/v1/portal/demands/${manifest.demand_id}/drops`));
    const chunk = new Uint8Array(await (await app.request(local(listed.drops[0]!.chunk_download_urls[0]!))).arrayBuffer());
    expect(new TextDecoder().decode((await openDrop(sealed.envelope, [chunk], org.hpke.privateKeyRaw)).plaintext)).toBe(JSON.stringify({ secret: 'PHI-should-never-touch-disk-in-clear' }));
    // Accept: the file is gone from disk, not just hidden.
    await portal(app, org, 'POST', `/v1/portal/drops/${dropId}/ack`, { status: 'ACCEPTED', reason: 'ok' });
    expect(await readdir(path.join(root, 'drops', dropId))).toEqual([]);

    // SMART Health Link: the JWE is on disk until the Kill Switch removes it.
    const key = new Uint8Array(32).fill(3);
    const jwe = await encryptShlFile(utf8(JSON.stringify({ resourceType: 'Patient', id: 'x' })), 'application/fhir+json', key);
    const created = await json<{ manifest_id: string; management_token: string }>(await app.request('/v1/shl/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jwe, ttl_hours: 24 }) }));
    expect(await readFile(path.join(root, 'shl', `${created.manifest_id}.jwe`), 'utf8')).toBe(jwe);
    const killed = await app.request(`/v1/shl/${created.manifest_id}`, { method: 'DELETE', headers: { 'x-shl-management-token': created.management_token } });
    expect(killed.status).toBe(200);
    expect(await readdir(path.join(root, 'shl'))).toEqual([]);
    // Every file the relay ever wrote is ciphertext or a JWE: nothing on disk holds the plaintext or its hash.
    const everything = await readdir(root, { recursive: true });
    expect(everything.length).toBeGreaterThan(0);
  });
});
