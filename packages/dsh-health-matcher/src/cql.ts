/**
 * Stage 1 clinical screening on the real HL7 CQL engine (docs/03 §4.1 step 1; docs/05 §6 DoS row).
 *
 * `cql-execution` + `cql-exec-fhir` evaluate a demand's ELM library against the profile's in-memory
 * FHIR Bundle. Three things make this safe to run on a stranger's signed query:
 *   • the library is size-checked first (≤ 5000 nodes, depth ≤ 64 — the relay's own budget);
 *   • it executes in a worker thread behind a hard 500 ms fuse: a runaway library is terminated, not awaited;
 *   • the engine's three-valued logic is surfaced — `true` / `false` / `null` become PASS / FAIL /
 *     INDETERMINATE — and a `false` that is only caused by data the record lacks (a lab never measured,
 *     a value recorded in another unit) is INDETERMINATE rather than a mismatch.
 */
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

export type TriState = 'PASS' | 'FAIL' | 'INDETERMINATE';
export type Elm = Record<string, unknown>;

export const ELM_LIMITS = { nodes: 5000, maxDepth: 64 } as const;
/** docs/05 §6: one demand's Stage 1 execution is fused at 500 ms. */
export const STAGE1_TIMEOUT_MS = 500;

/** Visits every ELM node (an object with a string `type`) below `root`; `depth` counts ELM nodes. */
export function walkElm(root: unknown, visit: (node: Elm, depth: number) => void, depth = 0): void {
  if (!root || typeof root !== 'object') return;
  if (Array.isArray(root)) {
    for (const item of root) walkElm(item, visit, depth);
    return;
  }
  const record = root as Elm;
  const isNode = typeof record['type'] === 'string';
  if (isNode) visit(record, depth);
  for (const [key, value] of Object.entries(record)) {
    if (key === 'type' || !value || typeof value !== 'object') continue;
    walkElm(value, visit, isNode ? depth + 1 : depth);
  }
}

export function elmBudget(elm: unknown): { nodes: number; maxDepth: number } {
  let nodes = 0;
  let maxDepth = 0;
  walkElm(elm, (_node, depth) => {
    nodes += 1;
    maxDepth = Math.max(maxDepth, depth);
  });
  return { nodes, maxDepth };
}

export interface FhirBundle {
  resourceType: 'Bundle';
  type: 'collection';
  entry: Array<{ resource: Record<string, unknown> }>;
}

export interface StatementVerdict {
  name: string;
  role: 'inclusion' | 'exclusion';
  tri: TriState;
  /** The engine's raw result: `null` is CQL's unknown. */
  value: boolean | null;
  reason?: string;
  /** Bundle entry indexes of the resources that satisfied the statement (evidence for Stage 2). */
  matchedEntries: number[];
}

export interface CqlEvaluation {
  verdict: TriState;
  statements: StatementVerdict[];
  ageYears: number | null;
  durationMs: number;
  /** The fuse blew: the library did not finish inside the limit and was terminated. */
  timedOut: boolean;
  unavailable?: boolean;
  error?: string;
}

type FhirResource = Record<string, unknown>;
type CodeSpec = { system?: string; code: string };
interface RetrieveSpec {
  resource: string;
  codeProperty: string;
  codes: CodeSpec[];
}

interface Statement {
  name: string;
  context: string;
  expression: Elm;
}

const AGGREGATES = new Set(['MeetsInclusionCriteria', 'MeetsExclusionCriteria', 'MeetsAllCriteria']);

function libraryOf(elm: Elm): Elm {
  return (elm['library'] as Elm | undefined) ?? {};
}

export function statementsOf(elm: Elm): Statement[] {
  const defs = (libraryOf(elm)['statements'] as { def?: unknown } | undefined)?.['def'];
  if (!Array.isArray(defs)) return [];
  return defs.flatMap((def) => {
    const record = def as Elm;
    const expression = record['expression'];
    return typeof record['name'] === 'string' && expression && typeof expression === 'object' ? [{ name: record['name'], context: String(record['context'] ?? ''), expression: expression as Elm }] : [];
  });
}

