/**
 * SMART on FHIR. Discovery can confirm an independently approved provider,
 * never choose a new one. No production institution registry is installed.
 * Only explicitly provisioned loopback integrations are enabled.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { canonicalJsonStringify, isRecord, type FhirResource } from '@lifemesh/dsh-health-core/util';

const RESOURCE_TYPES = ['Observation', 'Condition', 'MedicationStatement', 'Immunization', 'AllergyIntolerance', 'Procedure'];
const readScope = (type: string) => `patient/${type}.read`;
export const SMART_SCOPES = Object.freeze(['launch/patient', ...RESOURCE_TYPES.map(readScope)]);
const FHIR_ID = /^[A-Za-z0-9.-]{1,64}$/;

export interface SmartConfiguration {
  authorization_endpoint: string;
  token_endpoint: string;
}

export interface SmartProvider extends SmartConfiguration {
  issuer: string;
  patientId: string;
}

export interface SmartSession {
  authorizationUrl: string;
  state: string;
  codeVerifier: string;
}

export interface SmartTokenResult {
  accessToken: string;
  patientId: string;
  issuer: string;
  expiresAt?: string;
}

export interface SmartImportResult {
  importedCount: number;
  resources: FhirResource[];
  unavailable: string[];
  provenance: { issuer: string; tokenEndpoint: string; accessTokenSha256: string; patientId: string; scopes: string[]; fetchedAt: string };
}

interface ClientOptions {
  clientId?: string;
  redirectPort?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  provider?: SmartProvider;
  check?: () => void;
}

function approvedProvider(issuer: string, provider?: SmartProvider): SmartProvider {
  const denied = new Error('SMART provider or patient is not approved');
  if (!provider || issuer !== provider.issuer || typeof provider.patientId !== 'string' || !FHIR_ID.test(provider.patientId)) throw denied;
  const urls = [issuer, provider.authorization_endpoint, provider.token_endpoint];
  if (new Set(urls).size !== urls.length) throw denied;
  const origin = URL.parse(issuer)?.origin;
  for (const value of urls) {
    const u = URL.parse(value);
    if (!u || u.origin !== origin || u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || !u.port ||
        u.origin + u.pathname !== value || !/^(?:\/[\w.~-]+)+$/.test(u.pathname)) throw denied;
  }
  return Object.freeze({ ...provider });
}

/** Validate every subject before any part of the batch is re-keyed locally. */
function patientResource(input: unknown, type: string, provider: SmartProvider): FhirResource {
  const patient = type === 'AllergyIntolerance' || type === 'Immunization' ? 'patient' : 'subject';
  if (!isRecord(input) || input.resourceType !== type || typeof input.id !== 'string' || !FHIR_ID.test(input.id) ||
      !isRecord(input[patient]) || input.contained !== undefined) throw new Error('invalid SMART patient resource');
  for (const key of ['subject', 'patient']) {
    const ref = input[key];
    if (ref === undefined) continue;
    if (!isRecord(ref) || (ref.type !== undefined && ref.type !== 'Patient') ||
        (ref.reference !== `Patient/${provider.patientId}` && ref.reference !== `${provider.issuer}/Patient/${provider.patientId}`)) {
      throw new Error('SMART patient reference mismatch');
    }
  }
  return input as FhirResource;
}

/** Map every reference in the same namespace. The reversal table stays in
 * the encrypted proof, outside the searchable resource and the audit log. */
export function smartResourcesForVault(result: SmartImportResult, localPatientId: string) {
  const { issuer, patientId } = result.provenance;
  const references = new Map<string, string>();
  const records = new Map<string, FhirResource>();
  const local = (value: unknown): string => {
    if (typeof value !== 'string') throw new Error('invalid SMART reference');
    const relative = value.startsWith(issuer + '/') ? value.slice(issuer.length + 1) : value;
    if (!/^[A-Z][A-Za-z0-9]*\/[A-Za-z0-9.-]{1,64}$/.test(relative)) throw new Error('unsupported SMART reference');
    const [type, id] = relative.split('/');
    if (type === 'Patient' && id !== patientId) throw new Error('SMART patient reference mismatch');
    const mapped = type === 'Patient' ? localPatientId :
      'smart-' + createHash('sha256').update(JSON.stringify([localPatientId, issuer, patientId, type, id])).digest('hex').slice(0, 56);
    const ref = `${type}/${mapped}`;
    references.set(value, ref);
    return ref;
  };
  for (const resource of result.resources) {
    const ref = local(`${resource.resourceType}/${resource.id}`);
    const record: FhirResource = JSON.parse(JSON.stringify(resource, (key, value) => key === 'reference' ? local(value) : value));
    record.id = ref.split('/')[1]!;
    const previous = records.get(ref);
    if (previous && canonicalJsonStringify(previous) !== canonicalJsonStringify(record)) throw new Error('conflicting SMART resources');
    records.set(ref, record);
  }
  return { records: [...records.values()], references: [...references] };
}

