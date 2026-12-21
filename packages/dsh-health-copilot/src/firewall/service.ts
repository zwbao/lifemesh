/**
 * The bidirectional privacy firewall (docs/02 §1.2). One `llm/stream`
 * waterfall listener decides per request whether the provider endpoint is on
 * this machine (bypass) or elsewhere (pseudonymise on the way out, restore on
 * the way back). The pseudonym books live only in this process.
 */
import type { EndpointInfo } from '@lifemesh/dsh-health-core/host';
import { isLocalEndpoint } from '@lifemesh/dsh-health-core/host';
import type { ActiveModelEndpoint, FirewallMode, FirewallStats, HealthPrivacyFirewallService, RedactionContext, SidecarService } from '@lifemesh/dsh-health-core/contracts';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { PseudonymBook, PseudonymLibrary } from './book.ts';
import { detectLanguage, type KnownTerms } from './patterns.ts';
import { Redactor, type FirewallLogger, type RedactionResult } from './redactor.ts';
import {publicAction} from '../tools/study.ts';
import { healthTitle, projectStudy, containsRetiredAction, requiresOffline, selfReportOnly, restoreChunks, sanitiseRequest, type SanitisePolicy } from './stream.ts';

export interface FirewallOptions extends SanitisePolicy {
  /** Master switch (the user may turn the firewall off explicitly). Default on. */
  enabled: boolean;
  /** Treat RFC 1918 / link-local / mDNS hosts as local too (`trusted_local_lan`). Default off. */
  trustPrivateNetwork: boolean;
  /** What to do when the Presidio sidecar cannot be consulted: keep going with the local detectors, or refuse. */
  onPresidioUnavailable: 'degrade' | 'block';
  /** Write one `PII_FIREWALL` event per redacted request to the vault audit log. */
  audit: boolean;
}

export const DEFAULT_FIREWALL_OPTIONS: FirewallOptions = {
  enabled: true,
  trustPrivateNetwork: false,
  remoteAttachments: 'block',
  onPresidioUnavailable: 'degrade',
  audit: true,
};

export interface FirewallEvent {
  at: string;
  sessionId: string;
  provider: string;
  model: string;
  endpoint?: string;
  mode: FirewallMode;
  entityCount: number;
  entityTypes: string[];
  withheldBlocks: number;
  degraded: boolean;
}

export interface FirewallDeps {
  logger: FirewallLogger;
  /** Endpoint resolution from the host adapter (`classifyEndpoint` in core/host). */
  classify(selection: { provider: string; model: string }): EndpointInfo;
  /** The model the user currently has selected, when a selection exists. */
  activeModel?: () => { provider: string; model: string } | undefined;
  sidecar?: SidecarService;
  /** Identifiers the vault knows about (profile names, hospitals, practitioners, …). */
  knownTerms?: () => Promise<KnownTerms>;
  outboundPaused?: () => boolean;
  audit?: (event: FirewallEvent) => Promise<void>;
  /** Subscription to the vault's lock event: locking zeroes every book. */
  onLock?: (listener: () => void) => () => void;
  now?: () => Date;
}

export type FirewallListener = (event: FirewallEvent) => void;

const BLOCKED_FAILURE = {
  message: 'Local privacy checks are unavailable. Nothing from this request was sent to the remote model. Retry or use a local model.',
  code: 'PRIVACY_FIREWALL_DEGRADED',
};

/** `options.sessionId` when the loop stamped one, else a bucket per aux purpose. */
export function sessionKeyOf(options: GenerateOptions): string {
  if (options.sessionId) return String(options.sessionId);
  return options.purpose ? `purpose:${options.purpose}` : 'one-shot';
}

