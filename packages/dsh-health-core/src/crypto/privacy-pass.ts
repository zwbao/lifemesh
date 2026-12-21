/**
 * Privacy Pass (RFC 9578, Blind RSA 2048, token type 0x0002) as the anonymous counting line uses it
 * (docs/03 §5.1, §5.3 step 1), through `@cloudflare/privacypass-ts`.
 *
 * A device proves it is one real, active client and receives one blind-signed ticket per demand
 * epoch. The issuer learns which device asked, and when; because the signature is blind it cannot
 * recognise the ticket later, so the DAP Leader that redeems it cannot tell which issuance — or
 * which device — a report came from, nor which demand the device voted on.
 *
 * The issuer signs with a fresh RSA key every epoch and publishes them in its directory. A ticket
 * is therefore only valid in its own epoch: one device adds at most one unit of weight per batch
 * window, however many it saves up.
 */
import { AuthorizationHeader, TOKEN_TYPES, Token, TokenChallenge, publicVerif } from '@cloudflare/privacypass-ts';
import { sha256 } from '@noble/hashes/sha2.js';
import type { ProvenanceTier } from '../contracts/types.ts';
import { concat, fromBase64Url, toBase64Url, toHex, utf8 } from './bytes.ts';
import { ed25519Sign, ed25519Verify } from './ed25519.ts';

const { BlindRSAMode, Client, Issuer, Origin, TokenRequest, convertRSASSAPSSToEnc, getPublicKeyBytes } = publicVerif;

export const PRIVACY_PASS_TOKEN_TYPE = 0x0002 as const;
/** The issuer name bound into every token challenge; the Leader verifies with the same name. */
export const PRIVACY_PASS_ISSUER_NAME = 'lifemesh-count-issuer';
/** RFC 9578 issuer directory, extended with the demand epoch each key signs for. */
export const PRIVACY_PASS_DIRECTORY_PATH = '/.well-known/private-token-issuer-directory';
export const PRIVACY_PASS_REQUEST_PATH = '/v1/privacy-pass/token-request';
export const PRIVACY_PASS_REQUEST_MEDIA_TYPE = 'application/private-token-request';
export const PRIVACY_PASS_RESPONSE_MEDIA_TYPE = 'application/private-token-response';
/** docs/03 §5.3 spells the request media type this way; the issuer accepts both. */
export const PRIVACY_PASS_REQUEST_MEDIA_TYPE_ALIAS = 'application/privacypass-request';

const MODE = BlindRSAMode.PSSZero;
const KEY_HASH = 'SHA-384';

/**
 * A WebCrypto key handle and a JWK, typed structurally: this file is type-checked both with the DOM
 * lib (the browser bundles) and with only Node's types, whose declarations differ. Every call into
 * `crypto.subtle` or the library goes through `toCryptoKey` / `toJwk`, which erase the difference.
 */
export interface WebCryptoKey {
  readonly type: string;
  readonly extractable: boolean;
  readonly algorithm: unknown;
  readonly usages: readonly string[];
}

export interface WebCryptoJwk {
  readonly kty?: string;
  readonly [key: string]: unknown;
}

interface CryptoKeyPair {
  privateKey: WebCryptoKey;
  publicKey: WebCryptoKey;
}

const toCryptoKey = (key: WebCryptoKey): never => key as never;
const toJwk = (jwk: WebCryptoJwk): never => jwk as never;
const fromJwk = (jwk: unknown): WebCryptoJwk => jwk as WebCryptoJwk;

// ---------------------------------------------------------------------------
// Demand epochs
// ---------------------------------------------------------------------------

/** One batch window (docs/03 §5.3: "15 分钟或满 200 份上报") is one demand epoch. */
export const DEMAND_EPOCH_SECONDS = 900;

export function epochIndex(now: Date, seconds: number = DEMAND_EPOCH_SECONDS): number {
  return Math.floor(now.getTime() / 1000 / seconds);
}

export const epochStartTime = (epoch: number, seconds: number = DEMAND_EPOCH_SECONDS): number => epoch * seconds;

// ---------------------------------------------------------------------------
// Issuer keys
// ---------------------------------------------------------------------------

export interface PrivacyPassIssuerKeyPair {
  privateKey: WebCryptoKey;
  publicKey: WebCryptoKey;
  /** DER SubjectPublicKeyInfo carrying the RSASSA-PSS OID — the form the directory publishes. */
  publicKeyBytes: Uint8Array;
  /** SHA-256 of `publicKeyBytes`; every token carries it as `token_key_id`. */
  keyId: Uint8Array;
}

