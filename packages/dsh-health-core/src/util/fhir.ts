/**
 * FHIR R4 resource builders.
 *
 * LifeMesh speaks FHIR R4 natively: every structured fact is a FHIR resource in
 * `fhir_resources`, indexable by LOINC-coded `Observation`s so that CQL criteria
 * from a trial protocol evaluate against the same shapes a hospital FHIR server
 * would return. The builders emit plain JSON objects with undefined keys
 * removed; the vault validates them before storage.
 */
import { uuidv7 } from './ids.ts';
import { areUnitsEqual, tryConvertUnit, ucumUnit } from './units.ts';

export interface FhirCoding {
  system?: string;
  code?: string;
  display?: string;
  version?: string;
  userSelected?: boolean;
}

export interface FhirCodeableConcept {
  coding?: FhirCoding[];
  text?: string;
}

export interface FhirIdentifier {
  use?: 'usual' | 'official' | 'temp' | 'secondary' | 'old';
  type?: FhirCodeableConcept;
  system?: string;
  value: string;
  period?: FhirPeriod;
  assigner?: FhirReference;
}

export interface FhirReference {
  reference: string;
  type?: string;
  identifier?: FhirIdentifier;
  display?: string;
}

export interface FhirPeriod {
  start?: string;
  end?: string;
}

export interface FhirQuantity {
  value?: number;
  unit?: string;
  system?: string;
  code?: string;
  comparator?: '<' | '<=' | '>=' | '>';
}

export interface FhirRange {
  low?: FhirQuantity;
  high?: FhirQuantity;
}

export interface FhirRatio {
  numerator?: FhirQuantity;
  denominator?: FhirQuantity;
}

export interface FhirAttachment {
  contentType?: string;
  language?: string;
  data?: string;
  url?: string;
  size?: number;
  hash?: string;
  title?: string;
  creation?: string;
  format?: string;
}

export interface FhirAnnotation {
  authorReference?: FhirReference;
  authorString?: string;
  time?: string;
  text: string;
}

export interface FhirHumanName {
  use?: 'usual' | 'official' | 'temp' | 'nickname' | 'anonymous' | 'old' | 'maiden';
  text?: string;
  family?: string;
  given?: string[];
  prefix?: string[];
  suffix?: string[];
  period?: FhirPeriod;
}

export interface FhirAddress {
  use?: 'home' | 'work' | 'temp' | 'old' | 'billing';
  type?: 'postal' | 'physical' | 'both';
  text?: string;
  line?: string[];
  city?: string;
  district?: string;
  state?: string;
  postalCode?: string;
  country?: string;
  period?: FhirPeriod;
}

export interface FhirContactPoint {
  system?: 'phone' | 'fax' | 'email' | 'pager' | 'url' | 'sms' | 'other';
  value?: string;
  use?: 'home' | 'work' | 'temp' | 'old' | 'mobile';
  rank?: number;
  period?: FhirPeriod;
}

export interface FhirExtension {
  url: string;
  extension?: FhirExtension[];
  valueString?: string;
  valueBoolean?: boolean;
  valueInteger?: number;
  valueDecimal?: number;
  valueDateTime?: string;
  valueDate?: string;
  valueQuantity?: FhirQuantity;
  valueCodeableConcept?: FhirCodeableConcept;
  valueReference?: FhirReference;
  valueBase64Binary?: string;
}

export interface FhirMeta {
  versionId?: string;
  lastUpdated?: string;
  source?: string;
  profile?: string[];
  tag?: FhirCoding[];
  security?: FhirCoding[];
}

/** Any FHIR resource as stored in the vault. */
export interface FhirResource {
  resourceType: string;
  id?: string;
  meta?: FhirMeta;
  language?: string;
  text?: { status: string; div: string };
  extension?: FhirExtension[];
  modifierExtension?: FhirExtension[];
  [key: string]: unknown;
}

// --- Terminology system URIs ---

export const SYSTEMS = {
  loinc: 'http://loinc.org',
  snomed: 'http://snomed.info/sct',
  /** WHO and national editions (e.g. ICD-10 临床版) share this URI; `version` carries the edition. */
  icd10: 'http://hl7.org/fhir/sid/icd-10',
  rxnorm: 'http://www.nlm.nih.gov/research/umls/rxnorm',
  ucum: 'http://unitsofmeasure.org',
  hgnc: 'http://www.genenames.org/geneId',
  hgvs: 'http://varnomen.hgvs.org/',
  clinvar: 'http://www.ncbi.nlm.nih.gov/clinvar/variationid',
  dbsnp: 'http://www.ncbi.nlm.nih.gov/projects/SNP',
  sequenceOntology: 'http://www.sequenceontology.org',
  hpo: 'http://human-phenotype-ontology.github.io',
  atc: 'http://www.whocc.no/atc',
  cvx: 'http://hl7.org/fhir/sid/cvx',
  mvx: 'http://hl7.org/fhir/sid/mvx',
  interpretation: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation',
  observationCategory: 'http://terminology.hl7.org/CodeSystem/observation-category',
  conditionClinical: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
  conditionVerification: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
  allergyClinical: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
  allergyVerification: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification',
  referenceRangeMeaning: 'http://terminology.hl7.org/CodeSystem/referencerange-meaning',
  actCode: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
  conditionCategory: 'http://terminology.hl7.org/CodeSystem/condition-category',
  medicationRequestCategory: 'http://terminology.hl7.org/CodeSystem/medicationrequest-category',
  dataAbsent: 'http://terminology.hl7.org/CodeSystem/data-absent-reason',
  doi: 'http://dx.doi.org',
  pubmed: 'http://www.ncbi.nlm.nih.gov/pubmed',
} as const;

/** LOINC codes for document types and IPS sections (verified against the LOINC table). */
export const LOINC_DOCUMENT = {
  labReport: '11502-2',
  labStudies: '26436-6',
  dischargeSummary: '18842-5',
  consultationNote: '11488-4',
  edNote: '51846-4',
  procedureNote: '28570-0',
  progressNote: '11506-3',
  historyAndPhysical: '34117-2',
  imagingStudy: '18748-4',
  medicationSummary: '56445-0',
  note: '34109-9',
  consent: '59284-0',
} as const;

export const LOINC_IPS_SECTION = {
  medicationSummary: '10160-0',
  problemList: '11450-4',
  allergies: '48765-2',
  historyOfProcedures: '47519-4',
  immunizations: '11369-6',
  results: '30954-2',
  vitalSigns: '8716-3',
  socialHistory: '29762-2',
  pregnancy: '10162-6',
  planOfCare: '18776-5',
} as const;

const OBSERVATION_CATEGORY = ['vital-signs', 'laboratory', 'social-history', 'exam', 'therapy', 'activity', 'procedure', 'survey'] as const;

// --- Primitives ---

