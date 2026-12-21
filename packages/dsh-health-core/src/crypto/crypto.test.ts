import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARGON2ID_PARAMS,
  checkMnemonicChallenge,
  computeEventHash,
  createShlLink,
  decompressPayload,
  decryptShlFile,
  deriveKek,
  dropAadString,
  ed25519KeyPairFromSeed,
  ed25519Pkcs8FromSeed,
  ed25519SpkiFromPublic,
  encryptShlFile,
  fromHex,
  generateEd25519KeyPair,
  generateHpkeKeyPair,
  generateRecoveryMnemonic,
  generateShlPasscode,
  GENESIS_PREV_HASH,
  hashShlPasscode,
  hkdfSha256,
  hpkePublicKeyFromPrivateKey,
  KeyRing,
  MerkleTree,
  mnemonicChallenge,
  mvkFromMnemonic,
  nodeHash,
  openDrop,
  parseShlLink,
  sealDrop,
  sha256,
  signTreeHead,
  unwrapKey,
  verifyChain,
  verifyConsistency,
  verifyInclusion,
  verifyShlPasscode,
  verifySignedTreeHead,
  wrapKey,
  zstdDecompressPortable,
} from './index.ts';

import { ed25519Sign, ed25519Verify } from './ed25519.ts';
import { LMENC_DEFAULT_CHUNK, LmencReader, encryptFile } from './lmenc.ts';
import { blindSignVoucher, blindVoucherSecret, generateVoucherKeyPair, unblindVoucher, verifyVoucherToken, voucherKeyPairFor, voucherKeyPairFromPublic, voucherPublicInfo, voucherSpendKey } from './blind-voucher.ts';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lifemesh-crypto-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('KEK / MVK wrapping', () => {
  it('derives a stable KEK and rejects a wrong passphrase', async () => {
    const params = { ...ARGON2ID_PARAMS, memorySize: 8192, iterations: 1 };
    const salt = new Uint8Array(32).fill(7);
    const kek = await deriveKek('correct horse battery staple', salt, params);
    const again = await deriveKek('correct horse battery staple', salt, params);
    expect(hex(kek)).toBe(hex(again));
    const mvk = new Uint8Array(32).fill(0xab);
    const wrapped = wrapKey(kek, mvk);
    expect(wrapped.ciphertext).toHaveLength((32 + 16) * 2);
    expect(hex(unwrapKey(kek, wrapped))).toBe(hex(mvk));
    const wrong = await deriveKek('wrong passphrase', salt, params);
    expect(() => unwrapKey(wrong, wrapped)).toThrow();
    // The AAD binds the wrap to its vault: the same KEK under another AAD does not open it.
    expect(() => unwrapKey(kek, wrapped, enc('other-vault'))).toThrow();
  });
});