export interface PrivacyPassIssuerKeyJson {
  privateKey: WebCryptoJwk;
  publicKey: WebCryptoJwk;
}

export const privacyPassKeyId = (publicKeyBytes: Uint8Array): Uint8Array => new Uint8Array(sha256(publicKeyBytes));

async function keyPairFromCrypto(pair: CryptoKeyPair): Promise<PrivacyPassIssuerKeyPair> {
  const publicKeyBytes = new Uint8Array(await getPublicKeyBytes(toCryptoKey(pair.publicKey)));
  return { privateKey: pair.privateKey, publicKey: pair.publicKey, publicKeyBytes, keyId: privacyPassKeyId(publicKeyBytes) };
}

/** A fresh 2048-bit RSA key for one demand epoch. */
export async function generatePrivacyPassIssuerKey(): Promise<{ pair: PrivacyPassIssuerKeyPair; json: PrivacyPassIssuerKeyJson }> {
  const generated = await Issuer.generateKey(MODE, { modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) });
  const pair = await keyPairFromCrypto(generated);
  const json: PrivacyPassIssuerKeyJson = {
    privateKey: fromJwk(await crypto.subtle.exportKey('jwk', toCryptoKey(generated.privateKey))),
    publicKey: fromJwk(await crypto.subtle.exportKey('jwk', toCryptoKey(generated.publicKey))),
  };
  return { pair, json };
}

export async function importPrivacyPassIssuerKey(json: PrivacyPassIssuerKeyJson): Promise<PrivacyPassIssuerKeyPair> {
  const [privateKey, publicKey] = await Promise.all([
    crypto.subtle.importKey('jwk', toJwk(json.privateKey), { name: 'RSA-PSS', hash: KEY_HASH }, false, ['sign']),
    crypto.subtle.importKey('jwk', toJwk(json.publicKey), { name: 'RSA-PSS', hash: KEY_HASH }, true, ['verify']),
  ]);
  return keyPairFromCrypto({ privateKey, publicKey });
}

/**
 * For a redeemer (the DAP Leader): the key as the directory publishes it, ready to verify with.
 * WebCrypto refuses the RSASSA-PSS OID, so it is swapped for the encryption OID first, exactly as
 * the library's client does.
 */
export async function importPrivacyPassPublicKey(spki: Uint8Array): Promise<WebCryptoKey> {
  // Copied into its own buffer: the DOM lib's BufferSource wants an ArrayBuffer-backed view, the library returns a view of unknown origin.
  return crypto.subtle.importKey('spki', new Uint8Array(convertRSASSAPSSToEnc(spki)), { name: 'RSA-PSS', hash: KEY_HASH }, false, ['verify']);
}

export interface PrivacyPassKeyEntry {
  'token-type': typeof PRIVACY_PASS_TOKEN_TYPE;
  /** Base64url DER SPKI of the epoch's RSA-PSS public key. */
  'token-key': string;
  /** Unix seconds at which the key starts being valid: the epoch's first second. */
  'not-before': number;
  /** The demand epoch this key signs tickets for. */
  epoch: number;
}

export interface PrivacyPassIssuerDirectory {
  'issuer-request-uri': string;
  'token-keys': PrivacyPassKeyEntry[];
  'epoch-seconds': number;
}

// ---------------------------------------------------------------------------
// Issuance
// ---------------------------------------------------------------------------

export interface PrivacyPassTokenRequest {
  truncatedTokenKeyId: number;
  blindedMsg: Uint8Array;
}

/** `TokenRequest { token_type = 0x0002, truncated_token_key_id, blinded_msg[256] }` (RFC 9578 §5.1). */
export function parsePrivacyPassTokenRequest(bytes: Uint8Array): PrivacyPassTokenRequest {
  if (bytes.length !== 2 + 1 + 256) throw new Error(`Privacy Pass token request must be 259 bytes, got ${bytes.length}`);
  const tokenType = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(0);
  if (tokenType !== PRIVACY_PASS_TOKEN_TYPE) throw new Error(`unsupported Privacy Pass token type 0x${tokenType.toString(16).padStart(4, '0')}`);
  const request = TokenRequest.deserialize(TOKEN_TYPES.BLIND_RSA, bytes);
  return { truncatedTokenKeyId: request.truncatedTokenKeyId, blindedMsg: request.blindedMsg };
}