function codeSystems(elm: Elm): Map<string, string> {
  const defs = (libraryOf(elm)['codeSystems'] as { def?: unknown } | undefined)?.['def'];
  const map = new Map<string, string>();
  if (Array.isArray(defs)) for (const def of defs as Elm[]) if (typeof def['name'] === 'string' && typeof def['id'] === 'string') map.set(def['name'], def['id']);
  return map;
}

function retrievesOf(expression: Elm, systems: Map<string, string>): RetrieveSpec[] {
  const out: RetrieveSpec[] = [];
  walkElm(expression, (node) => {
    if (node['type'] !== 'Retrieve') return;
    const codesNode = node['codes'] as Elm | undefined;
    const items = Array.isArray(codesNode?.['element']) ? (codesNode!['element'] as Elm[]) : Array.isArray(codesNode?.['operand']) ? (codesNode!['operand'] as Elm[]) : [];
    out.push({
      resource: String(node['dataType'] ?? '').replace(/^\{[^}]*\}/, ''),
      codeProperty: String(node['codeProperty'] ?? 'code'),
      codes: items.filter((item) => item['type'] === 'Code').map((item) => {
        const system = item['system'];
        const name = typeof system === 'string' ? system : String((system as Elm | undefined)?.['name'] ?? '');
        return { ...(systems.get(name) ? { system: systems.get(name)! } : {}), code: String(item['code'] ?? '') };
      }),
    });
  });
  return out;
}

function referencedNames(expression: Elm): string[] {
  const names: string[] = [];
  walkElm(expression, (node) => {
    if ((node['type'] === 'ExpressionRef' || node['type'] === 'ExpressionDefinitionRef') && typeof node['name'] === 'string') names.push(node['name']);
  });
  return names;
}

function literals(expression: Elm, type: string): Array<string | number | boolean> {
  const out: Array<string | number | boolean> = [];
  walkElm(expression, (node) => {
    if (node['type'] !== 'Literal') return;
    const valueType = String(node['valueType'] ?? '').replace(/^\{[^}]*\}/, '');
    if (valueType === type) out.push(node['value'] as string | number | boolean);
  });
  return out;
}

/** Which statements are inclusion and which are exclusion requirements. */
export function rolesOf(statements: Statement[]): { inclusion: Set<string>; exclusion: Set<string> } {
  const byName = new Map(statements.map((statement) => [statement.name, statement]));
  const exclusionRefs = byName.get('MeetsExclusionCriteria')?.expression;
  const inclusionRefs = byName.get('MeetsInclusionCriteria')?.expression;
  const exclusion = new Set(exclusionRefs ? referencedNames(exclusionRefs) : []);
  const inclusion = new Set(inclusionRefs ? referencedNames(inclusionRefs) : statements.filter((s) => s.name !== 'Patient' && !AGGREGATES.has(s.name) && !exclusion.has(s.name)).map((s) => s.name));
  return { inclusion, exclusion };
}

const codeBearer = (resource: FhirResource, codeProperty: string): Array<{ system?: string; code?: string }> => {
  const concept = resource[codeProperty];
  const concepts = Array.isArray(concept) ? (concept as FhirResource[]) : concept && typeof concept === 'object' ? [concept as FhirResource] : [];
  return concepts.flatMap((c) => (Array.isArray(c['coding']) ? (c['coding'] as FhirResource[]) : []).map((coding) => ({ system: typeof coding['system'] === 'string' ? coding['system'] : undefined, code: typeof coding['code'] === 'string' ? coding['code'] : undefined })));
};

const carriesAny = (resource: FhirResource, spec: RetrieveSpec): boolean => {
  if (!spec.codes.length) return true;
  return codeBearer(resource, spec.codeProperty).some((coding) => spec.codes.some((code) => (code.system ? coding.system === code.system : true) && coding.code === code.code));
};

interface LabBound {
  min?: number;
  max?: number;
  unit?: string;
}