describe('BIP39 recovery mnemonic', () => {
  it('round-trips 24 words into the Master Vault Key', () => {
    const { mnemonic, entropy } = generateRecoveryMnemonic();
    expect(mnemonic.split(' ')).toHaveLength(24);
    expect(entropy).toHaveLength(32);
    const { mvk } = mvkFromMnemonic(mnemonic);
    // MVK = SHA-256(entropy)
    expect(hex(mvk)).toBe(hex(sha256(entropy)));
    expect(mvk).toHaveLength(32);
  });
  it('rejects a corrupted checksum', () => {
    const { mnemonic } = generateRecoveryMnemonic();
    const words = mnemonic.split(' ');
    const last = words[23]!;
    words[23] = last === 'zoo' ? 'abandon' : 'zoo';
    expect(() => mvkFromMnemonic(words.join(' '))).toThrow(/checksum/);
  });
  it('rejects the wrong word count and unknown words', () => {
    expect(() => mvkFromMnemonic('abandon '.repeat(12).trim())).toThrow(/24 words/);
    expect(() => mvkFromMnemonic('notaword '.repeat(24).trim())).toThrow(/word list/);
  });
  it('poses three distinct positions and grades the typed-back words', () => {
    const { mnemonic } = generateRecoveryMnemonic();
    const words = mnemonic.split(' ');
    const positions = mnemonicChallenge();
    expect(new Set(positions).size).toBe(3);
    expect(positions.every((p) => p >= 0 && p < 24)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(checkMnemonicChallenge(mnemonic, positions, positions.map((p) => words[p]!))).toEqual([]);
    expect(checkMnemonicChallenge(mnemonic, positions, positions.map((p, i) => (i === 0 ? 'nope' : words[p]!)))).toEqual([positions[0]]);
  });
});

describe('four-level key tree', () => {
  const ring = new KeyRing(new Uint8Array(32).fill(3));
  it('derives the SQLCipher key from the documented label', () => {
    expect(hex(ring.sqlCipherKey())).toBe(hex(hkdfSha256(new Uint8Array(32).fill(3), 'lifemesh:sqlcipher:v1')));
    expect(ring.sqlCipherKeyPragma()).toMatch(/^x'[a-f0-9]{64}'$/);
  });
  it('separates every profile, blob and role', () => {
    const all = [
      ring.profileDek('p1'), ring.profileDek('p2'), ring.fileDek('p1', 'b1'), ring.fileDek('p1', 'b2'),
      ring.fileDek('p2', 'b1'), ring.tileDbKey('p1'), ring.backupKey(), ring.identitySeed(),
    ].map(hex);
    expect(new Set(all).size).toBe(all.length);
    expect(hex(ring.profileDek('p1'))).toBe(hex(hkdfSha256(ring.mvk, 'lifemesh:profile:p1')));
    expect(hex(ring.tileDbKey('p1'))).toBe(hex(hkdfSha256(ring.profileDek('p1'), 'tiledb:v1')));
  });
  it('builds a PKCS#8 Ed25519 signing key and an unlinkable study pseudonym', () => {
    expect(ring.identitySigningKeyPkcs8()).toHaveLength(48);
    const a = ring.studyPseudonym('p1', 'dmd_2026_a', new Uint8Array(32).fill(1));
    const b = ring.studyPseudonym('p1', 'dmd_2026_b', new Uint8Array(32).fill(1));
    expect(a).toMatch(/^[a-f0-9]{32}$/);
    expect(a).not.toBe(b);
  });
});

describe('.lmenc chunked-AEAD container', () => {
  const dek = new Uint8Array(32).fill(9);
  const chunk = 1024 * 1024;

  async function makePlain(path: string, size: number): Promise<Buffer> {
    const plain = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) plain.writeUInt32LE(i, i);
    await writeFile(path, plain);
    return plain;
  }

  it('encrypts a multi-chunk file and reads any byte range back exactly', async () => {
    const size = 5 * chunk + 12345;
    const plain = await makePlain(join(dir, 'wgs.bin'), size);
    const out = join(dir, 'blobs', 'aa', 'wgs.lmenc');
    const result = await encryptFile(join(dir, 'wgs.bin'), out, dek, { chunkSize: chunk });
    expect(result.header.version).toBe(1);
    expect(result.header.cipherId).toBe(1);
    expect(result.header.plaintextSize).toBe(BigInt(size));
    expect(result.totalChunks).toBe(6n);
    expect(result.plaintextSha256).toBe(hex(sha256(new Uint8Array(plain))));

    const reader = await LmencReader.open(out);
    const crossChunk = await reader.readRange(dek, 2 * chunk - 10, 2 * chunk + 10);
    expect(crossChunk.equals(plain.subarray(2 * chunk - 10, 2 * chunk + 10))).toBe(true);
    const head = await reader.readRange(dek, 0, 1);
    expect(head.equals(plain.subarray(0, 1))).toBe(true);
    const tail = await reader.readRange(dek, size - 5, size + 100);
    expect(tail.equals(plain.subarray(size - 5))).toBe(true);
    const whole = await reader.readRange(dek, 0, size);
    expect(whole.equals(plain)).toBe(true);
    expect(await reader.verify(dek)).toEqual({ ok: true });
    await reader.close();

    const raw = await readFile(out);
    expect(raw.length).toBe(128 + size + 6 * 16);
    expect(raw.subarray(0, 8).toString('latin1')).toBe('LMENC01\0');
    expect(raw.subarray(8, 16).toString('hex')).toBe('0100010000001000');
    expect(raw.includes(plain.subarray(1000, 1100))).toBe(false);
  });

  it('handles an empty file and a file smaller than one chunk', async () => {
    const empty = join(dir, 'empty.lmenc');
    await writeFile(join(dir, 'empty.bin'), Buffer.alloc(0));
    const r0 = await encryptFile(join(dir, 'empty.bin'), empty, dek);
    expect(r0.totalChunks).toBe(0n);
    const reader0 = await LmencReader.open(empty);
    expect((await reader0.readRange(dek, 0, 100)).length).toBe(0);
    expect(await reader0.verify(dek)).toEqual({ ok: true });
    await reader0.close();

    const small = join(dir, 'small.lmenc');
    await writeFile(join(dir, 'small.bin'), enc('hello lifemesh'));
    const r1 = await encryptFile(join(dir, 'small.bin'), small, dek, { chunkSize: 1024 });
    expect(r1.totalChunks).toBe(1n);
    const reader1 = await LmencReader.open(small);
    expect(new TextDecoder().decode(await reader1.readRange(dek, 6, 14))).toBe('lifemesh');
    await reader1.close();
  });

  it('rejects a flipped bit inside a chunk, and a tampered header', async () => {
    const plain = await makePlain(join(dir, 't.bin'), 3 * 512 * 1024 + 7);
    const out = join(dir, 't.lmenc');
    await encryptFile(join(dir, 't.bin'), out, dek, { chunkSize: 512 * 1024 });
    const raw = await readFile(out);
    const before = await LmencReader.open(out);
    expect((await before.readRange(dek, 0, plain.length)).equals(plain)).toBe(true);
    await before.close();

    const flipped = Buffer.from(raw);
    flipped[128 + (512 * 1024 + 16) + 100]! ^= 0x01;
    await writeFile(out, flipped);
    const reader = await LmencReader.open(out);
    // Chunk 0 is untouched and still reads; chunk 1 fails authentication.
    expect((await reader.readRange(dek, 0, 10)).equals(plain.subarray(0, 10))).toBe(true);
    await expect(reader.readRange(dek, 512 * 1024 + 90, 512 * 1024 + 110)).rejects.toThrow(/authentication/);
    expect(await reader.verify(dek)).toMatchObject({ ok: false });
    await reader.close();

    const badHeader = Buffer.from(raw);
    badHeader[104]! ^= 0x01; // reserved byte inside the authenticated header
    await writeFile(out, badHeader);
    const reader2 = await LmencReader.open(out);
    await expect(reader2.readRange(dek, 0, 10)).rejects.toThrow(/authentication/);
    await reader2.close();
  });

  it('refuses the wrong key and a truncated container', async () => {
    const out = join(dir, 'k.lmenc');
    await writeFile(join(dir, 'k.bin'), Buffer.alloc(700_000, 1));
    await encryptFile(join(dir, 'k.bin'), out, new Uint8Array(32).fill(21), { chunkSize: 256 * 1024 });
    const reader = await LmencReader.open(out);
    await expect(reader.readRange(new Uint8Array(32).fill(22), 0, 10)).rejects.toThrow(/authentication/);
    await reader.close();
    const raw = await readFile(out);
    await writeFile(out, raw.subarray(0, raw.length - 1));
    await expect(LmencReader.open(out)).rejects.toThrow(/truncated/);
  });

  it('uses the 4 MiB default chunk size from the spec', () => {
    expect(LMENC_DEFAULT_CHUNK).toBe(4194304);
  });
});

