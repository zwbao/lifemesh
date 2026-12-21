/**
 * Chaumian blinded voucher primitives (docs/04 §6.2).
 *
 * The escrow holds one RSA-2048 key pair per denomination ($5, $30, $50, $200 …).
 * A client blinds `FDH(denomination || v_secret)` with a random factor, the escrow
 * signs the blinded value without ever seeing the secret or the study it pays for,
 * and the client unblinds into `(v_secret, signature)`. Redemption proves the
 * signature and spends `v_secret` exactly once, so the settlement ledger never
 * learns which demand or disease category a voucher came from.
 */
import { constants, createHash, createPublicKey, generateKeyPairSync, privateDecrypt, publicEncrypt, type JsonWebKey, type KeyObject } from 'node:crypto';
import { fromBase64Url, randomBytes, toBase64Url, toHex } from './bytes.ts';

export const VOUCHER_DOMAIN = 'lifemesh:voucher:v1';
const RSA_MODULUS_BYTES = 256;
/** Voucher face values in cents ($5, $30, $50, $200); the escrow keeps one key pair per denomination. */
export const VOUCHER_DENOMINATIONS_CENTS: readonly number[] = [500, 3000, 5000, 20000];

export const voucherDenominationId = (amountUsdCents: number): string => `usd-${amountUsdCents}`;

export function isVoucherDenomination(amountUsdCents: number): boolean {
  return VOUCHER_DENOMINATIONS_CENTS.includes(amountUsdCents);
}

/** Public half is all a client needs to blind; only the escrow knows `privateKey`. */
export interface VoucherKeyPair {
  denominationId: string;
  amountUsdCents: number;
  publicKey: KeyObject;
  privateKey?: KeyObject;
}

/** What the escrow publishes for a denomination (the client blinds against exactly this key). */
export interface VoucherPublicInfo {
  denomination_id: string;
  amount_usd_cents: number;
  /** base64url of the SPKI DER public key. */
  public_key_spki_der: string;
}

const keyCache = new Map<string, VoucherKeyPair>();

/** Deterministic per-process key for a denomination (the escrow persists real keys; this is for tests and local mode). */
export function generateVoucherKeyPair(denominationId: string, amountUsdCents: number): VoucherKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 0x10001 });
  return { denominationId, amountUsdCents, publicKey, privateKey };
}

export function voucherKeyPairFor(amountUsdCents: number): VoucherKeyPair {
  const id = `usd-${amountUsdCents}`;
  let pair = keyCache.get(id);
  if (!pair) {
    pair = generateVoucherKeyPair(id, amountUsdCents);
    keyCache.set(id, pair);
  }
  return pair;
}

export function voucherPublicKeyBytes(pair: VoucherKeyPair): Uint8Array {
  return new Uint8Array(pair.publicKey.export({ format: 'der', type: 'spki' }));
}

export function voucherPublicInfo(pair: VoucherKeyPair): VoucherPublicInfo {
  return { denomination_id: pair.denominationId, amount_usd_cents: pair.amountUsdCents, public_key_spki_der: toBase64Url(voucherPublicKeyBytes(pair)) };
}

/** Client-side key pair built from the escrow's published public key (no private half exists on the client). */
export function voucherKeyPairFromPublic(info: VoucherPublicInfo): VoucherKeyPair {
  const der = fromBase64Url(info.public_key_spki_der);
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({ key: Buffer.from(der), format: 'der', type: 'spki' });
  } catch {
    throw new Error('voucher public key is not a valid SPKI DER key');
  }
  if (publicKey.asymmetricKeyType !== 'rsa') throw new Error('voucher public key must be RSA');
  return { denominationId: info.denomination_id, amountUsdCents: info.amount_usd_cents, publicKey };
}

function counterSeed(counter: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(counter, 0);
  return b;
}

/** Full-domain hash expanded to the modulus size (MGF1-SHA-256), reduced below n. */
function fdhMessage(denominationId: string, vSecret: Uint8Array): bigint {
  const seed = createHash('sha256').update(VOUCHER_DOMAIN).update(denominationId).update(Buffer.from(vSecret)).digest();
  let expanded = Buffer.alloc(0);
  for (let counter = 0; expanded.length < RSA_MODULUS_BYTES + 32; counter++) {
    expanded = Buffer.concat([expanded, createHash('sha256').update(seed).update(counterSeed(counter)).digest()]);
  }
  const candidate = BigInt(`0x${expanded.subarray(0, RSA_MODULUS_BYTES + 16).toString('hex')}`);
  return candidate;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

/** Modular inverse by the extended Euclidean algorithm (the modulus is composite). */
function modInverse(a: bigint, modulus: bigint): bigint {
  let [old_r, r] = [a % modulus, modulus];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  if (old_r !== 1n) throw new Error('blinding factor is not invertible');
  return ((old_s % modulus) + modulus) % modulus;
}

function rsaPublic(publicKey: KeyObject): { n: bigint; e: bigint } {
  const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;
  if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) throw new Error('not an RSA key');
  const decode = (b64url: string): bigint => BigInt(`0x${Buffer.from(b64url, 'base64url').toString('hex')}`);
  return { n: decode(jwk.n), e: decode(jwk.e) };
}

/** Raw RSA with no padding: Node performs the modular exponentiation. */
function rawPrivate(privateKey: KeyObject, input: Buffer): Buffer {
  const padded = Buffer.concat([Buffer.alloc(RSA_MODULUS_BYTES - input.length), input]);
  return privateDecrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, padded);
}