/** Recursively drop `undefined` / `null` values: FHIR JSON has no null, "unknown" is expressed by omitting the element. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => compact(v)) as T;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      out[k] = compact(v);
    }
    return out as T;
  }
  return value;
}

export function coding(system: string, code: string, display?: string, version?: string): FhirCoding {
  return compact({ system, code, ...(display ? { display } : {}), ...(version ? { version } : {}) });
}

export function codeableConcept(codings: FhirCoding[], text?: string): FhirCodeableConcept {
  return compact({ coding: codings, ...(text ? { text } : {}) });
}

export function loincConcept(code: string, display?: string): FhirCodeableConcept {
  return codeableConcept([coding(SYSTEMS.loinc, code, display)]);
}

export function snomedConcept(code: string, display?: string): FhirCodeableConcept {
  return codeableConcept([coding(SYSTEMS.snomed, code, display)]);
}

export function icd10Concept(code: string, display?: string, edition?: string): FhirCodeableConcept {
  return codeableConcept([coding(SYSTEMS.icd10, code, display, edition)]);
}

export function rxnormConcept(code: string, display?: string): FhirCodeableConcept {
  return codeableConcept([coding(SYSTEMS.rxnorm, code, display)]);
}

/** `ResourceType/id`. */
export function reference(resourceType: string, id: string, display?: string): FhirReference {
  return compact({ reference: `${resourceType}/${id}`, type: resourceType, ...(display ? { display } : {}) });
}

export function referenceTo(resource: { resourceType: string; id?: string }): FhirReference {
  if (!resource.id) throw new Error(`cannot reference a ${resource.resourceType} without an id`);
  return reference(resource.resourceType, resource.id);
}

export function period(start?: string, end?: string): FhirPeriod {
  return compact({ start, end });
}

/** A quantity with a UCUM code; `unit` is what the report printed, `code` the UCUM symbol. */
export function quantity(value: number | undefined, unit?: string, code?: string, comparator?: FhirQuantity['comparator']): FhirQuantity {
  const ucum = code ?? unit;
  return compact({
    value,
    ...(unit ? { unit } : {}),
    ...(ucum ? { system: SYSTEMS.ucum, code: ucum } : {}),
    comparator,
  });
}

export function range(low?: number, high?: number, unit?: string, code?: string): FhirRange {
  return compact({ low: low === undefined ? undefined : quantity(low, unit, code), high: high === undefined ? undefined : quantity(high, unit, code) });
}

export function identifier(system: string, value: string, use?: FhirIdentifier['use'], type?: FhirCodeableConcept): FhirIdentifier {
  return compact({ system, value, use, type });
}

export function extension(url: string, value: Record<string, unknown>): FhirExtension {
  return compact({ url, ...value }) as FhirExtension;
}

export function meta(profile?: string, tags?: FhirCoding[]): FhirMeta {
  return compact({ ...(profile ? { profile: [profile] } : {}), ...(tags?.length ? { tag: tags } : {}) });
}

function withIdentity<T extends { resourceType: string }>(resource: T, id: string | undefined, m: FhirMeta | undefined): T {
  return compact({ ...resource, ...(id ? { id } : {}), ...(m ? { meta: m } : {}) }) as T;
}

// --- Observation ---

export type ObservationStatus = 'registered' | 'preliminary' | 'final' | 'amended' | 'corrected' | 'cancelled' | 'entered-in-error' | 'unknown';

export interface ObservationComponent {
  code: FhirCodeableConcept;
  valueQuantity?: FhirQuantity;
  valueString?: string;
  valueBoolean?: boolean;
  valueInteger?: number;
  valueCodeableConcept?: FhirCodeableConcept;
  valueRange?: FhirRange;
  valueRatio?: FhirRatio;
  dataAbsentReason?: FhirCodeableConcept;
  interpretation?: FhirCodeableConcept[];
  referenceRange?: FhirObservationReferenceRange[];
}

export interface FhirObservationReferenceRange {
  low?: FhirQuantity;
  high?: FhirQuantity;
  type?: FhirCodeableConcept;
  /** Population the range applies to ("Male", "Female", "Pregnant"). */
  appliesTo?: FhirCodeableConcept[];
  /** Age band, in years (UCUM "a"). */
  age?: FhirRange;
  text?: string;
}

export interface ObservationValue {
  valueQuantity?: FhirQuantity;
  valueString?: string;
  valueBoolean?: boolean;
  valueInteger?: number;
  valueCodeableConcept?: FhirCodeableConcept;
  valueRange?: FhirRange;
  valueRatio?: FhirRatio;
  dataAbsentReason?: FhirCodeableConcept;
}

export interface ObservationParams extends ObservationValue {
  id?: string;
  meta?: FhirMeta;
  status?: ObservationStatus;
  category?: Array<(typeof OBSERVATION_CATEGORY)[number] | FhirCodeableConcept>;
  /** LOINC (or other) code — required. */
  code: FhirCodeableConcept;
  subject: FhirReference;
  encounter?: FhirReference;
  focus?: FhirReference[];
  partOf?: FhirReference[];
  effectiveDateTime?: string;
  effectivePeriod?: FhirPeriod;
  effectiveInstant?: string;
  issued?: string;
  performer?: FhirReference[];
  interpretation?: Array<InterpretationCode | FhirCodeableConcept>;
  note?: Array<{ text: string; time?: string; authorReference?: FhirReference; authorString?: string }>;
  bodySite?: FhirCodeableConcept;
  method?: FhirCodeableConcept;
  specimen?: FhirReference;
  device?: FhirReference;
  referenceRange?: FhirObservationReferenceRange[];
  hasMember?: FhirReference[];
  derivedFrom?: FhirReference[];
  component?: ObservationComponent[];
  extension?: FhirExtension[];
}

export type InterpretationCode = 'L' | 'LL' | 'N' | 'H' | 'HH' | 'A' | 'POS' | 'NEG';

export const INTERPRETATION_DISPLAY: Record<InterpretationCode, string> = {
  L: 'Low',
  LL: 'Low critical',
  N: 'Normal',
  H: 'High',
  HH: 'High critical',
  A: 'Abnormal',
  POS: 'Positive',
  NEG: 'Negative',
};

export function interpretationConcept(code: InterpretationCode): FhirCodeableConcept {
  return codeableConcept([coding(SYSTEMS.interpretation, code, INTERPRETATION_DISPLAY[code])]);
}

/** The flag stored in `clinical_observations_idx` for an Observation's first interpretation code. */
export function interpretationCode(observation: FhirResource): InterpretationCode | undefined {
  const first = (observation.interpretation as FhirCodeableConcept[] | undefined)?.[0]?.coding?.[0]?.code;
  return first && first in INTERPRETATION_DISPLAY ? (first as InterpretationCode) : undefined;
}

export function observationCategory(code: (typeof OBSERVATION_CATEGORY)[number]): FhirCodeableConcept {
  return codeableConcept([coding(SYSTEMS.observationCategory, code, code.replace(/-/g, ' '))]);
}

export function createObservation(params: ObservationParams): FhirResource {
  return withIdentity(
    {
      resourceType: 'Observation',
      status: params.status ?? 'final',
      category: params.category?.map((c) => (typeof c === 'string' ? observationCategory(c) : c)),
      code: params.code,
      subject: params.subject,
      encounter: params.encounter,
      focus: params.focus,
      partOf: params.partOf,
      effectiveDateTime: params.effectiveDateTime,
      effectivePeriod: params.effectivePeriod,
      effectiveInstant: params.effectiveInstant,
      issued: params.issued,
      performer: params.performer,
      valueQuantity: params.valueQuantity,
      valueString: params.valueString,
      valueBoolean: params.valueBoolean,
      valueInteger: params.valueInteger,
      valueCodeableConcept: params.valueCodeableConcept,
      valueRange: params.valueRange,
      valueRatio: params.valueRatio,
      dataAbsentReason: params.dataAbsentReason,
      interpretation: params.interpretation?.map((i) => (typeof i === 'string' ? interpretationConcept(i) : i)),
      note: params.note,
      bodySite: params.bodySite,
      method: params.method,
      specimen: params.specimen,
      device: params.device,
      referenceRange: params.referenceRange,
      hasMember: params.hasMember,
      derivedFrom: params.derivedFrom,
      component: params.component,
      extension: params.extension,
    },
    params.id,
    params.meta,
  );
}