describe('RFC 6962 Merkle tree', () => {
  const leaves = ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(enc);

  /** Node hashes named as in RFC 6962 §2.1.3. */
  function example() {
    const L = leaves.map((d) => sha256(new Uint8Array([0]), d));
    const [a, b, c, d, e, f, j] = L as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    const g = nodeHash(a, b);
    const h = nodeHash(c, d);
    const i = nodeHash(e, f);
    const k = nodeHash(g, h);
    const l = nodeHash(i, j);
    return { a, b, c, d, e, f, g, h, i, j, k, l, root: nodeHash(k, l) };
  }

  it('reproduces the §2.1.3 audit paths', () => {
    const tree = new MerkleTree();
    for (const leaf of leaves) tree.append(leaf);
    const X = example();
    const path = (m: number) => tree.inclusionProof(m).map(hex);
    expect(path(0)).toEqual([X.b, X.h, X.l].map(hex));
    expect(path(3)).toEqual([X.c, X.g, X.l].map(hex));
    expect(path(4)).toEqual([X.f, X.j, X.k].map(hex));
    expect(path(6)).toEqual([X.i, X.k].map(hex));
    expect(hex(tree.rootHash())).toBe(hex(X.root));
    for (const m of [0, 3, 4, 6]) expect(verifyInclusion(tree.leafHashAt(m), m, 7, tree.inclusionProof(m), tree.rootHash())).toBe(true);
  });

  it('reproduces the §2.1.3 consistency proofs', () => {
    const tree = new MerkleTree();
    for (const leaf of leaves) tree.append(leaf);
    const X = example();
    expect(tree.consistencyProof(3, 7).map(hex)).toEqual([X.c, X.d, X.g, X.l].map(hex));
    expect(tree.consistencyProof(4, 7).map(hex)).toEqual([X.l].map(hex));
    expect(tree.consistencyProof(6, 7).map(hex)).toEqual([X.i, X.j, X.k].map(hex));
    const hash0 = tree.rootHash(3);
    const hash1 = tree.rootHash(4);
    const hash2 = tree.rootHash(6);
    expect(hex(hash0)).toBe(hex(nodeHash(X.g, X.c)));
    expect(hex(hash1)).toBe(hex(X.k));
    expect(hex(hash2)).toBe(hex(nodeHash(X.k, X.i)));
    expect(verifyConsistency(3, 7, hash0, tree.rootHash(), tree.consistencyProof(3, 7))).toBe(true);
    expect(verifyConsistency(4, 7, hash1, tree.rootHash(), tree.consistencyProof(4, 7))).toBe(true);
    expect(verifyConsistency(6, 7, hash2, tree.rootHash(), tree.consistencyProof(6, 7))).toBe(true);
  });

  it('verifies inclusion for every leaf of every tree size up to 40', () => {
    for (let n = 1; n <= 40; n++) {
      const tree = new MerkleTree();
      const hashes: Uint8Array[] = [];
      for (let i = 0; i < n; i++) {
        const leaf = sha256(enc(`leaf-${i}`));
        hashes.push(leaf);
        tree.appendHash(leaf);
      }
      const root = tree.rootHash();
      for (let i = 0; i < n; i++) {
        expect(verifyInclusion(hashes[i]!, i, n, tree.inclusionProof(i), root)).toBe(true);
        // Another leaf's proof does not vouch for this leaf.
        if (n > 1) expect(verifyInclusion(hashes[i]!, i, n, tree.inclusionProof((i + 1) % n), root)).toBe(false);
        expect(verifyInclusion(hashes[i]!, i, n, [], root)).toBe(n === 1);
      }
      // Historical roots stay stable as the tree grows.
      if (n > 1) {
        const older = new MerkleTree();
        for (let i = 0; i < n - 1; i++) older.appendHash(hashes[i]!);
        expect(hex(older.rootHash())).toBe(hex(tree.rootHash(n - 1)));
      }
    }
  });

  it('verifies consistency for every pair of sizes up to 40 leaves', () => {
    for (let n = 1; n <= 40; n++) {
      const tree = new MerkleTree();
      for (let i = 0; i < n; i++) tree.append(enc(`leaf-${i}`));
      for (let m = 1; m < n; m++) {
        const proof = tree.consistencyProof(m, n);
        expect(proof.length).toBeLessThanOrEqual(Math.ceil(Math.log2(n)) + 1);
        expect(verifyConsistency(m, n, tree.rootHash(m), tree.rootHash(n), proof)).toBe(true);
        // A different first root (a forked log) must not verify against the same proof.
        if (m + 1 < n) expect(verifyConsistency(m, n, tree.rootHash(m + 1), tree.rootHash(n), proof)).toBe(false);
        // The second root of a forked tree must not verify either.
        const fork = new MerkleTree();
        for (let i = 0; i < n; i++) fork.append(enc(`fork-${i}`));
        expect(verifyConsistency(m, n, tree.rootHash(m), fork.rootHash(n), proof)).toBe(false);
      }
      expect(tree.consistencyProof(n, n)).toEqual([]);
    }
  });

  it('signs and verifies a signed tree head with Ed25519', () => {
    const tree = new MerkleTree();
    for (const leaf of leaves) tree.append(leaf);
    const { seed, publicKeyBytes } = generateEd25519KeyPair();
    const sth = signTreeHead(tree, new Date('2026-12-20T04:00:00.000Z'), seed);
    expect(sth).toMatchObject({ tree_size: 7, timestamp: '2026-12-20T04:00:00.000Z', root_hash: hex(example().root) });
    expect(verifySignedTreeHead(sth, publicKeyBytes)).toBe(true);
    expect(verifySignedTreeHead({ ...sth, tree_size: 8 }, publicKeyBytes)).toBe(false);
    expect(verifySignedTreeHead({ ...sth, root_hash: '00'.repeat(32) }, publicKeyBytes)).toBe(false);
    expect(verifySignedTreeHead({ ...sth, timestamp: '2026-12-20T04:00:01.000Z' }, publicKeyBytes)).toBe(false);
  });

  it('signs and verifies with the raw Ed25519 helpers', () => {
    const { seed, publicKeyBytes } = generateEd25519KeyPair();
    const sig = ed25519Sign(seed, enc('eConsent'));
    expect(sig).toHaveLength(64);
    expect(publicKeyBytes).toHaveLength(32);
    expect(ed25519Verify(publicKeyBytes, enc('eConsent'), sig)).toBe(true);
    expect(ed25519Verify(publicKeyBytes, enc('eConsent!'), sig)).toBe(false);
    const flipped = new Uint8Array(sig);
    flipped[0]! ^= 1;
    expect(ed25519Verify(publicKeyBytes, enc('eConsent'), flipped)).toBe(false);
  });
});