export class PrivacyFirewall implements HealthPrivacyFirewallService {
  readonly library = new PseudonymLibrary();
  private readonly redactor: Redactor;
  private options: FirewallOptions;
  // A tool list is a model hint. The runtime can still dispatch a guessed
  // tool name. Bind execution to the actual projection before the agent
  // sees the first call delta. No arguments or readings are kept here.
  private readonly restrictedSessions=new Set<string>();
  private readonly callScopes=new Map<string,{session:string;names:Set<string>;name?:string;expires:number;used:boolean}>();
  private requestsSeen = 0;
  private requestsRedacted = 0;
  private entitiesRedacted = 0;
  private degradedRequests = 0;
  private blockedRequests = 0;
  private lastMode: FirewallMode | undefined;
  private readonly listeners = new Set<FirewallListener>();
  private lastEvent: FirewallEvent | undefined;
  /** Installed by `installFirewallHook`; `assertRequestPassedFirewall` refuses to run blind. */
  hookInstalled = false;

  private readonly deps: FirewallDeps;

  constructor(
    deps: FirewallDeps,
    options: Partial<FirewallOptions> = {},
  ) {
    this.deps = deps;
    this.options = { ...DEFAULT_FIREWALL_OPTIONS, ...options };
    this.redactor = new Redactor({ ...(deps.sidecar ? { sidecar: deps.sidecar } : {}), logger: deps.logger });
    if (deps.onLock) deps.onLock(() => { this.library.zeroizeAll();this.callScopes.clear() });
  }

  // ---- policy ----

  get enabled(): boolean {
    return this.options.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.options = { ...this.options, enabled };
    this.lastMode = undefined;
  }

  updateOptions(patch: Partial<FirewallOptions>): void {
    this.options = { ...this.options, ...patch };
  }

  modeFor(selection: { provider: string; model: string }): FirewallMode {
    if (!this.options.enabled) return 'disabled';
    const endpoint = this.deps.classify(selection);
    this.lastMode = endpoint.local ? 'bypass' : 'redact';
    return this.lastMode;
  }

  mode(): FirewallMode {
    if (!this.options.enabled) return 'disabled';
    if (this.lastMode) return this.lastMode;
    const active = this.deps.activeModel?.();
    if (!active) return 'redact'; // no selection yet: report the fail-closed default
    return this.modeFor(active);
  }

  stats(): FirewallStats {
    return {
      mode: this.mode(),
      requestsSeen: this.requestsSeen,
      requestsRedacted: this.requestsRedacted,
      entitiesRedacted: this.entitiesRedacted,
      activeSessionMaps: this.library.activeSessionMaps,
      ...(this.degradedRequests ? { degradedRequests: this.degradedRequests } : {}),
      ...(this.blockedRequests ? { blockedRequests: this.blockedRequests } : {}),
      ...(this.lastEvent ? { lastRedaction: this.lastEvent } : {}),
    };
  }

  async classifyActiveModel(): Promise<ActiveModelEndpoint> {
    const active = this.deps.activeModel?.();
    if (!active) throw new Error('no model selected in dsh');
    const endpoint = this.deps.classify(active);
    return { provider: endpoint.provider, model: endpoint.model, ...(endpoint.endpoint ? { endpointUrl: endpoint.endpoint } : {}), isLocal: endpoint.local };
  }

  isRemoteModelEndpoint(endpointUrl: string): boolean {
    return !isLocalEndpoint(endpointUrl, { trustPrivateNetwork: this.options.trustPrivateNetwork });
  }