export interface NumericObservationInput {
  id?: string;
  meta?: FhirMeta;
  status?: ObservationStatus;
  loincCode: string;
  loincDisplay: string;
  subject: FhirReference;
  encounter?: FhirReference;
  effectiveDateTime?: string;
  issued?: string;
  performer?: FhirReference[];
  value: number;
  /** UCUM unit of `value`. */
  unit: string;
  unitDisplay?: string;
  /** Observation category; vitals are "vital-signs". */
  category?: (typeof OBSERVATION_CATEGORY)[number];
  comparator?: FhirQuantity['comparator'];
  refLow?: number;
  refHigh?: number;
  refUnit?: string;
  refAppliesTo?: string;
  refAge?: { low?: number; high?: number };
  interpretation?: InterpretationCode | undefined;
  note?: string;
  device?: FhirReference;
  extension?: FhirExtension[];
}

/** The shape every lab value takes: LOINC code, UCUM quantity, its own reference range and flag. */
export function createNumericObservation(input: NumericObservationInput): FhirResource {
  const unit = input.unit;
  const interpretation =
    input.interpretation ??
    (input.comparator || input.refAge || input.refAppliesTo || (input.refUnit && !areUnitsEqual(unit, input.refUnit)) ||
      (input.refLow !== undefined && input.refHigh !== undefined && input.refLow > input.refHigh) ||
      (input.refLow === undefined && input.refHigh === undefined)
      ? undefined
      : input.value < (input.refLow ?? -Infinity)
        ? 'L'
        : input.value > (input.refHigh ?? Infinity)
          ? 'H'
          : 'N');
  const refUnit = input.refUnit ?? input.unit;
  return createObservation({
    id: input.id,
    meta: input.meta,
    status: input.status ?? 'final',
    category: [input.category ?? 'laboratory'],
    code: loincConcept(input.loincCode, input.loincDisplay),
    subject: input.subject,
    encounter: input.encounter,
    effectiveDateTime: input.effectiveDateTime,
    issued: input.issued,
    performer: input.performer,
    valueQuantity: quantity(input.value, input.unitDisplay ?? unit, unit, input.comparator),
    ...(interpretation ? { interpretation: [interpretation] } : {}),
    ...(input.note ? { note: [{ text: input.note }] } : {}),
    device: input.device,
    referenceRange:
      input.refLow === undefined && input.refHigh === undefined
        ? undefined
        : [
            compact({
              low: input.refLow === undefined ? undefined : quantity(input.refLow, refUnit, refUnit),
              high: input.refHigh === undefined ? undefined : quantity(input.refHigh, refUnit, refUnit),
              appliesTo: input.refAppliesTo ? [codeableConcept([], input.refAppliesTo)] : undefined,
              age: input.refAge ? range(input.refAge.low, input.refAge.high, 'years', 'a') : undefined,
            }) as FhirObservationReferenceRange,
          ],
    extension: input.extension,
  });
}

// --- Patient & demographics ---

export interface PatientParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  active?: boolean;
  name?: FhirHumanName[];
  telecom?: FhirContactPoint[];
  gender?: 'male' | 'female' | 'other' | 'unknown';
  birthDate?: string;
  deceasedBoolean?: boolean;
  deceasedDateTime?: string;
  address?: FhirAddress[];
  maritalStatus?: FhirCodeableConcept;
  multipleBirthBoolean?: boolean;
  multipleBirthInteger?: number;
  photo?: FhirAttachment[];
  contact?: Array<{ relationship?: FhirCodeableConcept[]; name?: FhirHumanName; telecom?: FhirContactPoint[]; address?: FhirAddress; gender?: string; period?: FhirPeriod; organization?: FhirReference }>;
  communication?: Array<{ language: FhirCodeableConcept; preferred?: boolean }>;
  generalPractitioner?: FhirReference[];
  managingOrganization?: FhirReference;
  link?: Array<{ other: FhirReference; type: 'replaced-by' | 'replaces' | 'refer' | 'seealso' }>;
  extension?: FhirExtension[];
}

export function createPatient(params: PatientParams): FhirResource {
  return withIdentity({ resourceType: 'Patient', ...params }, params.id, params.meta);
}

// --- Conditions, allergies, medications, immunizations ---

export type ConditionClinicalStatus = 'active' | 'recurrence' | 'relapse' | 'inactive' | 'remission' | 'resolved';
export type ConditionVerificationStatus = 'confirmed' | 'unconfirmed' | 'refuted' | 'entered-in-error';

export interface ConditionParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  clinicalStatus?: ConditionClinicalStatus;
  verificationStatus?: ConditionVerificationStatus;
  category?: FhirCodeableConcept[];
  severity?: FhirCodeableConcept;
  /** SNOMED CT / ICD-10 — required. */
  code: FhirCodeableConcept;
  bodySite?: FhirCodeableConcept[];
  subject: FhirReference;
  encounter?: FhirReference;
  onsetDateTime?: string;
  onsetAge?: { value: number; unit: string; code?: string };
  onsetPeriod?: FhirPeriod;
  onsetString?: string;
  abatementDateTime?: string;
  abatementString?: string;
  recordedDate?: string;
  recorder?: FhirReference;
  asserter?: FhirReference;
  stage?: Array<{ summary?: FhirCodeableConcept; assessment?: FhirReference[]; type?: FhirCodeableConcept }>;
  evidence?: Array<{ code?: FhirCodeableConcept[]; detail?: FhirReference[] }>;
  note?: Array<{ text: string; time?: string; authorReference?: FhirReference }>;
  extension?: FhirExtension[];
}

export function createCondition(params: ConditionParams): FhirResource {
  return withIdentity({ resourceType: 'Condition', ...params }, params.id, params.meta);
}

export interface AllergyIntoleranceParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  clinicalStatus?: 'active' | 'inactive' | 'resolved';
  verificationStatus?: 'confirmed' | 'unconfirmed' | 'refuted' | 'entered-in-error';
  type?: 'allergy' | 'intolerance';
  category?: Array<'food' | 'medication' | 'environment' | 'biologic'>;
  criticality?: 'low' | 'high';
  /** Allergen (SNOMED CT / RxNorm / UNII) — required. */
  code: FhirCodeableConcept;
  patient: FhirReference;
  encounter?: FhirReference;
  onsetDateTime?: string;
  onsetString?: string;
  recordedDate?: string;
  recorder?: FhirReference;
  asserter?: FhirReference;
  lastOccurrence?: string;
  note?: Array<{ text: string; time?: string; authorReference?: FhirReference }>;
  reaction?: Array<{
    substance?: FhirCodeableConcept;
    manifestation: FhirCodeableConcept[];
    description?: string;
    onset?: string;
    severity?: 'mild' | 'moderate' | 'severe';
    exposureRoute?: FhirCodeableConcept;
    note?: Array<{ text: string }>;
  }>;
  extension?: FhirExtension[];
}

export function createAllergyIntolerance(params: AllergyIntoleranceParams): FhirResource {
  return withIdentity({ resourceType: 'AllergyIntolerance', ...params }, params.id, params.meta);
}

