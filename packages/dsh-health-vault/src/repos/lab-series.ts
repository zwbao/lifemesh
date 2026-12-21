import { createHash } from 'node:crypto';
import { analyteByLoinc, canonicalJsonStringify, findAnalyte, isRecord, measurementWindow, type FhirResource } from '@lifemesh/dsh-health-core/util';
import type { LabTrendPoint, LabTrendQuery, LabTrendSeries, ProvenanceTier } from '@lifemesh/dsh-health-core/contracts';
import type { VaultDatabase } from '../database.ts';
import { dictionaryRange, observationIndexRows, type ObservationIndexRow } from '../indexer.ts';
import { revisionResolver, sourceNamespace, specimenResolver } from '../observation.ts';

type Source = {
  resource_uid: string; candidates: number; fhir_json: string; provenance_tier: ProvenanceTier;
  attestation_id: string; issuer_did_or_url?: string; issuer_name?: string; local_job_id?: string;
};
type Candidate = { point: LabTrendPoint; rangeUnverified: boolean };
type Group = { key: string; loincCode: string; context: string; unverified: boolean; samples: Map<string, Candidate | null> };
export interface LabSnapshot {
  series: LabTrendSeries[];
  /** Local reconciliation only. Never added to the model-facing result. */
  conflicts: Array<{ key: string; loincCode: string; count: number }>;
}

// Coded identities are independent of translations, labels and coding order.
function context(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(context).map(canonicalJsonStringify).sort();
  if (!isRecord(value)) return value;
  if (Array.isArray(value.coding) && value.coding.length) return context(value.coding);
  if (value.system && value.code) return [value.system, value.code, value.version];
  if (value.reference || value.identifier) return [value.reference, value.identifier];
  return value;
}

function groupContext(row: ObservationIndexRow, resource: FhirResource, source: Source, specimen?: FhirResource) {
  const collection = isRecord(specimen?.collection) ? specimen.collection : {};
  const origin = sourceNamespace(resource, source);
  return canonicalJsonStringify([
    row.loincCode, row.codingVersion, row.unitUcum, row.observedAt.length, origin,
    context(resource.method), context(resource.bodySite), context(resource.device), context(resource.performer),
    context(resource.specimen), context(specimen?.type), context(collection.method), context(collection.bodySite),
    context(collection.fastingStatus), context(resource.focus), context(resource.derivedFrom),
    row.unitUnverified ? row.obsIdxId : undefined,
  ]);
}

function add(groups: Map<string, Group>, source: Source, resource: FhirResource, specimen: FhirResource | undefined, row: ObservationIndexRow, current: boolean) {
  const { observedAt, valueNumeric, loincCode, unitUnverified, rangeUnverified, codingVersion: _, profileId: __, ...rest } = row;
  if (!loincCode || valueNumeric === undefined || !Number.isFinite(valueNumeric)) return;
  const key = analyteByLoinc(loincCode)?.key ?? loincCode;
  const identity = groupContext(row, resource, source, specimen);
  let group = groups.get(identity);
  if (!group) {
    group = { key, loincCode, context: identity, unverified: !!unitUnverified, samples: new Map() };
    groups.set(identity, group);
  }
  const previous = group.samples.get(observedAt);
  if (previous === null) return; // A third copy cannot settle a disagreement.
  if (!current || (previous && (previous.point.valueNumeric !== valueNumeric ||
      previous.point.refRangeLow !== row.refRangeLow || previous.point.refRangeHigh !== row.refRangeHigh ||
      previous.point.interpretationFlag !== row.interpretationFlag || previous.rangeUnverified !== !!rangeUnverified))) {
    group.samples.set(observedAt, null);
    return;
  }
  if (previous) return; // Source order places the best attested duplicate first.
  group.samples.set(observedAt, {
    point: {
      ...rest, observedAt, loincCode, valueNumeric, provenanceTier: source.provenance_tier,
      ...(source.local_job_id ? { localJobId: source.local_job_id } : {}),
    },
    rangeUnverified: !!rangeUnverified,
  });
}

/** Replay live originals in one read transaction. Legacy value/time columns
 * can be rounded, carry a superseded reference or contain a fallback clock. */