// A next link may advance a page, never add a second search or an include.
const PAGING_KEYS = new Set(['patient', '_count', '_offset', '_getpages', '_getpagesoffset', 'page', 'cursor']);
function nextPage(link: unknown, current: string, path: string, patientId: string): string | undefined {
  if (link === undefined) return;
  if (!Array.isArray(link)) throw new Error('invalid SMART pagination');
  const matches = link.filter(l => l?.relation === 'next');
  if (!matches.length) return;
  const next = matches.length === 1 && typeof matches[0].url === 'string' && URL.parse(matches[0].url, current);
  if (!next || next.username || next.password || next.hash || next.origin + next.pathname !== path ||
      next.searchParams.getAll('patient').length !== 1 || next.searchParams.get('patient') !== patientId ||
      [...next.searchParams.keys()].some(k => !PAGING_KEYS.has(k))) {
    throw new Error('SMART page exceeds the authorised patient search');
  }
  return next.href;
}

export class SmartOnFhirClient {
  readonly issuerUrl: string;
  readonly clientId: string;
  private readonly options: ClientOptions;
  private readonly provider: SmartProvider;
  private readonly controller = new AbortController();
  private readonly callback = Promise.withResolvers<string>();
  private server?: http.Server;
  private timer?: NodeJS.Timeout;
  private session?: SmartSession;
  private redirectUri?: string;
  private code?: string;
  private token?: SmartTokenResult;
  private scopes: string[] = [];

  constructor(issuerUrl: string, options: ClientOptions = {}) {
    this.issuerUrl = issuerUrl;
    this.provider = approvedProvider(issuerUrl, options.provider);
    this.options = options;
    this.clientId = options.clientId ?? 'lifemesh-dsh';
    // A lock can invalidate the listener before its caller starts waiting.
    void this.callback.promise.catch(() => undefined);
  }

  close(): void {
    clearTimeout(this.timer);
    this.controller.abort();
    this.server?.close();
    this.callback.reject(new Error('SMART authorisation ended'));
    this.code = undefined;
    this.token = undefined;
  }

  private check(): void {
    if (this.controller.signal.aborted) throw new Error('SMART authorisation ended');
    this.options.check?.();
  }

