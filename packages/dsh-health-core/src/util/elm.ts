/**
 * ELM JSON builder (docs/03 §4.1): turns a compact eligibility specification
 * into an HL7 CQL Expression Language (ELM) JSON library that
 * `cqframework/cql-execution` + `cql-exec-fhir` run against an in-memory FHIR
 * Bundle. The builder only emits the constructs the R3 audit understands, so a
 * compiled query can never carry an exact birth date or an identity field.
 *
 * Library shape (names the matcher relies on):
 *   Patient          – the single FHIR Patient
 *   AgeAtStart       – age in whole years at the measurement period start
 *   InAgeBand        – min ≤ age ≤ max (bounds optional)
 *   MatchesSex       – sex matches, or true when the demand does not care
 *   HasIncludedCondition / HasExcludedCondition
 *   LabInRange_<loinc> – some Observation of a LOINC code has a value inside [min, max]
 *   MeetsInclusionCriteria / MeetsExclusionCriteria / MeetsAllCriteria
 *
 * Everything is standard ELM: data types as `{namespace}Type` identifiers,
 * code systems declared by name and referenced from code literals, literal
 * types as `{urn:hl7-org:elm-types:r1}Type`. `MeasurementPeriod` is a
 * parameter; the matcher passes "today", the library default is the widest
 * window so the relay can audit a library without a clock.
 */
import type { LocalizedText } from '../contracts/types.ts';

export interface CodedConcept {
  system: string;
  code: string;
  display?: string;
}

export type ConditionSpec = CodedConcept & { text?: string };

export interface LabSpec {
  loinc: string;
  min?: number;
  max?: number;
  unit?: string;
}

export interface ElmSpec {
  /** Human-readable id fragment, e.g. the demand id. */
  id: string;
  conditions: ConditionSpec[];
  excludeConditions?: ConditionSpec[];
  ageMinYears?: number;
  ageMaxYears?: number;
  sex?: 'male' | 'female';
  labs?: LabSpec[];
  /** LOINC codes of observations that must *not* be present (e.g. a contraindication). */
  absentLabs?: string[];
  title?: LocalizedText;
}

export const ELM_SYSTEM = 'urn:hl7-org:elm-types:r1';
export const FHIR_URI = 'http://hl7.org/fhir';
export const ICD10 = 'http://hl7.org/fhir/sid/icd-10';
export const SNOMED = 'http://snomed.info/sct';
export const LOINC = 'http://loinc.org';

export const ELM_STATEMENT_NAMES = {
  ageAtStart: 'AgeAtStart',
  inAgeBand: 'InAgeBand',
  matchesSex: 'MatchesSex',
  hasIncludedCondition: 'HasIncludedCondition',
  hasExcludedCondition: 'HasExcludedCondition',
  meetsInclusion: 'MeetsInclusionCriteria',
  meetsExclusion: 'MeetsExclusionCriteria',
  meetsAll: 'MeetsAllCriteria',
} as const;

const ref = (name: string) => ({ type: 'ExpressionRef', name });
const and = (...operand: unknown[]) => ({ type: 'And', operand });
const or = (...operand: unknown[]) => ({ type: 'Or', operand });
/** ELM literals name their type with the System namespace and carry the value as a string. */
const literal = (type: 'String' | 'Boolean' | 'Integer' | 'Decimal', value: string | boolean | number): Record<string, unknown> => ({ type: 'Literal', valueType: `{${ELM_SYSTEM}}${type}`, value: String(value) });
const stringLiteral = (value: string) => literal('String', value);
const booleanLiteral = (value: boolean) => literal('Boolean', value);
const decimalLiteral = (value: number) => literal('Decimal', value);
/** `CalculateAgeAt` yields whole years as an Integer, so age bounds are plain integers. */
const integerLiteral = (value: number) => literal('Integer', value);
const property = (path: string, alias: string): Record<string, unknown> => ({ type: 'Property', path, source: { type: 'AliasRef', name: alias }, scope: alias });