/** The range a `LabInRange_*` statement asks for, read from its comparison literals. */
function labBound(expression: Elm): LabBound | undefined {
  let bound: LabBound | undefined;
  walkElm(expression, (node) => {
    const reads = (path: string): boolean => {
      let found = false;
      walkElm(node, (child) => {
        if (child['type'] === 'Property' && child['path'] === path) found = true;
      });
      return found;
    };
    const numeric = literals(node, 'Decimal')
      .concat(literals(node, 'Integer'))
      .map(Number)
      .filter((value) => Number.isFinite(value));
    if (node['type'] === 'GreaterOrEqual' && reads('valueQuantity.value.value')) bound = { ...bound, min: numeric[0] };
    if (node['type'] === 'LessOrEqual' && reads('valueQuantity.value.value')) bound = { ...bound, max: numeric[0] };
    if (node['type'] === 'Equivalent' && reads('valueQuantity.unit.value')) bound = { ...bound, unit: String(literals(node, 'String')[0] ?? '') || undefined };
  });
  return bound;
}

/** The needle a text-matching condition statement looks for (the pattern of its PositionOf). */
function textNeedle(expression: Elm): string | undefined {
  let needle: string | undefined;
  walkElm(expression, (node) => {
    if (node['type'] === 'PositionOf') {
      const pattern = node['pattern'] as Elm | undefined;
      if (typeof pattern?.['value'] === 'string' && pattern['value'] !== '') needle = pattern['value'];
    }
  });
  return needle?.toLowerCase();
}

function entriesOf(bundle: FhirBundle, resource: string): number[] {
  return bundle.entry.flatMap((entry, index) => (entry.resource['resourceType'] === resource ? [index] : []));
}

const numericValue = (resource: FhirResource): number | undefined => {
  const quantity = resource['valueQuantity'] as FhirResource | undefined;
  return quantity && typeof quantity['value'] === 'number' && Number.isFinite(quantity['value']) ? quantity['value'] : undefined;
};
const unitOf = (resource: FhirResource): string | undefined => {
  const quantity = resource['valueQuantity'] as FhirResource | undefined;
  return typeof quantity?.['unit'] === 'string' ? quantity['unit'] : typeof quantity?.['code'] === 'string' ? quantity['code'] : undefined;
};

type Role = 'inclusion' | 'exclusion';

/** Every expression reachable from a statement, following named references. */
function closure(statement: Statement, byName: Map<string, Statement>): Elm[] {
  const seen = new Set<string>([statement.name]);
  const queue: Elm[] = [statement.expression];
  const out: Elm[] = [];
  while (queue.length) {
    const expression = queue.shift()!;
    out.push(expression);
    for (const name of referencedNames(expression)) {
      if (seen.has(name)) continue;
      seen.add(name);
      const target = byName.get(name);
      if (target) queue.push(target.expression);
    }
  }
  return out;
}

/**
 * Why a statement came out the way it did, and which resources back a satisfied requirement. The
 * shapes are the ones `buildElmLibrary` emits; anything else gets the plain reading.
 *
 * `tri` is the verdict on the *requirement*: an inclusion is PASS when the record shows it, an
 * exclusion is PASS when the record shows nothing of it. Inclusions need positive evidence, so an
 * inclusion the record cannot answer is INDETERMINATE (a lab never measured, a value in another unit,
 * a condition type the record has none of); an exclusion needs positive evidence to fail.
 */
