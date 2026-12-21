/**
 * Verifiable credentials for Tier 1 (docs/01 §6): SMART Health Cards and
 * sequencing-lab signed manifests. Signatures are checked offline against a
 * separately installed issuer and public key. The document cannot choose a
 * key server or authorize a request.
 */
import { calculateJwkThumbprint, jwtVerify, type JWK, type JWTPayload } from 'jose';

interface VerificationOptions {
  /** @deprecated No network requests are made, even if a transport is supplied. */
  fetch?: typeof fetch;
  trust?: { issuer: string; publicKey: JWK };
}

async function verifyPinned(jws: string, options: VerificationOptions, algorithms: string[]) {
  const issuer = options.trust?.issuer;
  const key = { ...options.trust?.publicKey };
  if (!issuer || !issuer.trim() || (key.kty !== 'EC' && key.kty !== 'RSA') || key.d !== undefined) {
    throw new Error('missing trusted issuer or public key');
  }
  const { payload } = await jwtVerify(jws, key, { algorithms, issuer });
  return { payload, issuer, jwkThumbprint: await calculateJwkThumbprint(key) };
}

export interface ShcVerification {
  ok: boolean;
  issuer?: string;
  issuerName?: string;
  issuedAt?: string;
  jwkThumbprint?: string;
  fhirBundle?: Record<string, unknown>;
  resourceCount: number;
  reasons: string[];
}

/** `shc:/<digits>` (optionally chunked `shc:/1/2`, `shc:/2/2`), a compact JWS, or the raw VC JSON. */
export function decodeSmartHealthCard(input: string | string[]): string | undefined {
  const text = (Array.isArray(input) ? input.join('') : input).trim();
  if (text.startsWith('{')) {
    try {
      const json = JSON.parse(text) as { iss?: string; vc?: unknown };
      return json.iss ? text : undefined; // already the decoded payload; cannot be verified without the JWS
    } catch {
      return undefined;
    }
  }
  if (/^shc:\//i.test(text)) {
    const body = text.slice(text.indexOf('/', 4) + 1);
    const parts = body.split('/');
    const digits = parts.filter((p) => /^\d+$/.test(p)).join('');
    if (digits.length % 2) return undefined;
    let jws = '';
    // Each character of the JWS becomes its (ASCII code − 45) as two decimal digits.
    for (let i = 0; i < digits.length; i += 2) jws += String.fromCharCode(Number(digits.slice(i, i + 2)) + 45);
    return jws || undefined;
  }
  if (text.split('.').length === 3) return text;
  return undefined;
}

export async function verifySmartHealthCard(input: string | string[], options: VerificationOptions = {}): Promise<ShcVerification> {
  const reasons: string[] = [];
  const jws = decodeSmartHealthCard(input);
  if (!jws) return { ok: false, resourceCount: 0, reasons: ['not a SMART Health Card (shc:/ URI, compact JWS or VC JSON expected)'] };
  try {
    const { payload, issuer, jwkThumbprint } = await verifyPinned(jws, options, ['ES256', 'ES384']);
    const vc = (payload as { vc?: Record<string, unknown> }).vc as Record<string, unknown>;
    const bundle = (vc.credentialSubject as { fhirBundle?: Record<string, unknown> } | undefined)?.fhirBundle;
    if ((vc.issuer !== undefined && issuer !== vc.issuer) || !Array.isArray(vc.type) ||
        !vc.type.includes('https://smarthealth.cards#health-card') || bundle?.resourceType !== 'Bundle' ||
        !Array.isArray(bundle.entry) || !bundle.entry.length) {
      return { ok: false, resourceCount: 0, reasons: ['invalid health card or conflicting issuer'] };
    }
    return {
      ok: true,
      issuer,
      issuerName: typeof vc.issuerName === 'string' ? vc.issuerName : undefined,
      issuedAt: typeof payload.iat === 'number' ? new Date(payload.iat * 1000).toISOString() : undefined,
      jwkThumbprint,
      fhirBundle: bundle,
      resourceCount: bundle.entry.length,
      reasons,
    };
  } catch {
    reasons.push('no trusted issuer or signature verification failed');
    return { ok: false, resourceCount: 0, reasons };
  }
}

export interface SequencingManifestVerification {
  ok: boolean;
  issuer?: string;
  issuerName?: string;
  files?: Array<{ name: string; sha256: string }>;
  jwkThumbprint?: string;
  reasons: string[];
}

interface ManifestPayload extends JWTPayload {
  lab?: { name?: string };
  files?: Array<{ name?: string; sha256?: string; bytes?: number }>;
}

/** A lab-signed JWS listing file digests; the blob counts as Tier 1 only if its SHA-256 is listed. */
export async function verifySequencingManifest(jws: string, plaintextSha256: string, options: VerificationOptions = {}): Promise<SequencingManifestVerification> {
  const reasons: string[] = [];
  try {
    const result = await verifyPinned(jws, options, ['ES256', 'ES384', 'RS256']);
    const payload = result.payload as ManifestPayload;
    const files = (payload.files ?? []).filter((f): f is { name: string; sha256: string } => !!f.sha256).map((f) => ({ name: f.name ?? '', sha256: f.sha256! }));
    if (!/^[a-f0-9]{64}$/i.test(plaintextSha256) || !files.some((f) => f.sha256.toLowerCase() === plaintextSha256.toLowerCase())) {
      reasons.push('this file digest is not listed in the signed manifest');
      return { ok: false, issuer: payload.iss, issuerName: payload.lab?.name, files, reasons };
    }
    return { ok: true, issuer: payload.iss, issuerName: payload.lab?.name, files, jwkThumbprint: result.jwkThumbprint, reasons };
  } catch {
    reasons.push('no trusted issuer or manifest verification failed');
    return { ok: false, reasons };
  }
}