/** Blind-signs a token request; the request must name this key. Returns the `TokenResponse` bytes. */
export async function issuePrivacyPassToken(issuer: PrivacyPassIssuerKeyPair, tokenRequestBytes: Uint8Array): Promise<Uint8Array> {
  const request = parsePrivacyPassTokenRequest(tokenRequestBytes);
  if (request.truncatedTokenKeyId !== issuer.keyId[issuer.keyId.length - 1]) throw new Error('the token request names another issuer key');
  const response = await new Issuer(MODE, PRIVACY_PASS_ISSUER_NAME, toCryptoKey(issuer.privateKey), toCryptoKey(issuer.publicKey)).issue(
    new TokenRequest(request.truncatedTokenKeyId, request.blindedMsg, TOKEN_TYPES.BLIND_RSA),
  );
  return response.serialize();
}

// ---------------------------------------------------------------------------
// The client side
// ---------------------------------------------------------------------------

export interface PrivacyPassToken {
  /** Hex `token_key_id`: the epoch key that signed this ticket. */
  keyId: string;
  /** 32 random bytes; the Leader spends it exactly once. */
  nonce: Uint8Array;
  authenticator: Uint8Array;
  /** `Token { token_type, token_key_id, nonce, authenticator }`. */
  tokenBytes: Uint8Array;
  /** The value for the `Authorization` header a DAP Leader expects. */
  authorization: string;
}

export interface PrivacyPassClientRequest {
  /** The bytes to POST to the issuer. */
  requestBytes: Uint8Array;
  /** Turns the issuer's `TokenResponse` into the unlinkable ticket. */
  finalize(responseBytes: Uint8Array): Promise<PrivacyPassToken>;
}

// Token = token_type(2) || token_key_id(32) || nonce(32) || challenge_digest(32) || authenticator
function tokenFromParsed(token: Token): PrivacyPassToken {
  return {
    keyId: toHex(token.authInput.tokenKeyId),
    nonce: token.authInput.nonce,
    authenticator: token.authenticator,
    tokenBytes: token.serialize(),
    // `PrivateToken token="…"`, the form docs/03 §5.3 shows; the parser accepts the bare form too.
    authorization: new AuthorizationHeader(token).toString(true),
  };
}

/** Blinds a fresh random nonce under the epoch key. Keep the result: only it can unblind. */
export async function createPrivacyPassTokenRequest(issuerPublicKeyBytes: Uint8Array, issuerName: string = PRIVACY_PASS_ISSUER_NAME): Promise<PrivacyPassClientRequest> {
  const client = new Client(MODE);
  const request = await client.createTokenRequest(new TokenChallenge(PRIVACY_PASS_TOKEN_TYPE, issuerName, new Uint8Array()), issuerPublicKeyBytes);
  return {
    requestBytes: request.serialize(),
    async finalize(responseBytes) {
      return tokenFromParsed(await client.finalize(client.deserializeTokenResponse(responseBytes)));
    },
  };
}

/** The ticket out of an `Authorization: PrivateToken token="…"` header. */
export function parsePrivateTokenAuthorization(header: string): PrivacyPassToken {
  const parsed = AuthorizationHeader.parse(TOKEN_TYPES.BLIND_RSA, header);
  if (!parsed.length) throw new Error('no PrivateToken in the Authorization header');
  return tokenFromParsed(parsed[0]!.token);
}

export async function verifyPrivacyPassToken(issuerPublicKey: WebCryptoKey, token: PrivacyPassToken): Promise<boolean> {
  const parsed = AuthorizationHeader.parse(TOKEN_TYPES.BLIND_RSA, token.authorization);
  return new Origin(MODE).verify(parsed[0]!.token, toCryptoKey(issuerPublicKey));
}

// ---------------------------------------------------------------------------
// The liveness proof: one real, active client — one ticket per epoch
// ---------------------------------------------------------------------------

/**
 * What a device declares about itself to get a ticket (docs/03 §5.1: "核验客户端具备有效活跃档案
 * 与数据可信度声明"). Coarse on purpose: nothing about any condition, demand or match result.
 * The declaration is self-asserted and signed with the device key; what bounds a sybil farm is the
 * issuer's per-device and per-origin limit, not the content.
 */
export interface LivenessDeclaration {
  profile_active: boolean;
  best_provenance_tier: ProvenanceTier | null;
  /** How many FHIR resources the profile holds, capped at 1000. */
  attested_resources: number;
  client: string;
  client_version: string;
}

export const LIVENESS_HEADERS = {
  deviceKey: 'x-lifemesh-device-key',
  epoch: 'x-lifemesh-epoch',
  declaration: 'x-lifemesh-liveness',
  signature: 'x-lifemesh-device-signature',
} as const;

const LIVENESS_DOMAIN = utf8('lifemesh:privacy-pass:liveness:v1');