function explain(statement: Statement, role: Role, value: boolean | null, bundle: FhirBundle, systems: Map<string, string>, byName: Map<string, Statement>): { tri: TriState; reason?: string; matchedEntries: number[] } {
  const reachable = closure(statement, byName);
  const reads = (path: string): boolean => reachable.some((expression) => {
    let found = false;
    walkElm(expression, (node) => {
      if (node['type'] === 'Property' && String(node['path']) === path) found = true;
    });
    return found;
  });
  // CQL Equivalent(null, knownValue) returns false. Missing evidence still cannot exclude a subject.
  const patient = bundle.entry.find((entry) => entry.resource['resourceType'] === 'Patient')?.resource;
  if (reads('birthDate.value') && typeof patient?.['birthDate'] !== 'string') return { tri: 'INDETERMINATE', reason: '档案缺少出生日期，无法计算年龄', matchedEntries: [] };
  if (reads('gender.value') && !['male', 'female', 'other'].includes(String(patient?.['gender']))) return { tri: 'INDETERMINATE', reason: '档案缺少性别', matchedEntries: [] };
  if (value === null) {
    return { tri: 'INDETERMINATE', reason: '结果未知：评估所需的记录不完整', matchedEntries: [] };
  }
  // An exclusion that is not shown to hold is satisfied, whatever the record lacks.
  if (role === 'exclusion') return { tri: value ? 'FAIL' : 'PASS', ...(value ? { reason: '命中排除条件' } : {}), matchedEntries: [] };

  const retrieves = reachable.flatMap((expression) => retrievesOf(expression, systems));
  if (retrieves.length === 0) return { tri: value ? 'PASS' : 'FAIL', ...(value ? {} : { reason: '不满足' }), matchedEntries: [] };

  let matched: number[] = [];
  const reasons: string[] = [];
  let indeterminate = false;
  for (const spec of retrieves) {
    const present = entriesOf(bundle, spec.resource);
    if (!present.length) {
      indeterminate = true;
      reasons.push(`档案中没有 ${spec.resource} 记录`);
      continue;
    }
    const coded = present.filter((index) => carriesAny(bundle.entry[index]!.resource, spec));
    const codeLabel = spec.codes.map((code) => code.code).join(', ');
    if (spec.codes.length && !coded.length) {
      indeterminate = true;
      if (spec.resource === 'Observation') {
        reasons.push(`未记录化验 ${codeLabel}`);
      } else reasons.push(`有 ${present.length} 条 ${spec.resource}，无一匹配 ${codeLabel}`);
      continue;
    }
    const candidates = spec.codes.length ? coded : present;
    const bound = spec.resource === 'Observation' ? reachable.map((expression) => labBound(expression)).find((found) => found !== undefined) : undefined;
    if (bound) {
      const inRange = candidates.filter((index) => {
        const resource = bundle.entry[index]!.resource;
        const valueHere = numericValue(resource);
        if (valueHere === undefined) return false;
        return (bound.min === undefined || valueHere >= bound.min) && (bound.max === undefined || valueHere <= bound.max) && (!bound.unit || unitOf(resource) === bound.unit);
      });
      matched = matched.concat(inRange);
      if (!value && !inRange.length) {
        const numeric = candidates.map(index => bundle.entry[index]!.resource).filter(resource => numericValue(resource) !== undefined);
        const comparable = numeric.filter(resource => !bound.unit || unitOf(resource) === bound.unit);
        if (!numeric.length) {
          indeterminate = true;
          reasons.push(`化验 ${codeLabel} 没有定量结果`);
        } else if (!comparable.length) {
          indeterminate = true;
          reasons.push(`化验 ${codeLabel} 的单位（${unitOf(numeric[0]!) ?? '未知'}）与需求（${bound.unit}）不同，无法换算比较`);
        } else {
          const shown = comparable.map(resource => `${numericValue(resource)}${unitOf(resource) ?? ''}`);
          reasons.push(`化验 ${codeLabel} 为 ${shown.slice(0, 3).join('、')}，不在 [${bound.min ?? '-∞'}, ${bound.max ?? '∞'}]${bound.unit ? ` ${bound.unit}` : ''}`);
        }
      }
      continue;
    }
    const needle = reachable.map((expression) => textNeedle(expression)).find((found) => found !== undefined);
    const hit = needle
      ? candidates.filter((index) => {
          const resource = bundle.entry[index]!.resource;
          return codeTexts(resource).some((text) => text.toLowerCase().includes(needle));
        })
      : candidates;
    matched = matched.concat(hit);
    if (!value && !hit.length) indeterminate = true;
    if (!value && !hit.length) reasons.push(needle ? `有 ${candidates.length} 条 ${spec.resource}，文字均不含“${needle}”` : `有 ${candidates.length} 条 ${spec.resource}，无一匹配`);
  }
  return { tri: value ? 'PASS' : indeterminate ? 'INDETERMINATE' : 'FAIL', ...(reasons.length ? { reason: reasons.join('；') } : {}), matchedEntries: [...new Set(matched)] };
}

/** The wording a condition carries: its own text, then the display of each coding. */
function codeTexts(resource: FhirResource): string[] {
  const code = resource['code'] as FhirResource | undefined;
  const codings = (code?.['coding'] as FhirResource[] | undefined) ?? [];
  return [code?.['text'], resource['text'], ...codings.map((coding) => coding['display'])].filter((text): text is string => typeof text === 'string');
}

/**
 * Turns the engine's raw values into per-statement requirement verdicts. The engine's `null` (CQL's
 * unknown) is INDETERMINATE, never a mismatch.
 */