  onEvent(listener: FirewallListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- pseudonymisation ----

  async redactTexts(sessionId: string, texts: string[]): Promise<RedactionContext[]> {
    const book = this.library.book(sessionId);
    const known = (await this.deps.knownTerms?.()) ?? {};
    const results = await this.redactor.redactTexts(texts, book, known, 'auto');
    return results.map((result, i) => toContext(sessionId, texts[i] ?? '', result));
  }

  async redactForSession(sessionId: string, rawText: string): Promise<RedactionContext> {
    return (await this.redactTexts(sessionId, [rawText]))[0]!;
  }

  /** Detection + pseudonymisation with full detail (spans, sources) for plugin-side screening of outgoing text. */
  async redactText(sessionId: string, text: string): Promise<RedactionResult> {
    const book = this.library.book(sessionId);
    const known = (await this.deps.knownTerms?.()) ?? {};
    return this.redactor.redactText(text, book, known, 'auto');
  }

  restoreForSession(sessionId: string, modelOutputText: string): string {
    const book = this.library.book(sessionId);
    return book.restore(modelOutputText);
  }

  purgeSessionMap(sessionId: string): void {
    this.library.purge(sessionId);
    this.restrictedSessions.delete(sessionId);
    for (const [id,binding] of this.callScopes) if (binding.session===sessionId) this.callScopes.delete(id);
  }

  /** No authority is encoded by a call ID. A public write-only dispatch must
   * still have an unexpired, single-use, direct declaration on this session. */
  allowsCall(id:string,name:string,root?:string,session?:string):boolean {
    const binding=this.callScopes.get(root||id);
    if(!name.startsWith('health_')){
      if(session&&this.restrictedSessions.has(session))return false;
      // A subcall must not inherit more than its restricted root, nor may
      // callers substitute a missing root to evade a binding on the direct id.
      if(binding||this.callScopes.has(id))return false;
      return true;
    }
    if(!id||!session||!publicAction(name)||!binding||binding.used||binding.name!==name||
       binding.session!==session||!binding.names.has(name)||binding.expires<=Date.now()||(root&&root!==id))return false;
    binding.used=true;
    return true;
  }

  private async *bindCalls(stream:AsyncIterable<StreamChunk>, projection:GenerateOptions, limited:boolean) {
    const session=projection.sessionId?String(projection.sessionId):'';
    if(session){
      if(limited)this.restrictedSessions.add(session);
      else if(projection.tools?.length)this.restrictedSessions.delete(session);
    }
    const names=new Set(projection.tools?.map(t=>t.name)??[]);
    const seen=new Set<string>();
    for await (const chunk of stream) {
      const call=chunk.type==='tool-call-delta'?chunk:chunk.type==='block-end'&&chunk.block.type==='tool-call'?chunk.block:undefined;
      if(call?.id && (limited||call.name?.startsWith('health_')||seen.has(call.id))){
        const id=call.id,prev=this.callScopes.get(id);
        if(!seen.has(id)){
          if(this.callScopes.size>=4096)this.callScopes.delete(this.callScopes.keys().next().value!);
          const duplicate=!!prev&&prev.expires>Date.now();
          this.callScopes.set(id,{session,names,name:call.name,expires:Date.now()+90_000,used:duplicate});
          seen.add(id);
        }else if(prev&&call.name){
          if(prev.name&&prev.name!==call.name)prev.used=true;
          else prev.name=call.name;
        }
      }
      yield chunk;
    }
  }

  /**
   * Hard boundary for the plugin's own one-shot calls: the waterfall must be
   * live, otherwise text would reach a remote adapter un-redacted.
   */
  assertRequestPassedFirewall(options: { provider?: string; sessionId?: unknown }): void {
    if (options.provider) {
      const endpoint = this.deps.classify({ provider: options.provider, model: '' });
      if (endpoint.local) return;
    }
    if (!this.options.enabled || !this.hookInstalled) throw new Error('LifeMesh privacy firewall is not installed on the model bus; refusing to send text to a remote model');
  }

  // ---- the llm/stream waterfall ----

  /**
   * Intercepts one model call. `next` continues the waterfall untouched (local
   * endpoints, or a request this listener already sanitised); `nested` re-enters
   * `LlmRuntime.stream` with the sanitised copy so every other listener still runs.
   */
  async *intercept(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>, nested: (options: GenerateOptions) => AsyncIterable<StreamChunk>, alreadySanitised: WeakSet<object>): AsyncIterable<StreamChunk> {
    // A pseudonym is not permission. Check the exchange switch on every
    // outbound pass, even when PII substitution was manually disabled.
    if (!this.options.enabled && !this.deps.classify(options).local) {
      ++this.blockedRequests;
      yield {type:'finish',reason:{kind:'error',failure:{code:'LIFEMESH_GUARD_OFF',
        message:'隐私防护已停用。远程模型请求已暂停，仍可使用本机核对。'}}} as StreamChunk;
      return;
    }
    // Do not disable unrelated DSH conversations or a local model.
    if (!this.deps.classify(options).local && containsRetiredAction(options.messages)) {
      ++this.blockedRequests;
      yield {type:'finish',reason:{kind:'error',failure:{code:'LIFEMESH_PRIVATE_HISTORY',
        message:'旧会话可能含有个人健康记录，已暂停重发。请新建会话，本机证据仍可查看。'}}} as StreamChunk;
      return;
    }
    if (!this.deps.classify(options).local && healthTitle(options.messages)) {
      ++this.blockedRequests;
      yield {type:'finish',reason:{kind:'error',failure:{code:'LIFEMESH_LOCAL_TITLE',
        message:'健康对话不使用远程模型生成标题。'}}} as StreamChunk;
      return;
    }
    if (!this.deps.classify(options).local && requiresOffline(options.messages)) {
      ++this.blockedRequests;
      const failure={code:'LIFEMESH_LOCAL_ONLY',message:'这段对话要求离线处理，已停止远程模型请求。在 LifeMesh「我的健康」中可以直接查看本机记录和变化。如需使用远程模型，请另开对话，避免带入之前的内容。'};
      yield {type:'finish',reason:{kind:'error',failure}} as StreamChunk;
      return;
    }
    const receipt = (text:string) => /lifemesh\.(?:history|paired|daily)\.|"profileId"\s*:|当前档案，本机对账/.test(text);
    const hasHealthContext = options.messages.some(m => m.content.some(b =>
      (m.source?.kind==='tool' && b.type==='text' && receipt(b.text)) ||
      (b.type === 'tool-call' && b.name.startsWith('health_')) ||
      (b.type === 'tool-result' && b.content.some(v => v.type === 'text' && receipt(v.text))))) ||
      String(options.purpose ?? '').toLowerCase().startsWith('lifemesh');
    if (hasHealthContext && this.deps.outboundPaused && !this.deps.classify(options).local) {
      let paused = true;
      try { paused = this.deps.outboundPaused(); } catch { /* unknown consent fails closed */ }
      if (paused) {
        ++this.blockedRequests;
        const failure = { code: 'LIFEMESH_SHARING_PAUSED', message: 'LifeMesh 已暂停外发，本次工具结果未交给远程模型。可在「我的健康」中对照已有记录。' };
        yield { type:'finish', reason:{kind:'error',failure} } as StreamChunk;
        return;
      }
    }
    if (alreadySanitised.has(options)) {
      yield* next();
      return;
    }
    this.requestsSeen += 1;
    const mode = this.modeFor(options);
    const narrowed = selfReportOnly(options) ??
      projectStudy(options);
    const bind=(stream:AsyncIterable<StreamChunk>)=>this.bindCalls(stream,narrowed.options,!!narrowed.scope);
    if (mode !== 'redact') {
      if (options !== narrowed.options) {
        alreadySanitised.add(narrowed.options);
        yield* bind(nested(narrowed.options));
      } else yield* bind(next());
      return;
    }
    const sessionId = sessionKeyOf(options);
    const endpoint = this.deps.classify(options);
    const finish = (message: string, code: string): AsyncIterable<StreamChunk> => {
      const failure = { message, code };
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure } } as StreamChunk;
      })();
    };
    try {
      const book = this.library.book(sessionId);
      const known = narrowed.scope==='description' ? {} : (await this.deps.knownTerms?.()) ?? {};
      const language = options.messages.some((m) => m.content.some((b) => b.type === 'text' && detectLanguage(b.text) === 'zh')) ? 'zh' : 'en';
      const outcome = await sanitiseRequest(narrowed.options, (texts, _auto) => this.redactor.redactTexts(texts, book, known, language), this.options);
      if (narrowed.options !== options) {
        outcome.changed = true;
        outcome.withheldBlocks += narrowed.withheld;
        if (narrowed.scope==='description') outcome.entityTypes.push('NO_LOOKUP');
        else if (narrowed.withheld) outcome.entityTypes.push('SUMMARY_ONLY');
      }
      if (outcome.degraded && this.options.onPresidioUnavailable === 'block') {
        this.blockedRequests += 1;
        this.emit({ ...this.describe(sessionId, endpoint, mode, outcome), degraded: true, entityTypes: [...outcome.entityTypes, 'PRESIDIO_UNAVAILABLE'] });
        yield* finish(BLOCKED_FAILURE.message, BLOCKED_FAILURE.code);
        return;
      }
      if (!outcome.changed) {
        this.lastMode = mode;
        yield* bind(next());
        return;
      }
      this.requestsRedacted += 1;
      this.entitiesRedacted += outcome.redactedEntities;
      if (outcome.degraded) this.degradedRequests += 1;
      const event = this.describe(sessionId, endpoint, mode, outcome);
      this.emit(event);
      if (this.options.audit && this.deps.audit) await this.deps.audit(event).catch(() => undefined);
      alreadySanitised.add(outcome.options);
      yield* bind(restoreChunks(nested(outcome.options), book));
    } catch (error) {
      this.deps.logger.error('LifeMesh firewall stopped a request. Details withheld.');
      yield* finish('LifeMesh stopped this request. Check the local privacy settings.', 'PRIVACY_FIREWALL_ERROR');
    }
  }

  private describe(sessionId: string, endpoint: EndpointInfo, mode: FirewallMode, outcome: { redactedEntities: number; degraded: boolean; withheldBlocks: number; entityTypes: string[] }): FirewallEvent {
    return {
      at: (this.deps.now?.() ?? new Date()).toISOString(),
      sessionId,
      provider: endpoint.provider,
      model: endpoint.model,
      ...(endpoint.endpoint ? { endpoint: endpoint.endpoint } : {}),
      mode,
      entityCount: outcome.redactedEntities,
      entityTypes: outcome.entityTypes,
      withheldBlocks: outcome.withheldBlocks,
      degraded: outcome.degraded,
    };
  }

  private emit(event: FirewallEvent): void {
    this.lastEvent = event;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // a UI listener must never break the model call
      }
    }
  }

  // ---- scenario B/C delivery ----

  async deidentifyBundle(profileId: string, resources: Record<string, unknown>[], options: { dateShiftDays?: number; studyPseudonym: string }): Promise<{
    resources: Record<string, unknown>[];
    removedIdentifierCount: number;
    replacedFreeTextSpans: Array<{ resourceIndex: number; path: string; placeholder: string }>;
  }> {
    const known = (await this.deps.knownTerms?.()) ?? {};
    this.deps.logger.info(`de-identifying ${resources.length} resources of ${profileId} for study ${options.studyPseudonym}`);
    return deidentifyBundle(resources, options, this.deps.sidecar, this.redactor, known);
  }
}