function u32be(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

/** Everything the device signature covers: the domain, the epoch, the blinded request and the declaration. */
export function livenessSigningInput(epoch: number, tokenRequest: Uint8Array, declarationJson: string): Uint8Array {
  return concat(LIVENESS_DOMAIN, u32be(epoch), sha256(tokenRequest), sha256(utf8(declarationJson)));
}

export function signLiveness(deviceSeed: Uint8Array, epoch: number, tokenRequest: Uint8Array, declarationJson: string): Uint8Array {
  return ed25519Sign(deviceSeed, livenessSigningInput(epoch, tokenRequest, declarationJson));
}

export function verifyLiveness(devicePublicKey: Uint8Array, epoch: number, tokenRequest: Uint8Array, declarationJson: string, signature: Uint8Array): boolean {
  return ed25519Verify(devicePublicKey, livenessSigningInput(epoch, tokenRequest, declarationJson), signature);
}

export function serializeLiveness(declaration: LivenessDeclaration): string {
  return JSON.stringify(declaration);
}

export function parseLiveness(json: string): LivenessDeclaration {
  const value = JSON.parse(json) as Partial<LivenessDeclaration>;
  const tier = value.best_provenance_tier;
  if (typeof value.profile_active !== 'boolean' || !['Tier1', 'Tier2', 'Tier3', null].includes(tier ?? null) || typeof value.client !== 'string') {
    throw new Error('malformed liveness declaration');
  }
  return {
    profile_active: value.profile_active,
    best_provenance_tier: (tier as ProvenanceTier | null) ?? null,
    attested_resources: Number.isFinite(value.attested_resources) ? Math.min(1000, Math.max(0, Math.floor(value.attested_resources!))) : 0,
    client: value.client,
    client_version: typeof value.client_version === 'string' ? value.client_version : '',
  };
}

export interface VoteTicketRequest {
  /** Base URL of the issuer (the relay). */
  issuerUrl: string;
  /** The device's Ed25519 seed and public key, 32 bytes each. */
  deviceSeed: Uint8Array;
  devicePublicKey: Uint8Array;
  declaration: LivenessDeclaration;
  fetchImpl?: typeof fetch;
  now?: Date;
}

export interface VoteTicket {
  token: PrivacyPassToken;
  epoch: number;
  directory: PrivacyPassIssuerDirectory;
}

/**
 * Fetches the issuer directory, blinds a nonce under the current epoch's key, proves liveness with
 * the device key and unblinds the answer: one round trip to the issuer per ticket.
 */
export async function requestVoteTicket(input: VoteTicketRequest): Promise<VoteTicket> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const base = input.issuerUrl.replace(/\/+$/, '');
  const directoryResponse = await fetchImpl(`${base}${PRIVACY_PASS_DIRECTORY_PATH}`, { headers: { accept: 'application/json' } });
  if (!directoryResponse.ok) throw new Error(`the issuer directory responded ${directoryResponse.status}`);
  const directory = (await directoryResponse.json()) as PrivacyPassIssuerDirectory;
  const epoch = epochIndex(input.now ?? new Date(), directory['epoch-seconds'] ?? DEMAND_EPOCH_SECONDS);
  const key = directory['token-keys'].find((entry) => entry.epoch === epoch);
  if (!key) throw new Error(`the issuer has no key for demand epoch ${epoch}`);

  const request = await createPrivacyPassTokenRequest(fromBase64Url(key['token-key']));
  const declarationJson = serializeLiveness(input.declaration);
  const requestUri = directory['issuer-request-uri'].startsWith('http') ? directory['issuer-request-uri'] : `${base}${directory['issuer-request-uri']}`;
  const response = await fetchImpl(requestUri, {
    method: 'POST',
    headers: {
      'content-type': PRIVACY_PASS_REQUEST_MEDIA_TYPE,
      accept: PRIVACY_PASS_RESPONSE_MEDIA_TYPE,
      [LIVENESS_HEADERS.deviceKey]: toBase64Url(input.devicePublicKey),
      [LIVENESS_HEADERS.epoch]: String(epoch),
      [LIVENESS_HEADERS.declaration]: declarationJson,
      [LIVENESS_HEADERS.signature]: toBase64Url(signLiveness(input.deviceSeed, epoch, request.requestBytes, declarationJson)),
    },
    body: new Uint8Array(request.requestBytes),
  });
  if (!response.ok) throw new Error(`the token request was rejected: ${response.status} ${(await response.text()).slice(0, 200)}`);
  const token = await request.finalize(new Uint8Array(await response.arrayBuffer()));
  return { token, epoch, directory };
}