export interface DosageInput {
  text?: string;
  route?: FhirCodeableConcept;
  method?: FhirCodeableConcept;
  site?: FhirCodeableConcept;
  doseQuantity?: FhirQuantity;
  doseRange?: FhirRange;
  rateQuantity?: FhirQuantity;
  rateRange?: FhirRange;
  maxDosePerPeriod?: FhirRatio;
  timing?: {
    event?: string[];
    code?: FhirCodeableConcept;
    repeat?: {
      boundsPeriod?: FhirPeriod;
      boundsDuration?: FhirQuantity;
      count?: number;
      duration?: number;
      durationUnit?: string;
      frequency?: number;
      period?: number;
      periodMax?: number;
      periodUnit?: string;
      dayOfWeek?: string[];
      timeOfDay?: string[];
      when?: string[];
      offset?: number;
    };
  };
  asNeededBoolean?: boolean;
  asNeededCodeableConcept?: FhirCodeableConcept;
}

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** Expand a dosage input into R4 `Dosage`, turning the flat `repeat` hints into a bounds/period structure. */
export function dosage(input: DosageInput): Record<string, unknown> {
  const { timing, ...rest } = input;
  const repeat = timing?.repeat;
  const repeatOut = repeat
    ? compact({
        boundsPeriod: repeat.boundsPeriod,
        boundsDuration: repeat.boundsDuration,
        count: repeat.count,
        duration: repeat.duration,
        durationUnit: repeat.durationUnit,
        frequency: repeat.frequency,
        period: repeat.period,
        periodMax: repeat.periodMax,
        periodUnit: repeat.periodUnit,
        dayOfWeek: repeat.dayOfWeek,
        timeOfDay: repeat.timeOfDay,
        when: repeat.when,
        offset: repeat.offset,
      })
    : undefined;
  return compact({ ...rest, timing: timing ? compact({ event: timing.event, code: timing.code, repeat: repeatOut }) : undefined });
}

export type MedicationStatementStatus = 'active' | 'completed' | 'entered-in-error' | 'intended' | 'stopped' | 'on-hold' | 'unknown' | 'not-taken';

export interface MedicationStatementParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  status: MedicationStatementStatus;
  statusReason?: FhirCodeableConcept[];
  category?: FhirCodeableConcept;
  medicationCodeableConcept?: FhirCodeableConcept;
  medicationReference?: FhirReference;
  subject: FhirReference;
  context?: FhirReference;
  effectiveDateTime?: string;
  effectivePeriod?: FhirPeriod;
  dateAsserted: string;
  informationSource?: FhirReference;
  derivedFrom?: FhirReference[];
  reasonCode?: FhirCodeableConcept[];
  reasonReference?: FhirReference[];
  note?: Array<{ text: string; time?: string; authorReference?: FhirReference }>;
  dosage?: DosageInput[];
  extension?: FhirExtension[];
}

export function createMedicationStatement(params: MedicationStatementParams): FhirResource {
  return withIdentity({ resourceType: 'MedicationStatement', ...params, dosage: params.dosage?.map(dosage) }, params.id, params.meta);
}

export interface MedicationRequestParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  status: 'draft' | 'active' | 'on-hold' | 'cancelled' | 'completed' | 'entered-in-error' | 'stopped' | 'unknown';
  statusReason?: FhirCodeableConcept;
  intent: 'proposal' | 'plan' | 'order' | 'original-order' | 'reflex-order' | 'filler-order' | 'instance-order' | 'option';
  priority?: 'routine' | 'urgent' | 'asap' | 'stat';
  doNotPerform?: boolean;
  category?: FhirCodeableConcept[];
  medicationCodeableConcept?: FhirCodeableConcept;
  medicationReference?: FhirReference;
  subject: FhirReference;
  encounter?: FhirReference;
  supportingInformation?: FhirReference[];
  authoredOn: string;
  requester?: FhirReference;
  performer?: FhirReference;
  performerType?: FhirCodeableConcept;
  reasonCode?: FhirCodeableConcept[];
  reasonReference?: FhirReference[];
  instantiatesUri?: string[];
  basedOn?: FhirReference[];
  courseOfTherapyType?: FhirCodeableConcept;
  note?: Array<{ text: string; time?: string; authorReference?: FhirReference }>;
  dosageInstruction?: DosageInput[];
  dispenseRequest?: {
    initialFill?: FhirQuantity;
    validityPeriod?: FhirPeriod;
    numberOfRepeatsAllowed?: number;
    quantity?: FhirQuantity;
    expectedSupplyDuration?: FhirQuantity;
    performer?: FhirReference;
  };
  substitution?: { allowedBoolean: boolean; reason?: FhirCodeableConcept[] };
  priorPrescription?: FhirReference;
  extension?: FhirExtension[];
}

export function createMedicationRequest(params: MedicationRequestParams): FhirResource {
  return withIdentity({ resourceType: 'MedicationRequest', ...params, dosageInstruction: params.dosageInstruction?.map(dosage) }, params.id, params.meta);
}

export interface ImmunizationParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  status: 'completed' | 'entered-in-error' | 'not-done';
  statusReason?: FhirCodeableConcept;
  /** CVX / SNOMED CT — required. */
  vaccineCode: FhirCodeableConcept;
  patient: FhirReference;
  encounter?: FhirReference;
  occurrenceDateTime?: string;
  occurrenceString?: string;
  recorded: string;
  primarySource?: boolean;
  reportOrigin?: FhirCodeableConcept;
  location?: FhirReference;
  manufacturer?: FhirReference;
  lotNumber?: string;
  expirationDate?: string;
  site?: FhirCodeableConcept;
  route?: FhirCodeableConcept;
  doseQuantity?: FhirQuantity;
  performer?: Array<{ function?: FhirCodeableConcept; actor: FhirReference }>;
  note?: Array<{ text: string; time?: string; authorReference?: FhirReference }>;
  reasonCode?: FhirCodeableConcept[];
  isSubpotent?: boolean;
  subpotentReason?: FhirCodeableConcept[];
  reaction?: Array<{ date?: string; detail?: FhirReference[] }>;
  protocolApplied?: Array<{ series?: string; authority?: FhirReference; targetDisease?: FhirCodeableConcept[]; doseNumberPositiveInt?: number; seriesDosesPositiveInt?: number }>;
  extension?: FhirExtension[];
}

export function createImmunization(params: ImmunizationParams): FhirResource {
  return withIdentity({ resourceType: 'Immunization', ...params }, params.id, params.meta);
}

// --- Encounters, procedures, reports, documents ---

export interface EncounterParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  status: 'planned' | 'arrived' | 'triaged' | 'in-progress' | 'onleave' | 'finished' | 'cancelled';
  /** v3-ActCode: AMB, EMER, IMP, VR, HH, etc. */
  class: string;
  classDisplay?: string;
  type?: FhirCodeableConcept[];
  serviceType?: FhirCodeableConcept;
  priority?: FhirCodeableConcept;
  subject: FhirReference;
  period?: FhirPeriod;
  lengthMinutes?: number;
  reasonCode?: FhirCodeableConcept[];
  reasonReference?: FhirReference[];
  diagnosis?: Array<{ condition: FhirReference; use?: FhirCodeableConcept; rank?: number }>;
  hospitalization?: { admitSource?: FhirCodeableConcept; dischargeDisposition?: FhirCodeableConcept; origin?: FhirReference; destination?: FhirReference };
  location?: Array<{ location: FhirReference; physicalStatus?: FhirCodeableConcept; period?: FhirPeriod }>;
  serviceProvider?: FhirReference;
  participant?: Array<{ type?: FhirCodeableConcept[]; period?: FhirPeriod; individual?: FhirReference }>;
  extension?: FhirExtension[];
}