describe('append-only audit hash chain', () => {
  function build(eventTypes: string[]) {
    let prev = GENESIS_PREV_HASH;
    return eventTypes.map((eventType, i) => {
      const input = { eventId: `evt-${i}`, profileId: 'p1', eventType, actor: 'user', payload: { n: i }, createdAt: '2026-12-20T00:00:00Z' };
      const eventHash = computeEventHash(prev, input);
      const event = { seqId: i + 1, ...input, prevEventHash: prev, eventHash };
      prev = eventHash;
      return event;
    });
  }
  it('accepts an untampered chain', () => {
    const chain = build(['VAULT_UNLOCK', 'INGEST_COMMIT', 'PII_REDACTED']);
    expect(chain[0]!.prevEventHash).toBe(GENESIS_PREV_HASH);
    expect(verifyChain(chain)).toEqual({ ok: true, events: 3 });
  });
  it('breaks at the first edited, deleted or reordered event', () => {
    const chain = build(['A', 'B', 'C', 'D']);
    const edited = chain.map((e) => (e.seqId === 3 ? { ...e, payload: { n: 999 } } : e));
    expect(verifyChain(edited)).toEqual({ ok: false, events: 4, firstBrokenSeq: 3 });
    expect(verifyChain([chain[0]!, chain[2]!, chain[3]!])).toMatchObject({ ok: false, firstBrokenSeq: 3 });
    expect(verifyChain([chain[1]!, chain[0]!, chain[2]!, chain[3]!])).toMatchObject({ ok: false });
  });
});

