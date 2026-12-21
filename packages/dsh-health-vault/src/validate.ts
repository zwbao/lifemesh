/**
 * Structural FHIR R4 validation for the fourteen resource types `vault.db`
 * accepts. It checks what storage depends on — identity, required elements,
 * the cardinality rules of each type and the two Observation invariants — so a
 * resource handed to CQL later has the same shape a FHIR server would return.
 */
import { SYSTEMS, type FhirCodeableConcept, type FhirResource, referenceRangeForSex } from '@lifemesh/dsh-health-core/util';
import { isRecord } from '@lifemesh/dsh-health-core/util';

/** The `resource_type` CHECK list of the PRD's `fhir_resources` table. */
export const VAULT_RESOURCE_TYPES = [
  'Patient',
  'Condition',
  'Observation',
  'MedicationStatement',
  'MedicationRequest',
  'Procedure',
  'DiagnosticReport',
  'AllergyIntolerance',
  'Immunization',
  'FamilyMemberHistory',
  'Encounter',
  'Specimen',
  'DocumentReference',
  'MolecularSequence',
] as const;

export type VaultResourceType = (typeof VAULT_RESOURCE_TYPES)[number];

export interface ValidationIssue {
  path: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface ValidationResult {
  resource?: FhirResource;
  issues: ValidationIssue[];
}

const FHIR_ID = /^[A-Za-z0-9\-.]{1,64}$/;

const STATUS_VALUES: Record<string, readonly string[]> = {
  Observation: ['registered', 'partial', 'preliminary', 'final', 'amended', 'corrected', 'cancelled', 'entered-in-error', 'unknown'],
  MedicationStatement: ['active', 'completed', 'entered-in-error', 'intended', 'stopped', 'on-hold', 'unknown', 'not-taken'],
  MedicationRequest: ['draft', 'active', 'on-hold', 'cancelled', 'completed', 'entered-in-error', 'stopped', 'unknown'],
  Immunization: ['completed', 'entered-in-error', 'not-done'],
  Procedure: ['preparation', 'in-progress', 'not-done', 'on-hold', 'stopped', 'completed', 'entered-in-error', 'unknown'],
  DiagnosticReport: ['registered', 'partial', 'preliminary', 'final', 'amended', 'cancelled', 'entered-in-error'],
  DocumentReference: ['current', 'superseded', 'entered-in-error'],
  FamilyMemberHistory: ['partial', 'completed', 'entered-in-error', 'health-unknown'],
  Encounter: ['planned', 'arrived', 'triaged', 'in-progress', 'onleave', 'finished', 'cancelled'],
};

// Every non-Patient record in a personal vault must have an owner, even
// where FHIR itself permits the patient reference to be omitted.
const PATIENT_FIELD = new Set(['AllergyIntolerance', 'Immunization', 'FamilyMemberHistory', 'MolecularSequence']);

function collectNullPaths(node: unknown, path: string, out: ValidationIssue[]): void {
  if (node === null) {
    out.push({ path, severity: 'error', message: 'FHIR JSON has no null; omit the element instead' });
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => collectNullPaths(item, `${path}[${index}]`, out));
    return;
  }
  if (isRecord(node)) {
    for (const [key, value] of Object.entries(node)) collectNullPaths(value, path ? `${path}.${key}` : key, out);
  }
}

function hasChoice(resource: Record<string, unknown>, field: string): boolean {
  return Object.keys(resource).some((key) => key.startsWith(`${field}`));
}

function conceptIssue(path: string, concept: unknown, issues: ValidationIssue[]): void {
  if (concept === undefined) return;
  if (!isRecord(concept)) {
    issues.push({ path, severity: 'error', message: 'must be a CodeableConcept object' });
    return;
  }
  if (concept.coding !== undefined && !Array.isArray(concept.coding)) issues.push({ path: `${path}.coding`, severity: 'error', message: 'coding must be an array' });
}