function rawPublic(publicKey: KeyObject, input: Buffer): Buffer {
  const padded = Buffer.concat([Buffer.alloc(RSA_MODULUS_BYTES - input.length), input]);
  return publicEncrypt({ key: publicKey, padding: constants.RSA_NO_PADDING }, padded);
}

function toBig(buf: Buffer): bigint {
  return BigInt(`0x${buf.toString('hex') || '0'}`);
}

function fromBig(value: bigint): Buffer {
  const hex = value.toString(16).padStart(RSA_MODULUS_BYTES * 2, '0');
  return Buffer.from(hex, 'hex');
}

export interface BlindedVoucherRequest {
  denomination_id: string;
  amount_usd_cents: number;
  /** base64url of the blinded message (32-byte v_secret is never sent). */
  blinded_msg: string;
}

export interface BlindingFactor {
  r: bigint;
  n: bigint;
}

/** Client step 1: blind. Keep `blinding` in RAM; only `request` leaves the device. */
export function blindVoucherSecret(denominationId: string, amountUsdCents: number, vSecret: Uint8Array, pair: VoucherKeyPair): { request: BlindedVoucherRequest; blinding: BlindingFactor } {
  if (vSecret.length !== 32) throw new Error('v_secret must be 32 bytes');
  if (pair.denominationId !== denominationId || pair.amountUsdCents !== amountUsdCents) throw new Error('denomination mismatch');
  const { n, e } = rsaPublic(pair.publicKey);
  let m = fdhMessage(denominationId, vSecret) % n;
  if (m === 0n) m = 1n;
  const r = BigInt(`0x${Buffer.from(randomBytes(RSA_MODULUS_BYTES - 1)).toString('hex')}`) % (n - 2n) + 1n;
  const blinded = (modPow(r, e, n) * m) % n;
  return {
    request: { denomination_id: denominationId, amount_usd_cents: amountUsdCents, blinded_msg: toBase64Url(fromBig(blinded)) },
    blinding: { r, n },
  };
}

/** Escrow step: sign a blinded value with the denomination's key. The escrow learns nothing about `v_secret`. */
export function blindSignVoucher(pair: VoucherKeyPair, request: BlindedVoucherRequest): string {
  if (request.denomination_id !== pair.denominationId || request.amount_usd_cents !== pair.amountUsdCents) {
    throw new Error('denomination mismatch');
  }
  const blinded = Buffer.from(fromBase64Url(request.blinded_msg));
  if (blinded.length > RSA_MODULUS_BYTES) throw new Error('blinded message is too long');
  if (!pair.privateKey) throw new Error('blind signing needs the escrow private key');
  const { n } = rsaPublic(pair.publicKey);
  if (toBig(blinded) >= n) throw new Error('blinded message is out of range');
  return toBase64Url(new Uint8Array(rawPrivate(pair.privateKey, blinded)));
}

export interface BlindedVoucherToken {
  denomination_id: string;
  amount_usd_cents: number;
  /** base64url of the 32-byte secret. */
  v_secret: string;
  /** base64url of the unblinded RSA signature. */
  voucher_sig: string;
}

/** Client step 2: unblind into a spendable token. `vSecret` is the client's own secret, kept in RAM until now. */
export function unblindVoucher(request: BlindedVoucherRequest, blindSignature: string, blinding: BlindingFactor, vSecret: Uint8Array): BlindedVoucherToken {
  if (vSecret.length !== 32) throw new Error('v_secret must be 32 bytes');
  const sig = toBig(Buffer.from(fromBase64Url(blindSignature)));
  const unblinded = (sig * modInverse(blinding.r, blinding.n)) % blinding.n;
  return {
    denomination_id: request.denomination_id,
    amount_usd_cents: request.amount_usd_cents,
    v_secret: toBase64Url(vSecret),
    voucher_sig: toBase64Url(fromBig(unblinded)),
  };
}

/** Settlement step: verify a token against the denomination's public key and return the secret to spend. */
export function verifyVoucherToken(pair: VoucherKeyPair, token: BlindedVoucherToken): { ok: true; secretHex: string } | { ok: false; reason: string } {
  if (token.denomination_id !== pair.denominationId || token.amount_usd_cents !== pair.amountUsdCents) return { ok: false, reason: 'denomination mismatch' };
  const vSecret = fromBase64Url(token.v_secret);
  if (vSecret.length !== 32) return { ok: false, reason: 'v_secret must be 32 bytes' };
  const { n } = rsaPublic(pair.publicKey);
  let sig: Buffer;
  try {
    sig = Buffer.from(fromBase64Url(token.voucher_sig));
  } catch {
    return { ok: false, reason: 'signature is not base64url' };
  }
  if (sig.length !== RSA_MODULUS_BYTES || toBig(sig) >= n) return { ok: false, reason: 'signature is out of range' };
  const recovered = toBig(rawPublic(pair.publicKey, sig));
  let m = fdhMessage(token.denomination_id, vSecret) % n;
  if (m === 0n) m = 1n;
  if (recovered !== m) return { ok: false, reason: 'signature does not verify' };
  return { ok: true, secretHex: toHex(vSecret) };
}

/** The key the settlement ledger stores to prevent double spending: it reveals nothing about the study. */
export function voucherSpendKey(token: BlindedVoucherToken): string {
  return createHash('sha256').update(VOUCHER_DOMAIN).update(token.denomination_id).update(Buffer.from(fromBase64Url(token.v_secret))).digest('hex');
}

export function newVoucherSecret(): Uint8Array {
  return randomBytes(32);
}