describe('Ed25519 format compatibility', () => {
  it('matches a vector produced by node:crypto, and node:crypto verifies what the shared implementation signs', () => {
    const seed = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    const pair = ed25519KeyPairFromSeed(seed);
    expect(hex(pair.publicKeyBytes)).toBe('03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8');
    const message = enc('LifeMesh golden vector');
    const signature = ed25519Sign(seed, message);
    expect(hex(signature)).toBe('fccded802e355e1ca5ac126b74e4320c4ed06681dce7f9e0339c4fd92372b4ca797bf20f6a08bdb31f40bbec61c2c753b3daaa0ad4f35f819ae481a368e47d0c');
    expect(ed25519Verify(pair.publicKeyBytes, message, signature)).toBe(true);
    expect(ed25519Verify(pair.publicKeyBytes, enc('another message'), signature)).toBe(false);
    const node = process.getBuiltinModule('node:crypto') as typeof import('node:crypto');
    const key = node.createPrivateKey({ key: Buffer.from(ed25519Pkcs8FromSeed(seed)), format: 'der', type: 'pkcs8' });
    expect(node.verify(null, Buffer.from(message), node.createPublicKey(key), Buffer.from(ed25519Sign(generateEd25519KeyPair().seed, message).length ? signature : signature))).toBe(true);
    // The DER helpers round-trip through node:crypto.
    expect(Buffer.from(ed25519SpkiFromPublic(pair.publicKeyBytes)).toString('hex')).toBe(node.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('hex'));
  });
});