/** Validate an unknown value as one of the vault's FHIR resources. */
export function validateFhirResource(input: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  collectNullPaths(input, '', issues);
  if (!isRecord(input)) return { issues: [...issues, { path: '', severity: 'error', message: 'resource must be a JSON object' }] };
  const resourceType = input.resourceType;
  if (typeof resourceType !== 'string' || !(VAULT_RESOURCE_TYPES as readonly string[]).includes(resourceType)) {
    issues.push({ path: 'resourceType', severity: 'error', message: `must be one of ${VAULT_RESOURCE_TYPES.join(', ')}` });
    return { issues };
  }
  if (typeof input.id !== 'string' || !FHIR_ID.test(input.id)) {
    issues.push({ path: 'id', severity: 'error', message: 'a FHIR id (letters, digits, "-", "." ; max 64) is required' });
  }
  const patientField = PATIENT_FIELD.has(resourceType) ? 'patient' : 'subject';
  if (resourceType !== 'Patient' && !isRecord(input[patientField])) {
    issues.push({ path: patientField, severity: 'error', message: `${resourceType}.${patientField} is required (a reference to the Patient)` });
  }
  for (const field of ['subject', 'patient']) {
    const ref = input[field];
    if (ref !== undefined && (!isRecord(ref) || typeof ref.reference !== 'string' ||
        !/^Patient\/[A-Za-z0-9.-]{1,64}$/.test(ref.reference) || (ref.type !== undefined && ref.type !== 'Patient'))) {
      issues.push({ path: field + '.reference', severity: 'error', message: 'must reference a Patient in this vault' });
    }
  }
  if (isRecord(input.subject) && isRecord(input.patient) && input.subject.reference !== input.patient.reference) {
    issues.push({ path: 'patient.reference', severity: 'error', message: 'conflicting patient references' });
  }
  const allowed = STATUS_VALUES[resourceType];
  if (allowed) {
    if (typeof input.status !== 'string') issues.push({ path: 'status', severity: 'error', message: `${resourceType}.status is required` });
    else if (!allowed.includes(input.status)) issues.push({ path: 'status', severity: 'error', message: `"${input.status}" is not a valid ${resourceType} status (${allowed.join(', ')})` });
  }

  switch (resourceType) {
    case 'Observation': {
      conceptIssue('code', input.code, issues);
      if (!isRecord(input.code)) issues.push({ path: 'code', severity: 'error', message: 'Observation.code is required' });
      const hasValue = ['valueQuantity', 'valueCodeableConcept', 'valueString', 'valueBoolean', 'valueInteger', 'valueRange', 'valueRatio', 'valueSampledData', 'valueTime', 'valueDateTime', 'valuePeriod'].some((k) => input[k] !== undefined);
      if (isRecord(input.dataAbsentReason) && hasValue) issues.push({ path: 'dataAbsentReason', severity: 'error', message: 'obs-6: dataAbsentReason may only be present if there is no value[x]' });
      if (Array.isArray(input.component) && isRecord(input.code)) {
        const mainCode = codingKey(input.code);
        for (const [index, component] of input.component.entries()) {
          if (!isRecord(component)) {
            issues.push({ path: `component[${index}]`, severity: 'error', message: 'component must be an object' });
            continue;
          }
          if (!isRecord(component.code)) issues.push({ path: `component[${index}].code`, severity: 'error', message: 'component.code is required' });
          if (hasValue && isRecord(component.code) && codingKey(component.code) === mainCode && hasAnyValue(component)) {
            issues.push({ path: `component[${index}]`, severity: 'error', message: 'obs-7: a component code may not repeat the Observation code when both carry values' });
          }
        }
      }
      if (Array.isArray(input.referenceRange)) {
        for (const [index, range] of input.referenceRange.entries()) {
          if (!isRecord(range)) issues.push({ path: `referenceRange[${index}]`, severity: 'error', message: 'referenceRange entry must be an object' });
        }
      }
      if (isRecord(input.valueQuantity)) quantityIssue('valueQuantity', input.valueQuantity, issues);
      break;
    }
    case 'Condition':
      conceptIssue('code', input.code, issues);
      // con-3: a code is mandatory unless the condition was refuted or recorded in error.
      conceptIssue('verificationStatus', input.verificationStatus, issues);
      conceptIssue('clinicalStatus', input.clinicalStatus, issues);
      if (!isRecord(input.code)) {
        const verification = input.verificationStatus as Record<string, unknown> | undefined;
        const refuted = codingKey(verification)?.endsWith('|refuted') || codingKey(verification)?.endsWith('|entered-in-error');
        issues.push({ path: 'code', severity: refuted ? 'warning' : 'error', message: refuted ? 'Condition.code is absent' : 'con-3: Condition.code is required (a Condition must say what it is)' });
      }
      break;
    case 'AllergyIntolerance':
      conceptIssue('code', input.code, issues);
      if (!isRecord(input.code)) issues.push({ path: 'code', severity: 'error', message: 'AllergyIntolerance.code (the allergen) is required' });
      break;
    case 'MedicationStatement':
    case 'MedicationRequest':
      if (!hasChoice(input, 'medication')) issues.push({ path: 'medication[x]', severity: 'error', message: `${resourceType} needs medicationCodeableConcept or medicationReference` });
      if (resourceType === 'MedicationRequest' && typeof input.intent !== 'string') issues.push({ path: 'intent', severity: 'error', message: 'MedicationRequest.intent is required' });
      break;
    case 'Immunization':
      conceptIssue('vaccineCode', input.vaccineCode, issues);
      if (!isRecord(input.vaccineCode)) issues.push({ path: 'vaccineCode', severity: 'error', message: 'Immunization.vaccineCode is required' });
      if (!hasChoice(input, 'occurrence')) issues.push({ path: 'occurrence[x]', severity: 'error', message: 'Immunization.occurrenceDateTime (or -String) is required' });
      if (typeof input.recorded !== 'string') issues.push({ path: 'recorded', severity: 'error', message: 'Immunization.recorded is required' });
      break;
    case 'Procedure':
      conceptIssue('code', input.code, issues);
      break;
    case 'DiagnosticReport':
      conceptIssue('code', input.code, issues);
      if (!isRecord(input.code)) issues.push({ path: 'code', severity: 'error', message: 'DiagnosticReport.code is required' });
      break;
    case 'DocumentReference':
      conceptIssue('type', input.type, issues);
      if (!isRecord(input.type)) issues.push({ path: 'type', severity: 'error', message: 'DocumentReference.type is required' });
      if (!Array.isArray(input.content) || input.content.length === 0) issues.push({ path: 'content', severity: 'error', message: 'DocumentReference needs at least one content.attachment' });
      break;
    case 'Encounter':
      if (!isRecord(input.class)) issues.push({ path: 'class', severity: 'error', message: 'Encounter.class is required (a Coding, e.g. v3-ActCode AMB)' });
      break;
    case 'FamilyMemberHistory':
      if (!Array.isArray(input.condition) && input.condition === undefined && !isRecord(input.relationship)) {
        issues.push({ path: 'relationship', severity: 'warning', message: 'FamilyMemberHistory without conditions should state the relationship' });
      }
      break;
    case 'MolecularSequence':
      if (typeof input.coordinateSystem !== 'string') issues.push({ path: 'coordinateSystem', severity: 'error', message: 'MolecularSequence.coordinateSystem is required' });
      break;
    case 'Patient':
      if (input.birthDate !== undefined && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(String(input.birthDate))) {
        issues.push({ path: 'birthDate', severity: 'error', message: 'birthDate must be YYYY, YYYY-MM or YYYY-MM-DD' });
      }
      break;
  }
  return { resource: input as FhirResource, issues };
}

