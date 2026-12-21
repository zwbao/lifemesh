/**
 * RFC 6962 Merkle Hash Tree with inclusion and consistency proofs, following the
 * generation rules of RFC 6962 §2.1.1–2.1.2 and the verification algorithms of
 * RFC 9162 §2.1.3.2 / §2.1.4.2. Backs the relay's public transparency log and
 * the plugin-side split-view defence (docs/03 §2.3).
 */
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { ed25519Sign, ed25519Verify } from './ed25519.ts';
import { concat, constantTimeEqual, fromBase64Url, fromHex, toBase64Url, toHex, u64le } from './bytes.ts';
import type { SignedTreeHead } from '../contracts/types.ts';
export type { SignedTreeHead } from '../contracts/types.ts';

export type MerkleHash = Uint8Array;

/** SHA-256 over the concatenation of `parts` (RFC 6962 hashes are taken over concatenations, never over pairs). */
export function sha256(...parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return nobleSha256(parts[0]!);
  const h = nobleSha256.create();
  for (const p of parts) h.update(p);
  return h.digest();
}

/** MTH({}) = SHA-256() */
export const EMPTY_TREE_HASH: Uint8Array = sha256();

const LEAF_PREFIX = new Uint8Array([0x00]);
const NODE_PREFIX = new Uint8Array([0x01]);

export function leafHash(data: Uint8Array): MerkleHash {
  return sha256(LEAF_PREFIX, data);
}

export function nodeHash(left: MerkleHash, right: MerkleHash): MerkleHash {
  return sha256(NODE_PREFIX, left, right);
}

/** Largest power of two strictly smaller than n (n > 1). */
export function largestPowerOfTwoLessThan(n: number): number {
  if (n <= 1) throw new Error('largestPowerOfTwoLessThan requires n > 1');
  return 2 ** Math.floor(Math.log2(n - 1));
}

/**
 * Append-only tree. Range hashes are memoised for every canonical range the RFC
 * definitions visit, so both current and historical tree sizes answer in O(log n).
 */
export class MerkleTree {
  private readonly leaves: MerkleHash[] = [];
  private readonly rangeCache = new Map<string, MerkleHash>();

  get size(): number {
    return this.leaves.length;
  }

  append(data: Uint8Array): number {
    const index = this.leaves.length;
    this.leaves.push(leafHash(data));
    return index;
  }

  appendHash(leaf: MerkleHash): number {
    const index = this.leaves.length;
    this.leaves.push(leaf);
    return index;
  }

  leafHashAt(index: number): MerkleHash {
    const leaf = this.leaves[index];
    if (!leaf) throw new RangeError(`no leaf at index ${index}`);
    return leaf;
  }

  /** MTH(D[lo:hi]) by the RFC 6962 recursive definition. */
  rangeHash(lo: number, hi: number): MerkleHash {
    if (hi < lo || lo < 0 || hi > this.leaves.length) throw new RangeError(`invalid range [${lo}, ${hi})`);
    if (lo === hi) return EMPTY_TREE_HASH;
    if (hi - lo === 1) return this.leaves[lo]!;
    const key = `${lo}:${hi}`;
    const cached = this.rangeCache.get(key);
    if (cached) return cached;
    const k = largestPowerOfTwoLessThan(hi - lo);
    const hash = nodeHash(this.rangeHash(lo, lo + k), this.rangeHash(lo + k, hi));
    this.rangeCache.set(key, hash);
    return hash;
  }

  /** Root of the tree of the first `size` leaves (defaults to the whole tree). */
  rootHash(size = this.leaves.length): MerkleHash {
    return this.rangeHash(0, size);
  }

  /** PATH(m, D_n) — RFC 6962 §2.1.1. */
  inclusionProof(index: number, size = this.leaves.length): MerkleHash[] {
    if (index < 0 || size < 1 || index >= size || size > this.leaves.length) throw new RangeError(`no inclusion proof for leaf ${index} in a tree of ${size}`);
    const path: MerkleHash[] = [];
    const walk = (m: number, lo: number, hi: number): void => {
      const n = hi - lo;
      if (n === 1) return;
      const k = largestPowerOfTwoLessThan(n);
      if (m < k) {
        walk(m, lo, lo + k);
        path.push(this.rangeHash(lo + k, hi));
      } else {
        walk(m - k, lo + k, hi);
        path.push(this.rangeHash(lo, lo + k));
      }
    };
    walk(index, 0, size);
    return path;
  }