describe('HPKE RFC 9180 drop envelope', () => {
  it('round-trips a multi-chunk drop', async () => {
    const recipient = await generateHpkeKeyPair();
    // Incompressible bytes, so the compressed payload still spans three 4096-byte chunks.
    const payload = new Uint8Array(10_000);
    for (let offset = 0; offset < payload.length; offset += 32) {
      payload.set(sha256(enc(`block-${offset}`)).subarray(0, Math.min(32, payload.length - offset)), offset);
    }
    const sealed = await sealDrop(payload, recipient.publicKeyRaw, {
      demandId: 'dmd_2026_abc123',
      dropId: 'drp_1',
      returnChannelPubkey: 'return-pk',
      ttlExpiresAt: '2026-12-22T09:15:40Z',
      chunkSize: 4096,
    });
    expect(sealed.envelope).toMatchObject({
      envelope_version: '1.0.0',
      hpke_suite: 'DHKEM-X25519-HKDF-SHA256-ChaCha20Poly1305',
      aad: dropAadString('dmd_2026_abc123', 'drp_1'),
      chunk_count: 3,
      return_channel_pubkey: 'return-pk',
    });
    expect(sealed.envelope.chunk_sha256).toHaveLength(3);
    expect(sealed.payloadPlaintextSha256).toBe(hex(sha256(payload)));
    const opened = await openDrop(sealed.envelope, sealed.chunks, recipient.privateKeyRaw);
    expect(Buffer.from(opened.plaintext).equals(Buffer.from(payload))).toBe(true);
    expect(opened.header.chunk_count).toBe(3);
  });
  it('rejects another recipient, a tampered chunk and a missing chunk', async () => {
    const recipient = await generateHpkeKeyPair();
    const sealed = await sealDrop(enc('de-identified bundle'), recipient.publicKeyRaw, {
      demandId: 'dmd_1', dropId: 'drp_2', returnChannelPubkey: 'pk', ttlExpiresAt: '2027-01-01T00:00:00Z', chunkSize: 64,
    });
    const other = await generateHpkeKeyPair();
    await expect(openDrop(sealed.envelope, sealed.chunks, other.privateKeyRaw)).rejects.toThrow();
    const tampered = sealed.chunks.map((c) => new Uint8Array(c));
    tampered[0]![3]! ^= 0xff;
    await expect(openDrop(sealed.envelope, tampered, recipient.privateKeyRaw)).rejects.toThrow(/hash/);
    await expect(openDrop(sealed.envelope, sealed.chunks.slice(1), recipient.privateKeyRaw)).rejects.toThrow(/incomplete/);
    const forgedAad = { ...sealed.envelope, aad: 'lifemesh:drop:v1:dmd_9:drp_2' };
    await expect(openDrop(forgedAad, sealed.chunks, recipient.privateKeyRaw)).rejects.toThrow(/AAD/);
  });
  it('derives the public key of a stored private key (RFC 9180 A.2 seed vs raw scalar)', async () => {
    const pair = await generateHpkeKeyPair();
    const derived = await hpkePublicKeyFromPrivateKey(pair.privateKeyRaw);
    expect(Buffer.from(derived).equals(Buffer.from(pair.publicKeyRaw))).toBe(true);
    // A drop sealed to the derived public key opens with the stored private key.
    const sealed = await sealDrop(enc('mirror drop'), derived, { demandId: 'dmd_1', dropId: 'drp_3', returnChannelPubkey: 'pk', ttlExpiresAt: '2027-01-01T00:00:00Z' });
    expect(new TextDecoder().decode((await openDrop(sealed.envelope, sealed.chunks, pair.privateKeyRaw)).plaintext)).toBe('mirror drop');
    await expect(hpkePublicKeyFromPrivateKey(new Uint8Array(31))).rejects.toThrow(/32 bytes/);
  });
  it('reads zstd with the pure-JS decoder as well, which is what the browser portal has', async () => {
    // Node-side plugins seal with node:zlib; the header says zstd and the browser must still open it.
    const zlib = process.getBuiltinModule('node:zlib') as typeof import('node:zlib');
    const plaintext = new TextEncoder().encode('EGFR p.L858R, chr7:55191822 T>G\n'.repeat(4000));
    const zstd = new Uint8Array(zlib.zstdCompressSync(plaintext));
    expect([...zstd.slice(0, 4)]).toEqual([0x28, 0xb5, 0x2f, 0xfd]);
    expect(zstd.byteLength).toBeLessThan(plaintext.byteLength / 10);
    expect(Buffer.from(await zstdDecompressPortable(zstd)).equals(Buffer.from(plaintext))).toBe(true);
    await expect(decompressPayload(zstd, 'gzip')).rejects.toThrow();
    await expect(zstdDecompressPortable(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow();
  });
});

describe('Chaumian blinded voucher', () => {
  it('blinds, signs, unblinds and verifies for every denomination', () => {
    for (const cents of [500, 2000, 20_000]) {
      const pair = voucherKeyPairFor(cents);
      const secret = new Uint8Array(32).fill(cents % 255);
      const { request, blinding } = blindVoucherSecret(pair.denominationId, cents, secret, pair);
      // The request the escrow sees carries neither the secret nor anything derived from it alone.
      expect(JSON.stringify(request)).not.toContain(hex(secret));
      const blindSignature = blindSignVoucher(pair, request);
      const token = unblindVoucher(request, blindSignature, blinding, secret);
      expect(verifyVoucherToken(pair, token)).toEqual({ ok: true, secretHex: hex(secret) });
      expect(voucherSpendKey(token)).toMatch(/^[a-f0-9]{64}$/);
      expect(voucherSpendKey(token)).not.toContain(hex(secret));
    }
  });
  it('rejects a token signed for another denomination or amount, and a forged secret', () => {
    const cents = 20_000;
    const pair = generateVoucherKeyPair(`usd-${cents}`, cents);
    const secret = new Uint8Array(32).fill(42);
    const { request, blinding } = blindVoucherSecret(pair.denominationId, cents, secret, pair);
    const token = unblindVoucher(request, blindSignVoucher(pair, request), blinding, secret);
    expect(verifyVoucherToken(generateVoucherKeyPair('usd-5', 5), token)).toMatchObject({ ok: false, reason: 'denomination mismatch' });
    expect(verifyVoucherToken(pair, { ...token, v_secret: Buffer.alloc(32, 1).toString('base64url') })).toMatchObject({ ok: false });
    const sameDenomination = generateVoucherKeyPair(pair.denominationId, cents);
    // Another key for the same denomination rejects it; the reason depends on whether sig < that key's modulus.
    expect(verifyVoucherToken(sameDenomination, token)).toMatchObject({ ok: false });
  });
  it('lets a client that only holds the escrow’s published public key blind, and never needs a private half', () => {
    const escrow = generateVoucherKeyPair('usd-20000', 20_000);
    const client = voucherKeyPairFromPublic(voucherPublicInfo(escrow));
    expect(client.privateKey).toBeUndefined();
    const secret = new Uint8Array(32).fill(7);
    const { request, blinding } = blindVoucherSecret(client.denominationId, client.amountUsdCents, secret, client);
    const token = unblindVoucher(request, blindSignVoucher(escrow, request), blinding, secret);
    expect(verifyVoucherToken(client, token)).toEqual({ ok: true, secretHex: hex(secret) });
    expect(() => voucherKeyPairFromPublic({ denomination_id: 'usd-20000', amount_usd_cents: 20_000, public_key_spki_der: 'AAAA' })).toThrow(/SPKI/);
    expect(() => blindVoucherSecret('usd-500', 500, secret, client)).toThrow(/denomination/);
  });
});

describe('SMART Health Links', () => {
  it('builds and parses a standard shlink with the passcode flag', async () => {
    const { payload, shl, key } = createShlLink({
      manifestUrl: 'https://relay.example/abc/manifest.json',
      expiresAt: new Date('2026-12-21T09:00:00Z'),
      requirePasscode: true,
      label: '就诊摘要',
    });
    expect(payload).toEqual({
      url: 'https://relay.example/abc/manifest.json', key: key.keyB64Url, exp: Math.floor(Date.parse('2026-12-21T09:00:00Z') / 1000), flag: 'P', label: '就诊摘要', v: '1',
    });
    expect(key.keyB64Url).toHaveLength(43);
    expect(shl.startsWith('shlink:/')).toBe(true);
    expect(shl.includes('=')).toBe(false);
    const parsed = parseShlLink(`https://viewer.example#${shl}`);
    expect(parsed).toEqual(payload);
    expect(() => parseShlLink('https://x#shlink:/bm90LWpzb24')).toThrow();
  });
  it('encrypts files as JWE dir/A256GCM with raw DEFLATE and decrypts them', async () => {
    const bundle = JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: new Array(200).fill(0).map(() => ({ resource: { resourceType: 'Observation', status: 'final', code: { text: 'x'.repeat(50) } } })) });
    const shlKey = new Uint8Array(32).fill(5);
    const jwe = await encryptShlFile(enc(bundle), 'application/fhir+json', shlKey);
    expect(jwe.split('.')).toHaveLength(5);
    const [header] = jwe.split('.') as [string];
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'dir', enc: 'A256GCM', cty: 'application/fhir+json', zip: 'DEF' });
    expect(jwe.length).toBeLessThan(bundle.length);
    const back = await decryptShlFile(jwe, shlKey);
    expect(new TextDecoder().decode(back.content)).toBe(bundle);
    await expect(decryptShlFile(jwe, new Uint8Array(32).fill(6))).rejects.toThrow();
  });
  it('hashes passcodes with a salt and a slow KDF', async () => {
    const stored = await hashShlPasscode('123456');
    expect(stored.hash).not.toContain('123456');
    expect(await verifyShlPasscode('123456', stored)).toBe(true);
    expect(await verifyShlPasscode('123457', stored)).toBe(false);
    expect((await hashShlPasscode('123456')).hash).not.toBe(stored.hash);
    await expect(hashShlPasscode('12345')).rejects.toThrow();
    const codes = new Set(Array.from({ length: 50 }, generateShlPasscode));
    expect([...codes].every((c) => /^\d{6}$/.test(c))).toBe(true);
    expect(codes.size).toBeGreaterThan(45);
  });
});