/** Where a resource's clinical code lives in FHIR R4 (the choices a demand is allowed to filter on). */
const CODE_PROPERTIES: Record<string, string> = {
  Condition: 'code',
  Observation: 'code',
  MedicationRequest: 'medicationCodeableConcept',
  MedicationStatement: 'medicationCodeableConcept',
  Procedure: 'code',
  DiagnosticReport: 'code',
  AllergyIntolerance: 'code',
};

/**
 * A FHIR Retrieve in the shape `cql-execution` + `cql-exec-fhir` execute: the data type as the ELM
 * `{namespace}Type` identifier, the structure definition as template id, and — when codes filter the
 * retrieve — the FHIR path the engine reads them from (cql-exec-fhir has no per-type default here).
 */
function retrieve(resource: string, codes?: unknown[]): Record<string, unknown> {
  return {
    type: 'Retrieve',
    dataType: `{${FHIR_URI}}${resource}`,
    templateId: `${FHIR_URI}/StructureDefinition/${resource}`,
    // A `List` of codes rather than the translator's `ToList`: cql-execution 3.3.2 wraps `ToList` operands twice.
    ...(codes ? { codes: { type: 'List', element: codes }, codeProperty: CODE_PROPERTIES[resource] ?? 'code' } : {}),
  };
}

/** Local names for the code systems a demand may cite; the library declares every one it uses. */
const CODE_SYSTEM_NAMES: Record<string, string> = { [ICD10]: 'ICD10', [SNOMED]: 'SNOMEDCT', [LOINC]: 'LOINC' };

export function codeSystemName(system: string): string {
  return CODE_SYSTEM_NAMES[system] ?? `CS_${system.replace(/[^A-Za-z0-9]/g, '_').slice(0, 96)}`;
}

/** A code literal: the system by its library-local name, as cql-execution resolves it. */
function codeRef(concept: CodedConcept): Record<string, unknown> {
  return { type: 'Code', system: { type: 'CodeSystemRef', name: codeSystemName(concept.system) }, code: concept.code, ...(concept.display ? { display: concept.display } : {}) };
}

/**
 * A free-text condition matches when its wording appears in the condition's own `code.text`
 * (case-insensitive). The engine cannot index into `code.coding[]`, so the matcher copies the first
 * coding's display into `code.text` when a record has no text of its own.
 */
function textMatches(spec: ConditionSpec, alias: string): Record<string, unknown> {
  // PositionOf is CQL's `indexOf`: the wording is found when its position is 0 or later (the engine's
  // `Contains` is the interval operator, not the string one).
  return {
    type: 'GreaterOrEqual',
    operand: [{ type: 'PositionOf', pattern: stringLiteral((spec.text ?? '').toLowerCase()), string: { type: 'Lower', operand: { type: 'Coalesce', operand: [property('code.text.value', alias), stringLiteral('')] } } }, integerLiteral(0)],
  };
}

/**
 * "The record carries any of these conditions." Coded specs are answered by the retrieve itself — the
 * engine filters records on the FHIR code property — so only text-only specs need a `where`. Mixing the
 * two is an `Or` of two queries: a code-filtered retrieve would hide the records a text spec can match.
 * Inclusion conditions are alternatives on purpose (Stage 1 keeps recall; Stage 2 judges each criterion).
 */
function conditionQuery(specs: ConditionSpec[], alias = 'C'): Record<string, unknown> {
  const coded = specs.filter((s) => s.code);
  const textual = specs.filter((s) => !s.code);
  const parts: Array<Record<string, unknown>> = [];
  if (coded.length) parts.push({ type: 'Exists', operand: { type: 'Query', source: [{ alias, expression: retrieve('Condition', coded.map(codeRef)) }] } });
  if (textual.length) {
    const matches = textual.map((spec) => textMatches(spec, alias));
    parts.push({ type: 'Exists', operand: { type: 'Query', source: [{ alias, expression: retrieve('Condition') }], where: matches.length > 1 ? or(...matches) : matches[0] } });
  }
  return parts.length > 1 ? or(...parts) : parts[0]!;
}