  /** PROOF(m, D_n) — RFC 6962 §2.1.2, for 0 < m <= n. */
  consistencyProof(first: number, second = this.leaves.length): MerkleHash[] {
    if (first < 0 || second > this.leaves.length || first > second) throw new RangeError(`no consistency proof from ${first} to ${second}`);
    if (first === second) return [];
    if (first === 0) return [];
    const path: MerkleHash[] = [];
    const sub = (m: number, lo: number, hi: number, b: boolean): void => {
      const n = hi - lo;
      if (m === n) {
        if (!b) path.push(this.rangeHash(lo, hi));
        return;
      }
      const k = largestPowerOfTwoLessThan(n);
      if (m <= k) {
        sub(m, lo, lo + k, b);
        path.push(this.rangeHash(lo + k, hi));
      } else {
        sub(m - k, lo + k, hi, false);
        path.push(this.rangeHash(lo, lo + k));
      }
    };
    sub(first, 0, second, true);
    return path;
  }
}

function lsbSet(n: number): boolean {
  return (n & 1) === 1;
}

function rshift(n: number): number {
  return Math.floor(n / 2);
}

/** RFC 9162 §2.1.3.2. */
export function verifyInclusion(leaf: MerkleHash, index: number, treeSize: number, path: MerkleHash[], root: MerkleHash): boolean {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(treeSize) || index >= treeSize || treeSize < 1) return false;
  let fn = index;
  let sn = treeSize - 1;
  let r = leaf;
  for (const p of path) {
    if (sn === 0) return false;
    if (lsbSet(fn) || fn === sn) {
      r = nodeHash(p, r);
      if (!lsbSet(fn)) {
        while (fn !== 0 && !lsbSet(fn)) {
          fn = rshift(fn);
          sn = rshift(sn);
        }
      }
    } else {
      r = nodeHash(r, p);
    }
    fn = rshift(fn);
    sn = rshift(sn);
  }
  return sn === 0 && constantTimeEqual(r, root);
}

/** RFC 9162 §2.1.4.2, for 0 < first < second. */
export function verifyConsistency(first: number, second: number, firstHash: MerkleHash, secondHash: MerkleHash, proof: MerkleHash[]): boolean {
  if (!(first > 0 && first < second)) return false;
  if (proof.length === 0) return false;
  const path = [...proof];
  const firstIsPowerOfTwo = (first & (first - 1)) === 0;
  if (firstIsPowerOfTwo) path.unshift(firstHash);
  let fn = first - 1;
  let sn = second - 1;
  while (lsbSet(fn)) {
    fn = rshift(fn);
    sn = rshift(sn);
  }
  let fr = path[0]!;
  let sr = path[0]!;
  for (const c of path.slice(1)) {
    if (sn === 0) return false;
    if (lsbSet(fn) || fn === sn) {
      fr = nodeHash(c, fr);
      sr = nodeHash(c, sr);
      if (!lsbSet(fn)) {
        while (fn !== 0 && !lsbSet(fn)) {
          fn = rshift(fn);
          sn = rshift(sn);
        }
      }
    } else {
      sr = nodeHash(sr, c);
    }
    fn = rshift(fn);
    sn = rshift(sn);
  }
  return sn === 0 && constantTimeEqual(fr, firstHash) && constantTimeEqual(sr, secondHash);
}

const STH_DOMAIN = new TextEncoder().encode('LifeMesh-Tlog-STH-v1');

function sthSigningInput(treeSize: number, timestampMs: number, rootHash: Uint8Array): Uint8Array {
  return concat(STH_DOMAIN, u64le(treeSize), u64le(timestampMs), rootHash);
}

export function signTreeHead(tree: MerkleTree, timestamp: Date, logKeySeed: Uint8Array): SignedTreeHead {
  const root = tree.rootHash();
  const timestampMs = timestamp.getTime();
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0) throw new Error('invalid STH timestamp');
  const sig = ed25519Sign(logKeySeed, sthSigningInput(tree.size, timestampMs, root));
  return { tree_size: tree.size, timestamp: timestamp.toISOString(), root_hash: toHex(root), ed25519_sig: toBase64Url(sig) };
}

export function verifySignedTreeHead(sth: SignedTreeHead, logPublicKey: Uint8Array): boolean {
  const ms = Date.parse(sth.timestamp);
  if (!Number.isSafeInteger(ms) || ms < 0) return false;
  let root: Uint8Array;
  let sig: Uint8Array;
  try {
    root = fromHex(sth.root_hash);
    sig = fromBase64Url(sth.ed25519_sig);
  } catch {
    return false;
  }
  if (root.length !== 32 || sig.length !== 64) return false;
  return ed25519Verify(logPublicKey, sthSigningInput(sth.tree_size, ms, root), sig);
}

export { toHex };