export function labSnapshot(db: VaultDatabase, query: LabTrendQuery, sex?: 'male' | 'female'): LabSnapshot {
  if (!query.profileId?.trim()) throw new RangeError('Missing profile');
  const { from, to } = measurementWindow(query.dateFrom, query.dateTo);
  const instantWindow = (from ?? to)?.length === 24;
  const codes = new Set(query.loincCodes ?? []);
  for (const name of query.analyteNames ?? []) {
    const code = findAnalyte(name)?.loinc;
    if (code) codes.add(code);
  }
  if (query.analyteNames?.length && !codes.size) return { series: [], conflicts: [] };

  const job = query.includeSource === true ? ", (SELECT j.job_id FROM ingestion_jobs j " +
    "JOIN raw_blob_manifests b ON b.blob_id=j.blob_id AND b.profile_id=j.profile_id " +
    "WHERE j.profile_id=r.profile_id AND j.blob_id=r.source_blob_id AND j.pipeline_type='pdf_ocr_fhir' " +
    "AND j.status IN ('committed','awaiting_user_review') AND b.category='clinical_pdf' AND (b.mime_type='application/pdf' OR " +
    "(b.mime_type='text/plain' AND json_valid(j.pending_review_json) " +
    "AND json_type(j.pending_review_json,'$.textDocument.pages')='integer' AND json_extract(j.pending_review_json,'$.textDocument.pages')>0)) " +
    "ORDER BY j.created_at,j.job_id LIMIT 1) AS local_job_id " : '';
  const sources = db.prepare("SELECT r.resource_uid,COUNT(*) OVER(PARTITION BY r.fhir_id) AS candidates,r.fhir_json,r.provenance_tier,r.attestation_id,a.issuer_name,a.issuer_did_or_url " + job +
    "FROM fhir_resources r JOIN provenance_attestations a ON a.profile_id=r.profile_id AND a.attestation_id=r.attestation_id " +
    "WHERE r.profile_id=? AND r.resource_type='Observation' AND r.is_deleted=0 " +
    "ORDER BY r.provenance_tier,r.user_verified DESC,r.fhir_id,r.resource_uid");
  const resolve = specimenResolver(db);
  const unique = revisionResolver(db);
  const groups = new Map<string, Group>();
  for (const source of sources.iterate(query.profileId) as Iterable<Source>) {
    const resource: FhirResource = JSON.parse(source.fhir_json);
    const specimen = resolve(query.profileId, resource, source);
    const current = source.candidates === 1 || unique(query.profileId, resource, source);
    for (const row of observationIndexRows(resource, { resourceUid: source.resource_uid, profileId: query.profileId, sex, specimen })) {
      if (!row.loincCode || (codes.size && !codes.has(row.loincCode))) continue;
      if ((instantWindow && row.observedAt.length !== 24) || (from && row.observedAt < from) || (to && row.observedAt >= to)) continue;
      add(groups, source, resource, specimen, row, current);
    }
  }

  const counts = new Map<string, number>();
  for (const g of groups.values()) if (!g.unverified) counts.set(g.key, (counts.get(g.key) ?? 0) + 1);
  const series: LabTrendSeries[] = [];
  const conflicts: LabSnapshot['conflicts'] = [];
  for (const g of groups.values()) {
    const samples = [...g.samples.values()].filter((p): p is Candidate => !!p);
    const points = samples.map(s => s.point).sort((a, b) => a.observedAt.localeCompare(b.observedAt));
    const first = points[0];
    const suffix = g.unverified || counts.get(g.key)! > 1
      ? ':' + createHash('sha256').update(g.context).digest('hex').slice(0, 32) : '';
    const count = g.samples.size - samples.length;
    if (count) conflicts.push({ key: g.key + suffix, loincCode: g.loincCode, count });
    if (!first) continue;
    const item: LabTrendSeries = {
      key: g.key + suffix, loincCode: first.loincCode, analyteName: first.analyteName,
      unitUcum: first.unitUcum ?? '', points,
    };
    if (g.unverified) item.unitUnverified = true;
    else if (samples.some(s => s.rangeUnverified) ||
        points.some(p => p.refRangeLow !== first.refRangeLow || p.refRangeHigh !== first.refRangeHigh)) {
      item.referenceSource = 'varying';
    } else if (first.refRangeLow !== undefined || first.refRangeHigh !== undefined) {
      item.referenceSource = 'printed';
      item.refRangeLow = first.refRangeLow;
      item.refRangeHigh = first.refRangeHigh;
    } else {
      const fallback = dictionaryRange(first.loincCode, sex);
      if (fallback?.unit === item.unitUcum) {
        item.referenceSource = 'dictionary';
        item.refRangeLow = fallback.low;
        item.refRangeHigh = fallback.high;
      }
    }
    series.push(item);
  }
  return { series: series.sort((a, b) => a.key.localeCompare(b.key)), conflicts: conflicts.sort((a, b) => a.key.localeCompare(b.key)) };
}

export function labSeries(db: VaultDatabase, query: LabTrendQuery, sex?: 'male' | 'female'): LabTrendSeries[] {
  return labSnapshot(db, query, sex).series;
}