  private async request(url: string, init: RequestInit, optional = false): Promise<Record<string, unknown> | undefined> {
    this.check();
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.options.timeoutMs ?? 20_000)]);
    const response = await (this.options.fetchImpl ?? fetch)(url, { ...init, signal, redirect: 'error', credentials: 'omit' })
      .catch(() => { throw new Error('SMART request failed'); });
    this.check();
    if (response.redirected || (response.url && response.url !== url)) throw new Error('unexpected SMART redirect');
    if (!response.ok) {
      await response.body?.cancel();
      if (optional && (response.status === 403 || response.status === 404)) return;
      throw new Error(`SMART request returned ${response.status}`);
    }
    const json: unknown = await response.json().catch(() => undefined);
    this.check();
    if (!isRecord(json)) throw new Error('invalid SMART response');
    return json;
  }

  async discover(): Promise<SmartConfiguration> {
    const json = await this.request(`${this.issuerUrl}/.well-known/smart-configuration`, { headers: { accept: 'application/json' } });
    const { authorization_endpoint, token_endpoint } = this.provider;
    if (json?.authorization_endpoint !== authorization_endpoint || json.token_endpoint !== token_endpoint) {
      throw new Error('SMART endpoints do not match the approved provider');
    }
    return { authorization_endpoint, token_endpoint };
  }

  async beginAuthorization(): Promise<SmartSession> {
    const config = await this.discover();
    this.check();
    if (this.server) throw new Error('SMART session already started');
    const state = randomBytes(16).toString('base64url');
    const codeVerifier = randomBytes(48).toString('base64url');
    const server = this.server = http.createServer((req, res) => {
      res.setHeader('cache-control', 'no-store');
      res.setHeader('referrer-policy', 'no-referrer');
      const url = req.url?.startsWith('/callback?') && URL.parse(req.url, this.redirectUri);
      if (!url || req.method !== 'GET' || req.headers.host !== url.host || url.searchParams.getAll('state').length !== 1 ||
          url.searchParams.get('state') !== state || !server.listening) {
        res.writeHead(400).end();
        return;
      }
      clearTimeout(this.timer);
      server.close();
      const code = url.searchParams.get('code');
      if (url.searchParams.has('error') || !code || url.searchParams.getAll('code').length !== 1) {
        res.writeHead(400).end('Authorisation failed.');
        this.callback.reject(new Error('SMART authorisation failed'));
        return;
      }
      this.code = code;
      this.callback.resolve(code);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Authorisation received. You can return to LifeMesh.');
    });
    await new Promise<void>((resolve, reject) => {
      server.on('error', () => {
        this.close();
        reject(new Error('SMART callback unavailable'));
      });
      server.once('close', () => reject(new Error('SMART callback closed')));
      server.listen(this.options.redirectPort ?? 0, '127.0.0.1', resolve);
    });
    this.check();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('SMART callback unavailable');
    this.redirectUri = `http://127.0.0.1:${address.port}/callback`;
    this.timer = setTimeout(() => this.close(), this.options.timeoutMs ?? 5 * 60_000).unref();
    const url = new URL(config.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code', client_id: this.clientId, redirect_uri: this.redirectUri, scope: SMART_SCOPES.join(' '), state,
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'), code_challenge_method: 'S256', aud: this.issuerUrl,
    }).toString();
    this.session = Object.freeze({ authorizationUrl: url.href, state, codeVerifier });
    return this.session;
  }

  async waitForCallback(session = this.session): Promise<string> {
    if (!session || session !== this.session) throw new Error('invalid SMART session');
    return this.callback.promise;
  }

  async exchangeCode(code: string, session: SmartSession): Promise<SmartTokenResult> {
    if (!this.redirectUri || !code || this.code !== code || session !== this.session) throw new Error('invalid SMART session');
    this.code = undefined;
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: this.redirectUri, client_id: this.clientId, code_verifier: session.codeVerifier });
    const json = await this.request(this.provider.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body });
    // Only the patient context returned by the approved token endpoint is authoritative.
    if (!json || json.patient !== this.provider.patientId || typeof json.access_token !== 'string' ||
        !/^[A-Za-z0-9._~+/-]+=*$/.test(json.access_token) || typeof json.token_type !== 'string' ||
        json.token_type.toLowerCase() !== 'bearer') throw new Error('invalid SMART token or patient context');
    const expires = json.expires_in;
    if (expires !== undefined && (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= 0)) throw new Error('invalid SMART expiry');
    this.scopes = json.scope === undefined ? [...SMART_SCOPES] : typeof json.scope === 'string' ? json.scope.split(' ') : [];
    if (this.scopes.some(s => !SMART_SCOPES.includes(s)) || !RESOURCE_TYPES.some(t => this.scopes.includes(readScope(t)))) {
      throw new Error('invalid SMART grant');
    }
    this.token = Object.freeze({ accessToken: json.access_token, patientId: json.patient, issuer: this.provider.token_endpoint,
      ...(expires ? { expiresAt: new Date(Date.now() + expires * 1000).toISOString() } : {}) });
    return this.token;
  }

  async importPatient(onProgress?: (message: string) => void): Promise<SmartImportResult> {
    const token = this.token;
    if (!token) throw new Error('no SMART session');
    this.token = undefined;
    const resources: FhirResource[] = [];
    const seen = new Set<string>();
    const unavailable: string[] = [];
    let successfulSearch = false;
    for (const type of RESOURCE_TYPES) {
      if (!this.scopes.includes(readScope(type))) continue;
      const path = `${this.issuerUrl}/${type}`;
      let next: string | undefined = `${path}?patient=${token.patientId}&_count=500`;
      let first = true;
      while (next) {
        if (seen.has(next) || seen.size >= 1000) throw new Error('invalid SMART pagination');
        seen.add(next);
        onProgress?.(`fetching ${type} (${resources.length} resources)`);
        if (token.expiresAt && Date.now() >= Date.parse(token.expiresAt)) throw new Error('SMART token expired');
        const bundle = await this.request(next, { headers: { authorization: `Bearer ${token.accessToken}`, accept: 'application/fhir+json' } }, first);
        if (!bundle) {
          unavailable.push(type);
          break;
        }
        first = false;
        const entries = bundle.entry === undefined ? [] : bundle.entry;
        if (bundle.resourceType !== 'Bundle' || bundle.type !== 'searchset' || !Array.isArray(entries)) throw new Error('invalid SMART searchset');
        successfulSearch = true;
        for (const entry of entries) {
          if (!isRecord(entry) || resources.length >= 200_000) throw new Error('invalid SMART search entry or import limit');
          resources.push(patientResource(entry.resource, type, this.provider));
        }
        next = nextPage(bundle.link, next, path, token.patientId);
      }
    }
    this.check();
    if (!successfulSearch) throw new Error('no authorised SMART search was available');
    return { importedCount: resources.length, resources, unavailable, provenance: {
      issuer: this.issuerUrl, tokenEndpoint: token.issuer, accessTokenSha256: createHash('sha256').update(token.accessToken).digest('hex'),
      patientId: token.patientId, scopes: this.scopes, fetchedAt: new Date().toISOString(),
    } };
  }
}