export function triStateLibrary(elm: Elm, bundle: FhirBundle, values: Record<string, unknown>): StatementVerdict[] {
  const statements = statementsOf(elm);
  const byName = new Map(statements.map((statement) => [statement.name, statement]));
  const systems = codeSystems(elm);
  const { inclusion, exclusion } = rolesOf(statements);
  const verdicts: StatementVerdict[] = [];
  for (const statement of statements) {
    const role = exclusion.has(statement.name) ? 'exclusion' : inclusion.has(statement.name) ? 'inclusion' : undefined;
    if (!role || statement.context === 'Unfiltered') continue;
    const raw = values[statement.name];
    const value = typeof raw === 'boolean' ? raw : null;
    const explained = explain(statement, role, value, bundle, systems, byName);
    verdicts.push({ name: statement.name, role, tri: explained.tri, value, ...(explained.reason ? { reason: explained.reason } : {}), matchedEntries: explained.matchedEntries });
  }
  return verdicts;
}

/** One verdict for the demand: any violated requirement fails it, any unknown one leaves it open. */
export function overallVerdict(verdicts: StatementVerdict[]): TriState {
  if (!verdicts.length) return 'INDETERMINATE';
  if (verdicts.some((v) => v.tri === 'FAIL')) return 'FAIL';
  if (verdicts.some((v) => v.tri === 'INDETERMINATE')) return 'INDETERMINATE';
  return 'PASS';
}

// ---------------------------------------------------------------------------
// Execution in a worker thread behind a fuse
// ---------------------------------------------------------------------------