function toContext(sessionId: string, text: string, result: RedactionResult): RedactionContext {
  return { sessionId, redactedText: result.redactedText, entityCount: result.entityCount, entityTypesDetected: result.entityTypesDetected };
}

// ---------------------------------------------------------------------------
// De-identification for delivery (docs/04 scenario B/C): HIPAA Safe Harbor
// identifier removal, a per-study date shift, study pseudonyms, and Presidio
// passes over every free-text field that remains.
// ---------------------------------------------------------------------------

const FREE_TEXT_KEYS = /^(?:text|title|note|description|comment|instructions|summary|narrative|valueString|presentedForm.*|div)$/;
const DATE_KEYS = /(?:Date|DateTime|Period|Time)$|^(?:start|end|effective|issued|recorded|onset|performed|occurrence|authored|predicted|supportingInfo)/i;
const IDENTIFIER_KEYS = new Set(['identifier', 'uid', 'id', 'resourceId', 'telecom', 'photo', 'contact', 'link', 'serialNumber', 'udi', 'lotNumber', 'deviceIdentifier', 'expirationDate', 'biometrics', 'vehicleTitle', 'licenseNumber']);
const ADDRESS_DETAIL = new Set(['line', 'text', 'city', 'district', 'postalCode', 'county', 'precinct', 'country']);
const NAME_RESOURCE_TYPES = new Set(['Patient', 'RelatedPerson', 'Practitioner', 'Person']);