/**
 * "Some Observation of this LOINC code has a value inside [min, max]." With a unit the value must be
 * recorded in that same unit — the engine does not convert FHIR quantities — so the matcher can tell a
 * unit mismatch (indeterminate) from a value out of range. Without a unit only the numbers are compared.
 */
function labQuery(lab: LabSpec): Record<string, unknown> {
  const tests: unknown[] = [];
  const value = property('valueQuantity.value.value', 'O');
  if (lab.min !== undefined) tests.push({ type: 'GreaterOrEqual', operand: [value, decimalLiteral(lab.min)] });
  if (lab.max !== undefined) tests.push({ type: 'LessOrEqual', operand: [value, decimalLiteral(lab.max)] });
  if (lab.unit) tests.push({ type: 'Equivalent', operand: [property('valueQuantity.unit.value', 'O'), stringLiteral(lab.unit)] });
  return {
    type: 'Exists',
    operand: {
      type: 'Query',
      source: [{ alias: 'O', expression: retrieve('Observation', [codeRef({ system: LOINC, code: lab.loinc })]) }],
      ...(tests.length ? { where: tests.length > 1 ? and(...tests) : tests[0] } : {}),
    },
  };
}

/** Builds the ELM library; `undefined` when the spec has no criteria at all. */
export function buildElmLibrary(spec: ElmSpec): Record<string, unknown> {
  const systems = new Map<string, string>();
  const cite = (system: string): void => void systems.set(codeSystemName(system), system);
  for (const condition of [...spec.conditions, ...(spec.excludeConditions ?? [])]) if (condition.code) cite(condition.system);
  if (spec.labs?.length || spec.absentLabs?.length) cite(LOINC);

  const statements: Array<Record<string, unknown>> = [];
  statements.push({
    name: 'Patient',
    context: 'Patient',
    expression: { type: 'SingletonFrom', operand: retrieve('Patient') },
  });
  statements.push({
    name: ELM_STATEMENT_NAMES.ageAtStart,
    context: 'Patient',
    accessLevel: 'Public',
    expression: {
      type: 'CalculateAgeAt',
      precision: 'Year',
      operand: [
        // FHIR primitives reach the engine as `{ value }` objects, hence the `.value`; ToDate is CQL's implicit date conversion.
        { type: 'ToDate', operand: [{ type: 'Property', path: 'birthDate.value', source: { type: 'AliasRef', name: 'Patient' } }] },
        { type: 'DateFrom', operand: { type: 'Start', operand: { type: 'ParameterRef', name: 'MeasurementPeriod' } } },
      ],
    },
  });
  const ageBounds: unknown[] = [];
  if (spec.ageMinYears !== undefined) ageBounds.push({ type: 'GreaterOrEqual', operand: [ref(ELM_STATEMENT_NAMES.ageAtStart), integerLiteral(spec.ageMinYears)] });
  if (spec.ageMaxYears !== undefined) ageBounds.push({ type: 'LessOrEqual', operand: [ref(ELM_STATEMENT_NAMES.ageAtStart), integerLiteral(spec.ageMaxYears)] });
  statements.push({
    name: ELM_STATEMENT_NAMES.inAgeBand,
    context: 'Patient',
    accessLevel: 'Public',
    expression: ageBounds.length === 0 ? booleanLiteral(true) : ageBounds.length > 1 ? and(...ageBounds) : ageBounds[0],
  });
  statements.push({
    name: ELM_STATEMENT_NAMES.matchesSex,
    context: 'Patient',
    accessLevel: 'Public',
    expression: spec.sex ? { type: 'Equivalent', operand: [{ type: 'Property', path: 'gender.value', source: { type: 'AliasRef', name: 'Patient' } }, stringLiteral(spec.sex)] } : booleanLiteral(true),
  });
  if (spec.conditions.length) statements.push({ name: ELM_STATEMENT_NAMES.hasIncludedCondition, context: 'Patient', accessLevel: 'Public', expression: conditionQuery(spec.conditions) });
  if (spec.excludeConditions?.length) statements.push({ name: ELM_STATEMENT_NAMES.hasExcludedCondition, context: 'Patient', accessLevel: 'Public', expression: conditionQuery(spec.excludeConditions, 'X') });
  for (const lab of spec.labs ?? []) statements.push({ name: `LabInRange_${lab.loinc.replace(/[^A-Za-z0-9]/g, '_')}`, context: 'Patient', accessLevel: 'Public', expression: labQuery(lab) });
  for (const loinc of spec.absentLabs ?? []) statements.push({ name: `HasLab_${loinc.replace(/[^A-Za-z0-9]/g, '_')}`, context: 'Patient', accessLevel: 'Public', expression: { type: 'Exists', operand: { type: 'Query', source: [{ alias: 'O', expression: retrieve('Observation', [codeRef({ system: LOINC, code: loinc })]) }] } } });

  const inclusion: unknown[] = [ref(ELM_STATEMENT_NAMES.inAgeBand), ref(ELM_STATEMENT_NAMES.matchesSex)];
  if (spec.conditions.length) inclusion.push(ref(ELM_STATEMENT_NAMES.hasIncludedCondition));
  for (const lab of spec.labs ?? []) inclusion.push(ref(`LabInRange_${lab.loinc.replace(/[^A-Za-z0-9]/g, '_')}`));
  statements.push({ name: ELM_STATEMENT_NAMES.meetsInclusion, context: 'Patient', accessLevel: 'Public', expression: inclusion.length > 1 ? and(...inclusion) : inclusion[0] });
  const exclusion: unknown[] = [];
  if (spec.excludeConditions?.length) exclusion.push(ref(ELM_STATEMENT_NAMES.hasExcludedCondition));
  for (const loinc of spec.absentLabs ?? []) exclusion.push(ref(`HasLab_${loinc.replace(/[^A-Za-z0-9]/g, '_')}`));
  statements.push({ name: ELM_STATEMENT_NAMES.meetsExclusion, context: 'Patient', accessLevel: 'Public', expression: exclusion.length ? (exclusion.length > 1 ? or(...exclusion) : exclusion[0]) : booleanLiteral(false) });
  statements.push({ name: ELM_STATEMENT_NAMES.meetsAll, context: 'Patient', accessLevel: 'Public', expression: and(ref(ELM_STATEMENT_NAMES.meetsInclusion), { type: 'Not', operand: { type: 'ExpressionRef', name: ELM_STATEMENT_NAMES.meetsExclusion } }) });

  return {
    library: {
      identifier: { id: `LifeMesh_${spec.id.replace(/[^A-Za-z0-9_]/g, '_')}`, version: '1.0.0' },
      schemaIdentifier: { id: 'urn:hl7-org:elm', version: 'r1' },
      ...(spec.title ? { title: spec.title.en } : {}),
      usings: { def: [{ localIdentifier: 'System', uri: ELM_SYSTEM }, { localIdentifier: 'FHIR', uri: FHIR_URI, version: '4.0.1' }] },
      ...(systems.size ? { codeSystems: { def: [...systems].map(([name, id]) => ({ name, id, accessLevel: 'Public' })) } } : {}),
      parameters: {
        def: [
          {
            name: 'MeasurementPeriod',
            accessLevel: 'Public',
            default: defaultMeasurementPeriod(),
          },
        ],
      },
      statements: { def: statements },
    },
  };
}

/** Default measurement period: [2000-01-01, 2101-01-01), the widest window a library can ask for. */
export function defaultMeasurementPeriod(): Record<string, unknown> {
  const dateTime = (year: number, month: number, day: number) => ({ type: 'DateTime', year: { value: year, type: 'Integer' }, month: { value: month, type: 'Integer' }, day: { value: day, type: 'Integer' }, hour: { value: 0, type: 'Integer' }, minute: { value: 0, type: 'Integer' }, second: { value: 0, type: 'Integer' }, millisecond: { value: 0, type: 'Integer' }, timezoneOffset: { value: 0, type: 'Decimal' } });
  return { type: 'Interval', low: dateTime(2000, 1, 1), high: dateTime(2101, 1, 1), lowClosed: true, highClosed: false };
}

export { stringLiteral };