/** The worker: plain CommonJS, evaluated from a string so the plugin needs no extra file on disk. */
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const cql = require(workerData.cql);
const builder = require(workerData.builder);
const source = require(workerData.cqlfhir).PatientSource.FHIRv401();
const codeService = new cql.CodeService({});
const PRIMITIVE_TYPE_NAMES = new Set(['Integer', 'Decimal', 'Long', 'String', 'Boolean', 'Any', 'Void']);
function plain(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number(value);
  if (value.isUncertainty) return value.low === value.high ? plain(value.low) : { uncertainty: true };
  return { nonPrimitive: true };
}
parentPort.on('message', (message) => {
  const { id, elm, bundle, measurement } = message;
  (async () => {
    try {
      // The engine silently reads an unknown node type as null; a demand that uses one is refused instead.
      const unsupported = new Set();
      // A code system the library never defines makes every code compare unequal — a silent "no match".
      const libraryNode = elm && typeof elm.library === 'object' ? elm.library : elm;
      const definedSystems = new Set(((libraryNode && libraryNode.codeSystems && libraryNode.codeSystems.def) || []).map((definition) => definition && definition.name));
      const undefinedSystems = new Set();
      (function scan(node) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(scan); return; }
        if (typeof node.type === 'string' && !PRIMITIVE_TYPE_NAMES.has(node.type) && builder.build(node) === null) unsupported.add(node.type);
        if (node.type === 'CodeSystemRef' && typeof node.name === 'string' && !definedSystems.has(node.name)) undefinedSystems.add(node.name);
        for (const value of Object.values(node)) if (value && typeof value === 'object') scan(value);
      })(elm);
      if (unsupported.size) throw new Error('unsupported ELM node type(s): ' + Array.from(unsupported).join(', '));
      if (undefinedSystems.size) throw new Error('ELM references code system(s) the library does not define: ' + Array.from(undefinedSystems).join(', '));
      const library = new cql.Library(elm);
      source.reset();
      source.loadBundles([bundle]);
      const parameters = { MeasurementPeriod: new cql.Interval(cql.DateTime.fromJSDate(new Date(measurement.start)), true, cql.DateTime.fromJSDate(new Date(measurement.end)), false) };
      const executor = new cql.Executor(library, codeService, parameters);
      const results = await executor.exec(source);
      const values = {};
      for (const patient of Object.values(results.patientResults)) {
        for (const [name, value] of Object.entries(patient)) values[name] = plain(value);
      }
      parentPort.postMessage({ id, ok: true, values });
    } catch (error) {
      parentPort.postMessage({ id, ok: false, error: String((error && error.message) || error) });
    } finally { source.reset(); }
  })();
});
parentPort.postMessage({ready:true});
`;

interface EngineRequest {
  elm: Elm;
  bundle: FhirBundle;
  measurement: { start: string; end: string };
}

interface EngineResponse {
  id: number;
  ok: boolean;
  values?: Record<string, unknown>;
  error?: string;
  timedOut?: boolean;
}

const resolveModule = createRequire(import.meta.url).resolve;

/** Start of today and start of tomorrow in local time: the measurement period `AgeAtStart` reads. */
export function measurementPeriodToday(now = new Date()): { start: string; end: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(start.getTime() + 86_400_000);
  return { start: start.toISOString(), end: end.toISOString() };
}

/**
 * A warm worker thread that runs the CQL engine. One engine serves every demand; a library that
 * overruns the fuse gets the worker terminated and a fresh one is started for the next demand.
 */
export class CqlEngine {
  private worker?: Worker;
  private ready?: Promise<Worker>;
  private active?: { id: number; finish: (response: EngineResponse) => void };
  private queue: Promise<void> = Promise.resolve();
  private generation = 0;
  private seq = 0;
  private readonly timeoutMs: number;

  constructor(timeoutMs = STAGE1_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
  }

  async warm(): Promise<void> {
    await this.getWorker();
  }

  async dispose(): Promise<void> {
    this.generation++;
    const worker = this.worker;
    this.worker = undefined;
    this.ready = undefined;
    const active = this.active;
    active?.finish({id: active.id, ok:false, error:'engine disposed'});
    if (worker) await worker.terminate();
  }

  // One FHIR PatientSource must never be reset by a second profile during
  // executor.exec(). Queue jobs outside the per-library execution deadline.
  execute(request: EngineRequest): Promise<EngineResponse> {
    const generation = this.generation;
    const id = ++this.seq;
    const run = this.queue.then(async () => {
      const stopped = {id,ok:false,error:'engine disposed'};
      if (generation !== this.generation) return stopped;
      const worker = await this.getWorker();
      if (generation !== this.generation || worker !== this.worker) return stopped;
      return new Promise<EngineResponse>((resolve) => {
        const finish = (response: EngineResponse) => {
          clearTimeout(timer);
          this.active = undefined;
          worker.unref();
          resolve(response);
        };
        const timer = setTimeout(() => {
          this.worker = undefined;
          this.ready = undefined;
          void worker.terminate();
          finish({ id, ok: false, timedOut: true, error: `CQL execution exceeded ${this.timeoutMs} ms and was terminated` });
        }, this.timeoutMs);
        this.active = {id,finish};
        worker.ref();
        try { worker.postMessage({ id, ...request }); }
        catch { finish({ id, ok:false, error:'Unable to send CQL request' }); }
      });
    });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private getWorker(): Promise<Worker> {
    if (this.ready) return this.ready;
    const modules = { cql: resolveModule('cql-execution'), cqlfhir: resolveModule('cql-exec-fhir'), builder: resolveModule('cql-execution/lib/elm/builder.js') };
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: modules });
    this.worker = worker;
    // The Node 'online' event precedes module loading. Require an explicit
    // ready message, and keep an otherwise idle CLI alive until it arrives.
    this.ready = new Promise<Worker>((resolve, reject) => {
      const failed = (error: Error) => {
        clearTimeout(startup);
        reject(error);
        // A terminated worker may exit after its replacement started.
        if (worker !== this.worker) return;
        this.worker = undefined;
        this.ready = undefined;
        const active = this.active;
        active?.finish({ id: active.id, ok:false, error:error.message });
      };
      const startup = setTimeout(() => {
        failed(new Error('CQL worker initialization timed out'));
        void worker.terminate();
      }, 15_000);
      worker.on('message', (message: EngineResponse | {ready:true}) => {
        if (worker !== this.worker) return;
        if ('ready' in message) {
          clearTimeout(startup);
          worker.unref();
          resolve(worker);
        } else if (message.id === this.active?.id) this.active.finish(message);
      });
      worker.once('error',failed);
      worker.once('exit',() => failed(new Error('CQL engine worker exited')));
    });
    return this.ready;
  }
}

export interface EvaluateOptions {
  engine: CqlEngine;
  /** "Now": the measurement period is the local day containing it. */
  now?: Date;
}

/**
 * A FHIR `date` may be partial. When only the year (or year-month) of birth is known, the earliest and
 * latest possible birth dates bracket the age: both inside the band is a PASS, both outside a FAIL, and
 * a bracket that straddles a bound stays INDETERMINATE rather than guessing a birthday.
 */
export function partialDateBounds(partial: string): { earliest: string; latest: string } | undefined {
  const year = /^(\d{4})$/.exec(partial);
  if (year) return { earliest: `${year[1]}-01-01`, latest: `${year[1]}-12-31` };
  const month = /^(\d{4})-(\d{2})$/.exec(partial);
  if (month && Number(month[2]) >= 1 && Number(month[2]) <= 12) {
    const last = new Date(Date.UTC(Number(month[1]), Number(month[2]), 0)).getUTCDate();
    return { earliest: `${month[1]}-${month[2]}-01`, latest: `${month[1]}-${month[2]}-${String(last).padStart(2, '0')}` };
  }
  return undefined;
}

function withBirthDate(bundle: FhirBundle, birthDate: string): FhirBundle {
  return { ...bundle, entry: bundle.entry.map((entry) => (entry.resource['resourceType'] === 'Patient' ? { resource: { ...entry.resource, birthDate } } : entry)) };
}

function asksAge(elm: Elm): boolean {
  let asked = false;
  walkElm(elm, (node) => {
    if (String(node['type']).startsWith('CalculateAge') || String(node['type']).startsWith('AgeIn')) asked = true;
  });
  return asked;
}

/**
 * Stage 1 clinical evaluation of one demand against one bundle. Never throws for a bad library:
 * a budget overrun, crash or timeout is an unavailable calculation.
 */
export async function evaluateClinical(elm: unknown, bundle: FhirBundle, options: EvaluateOptions): Promise<CqlEvaluation> {
  const started = performance.now();
  const finish = (verdict: TriState, statements: StatementVerdict[], ageYears: number | null, extra: Partial<CqlEvaluation> = {}): CqlEvaluation => ({ verdict, statements, ageYears, durationMs: performance.now() - started, timedOut: false, ...extra });
  const run = async (onBundle: FhirBundle): Promise<{ verdict: TriState; statements: StatementVerdict[]; ageYears: number | null; error?: string; timedOut?: boolean }> => {
    const response = await options.engine.execute({ elm: elm as Elm, bundle: onBundle, measurement: measurementPeriodToday(options.now) });
    if (response.timedOut || !response.ok) return { verdict: 'INDETERMINATE', statements: [], ageYears: null, error: response.error || 'CQL unavailable', timedOut: !!response.timedOut };
    const values = response.values ?? {};
    const statements = triStateLibrary(elm as Elm, onBundle, values);
    const age = values['AgeAtStart'];
    return { verdict: overallVerdict(statements), statements, ageYears: typeof age === 'number' ? age : null };
  };
  if (!elm || typeof elm !== 'object') return finish('INDETERMINATE', [], null, { unavailable: true, error: 'demand has no stage1_cql_elm library' });
  const budget = elmBudget(elm);
  if (budget.nodes > ELM_LIMITS.nodes || budget.maxDepth > ELM_LIMITS.maxDepth) return finish('INDETERMINATE', [], null, { unavailable: true, error: `CQL library too large (${budget.nodes} nodes, depth ${budget.maxDepth}; limit ${ELM_LIMITS.nodes} / ${ELM_LIMITS.maxDepth})` });

  const patient = bundle.entry.find((entry) => entry.resource['resourceType'] === 'Patient')?.resource;
  const birthDate = typeof patient?.['birthDate'] === 'string' ? patient['birthDate'] : undefined;
  const bracket = birthDate && asksAge(elm as Elm) ? partialDateBounds(birthDate) : undefined;
  if (!bracket) {
    const result = await run(bundle);
    return finish(result.verdict, result.statements, result.ageYears, result.error ? { unavailable: true, timedOut: !!result.timedOut, error: result.error } : {});
  }
  const youngest = await run(withBirthDate(bundle, bracket.latest));
  if (youngest.error) return finish('INDETERMINATE', [], null, { unavailable: true, timedOut: !!youngest.timedOut, error: youngest.error });
  const oldest = await run(withBirthDate(bundle, bracket.earliest));
  if (oldest.error) return finish('INDETERMINATE', [], null, { unavailable: true, timedOut: !!oldest.timedOut, error: oldest.error });
  const reason = `出生日期只精确到${birthDate!.length === 4 ? '年份' : '月份'}，年龄正好落在区间边界，无法确定`;
  const statements = youngest.statements.map((statement, i): StatementVerdict => {
    const other = oldest.statements[i];
    if (other?.name === statement.name && other.tri === statement.tri) return statement;
    return { ...statement, value: null, tri: 'INDETERMINATE', reason, matchedEntries: [] };
  });
  const verdict = overallVerdict(statements);
  const exactAge = oldest.ageYears === youngest.ageYears ? youngest.ageYears : null;
  return finish(verdict, statements, exactAge, statements.some(row => row.reason === reason) ? { error: reason } : {});

}

// ---------------------------------------------------------------------------
// What Stage 1 established, for Stage 2
// ---------------------------------------------------------------------------

export interface StatementHint {
  statement: string;
  /** A human-readable fact the record shows, worded so the lexical fallback can match criteria to it. */
  label: string;
  /** Bundle entry indexes of the resources behind the fact. */
  entries: number[];
}

const firstString = (resource: FhirResource, path: string): string | undefined => {
  const [head = '', ...rest] = path.split('.');
  let cursor: unknown = resource[head];
  for (const part of rest) cursor = cursor && typeof cursor === 'object' ? (cursor as FhirResource)[part] : undefined;
  return typeof cursor === 'string' ? cursor : undefined;
};

const conditionText = (resource: FhirResource): string => {
  const code = resource['code'] as FhirResource | undefined;
  const coding = (code?.['coding'] as FhirResource[] | undefined)?.[0];
  return firstString(resource, 'code.text') ?? (typeof coding?.['display'] === 'string' ? coding['display'] : typeof coding?.['code'] === 'string' ? coding['code'] : '') ?? '';
};

/**
 * The facts Stage 1 confirmed — age band, sex, the conditions found, the labs in range — each tied to
 * the record entries that show it. Stage 2 uses them to confirm matching criteria without a model and
 * to seed its context with the right extracts.
 */
export function statementHints(elm: Elm, bundle: FhirBundle, evaluation: CqlEvaluation): StatementHint[] {
  const byName = new Map(statementsOf(elm).map((statement) => [statement.name, statement]));
  const hints: StatementHint[] = [];
  for (const verdict of evaluation.statements) {
    if (verdict.role !== 'inclusion' || verdict.tri !== 'PASS') continue;
    const expression = byName.get(verdict.name)?.expression;
    if (verdict.name === 'InAgeBand' && expression && evaluation.ageYears !== null) {
      const band = literals(expression, 'Integer').map(Number);
      hints.push({ statement: verdict.name, label: `Age ${evaluation.ageYears} years (required ${band[0] ?? '≥0'}–${band[1] ?? '∞'} years) / 年龄 ${evaluation.ageYears} 岁`, entries: [] });
    } else if (verdict.name === 'MatchesSex' && expression) {
      const sex = literals(expression, 'String')[0];
      hints.push({ statement: verdict.name, label: `Sex ${sex} / 性别 ${sex}`, entries: [] });
    } else if (verdict.name.startsWith('HasIncludedCondition')) {
      for (const index of verdict.matchedEntries) hints.push({ statement: verdict.name, label: `Condition: ${conditionText(bundle.entry[index]!.resource)}`, entries: [index] });
    } else if (verdict.name.startsWith('LabInRange_')) {
      for (const index of verdict.matchedEntries) {
        const resource = bundle.entry[index]!.resource;
        hints.push({ statement: verdict.name, label: `Observation: ${conditionText(resource)} = ${numericValue(resource)}${unitOf(resource) ? ` ${unitOf(resource)}` : ''}`, entries: [index] });
      }
    } else if (verdict.matchedEntries.length) {
      for (const index of verdict.matchedEntries) hints.push({ statement: verdict.name, label: `${verdict.name}: ${conditionText(bundle.entry[index]!.resource)}`, entries: [index] });
    }
  }
  return hints;
}