export function createEncounter(params: EncounterParams): FhirResource {
  const { class: cls, classDisplay, lengthMinutes, ...rest } = params;
  return withIdentity(
    {
      resourceType: 'Encounter',
      ...rest,
      class: codeableConcept([coding(SYSTEMS.actCode, cls, classDisplay ?? cls)]),
      length: lengthMinutes === undefined ? undefined : quantity(lengthMinutes, 'min', 'min'),
    },
    params.id,
    params.meta,
  );
}

export interface ProcedureParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  status: 'preparation' | 'in-progress' | 'not-done' | 'on-hold' | 'stopped' | 'completed' | 'entered-in-error' | 'unknown';
  statusReason?: FhirCodeableConcept;
  category?: FhirCodeableConcept;
  /** SNOMED CT / ICD-10-PCS / CPT — required. */
  code: FhirCodeableConcept;
  subject: FhirReference;
  encounter?: FhirReference;
  performedDateTime?: string;
  performedPeriod?: FhirPeriod;
  performedString?: string;
  recorder?: FhirReference;
  asserter?: FhirReference;
  performer?: Array<{ function?: FhirCodeableConcept; actor: FhirReference }>;
  location?: FhirReference;
  reasonCode?: FhirCodeableConcept[];
  reasonReference?: FhirReference[];
  bodySite?: FhirCodeableConcept[];
  outcome?: FhirCodeableConcept;
  report?: FhirReference[];
  complication?: FhirCodeableConcept[];
  note?: Array<{ text: string; time?: string; authorReference?: FhirReference }>;
  focalDevice?: Array<{ action?: FhirCodeableConcept; manipulated: FhirReference }>;
  usedCode?: FhirCodeableConcept[];
  usedReference?: FhirReference[];
  extension?: FhirExtension[];
}

export function createProcedure(params: ProcedureParams): FhirResource {
  return withIdentity({ resourceType: 'Procedure', ...params }, params.id, params.meta);
}

export interface DiagnosticReportParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  basedOn?: FhirReference[];
  status: 'registered' | 'partial' | 'preliminary' | 'final' | 'amended' | 'cancelled' | 'entered-in-error';
  category?: FhirCodeableConcept[];
  /** LOINC document/panel code — required. */
  code: FhirCodeableConcept;
  subject: FhirReference;
  encounter?: FhirReference;
  effectiveDateTime?: string;
  effectivePeriod?: FhirPeriod;
  issued?: string;
  performer?: FhirReference[];
  resultsInterpreter?: FhirReference[];
  specimen?: FhirReference[];
  result?: FhirReference[];
  conclusion?: string;
  conclusionCode?: FhirCodeableConcept[];
  presentedForm?: FhirAttachment[];
  media?: Array<{ comment?: string; link: FhirReference }>;
  extension?: FhirExtension[];
}

export function createDiagnosticReport(params: DiagnosticReportParams): FhirResource {
  return withIdentity({ resourceType: 'DiagnosticReport', ...params }, params.id, params.meta);
}

export interface DocumentReferenceParams {
  id?: string;
  meta?: FhirMeta;
  masterIdentifier?: FhirIdentifier;
  identifier?: FhirIdentifier[];
  status?: 'current' | 'superseded' | 'entered-in-error';
  docStatus?: 'preliminary' | 'final' | 'amended' | 'cancelled';
  /** LOINC document type — required. */
  type: FhirCodeableConcept;
  category?: FhirCodeableConcept[];
  subject: FhirReference;
  date: string;
  author?: FhirReference[];
  authenticator?: FhirReference;
  custodian?: FhirReference;
  relatesTo?: Array<{ code: 'replaces' | 'transforms' | 'signs' | 'appends'; target: FhirReference }>;
  description?: string;
  securityLabel?: FhirCodeableConcept[];
  content: Array<{ attachment: FhirAttachment; format?: FhirCodeableConcept }>;
  context?: {
    encounter?: FhirReference[];
    event?: FhirCodeableConcept[];
    period?: FhirPeriod;
    facilityType?: FhirCodeableConcept;
    practiceSetting?: FhirCodeableConcept;
    sourcePatientInfo?: FhirReference;
  };
  extension?: FhirExtension[];
}

export function createDocumentReference(params: DocumentReferenceParams): FhirResource {
  return withIdentity({ resourceType: 'DocumentReference', ...params }, params.id, params.meta);
}

// --- Devices, organisations, people, specimens, coverage ---

export interface DeviceParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  status?: 'active' | 'inactive' | 'entered-in-error' | 'unknown';
  distinctIdentifier?: string;
  manufacturer?: string;
  manufactureDate?: string;
  expirationDate?: string;
  lotNumber?: string;
  serialNumber?: string;
  deviceName: Array<{ name: string; type: 'udi-label-name' | 'user-friendly-name' | 'patient-reported-name' | 'manufacturer-name' | 'model-name' | 'other' }>;
  modelNumber?: string;
  partNumber?: string;
  type?: FhirCodeableConcept;
  patient?: FhirReference;
  owner?: FhirReference;
  contact?: FhirContactPoint[];
  location?: FhirReference;
  url?: string;
  note?: Array<{ text: string; time?: string }>;
  parent?: FhirReference;
  extension?: FhirExtension[];
}

export function createDevice(params: DeviceParams): FhirResource {
  return withIdentity({ resourceType: 'Device', ...params }, params.id, params.meta);
}

export interface OrganizationParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  active?: boolean;
  type?: FhirCodeableConcept[];
  name: string;
  alias?: string[];
  telecom?: FhirContactPoint[];
  address?: FhirAddress[];
  partOf?: FhirReference;
  contact?: Array<{ purpose?: FhirCodeableConcept; name?: FhirHumanName; telecom?: FhirContactPoint[]; address?: FhirAddress }>;
  endpoint?: FhirReference[];
  extension?: FhirExtension[];
}

export function createOrganization(params: OrganizationParams): FhirResource {
  return withIdentity({ resourceType: 'Organization', ...params }, params.id, params.meta);
}

export interface PractitionerParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  active?: boolean;
  name: FhirHumanName[];
  telecom?: FhirContactPoint[];
  address?: FhirAddress[];
  gender?: 'male' | 'female' | 'other' | 'unknown';
  birthDate?: string;
  photo?: FhirAttachment[];
  qualification?: Array<{ identifier?: FhirIdentifier[]; code?: FhirCodeableConcept; period?: FhirPeriod; issuer?: FhirReference }>;
  communication?: FhirCodeableConcept[];
  extension?: FhirExtension[];
}

export function createPractitioner(params: PractitionerParams): FhirResource {
  return withIdentity({ resourceType: 'Practitioner', ...params }, params.id, params.meta);
}

export interface SpecimenParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  accessionIdentifier?: FhirIdentifier;
  status?: 'available' | 'unavailable' | 'unsatisfactory' | 'entered-in-error';
  type?: FhirCodeableConcept;
  subject: FhirReference;
  receivedTime?: string;
  collection?: {
    collector?: FhirReference;
    collectedDateTime?: string;
    collectedPeriod?: FhirPeriod;
    duration?: FhirQuantity;
    quantity?: FhirQuantity;
    method?: FhirCodeableConcept;
    bodySite?: FhirCodeableConcept;
    fastingStatus?: FhirCodeableConcept;
  };
  processing?: Array<{ description?: string; procedure?: FhirCodeableConcept; performer?: FhirReference; timeDateTime?: string; timePeriod?: FhirPeriod }>;
  container?: Array<{ identifier?: FhirIdentifier[]; type?: FhirCodeableConcept; capacity?: FhirQuantity; specimenQuantity?: FhirQuantity; additiveCodeableConcept?: FhirCodeableConcept }>;
  condition?: FhirCodeableConcept[];
  note?: Array<{ text: string; time?: string; authorReference?: FhirReference }>;
  extension?: FhirExtension[];
}

