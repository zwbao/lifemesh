/** Shared eligibility for FHIR projections, including component values. */
import { isRecord, measurementTime, type FhirResource } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from './database.ts';

type RecordValue = Record<string, unknown>;

export function observationClock(resource: RecordValue): string | undefined {
  // An interval or schedule does not locate a point within it. Ancillary
  // clocks (issued, meta.lastUpdated, storage time) describe other events.
  if (resource.effectivePeriod !== undefined || resource.effectiveTiming !== undefined) return;
  if (resource.effectiveInstant !== undefined) {
    if (resource.effectiveDateTime === undefined && measurementTime(resource.effectiveInstant)) return resource.effectiveInstant as string;
    return;
  }
  if (measurementTime(resource.effectiveDateTime, true)) return resource.effectiveDateTime as string;
}

export function observationIssue(resource: RecordValue, part: RecordValue): 'source_status' | 'invalid_value' | undefined {
  if ((resource.status !== 'final' && resource.status !== 'amended' && resource.status !== 'corrected') ||
      resource.modifierExtension !== undefined || part.modifierExtension !== undefined ||
      part.dataAbsentReason !== undefined) return 'source_status';
  if (Object.keys(part).filter(k => /^value[A-Z]/.test(k) && part[k] !== undefined).length !== 1) return 'invalid_value';
}

/** Multiple codings may be translations. Disagreeing versions or codes
 * within the matched system cannot be resolved by taking the first one. */
export function distinctCoding(items: RecordValue[], system: string): boolean {
  const members = items.filter(c => c.system === system);
  return members.length > 0 && members.every(c => typeof c.code === 'string' && c.code && c.code === members[0]!.code &&
    c.version === members[0]!.version && (c.version === undefined || (typeof c.version === 'string' && c.version.trim() !== '')));
}

/** Resolve only an unambiguous, live, same-subject specimen in this profile.
 * FHIR status is optional. An explicit unavailable or invalid status is fatal. */
export function specimenResolver(db: VaultDatabase) {
  const get = db.prepare("SELECT r.fhir_json,r.attestation_id,a.issuer_name,a.issuer_did_or_url FROM fhir_resources r " +
    "JOIN provenance_attestations a ON a.attestation_id=r.attestation_id AND a.profile_id=r.profile_id " +
    "WHERE r.profile_id=? AND r.resource_type='Specimen' AND r.fhir_id=? AND r.is_deleted=0");
  return (profile: string, resource: FhirResource, source: Provenance): FhirResource | undefined => {
    const ref = isRecord(resource.specimen) ? resource.specimen.reference : undefined;
    if (typeof ref !== 'string' || !/^Specimen\/[A-Za-z0-9.-]{1,64}$/.test(ref)) return;
    const origin = sourceNamespace(resource, source);
    const matches = (get.all(profile, ref.slice('Specimen/'.length)) as Array<Provenance & {fhir_json: string}>)
      .map(row => ({ row, specimen: JSON.parse(row.fhir_json) as FhirResource }))
      .filter(({ specimen, row }) => sourceNamespace(specimen, row) === origin);
    if (matches.length !== 1) return;
    const { specimen } = matches[0]!;
    if (specimen.resourceType !== 'Specimen' || ref !== 'Specimen/' + specimen.id ||
        (specimen.status !== undefined && specimen.status !== 'available') || specimen.modifierExtension !== undefined ||
        !isRecord(specimen.subject) || !isRecord(resource.subject) || !resource.subject.reference ||
        specimen.subject.reference !== resource.subject.reference) return;
    return specimen;
  };
}

export type Provenance = { attestation_id: string; issuer_did_or_url?: string | null; issuer_name?: string | null };

/** Local source scope. A bare resource id is not globally unique. */
export function sourceNamespace(resource: FhirResource, source: Provenance): string {
  const origin = resource.meta?.source || undefined;
  return JSON.stringify([origin, source.issuer_did_or_url || source.issuer_name || (origin ? undefined : source.attestation_id)]);
}

export function indexClinicalIdentity(db: VaultDatabase) {
  db.exec('CREATE INDEX IF NOT EXISTS lm_fhir_identity ON fhir_resources(profile_id,resource_type,fhir_id,is_deleted)');
}

/** Concurrent candidates from one authority survive in the raw store,
 * but none may become the representative merely because it arrived last. */
export function revisionResolver(db: VaultDatabase) {
  const peers = db.prepare("SELECT r.fhir_json,r.attestation_id,a.issuer_name,a.issuer_did_or_url FROM fhir_resources r " +
    "JOIN provenance_attestations a ON a.attestation_id=r.attestation_id AND a.profile_id=r.profile_id " +
    "WHERE r.profile_id=? AND r.resource_type='Observation' AND r.fhir_id=? AND r.is_deleted=0");
  return (profile: string, resource: FhirResource, source: Provenance): boolean => {
    if (!resource.id) return false;
    const rows = peers.all(profile, resource.id) as Array<Provenance & { fhir_json: string }>;
    if (rows.length <= 1) return rows.length === 1;
    const origin = sourceNamespace(resource, source);
    return rows.filter(r => sourceNamespace(JSON.parse(r.fhir_json), r) === origin).length === 1;
  };
}