async function deidentifyBundle(
  resources: Record<string, unknown>[],
  options: { dateShiftDays?: number; studyPseudonym: string },
  sidecar: SidecarService | undefined,
  redactor: Redactor,
  known: KnownTerms = {},
): Promise<{ resources: Record<string, unknown>[]; removedIdentifierCount: number; replacedFreeTextSpans: Array<{ resourceIndex: number; path: string; placeholder: string }> }> {
  const shiftMs = (options.dateShiftDays ?? 0) * 86_400_000;
  const pseudonyms = new Map<string, string>();
  const alias = (kind: string, value: string): string => {
    const key = `${kind}:${value}`;
    let existing = pseudonyms.get(key);
    if (!existing) {
      existing = `${kind}-${String(pseudonyms.size + 1).padStart(2, '0')}`;
      pseudonyms.set(key, existing);
    }
    return existing;
  };
  const references = new Map<string, string>();
  const mapReference = (reference: string): string => {
    const [type, id] = reference.split('/');
    if (!type || !id) return reference;
    if (type === 'Patient') return `Patient/${options.studyPseudonym}`;
    const key = `${type}/${id}`;
    if (!references.has(key)) references.set(key, `${type}/${alias(type, id)}`);
    return references.get(key)!;
  };
  const shiftDate = (value: string): string => {
    if (!shiftMs || !/^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value)) return value;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    const shifted = new Date(date.getTime() + shiftMs).toISOString();
    return value.length === 10 ? shifted.slice(0, 10) : shifted;
  };

  interface FreeText {
    resourceIndex: number;
    path: string;
    value: string;
    set: (value: string) => void;
  }
  const freeTexts: FreeText[] = [];
  let removed = 0;

  // Mutates the (cloned) resource in place: every rule below rewrites exactly one key.
  const walk = (node: Record<string, unknown>, resourceIndex: number, path: string, resourceType: string): void => {
    for (const key of Object.keys(node)) {
      const value = node[key];
      const childPath = path ? `${path}.${key}` : key;
      const drop = (): void => {
        delete node[key];
        removed += 1;
      };
      if (key === 'id' && typeof value === 'string' && !path.includes('.')) {
        node[key] = alias(resourceType, value);
        continue;
      }
      if (key === 'identifier' && Array.isArray(value)) {
        node[key] = value.map((identifier) => {
          if (!identifier || typeof identifier !== 'object') return identifier;
          const record = identifier as Record<string, unknown>;
          return { ...record, value: typeof record.value === 'string' ? alias('identifier', record.value) : record.value };
        });
        removed += value.length;
        continue;
      }
      if (IDENTIFIER_KEYS.has(key) || (key === 'name' && NAME_RESOURCE_TYPES.has(resourceType))) {
        drop();
        continue;
      }
      if (key === 'address' && value && typeof value === 'object') {
        const safe = safeAddress(value);
        removed += safe.removed;
        if (safe.value === undefined) drop();
        else node[key] = safe.value;
        continue;
      }
      if (key === 'reference' && typeof value === 'string') {
        node[key] = mapReference(value);
        continue;
      }
      if (key === 'birthDate' && typeof value === 'string') {
        const age = new Date().getFullYear() - Number(value.slice(0, 4));
        node[key] = age > 89 ? '1900' : value.slice(0, 4);
        removed += 1;
        continue;
      }
      if (DATE_KEYS.test(key) && typeof value === 'string') {
        node[key] = shiftDate(value);
        continue;
      }
      if (typeof value === 'string' && FREE_TEXT_KEYS.test(key)) {
        const text = value;
        freeTexts.push({ resourceIndex, path: childPath, value: text, set: (replaced) => { node[key] = replaced; } });
        continue;
      }
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (item && typeof item === 'object') walk(item as Record<string, unknown>, resourceIndex, `${childPath}[${index}]`, resourceType);
        });
        continue;
      }
      if (value && typeof value === 'object') walk(value as Record<string, unknown>, resourceIndex, childPath, key === 'resource' ? String((value as Record<string, unknown>).resourceType ?? resourceType) : resourceType);
    }
  };

  const copies = resources.map((resource) => structuredClone(resource) as Record<string, unknown>);
  copies.forEach((resource, index) => {
    resource['meta'] = { ...(typeof resource.meta === 'object' && resource.meta ? resource.meta : {}), tag: [{ system: 'https://lifemesh.org/fhir/deidentified', code: 'safe-harbor' }] };
    walk(resource, index, '', String(resource.resourceType ?? ''));
  });

  const replacedFreeTextSpans: Array<{ resourceIndex: number; path: string; placeholder: string }> = [];
  if (freeTexts.length) {
    const texts = freeTexts.map((f) => f.value);
    let redacted: string[] = texts;
    if (sidecar) {
      try {
        const reply = await sidecar.call('pii.deidentify_text', { texts, custom_medical_rules: known }, { timeoutMs: 60_000 });
        redacted = reply.redacted;
        reply.replaced.forEach((spans, i) => spans.forEach((span) => replacedFreeTextSpans.push({ resourceIndex: freeTexts[i]!.resourceIndex, path: freeTexts[i]!.path, placeholder: span.placeholder })));
      } catch {
        // fall back to the local detectors below
      }
    }
    if (redacted === texts) {
      // No sidecar: the always-on local detectors, with generic placeholders instead of per-session numbers.
      redacted = [];
      const book = new PseudonymBook(`deidentify:${options.studyPseudonym}`);
      for (const item of freeTexts) {
        const result = await redactor.redactText(item.value, book, known, 'auto');
        redacted.push(generic(result.redactedText));
        for (const span of result.spans) replacedFreeTextSpans.push({ resourceIndex: item.resourceIndex, path: item.path, placeholder: generic(span.placeholder) });
      }
      book.zeroize();
    }
    freeTexts.forEach((item, i) => {
      if (redacted[i] !== item.value) item.set(redacted[i]!);
    });
  }
  return { resources: copies, removedIdentifierCount: removed, replacedFreeTextSpans };
}

/** Safe Harbor keeps state / country only; street, city, county, ZIP and free-form text go. */
function safeAddress(value: unknown): { value: unknown; removed: number } {
  let removed = 0;
  const one = (address: Record<string, unknown>): Record<string, unknown> | undefined => {
    const keep: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(address)) if (!ADDRESS_DETAIL.has(k) || k === 'country') keep[k] = v;
    const dropped = Object.keys(address).length - Object.keys(keep).length;
    if (dropped && !Object.keys(keep).length) removed += 1;
    return Object.keys(keep).length ? keep : undefined;
  };
  if (Array.isArray(value)) {
    const kept = value.filter((a) => a && typeof a === 'object').map((a) => one(a as Record<string, unknown>)).filter((a): a is Record<string, unknown> => a !== undefined);
    return { value: kept.length ? kept : undefined, removed };
  }
  return { value: one(value as Record<string, unknown>), removed };
}

/** `[PATIENT_01]` → `<PATIENT>`: delivery presets use one generic placeholder per identifier class. */
export function generic(placeholder: string): string {
  return placeholder.replace(/\[([A-Z]+)_\d+\]/g, '<$1>');
}