export function createSpecimen(params: SpecimenParams): FhirResource {
  return withIdentity({ resourceType: 'Specimen', ...params }, params.id, params.meta);
}

export interface CoverageParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  status?: 'active' | 'cancelled' | 'draft' | 'entered-in-error';
  type?: FhirCodeableConcept;
  policyHolder?: FhirReference;
  subscriber?: FhirReference;
  subscriberId?: string;
  beneficiary: FhirReference;
  dependent?: string;
  relationship?: FhirCodeableConcept;
  period?: FhirPeriod;
  payor: FhirReference[];
  class?: Array<{ type: FhirCodeableConcept; value: string; name?: string }>;
  order?: number;
  network?: string;
  extension?: FhirExtension[];
}

export function createCoverage(params: CoverageParams): FhirResource {
  return withIdentity({ resourceType: 'Coverage', ...params }, params.id, params.meta);
}

export interface FlagParams {
  id?: string;
  meta?: FhirMeta;
  identifier?: FhirIdentifier[];
  status?: 'active' | 'inactive' | 'entered-in-error';
  category?: FhirCodeableConcept[];
  code: FhirCodeableConcept;
  subject: FhirReference;
  period?: FhirPeriod;
  encounter?: FhirReference;
  author?: FhirReference;
  extension?: FhirExtension[];
}

export function createFlag(params: FlagParams): FhirResource {
  return withIdentity({ resourceType: 'Flag', ...params }, params.id, params.meta);
}

// --- Genomics (HL7 Genomics Reporting shapes) ---

export const GENOMIC_SOURCE_SYSTEM = 'http://www.ncbi.nlm.nih.gov/nuccore';

export interface VariantObservationInput {
  id?: string;
  meta?: FhirMeta;
  subject: FhirReference;
  effectiveDateTime: string;
  /** NCBI RefSeq accession with version, e.g. "NC_000010.11". */
  referenceSequence: string;
  /** 1-based start. */
  start: number;
  /** Inclusive end; equals `start` for SNVs. */
  end: number;
  refAllele: string;
  altAllele: string;
  /** "NM_000059.4" — the transcript the cHGVS is relative to. */
  transcriptReferenceSequence?: string;
  geneSymbol?: string;
  geneHgncId?: string;
  dbsnpId?: string;
  clinvarVariantId?: string;
  /** "c.1234G>A" or "g.12345G>A". */
  dnaChange?: string;
  dnaChangeType?: { code: string; display?: string };
  aminoAcidChange?: string;
  aminoAcidChangeType?: { code: string; display?: string };
  cytogeneticLocation?: string;
  zygosity?: keyof typeof ZYGOSITY;
  genomicSource?: keyof typeof GENOMIC_SOURCE;
  /** NCBI or GRCh; defaults to "GRCh". */
  coordinateSystem?: string;
  display?: string;
  performer?: FhirReference[];
  derivedFrom?: FhirReference[];
  note?: string;
  extension?: FhirExtension[];
}

export const ZYGOSITY = {
  homozygous: 'LA6704-0',
  heterozygous: 'LA6706-5',
  hemizygous: 'LA6705-7',
  homoplasmic: 'LA26322-0',
  heteroplasmic: 'LA26323-8',
  noVariantDetected: 'LA9650-1',
} as const;

export const GENOMIC_SOURCE = {
  germline: 'LA10468-6',
  somatic: 'LA10467-8',
  fetal: 'LA10464-5',
  inherited: 'LA10465-2',
} as const;

/** A sequence-level variant as the Genomics Reporting IG models it (Observation 69548-6 with coded components). */
export function createVariantObservation(input: VariantObservationInput): FhirResource {
  const c = (code: string, display: string): FhirCodeableConcept => loincConcept(code, display);
  const bp = (value: number): FhirQuantity => quantity(value, 'bp', '{bp}');
  const component: ObservationComponent[] = [
    { code: c('48013-7', 'Genomic reference sequence [ID]'), valueCodeableConcept: codeableConcept([coding(GENOMIC_SOURCE_SYSTEM, input.referenceSequence, input.referenceSequence)]) },
    {
      code: c('81254-5', 'Genomic allele start-end'),
      valueRange: { low: bp(input.start), high: bp(input.end) },
    },
    { code: c('69547-8', 'Reference nucleotide'), valueString: input.refAllele },
    ...(input.dnaChange ? [{ code: c('48004-6', 'DNA change (c.HGVS)'), valueCodeableConcept: codeableConcept([coding(SYSTEMS.hgvs, input.dnaChange, input.dnaChange)]) }] : []),
    ...(input.dnaChangeType ? [{ code: c('48019-4', 'DNA change type'), valueCodeableConcept: codeableConcept([coding(SYSTEMS.sequenceOntology, input.dnaChangeType.code, input.dnaChangeType.display)]) }] : []),
    ...(input.aminoAcidChange ? [{ code: c('48005-3', 'Amino acid change (p.HGVS)'), valueCodeableConcept: codeableConcept([coding(SYSTEMS.hgvs, input.aminoAcidChange, input.aminoAcidChange)]) }] : []),
    ...(input.aminoAcidChangeType ? [{ code: c('48006-1', 'Amino acid change type'), valueCodeableConcept: codeableConcept([coding(SYSTEMS.sequenceOntology, input.aminoAcidChangeType.code, input.aminoAcidChangeType.display)]) }] : []),
    ...(input.transcriptReferenceSequence ? [{ code: c('51958-7', 'Transcript reference sequence [ID]'), valueCodeableConcept: codeableConcept([coding(GENOMIC_SOURCE_SYSTEM, input.transcriptReferenceSequence, input.transcriptReferenceSequence)]) }] : []),
    ...(input.dbsnpId ? [{ code: c('81255-2', 'dbSNP ID'), valueCodeableConcept: codeableConcept([coding(SYSTEMS.dbsnp, input.dbsnpId, input.dbsnpId)]) }] : []),
    ...(input.clinvarVariantId ? [{ code: c('48003-8', 'DNA sequence variant [ID]'), valueCodeableConcept: codeableConcept([coding(SYSTEMS.clinvar, input.clinvarVariantId, input.clinvarVariantId)]) }] : []),
    ...(input.display ? [{ code: c('47998-0', 'DNA sequence variant display name'), valueString: input.display }] : []),
    ...(input.cytogeneticLocation ? [{ code: c('48001-2', 'Cytogenetic (chromosome) location'), valueString: input.cytogeneticLocation }] : []),
    ...(input.geneSymbol || input.geneHgncId ? [{ code: c('48018-6', 'Gene studied [ID]'), valueCodeableConcept: codeableConcept(input.geneHgncId ? [coding(SYSTEMS.hgnc, input.geneHgncId, input.geneSymbol)] : [], input.geneSymbol) }] : []),
    { code: c('53034-5', 'Allelic state'), valueCodeableConcept: codeableConcept([coding(SYSTEMS.loinc, ZYGOSITY[input.zygosity ?? 'heterozygous'], input.zygosity ?? 'heterozygous')]) },
    { code: c('48002-0', 'Genomic source class [Type]'), valueCodeableConcept: codeableConcept([coding(SYSTEMS.loinc, GENOMIC_SOURCE[input.genomicSource ?? 'germline'], input.genomicSource ?? 'germline')]) },
    { code: c('92822-6', 'Genomic coordinate system'), valueString: input.coordinateSystem ?? 'GRCh' },
  ];
  return createObservation({
    id: input.id,
    meta: input.meta,
    status: 'final',
    category: ['laboratory'],
    code: c('69548-6', 'Genetic variant assessment'),
    subject: input.subject,
    effectiveDateTime: input.effectiveDateTime,
    performer: input.performer,
    derivedFrom: input.derivedFrom,
    valueCodeableConcept: input.dnaChange
      ? codeableConcept([coding(SYSTEMS.hgvs, input.dnaChange, input.display ?? input.dnaChange)])
      : input.display
        ? codeableConcept([], input.display)
        : undefined,
    component,
    ...(input.note ? { note: [{ text: input.note }] } : {}),
    extension: input.extension,
  });
}