function hasAnyValue(component: Record<string, unknown>): boolean {
  return Object.keys(component).some((key) => key.startsWith('value'));
}

function codingKey(concept: Record<string, unknown> | undefined): string | undefined {
  if (!concept) return undefined;
  const coding = Array.isArray(concept.coding) ? (concept.coding as FhirCodeableConcept['coding']) : undefined;
  const first = coding?.find((c) => c.code);
  return first ? `${first.system ?? ''}|${first.code}` : undefined;
}

function quantityIssue(path: string, quantity: unknown, issues: ValidationIssue[]): void {
  if (!isRecord(quantity)) {
    issues.push({ path, severity: 'error', message: 'must be a Quantity object' });
    return;
  }
  if (quantity.value !== undefined && (typeof quantity.value !== 'number' || !Number.isFinite(quantity.value))) {
    issues.push({ path: `${path}.value`, severity: 'error', message: 'Quantity.value must be a finite number' });
  }
  if (quantity.system !== undefined && quantity.system !== SYSTEMS.ucum) {
    issues.push({ path: `${path}.system`, severity: 'warning', message: `unit system should be ${SYSTEMS.ucum}` });
  }
}

/** Only a range with known applicability and a single scale. */
export function numericReferenceRange(resource: FhirResource, sex?: 'male' | 'female'): { low?: number; high?: number; unit?: string } | undefined {
  return referenceRangeForSex(resource, sex);
}
