/**
 * The Privacy Pass token issuer (docs/03 §5.1 role 2, §5.3 step 1; docs/05 §4.2
 * `POST /v1/privacy-pass/token-request`), RFC 9578 Blind RSA through `@cloudflare/privacypass-ts`.
 *
 * What the issuer learns about a device: its Ed25519 device key, the network origin it came from,
 * the demand epoch, and the coarse liveness declaration it signed. What it never learns: which
 * demand the ticket is later spent on, or what value was reported — the signature is blind, so the
 * ticket the Leader redeems cannot be matched to any issuance.
 *
 * Anti-sybil, in order: the request must carry a signature by a device key over the epoch, the
 * blinded request and the declaration; the declaration must say the profile is active; a device key
 * gets exactly one ticket per demand epoch (an atomic insert, so two concurrent requests cannot both
 * win); and each network origin is capped per epoch.
 */
import {
  PRIVACY_PASS_ISSUER_NAME,
  PRIVACY_PASS_REQUEST_PATH,
  epochIndex,
  generatePrivacyPassIssuerKey,
  importPrivacyPassIssuerKey,
  issuePrivacyPassToken,
  parseLiveness,
  parsePrivacyPassTokenRequest,
  verifyLiveness,
  type LivenessDeclaration,
  type PrivacyPassIssuerDirectory,
  type PrivacyPassIssuerKeyJson,
  type PrivacyPassIssuerKeyPair,
} from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import { fromBase64Url } from '@lifemesh/dsh-health-core/crypto';
import type { RelayStore } from '../store/types.ts';
import { RelayError } from './dropbox.ts';

export interface PrivacyPassIssuerOptions {
  epochSeconds: number;
  /** Tickets one network origin (IP) may obtain per epoch. */
  maxPerOriginPerEpoch: number;
  /** The relay's external base URL, for the directory's `issuer-request-uri`. */
  publicBaseUrl: string;
  now?: () => Date;
  logger?: { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void };
}

export interface TokenRequestInput {
  /** The raw `TokenRequest` body. */
  body: Uint8Array;
  /** `x-lifemesh-device-key`: base64url Ed25519 public key. */
  deviceKey: string;
  /** `x-lifemesh-epoch`. */
  epoch: number;
  /** `x-lifemesh-liveness`: the JSON declaration. */
  declaration: string;
  /** `x-lifemesh-device-signature`: base64url Ed25519 signature. */
  signature: string;
  /** The caller's network address, for the per-origin limit. */
  origin: string;
}

export class PrivacyPassIssuer {
  private readonly cache = new Map<number, PrivacyPassIssuerKeyPair>();
  private readonly now: () => Date;

  private readonly store: Pick<RelayStore, 'privacyPass'>;
  private readonly options: PrivacyPassIssuerOptions;