export interface HaplotypeObservationInput {
  id?: string;
  meta?: FhirMeta;
  subject: FhirReference;
  effectiveDateTime: string;
  geneSymbol: string;
  geneHgncId?: string;
  /** Star-allele designation, e.g. "*1/*2" for a diplotype or "*2" for a haplotype. */
  haplotype: string;
  /** PharmCAT / CPIC phenotype call, e.g. "Intermediate metabolizer". */
  phenotype?: string;
  phenotypeSource?: string;
  performer?: FhirReference[];
  derivedFrom?: FhirReference[];
  note?: string;
  extension?: FhirExtension[];
}

/** A pharmacogene diplotype with its metaboliser phenotype. */
export function createHaplotypeObservation(input: HaplotypeObservationInput): FhirResource {
  return createObservation({
    id: input.id,
    meta: input.meta,
    status: 'final',
    category: ['laboratory'],
    code: loincConcept('84414-2', 'Haplotype name [ID]'),
    subject: input.subject,
    effectiveDateTime: input.effectiveDateTime,
    performer: input.performer,
    derivedFrom: input.derivedFrom,
    valueCodeableConcept: codeableConcept([], input.haplotype),
    component: [
      { code: loincConcept('48018-6', 'Gene studied [ID]'), valueCodeableConcept: codeableConcept(input.geneHgncId ? [coding(SYSTEMS.hgnc, input.geneHgncId, input.geneSymbol)] : [], input.geneSymbol) },
      { code: loincConcept('84413-4', 'Genotype name [ID]'), valueString: `${input.geneSymbol}:${input.haplotype}` },
    ],
    ...(input.note ? { note: [{ text: input.note }] } : {}),
    // The metaboliser call has no stable LOINC component of its own; LifeMesh carries it as an extension.
    extension: [
      ...(input.extension ?? []),
      ...(input.phenotype ? [extension(LIFEMESH_EXTENSION.phenotype, { valueString: input.phenotype })] : []),
      ...(input.phenotypeSource ? [extension(LIFEMESH_EXTENSION.phenotypeSource, { valueString: input.phenotypeSource })] : []),
    ],
  });
}

/** LifeMesh-owned extension URLs. */
export const LIFEMESH_EXTENSION = {
  /** URL of the source document, encrypted blob, and provenance tier of an ingested fact. */
  provenance: 'http://lifemesh.org/fhir/StructureDefinition/provenance',
  /** Resource uid inside the vault. */
  resourceUid: 'http://lifemesh.org/fhir/StructureDefinition/resource-uid',
  phenotype: 'http://lifemesh.org/fhir/StructureDefinition/phenotype',
  phenotypeSource: 'http://lifemesh.org/fhir/StructureDefinition/phenotype-source',
} as const;

/** One-paragraph prose summary of a patient's coded facts, used by the copilot and the IPS narrative. */
export function summarizeResources(resources: readonly FhirResource[]): string {
  const count = (type: string): number => resources.filter((r) => r.resourceType === type).length;
  const parts: string[] = [];
  const push = (label: string, n: number): void => {
    if (n) parts.push(`${label} ${n}`);
  };
  push('observations', count('Observation'));
  push('conditions', count('Condition'));
  push('medications', count('MedicationStatement') + count('MedicationRequest'));
  push('allergies', count('AllergyIntolerance'));
  push('immunizations', count('Immunization'));
  push('procedures', count('Procedure'));
  push('encounters', count('Encounter'));
  push('reports', count('DiagnosticReport'));
  push('documents', count('DocumentReference'));
  return parts.length ? parts.join(', ') : 'no structured records';
}

// --- Bundles ---