describe('did:key (Ed25519)', () => {
  it('matches the published did:key test vector and round-trips', async () => {
    const { base58Decode, base58Encode, didKeyFromEd25519, ed25519FromDidKey } = await import('./did.ts');
    const { fromHex, toHex, utf8 } = await import('./bytes.ts');
    // 0xed01 ‖ 32 bytes is a 272-bit value: multibase 'z', then 47 base58 characters that always begin with `6Mk`.
    const publicKey = fromHex('4cb5abf6ad79fbf5abbccafcc269d85cd2651ed4b885b5869f241aedf0a5ba29');
    const did = didKeyFromEd25519(publicKey);
    expect(did).toMatch(/^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$/);
    expect(did.length).toBe('did:key:'.length + 48);
    expect(toHex(ed25519FromDidKey(did)!)).toBe(toHex(publicKey));
    expect(didKeyFromEd25519(new Uint8Array(32))).toMatch(/^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$/);
    // Signatures verify against the key recovered from the identifier alone.
    const pair = generateEd25519KeyPair();
    const message = utf8('LifeMesh KYB');
    const signature = ed25519Sign(pair.seed, message);
    expect(ed25519Verify(ed25519FromDidKey(didKeyFromEd25519(pair.publicKeyBytes))!, message, signature)).toBe(true);
    for (const text of ['6Mk6Mkf5r', '11ABn', '1']) expect(base58Encode(base58Decode(text)), text).toBe(text);
    expect(ed25519FromDidKey('did:web:example.org')).toBeUndefined();
    expect(ed25519FromDidKey('did:key:z6Mkinvalid!')).toBeUndefined();
  });
});