  constructor(
    store: Pick<RelayStore, 'privacyPass'>,
    options: PrivacyPassIssuerOptions,
  ) {
    this.store = store;
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  private get currentEpoch(): number {
    return epochIndex(this.now(), this.options.epochSeconds);
  }

  /** The RFC 9578 issuer directory: a key for the previous, the current and the next demand epoch. */
  async directory(): Promise<PrivacyPassIssuerDirectory> {
    const current = this.currentEpoch;
    const epochs = [current - 1, current, current + 1];
    const keys = await Promise.all(epochs.map(async (epoch) => ({ epoch, pair: await this.keyFor(epoch) })));
    return {
      'issuer-request-uri': `${this.options.publicBaseUrl.replace(/\/+$/, '')}${PRIVACY_PASS_REQUEST_PATH}`,
      'epoch-seconds': this.options.epochSeconds,
      'token-keys': keys.map(({ epoch, pair }) => ({ 'token-type': 0x0002 as const, 'token-key': Buffer.from(pair.publicKeyBytes).toString('base64url'), 'not-before': epoch * this.options.epochSeconds, epoch })),
    };
  }

  /** The epoch's signing key, generated and persisted the first time it is needed. */
  async keyFor(epoch: number): Promise<PrivacyPassIssuerKeyPair> {
    const cached = this.cache.get(epoch);
    if (cached) return cached;
    const stored = (await this.store.privacyPass.keys()).find((record) => record.epoch === epoch);
    let pair: PrivacyPassIssuerKeyPair;
    if (stored) {
      pair = await importPrivacyPassIssuerKey({ privateKey: JSON.parse(stored.private_jwk), publicKey: JSON.parse(stored.public_jwk) });
    } else {
      const generated = await generatePrivacyPassIssuerKey();
      pair = generated.pair;
      await this.store.privacyPass.putKeys({ epoch, private_jwk: JSON.stringify(generated.json.privateKey), public_jwk: JSON.stringify(generated.json.publicKey), created_at: this.now().toISOString() });
      this.options.logger?.info('privacy pass: new epoch key', { epoch });
    }
    this.cache.set(epoch, pair);
    return pair;
  }

  /** Blind-signs a request after every check; returns the `TokenResponse` bytes. */
  async issue(input: TokenRequestInput): Promise<Uint8Array> {
    let deviceKey: Uint8Array;
    let signature: Uint8Array;
    let request;
    let declaration: LivenessDeclaration;
    try {
      deviceKey = fromBase64Url(input.deviceKey);
      signature = fromBase64Url(input.signature);
      request = parsePrivacyPassTokenRequest(input.body);
      declaration = parseLiveness(input.declaration);
    } catch (error) {
      throw new RelayError(400, `malformed token request: ${(error as Error).message}`, 'bad_token_request');
    }
    if (deviceKey.length !== 32) throw new RelayError(400, 'device key must be a 32-byte Ed25519 public key', 'bad_device_key');
    const current = this.currentEpoch;
    const graceMs = Math.min(120, Math.floor(this.options.epochSeconds / 4)) * 1000;
    const epochStart = current * this.options.epochSeconds * 1000;
    const previousWithinGrace = input.epoch === current - 1 && this.now().getTime() - epochStart <= graceMs;
    if (input.epoch !== current && !previousWithinGrace) throw new RelayError(400, `the current demand epoch is ${current}`, 'wrong_epoch');
    if (!verifyLiveness(deviceKey, input.epoch, input.body, input.declaration, signature)) throw new RelayError(401, 'the liveness proof does not verify', 'bad_liveness_proof');
    if (!declaration.profile_active) throw new RelayError(403, 'tickets are issued to devices with an active profile only', 'inactive_profile');
    const key = await this.keyFor(input.epoch);
    if (request.truncatedTokenKeyId !== key.keyId[key.keyId.length - 1]) throw new RelayError(400, 'the request names another issuer key; refetch the directory', 'wrong_key_id');

    const origin = input.origin || 'unknown';
    if ((await this.store.privacyPass.countOrigin(input.epoch, origin)) >= this.options.maxPerOriginPerEpoch) {
      this.options.logger?.warn('privacy pass: origin limit reached', { epoch: input.epoch, limit: this.options.maxPerOriginPerEpoch });
      throw new RelayError(429, 'too many tickets for this network origin in the epoch', 'origin_limit');
    }
    // One ticket per device per epoch: the insert is atomic, so two racing requests cannot both succeed.
    if (!(await this.store.privacyPass.issueOnce(input.epoch, input.deviceKey, origin))) throw new RelayError(429, 'this device already has a ticket for the epoch', 'ticket_limit');

    const issued = await issuePrivacyPassToken(key, input.body);
    this.options.logger?.info('privacy pass: ticket issued', { epoch: input.epoch });
    return issued;
  }

  /** The issuer name every ticket is bound to; the Leader verifies against the same one. */
  static readonly issuerName = PRIVACY_PASS_ISSUER_NAME;
}