export interface BundleEntry {
  resource: FhirResource;
  fullUrl?: string;
  request?: { method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'; url: string };
  response?: { status: string; location?: string; etag?: string };
}

export function createBundle(type: 'document' | 'collection' | 'searchset' | 'transaction' | 'batch' | 'history' | 'message', entries: BundleEntry[], options?: { id?: string; timestamp?: string; meta?: FhirMeta }): FhirResource {
  return compact({
    resourceType: 'Bundle',
    id: options?.id,
    meta: options?.meta,
    type,
    timestamp: options?.timestamp,
    entry: entries.map((e) => ({ ...e, fullUrl: e.fullUrl ?? (e.resource.id ? `urn:uuid:${e.resource.id}` : undefined) })),
  }) as FhirResource;
}

export interface IpsSection {
  title: string;
  code?: string;
  entries: BundleEntry[];
  emptyReason?: 'nil-known' | 'not-applicable' | 'not-asked' | 'unknown' | 'withheld' | 'masked' | 'no-content' | 'error';
  text?: string;
}

/**
 * International Patient Summary (IPS) document bundle: Composition first, then
 * the patient and every section resource, all addressed by `urn:uuid:` fullUrls.
 * Resources without an id get one, since section entries must point at them.
 */
export function createIpsBundle(
  patient: FhirResource,
  sections: IpsSection[],
  options?: { id?: string; timestamp?: string; author?: FhirReference; custodian?: FhirReference; title?: string },
): FhirResource {
  const timestamp = options?.timestamp ?? new Date().toISOString();
  const bundleId = options?.id ?? uuidv7();
  const patientResource = patient.id ? patient : { ...patient, id: uuidv7() };
  const authorEntry: BundleEntry | undefined = options?.author
    ? undefined
    : {
        resource: { resourceType: 'Device', id: `${bundleId}-author`, status: 'active', deviceName: [{ name: 'LifeMesh', type: 'manufacturer-name' }] },
        fullUrl: `urn:uuid:${bundleId}-author`,
      };
  const author = options?.author ?? { reference: authorEntry!.fullUrl!, display: 'LifeMesh' };
  const sectionEntries = sections.map((s) => {
    const entries = s.entries.map((e): BundleEntry => {
      const resource = e.resource.id ? e.resource : { ...e.resource, id: uuidv7() };
      return { ...e, resource, fullUrl: e.fullUrl ?? `urn:uuid:${resource.id}` };
    });
    return compact({
      title: s.title,
      code: s.code ? loincConcept(s.code, s.title) : undefined,
      entry: entries.length ? entries.map((e) => ({ reference: e.fullUrl })) : undefined,
      text: s.text ? { status: 'generated', div: `<div xmlns="http://www.w3.org/1999/xhtml">${escapeHtml(s.text)}</div>` } : undefined,
      emptyReason: entries.length ? undefined : (s.emptyReason ?? 'nil-known'),
      resources: entries,
    });
  });
  const compositionId = `${bundleId}-composition`;
  const composition = compact({
    resourceType: 'Composition',
    id: compositionId,
    status: 'final',
    type: loincConcept('60591-5', 'Patient summary Document'),
    subject: { reference: `urn:uuid:${patientResource.id}` },
    date: timestamp,
    author: [author],
    custodian: options?.custodian,
    title: options?.title ?? 'International Patient Summary',
    section: sectionEntries.map(({ resources: _resources, ...section }) => section),
  }) as FhirResource;
  return createBundle(
    'document',
    [{ resource: composition, fullUrl: `urn:uuid:${compositionId}` }, { resource: patientResource }, ...(authorEntry ? [authorEntry] : []), ...sectionEntries.flatMap((s) => s.resources)],
    { id: bundleId, timestamp },
  );
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

// --- Reading helpers ---

/** `ResourceType/id` → `[type, id]`, or undefined for malformed/contained references. */
export function parseReference(ref: FhirReference | string | undefined): { resourceType: string; id: string } | undefined {
  const raw = typeof ref === 'string' ? ref : ref?.reference;
  if (!raw) return undefined;
  const m = /^([A-Za-z]+)\/([A-Za-z0-9\-.]{1,64})$/.exec(raw);
  return m ? { resourceType: m[1]!, id: m[2]! } : undefined;
}

/** First coding of a concept that matches a system. */
export function codingOf(concept: FhirCodeableConcept | undefined, system?: string): FhirCoding | undefined {
  return concept?.coding?.find((c) => (system ? c.system === system : Boolean(c.code)));
}

/** LOINC code of a concept, or undefined. */
export function loincOf(concept: FhirCodeableConcept | undefined): string | undefined {
  return codingOf(concept, SYSTEMS.loinc)?.code;
}

/** Numeric value + UCUM unit of an Observation's value (or of a named component); ranges report `low` as `value` plus `high`. */
export function observationValue(observation: FhirResource, componentLoinc?: string): { value?: number; high?: number; unit?: string; unitDisplay?: string; code?: string; string?: string } {
  const source = componentLoinc
    ? (observation.component as ObservationComponent[] | undefined)?.find((c) => loincOf(c.code) === componentLoinc)
    : (observation as unknown as ObservationValue);
  if (!source) return {};
  if (source.valueQuantity) return { value: source.valueQuantity.value, unit: source.valueQuantity.code ?? source.valueQuantity.unit, unitDisplay: source.valueQuantity.unit, code: source.valueQuantity.code };
  if (source.valueRange) {
    const q = source.valueRange.low ?? source.valueRange.high;
    return compact({ value: source.valueRange.low?.value, high: source.valueRange.high?.value, unit: q?.code ?? q?.unit, unitDisplay: q?.unit, code: q?.code }) as never;
  }
  if (source.valueString !== undefined) return { string: source.valueString };
  if (source.valueCodeableConcept) return { string: source.valueCodeableConcept.text ?? source.valueCodeableConcept.coding?.[0]?.display ?? source.valueCodeableConcept.coding?.[0]?.code };
  if (source.valueInteger !== undefined) return { value: source.valueInteger, unit: '{count}', unitDisplay: 'count', code: '{count}' };
  if (source.valueBoolean !== undefined) return { string: String(source.valueBoolean) };
  return {};
}

/** The numeric value of a lab Observation as stored, with its own reference range, in the Observation's unit. */
export function observationRange(observation: FhirResource): { low?: number; high?: number; unit?: string; appliesTo?: string } {
  const r = (observation.referenceRange as FhirObservationReferenceRange[] | undefined)?.[0];
  return { low: r?.low?.value, high: r?.high?.value, unit: r?.low?.code ?? r?.high?.code ?? r?.low?.unit, appliesTo: r?.appliesTo?.[0]?.text };
}

/** Validate namespace and contradictory displays before any numeric use.
 * Unrecognised, exact vendor tokens can still be handled by signed readers. */
export function quantityUnit(q: FhirQuantity): string | undefined {
  if (q.system !== undefined && q.system !== SYSTEMS.ucum) return;
  const raw = q.code ?? q.unit;
  if (typeof raw !== 'string' || !raw.trim() || raw !== raw.trim()) return;
  if (q.code !== undefined && q.unit !== undefined && (typeof q.unit !== 'string' ||
      (tryConvertUnit(1, q.unit, q.unit) !== undefined && !areUnitsEqual(raw, q.unit)))) return;
  // UCUM prefixes are case sensitive. Do not interpret e.g. Mg as mg.
  const canonical = ucumUnit(raw);
  if (canonical !== raw && /^[A-Za-z]+(?:\/[A-Za-z]+)?$/.test(raw) &&
      canonical.toLowerCase() === raw.toLowerCase() && canonical !== raw.replace(/l$/, 'L')) return;
  return raw;
}

/** An unqualified interval is the only fallback. A band with age, method
 * or other population constraints needs evidence the caller does not have. */
export function applicableReferenceRange(ranges: unknown, sex?: 'male' | 'female'): FhirObservationReferenceRange | undefined {
  if (!Array.isArray(ranges)) return;
  const universal: FhirObservationReferenceRange[] = [];
  const matched: FhirObservationReferenceRange[] = [];
  for (const r of ranges) {
    if (!r || typeof r !== 'object' || r.age !== undefined || r.type !== undefined || r.modifierExtension !== undefined) continue;
    if (r.appliesTo === undefined) universal.push(r);
    else if (sex && Array.isArray(r.appliesTo) && r.appliesTo.length === 1) {
      const condition = r.appliesTo[0];
      if (typeof condition?.text === 'string' && condition.text.trim().toLowerCase() === sex &&
          (condition.coding === undefined || (Array.isArray(condition.coding) && !condition.coding.length))) matched.push(r);
    }
  }
  const choices = matched.length ? matched : universal;
  return choices.length === 1 ? choices[0] : undefined;
}

/** Return only a single, applicable scale. Mixed units need a typed conversion. */
export function referenceRangeForSex(observation: FhirResource, sex?: 'male' | 'female'): { low?: number; high?: number; unit?: string } | undefined {
  const r = applicableReferenceRange(observation.referenceRange, sex);
  if (!r) return;
  const bounds = [r.low, r.high].filter((q): q is FhirQuantity => q !== undefined);
  if (!bounds.length || bounds.some(q => !q || !Number.isFinite(q.value) || q.comparator !== undefined || !quantityUnit(q))) return;
  const unit = quantityUnit(bounds[0]!)!;
  if (bounds.some(q => !areUnitsEqual(quantityUnit(q)!, unit)) ||
      (r.low && r.high && r.low.value! > r.high.value!)) return;
  return { low: r.low?.value, high: r.high?.value, unit };
}

/** Copy of the resource with `text` (the rendered narrative) removed — the vault indexes structured data only. */
export function withoutNarrative(resource: FhirResource): FhirResource {
  const { text: _text, ...rest } = resource;
  return rest as FhirResource;
}

/** All references found anywhere inside a resource (subject, result, hasMember, …). */
export function collectReferences(resource: FhirResource, out: string[] = []): string[] {
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
    } else if (node && typeof node === 'object') {
      const record = asRecord(node);
      if (typeof record.reference === 'string' && record.reference) out.push(record.reference);
      for (const value of Object.values(record)) walk(value);
    }
  };
  walk(resource);
  return out;
}

export { OBSERVATION_CATEGORY };
