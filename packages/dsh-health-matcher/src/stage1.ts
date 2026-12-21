/**
 * Stage 1: zero-token deterministic screening (docs/03 §4.1). For one profile and one demand:
 * provenance floor → the ELM library on the real CQL engine → the omics probes on the local store.
 * Only a supported hard failure ends an evaluation. Missing evidence stays undetermined.
 */
import type { DemandManifest, ProvenanceTier } from '@lifemesh/dsh-health-core/contracts';
import { z } from 'zod';
import { evaluateClinical, partialDateBounds, statementHints, type CqlEngine, type CqlEvaluation, type FhirBundle, type TriState } from './cql.ts';
import type { Stage1Hint } from './stage2.ts';

type FhirResource = Record<string, unknown>;

export interface Stage1Profile {
  profileId: string;
  biologicalSex: string;
  birthYear?: number;
  birthMonth?: number;
  birthDay?: number;
}

export interface ProfileResource {
  resourceUid: string;
  resource: FhirResource;
  tier: ProvenanceTier;
}

export interface ProfileData {
  patient?: FhirResource;
  resources: ProfileResource[];
}

/** Tier 1 beats Tier 2 beats Tier 3; a demand's floor must be met by the best data the profile holds. */
export const TIER_RANK: Record<ProvenanceTier, number> = { Tier1: 3, Tier2: 2, Tier3: 1 };

export function meetsTier(best: ProvenanceTier | undefined, minimum: ProvenanceTier): boolean {
  return best !== undefined && Object.hasOwn(TIER_RANK, best) && Object.hasOwn(TIER_RANK, minimum) && TIER_RANK[best] >= TIER_RANK[minimum];
}

const pad = (value: number): string => String(value).padStart(2, '0');

/**
 * The profile as one in-memory FHIR Bundle for the CQL engine. Every clinical resource references the
 * profile's Patient; when the vault has no Patient resource yet one is synthesised from the profile
 * (sex, birth date to the precision the profile knows). Conditions without their own `code.text` get
 * the first coding's display copied into it — the engine cannot index into `code.coding[]`.
 */
export function assembleBundle(profile: Stage1Profile, data: ProfileData): { bundle: FhirBundle; entryUids: Array<string | undefined> } {
  const patient: FhirResource =
    data.patient && typeof data.patient === 'object'
      ? data.patient
      : {
          resourceType: 'Patient',
          id: `pat-${profile.profileId}`,
          ...(profile.biologicalSex !== 'unknown' ? { gender: profile.biologicalSex } : {}),
          ...(profile.birthYear !== undefined ? { birthDate: profile.birthDay !== undefined && profile.birthMonth !== undefined ? `${profile.birthYear}-${pad(profile.birthMonth)}-${pad(profile.birthDay)}` : String(profile.birthYear) } : {}),
        };
  const entryUids: Array<string | undefined> = [undefined];
  const entry = [{ resource: patient }];
  for (const { resourceUid, resource } of data.resources) {
    if (resource['resourceType'] === 'Patient') continue;
    let copy = resource;
    if (resource['resourceType'] === 'Condition') {
      const code = resource['code'] as FhirResource | undefined;
      const coding = (code?.['coding'] as FhirResource[] | undefined)?.[0];
      if (code && typeof code['text'] !== 'string' && coding && (typeof coding['display'] === 'string' || typeof coding['code'] === 'string')) copy = { ...resource, code: { ...code, text: String(coding['display'] ?? coding['code']) } };
    }
    entry.push({ resource: copy });
    entryUids.push(resourceUid);
  }
  return { bundle: { resourceType: 'Bundle', type: 'collection', entry }, entryUids };
}

export interface OmicsProbeDependency {
  evaluateOmicsProbes(profileId: string, probes: Record<string, unknown>): Promise<{ verdict: TriState; evidence: Record<string, unknown> }>;
}

export type PruneReason = 'provenance_tier' | 'clinical_fail' | 'omics_fail' | 'no_criteria' | 'unavailable';

export interface Stage1Result {
  verdict: TriState;
  /** True when the demand was ended here and must not reach Stage 2. */
  pruned: boolean;
  pruneReason?: PruneReason;
  reason?: string;
  clinical?: CqlEvaluation;
  omics?: { verdict: TriState; evidence: Record<string, unknown> };
  hints: Stage1Hint[];
  durationMs: number;
}

export interface Stage1Input {
  profile: Stage1Profile;
  data: ProfileData;
  manifest: DemandManifest;
  bestTier: ProvenanceTier | undefined;
  engine: CqlEngine;
  omics: OmicsProbeDependency;
  now?: Date;
}

const combine = (...parts: TriState[]): TriState => (parts.includes('FAIL') ? 'FAIL' : parts.includes('INDETERMINATE') ? 'INDETERMINATE' : 'PASS');

/** Only use supported demographics. A profile edit need not have updated an older FHIR Patient. */
function screeningPatient(profile: Stage1Profile, patient: ProfileResource, minimum: ProvenanceTier): FhirResource {
  const { id, birthDate, gender } = patient.resource;
  const anchor: FhirResource = { resourceType: 'Patient', id };
  if (!meetsTier(patient.tier, minimum)) return anchor;
  if ((gender === 'male' || gender === 'female' || gender === 'other') && gender === profile.biologicalSex) anchor.gender = gender;
  if (typeof birthDate === 'string' && (partialDateBounds(birthDate) || z.iso.date().safeParse(birthDate).success)) {
    const known = [profile.birthYear, profile.birthMonth, profile.birthDay];
    if (birthDate.split('-').every((part, i) => known[i] === undefined || known[i] === Number(part))) anchor.birthDate = birthDate;
  }
  return anchor;
}

/** A failed calculation is unavailable for this demand and can be retried. */
export async function runStage1(input: Stage1Input): Promise<Stage1Result> {
  const started = performance.now();
  const done = (result: Omit<Stage1Result, 'durationMs' | 'hints'>, hints: Stage1Hint[] = []): Stage1Result => ({ ...result, hints, durationMs: performance.now() - started });

  if (!meetsTier(input.bestTier, input.manifest.min_provenance_tier)) {
    return done({ verdict: 'INDETERMINATE', pruned: true, pruneReason: 'provenance_tier', reason: `档案最高可信度 ${input.bestTier ?? '无数据'} 低于需求要求的 ${input.manifest.min_provenance_tier}` });
  }
  const patients = input.data.resources.filter(row => row.resource.resourceType === 'Patient');
  const patient = patients[0];
  const id = patient?.resource.id;
  if (patients.length !== 1 || !patient || typeof id !== 'string' || !id || id !== input.data.patient?.id) {
    return done({ verdict: 'INDETERMINATE', pruned: true, pruneReason: 'unavailable', reason: '无法确认唯一档案主体' });
  }
  const minimum = input.manifest.min_provenance_tier;
  const resources = input.data.resources.filter(({ resource, tier }) => {
    if (!meetsTier(tier, minimum)) return false;
    const subjects = [resource.subject, resource.patient].filter(ref => ref !== undefined);
    if (!subjects.length || subjects.some(ref => (ref as { reference?: string } | null)?.reference !== `Patient/${id}`)) return false;
    if (resource.resourceType === 'Observation') {
      const quantity = resource.valueQuantity as FhirResource | undefined;
      if (!['final', 'amended', 'corrected'].includes(String(resource.status)) || resource.dataAbsentReason || quantity?.comparator !== undefined) return false;
    }
    return true;
  });
  const { bundle, entryUids } = assembleBundle(input.profile, {
    patient: screeningPatient(input.profile, patient, minimum),
    resources,
  });
  const uidOf = (index: number): string | undefined => entryUids[index];

  let clinical: CqlEvaluation | undefined;
  const elm = input.manifest.eligibility?.stage1_cql_elm;
  if (elm && typeof elm === 'object') {
    try {
      clinical = await evaluateClinical(elm, bundle, { engine: input.engine, ...(input.now ? { now: input.now } : {}) });
    } catch {
      clinical = { verdict: 'INDETERMINATE', unavailable: true, statements: [], ageYears: null, durationMs: 0, timedOut: false, error: 'CQL unavailable' };
    }
    if (clinical.timedOut || clinical.unavailable) return done({ verdict: 'INDETERMINATE', pruned: true, pruneReason: 'unavailable', reason: '计算暂未完成，等待重试', clinical });
    if (clinical.verdict === 'FAIL') return done({ verdict: 'FAIL', pruned: true, pruneReason: 'clinical_fail', reason: clinical.error ?? clinical.statements.find((s) => s.tri === 'FAIL')?.reason ?? '不满足临床硬条件', clinical });
  }

  let omics: Stage1Result['omics'];
  const probes = input.manifest.eligibility?.stage1_omics_probes;
  if (probes?.clauses?.length) {
    try {
      omics = await input.omics.evaluateOmicsProbes(input.profile.profileId, probes as unknown as Record<string, unknown>);
    } catch {
      omics = { verdict: 'INDETERMINATE', evidence: { error: 'unavailable' } };
    }
    if (!omics?.evidence || omics.evidence.error || !['PASS', 'FAIL', 'INDETERMINATE'].includes(omics.verdict)) return done({ verdict: 'INDETERMINATE', pruned: true, pruneReason: 'unavailable', reason: '特征查询暂未完成，等待重试', clinical, omics });
    if (omics.verdict === 'FAIL') return done({ verdict: 'FAIL', pruned: true, pruneReason: 'omics_fail', reason: '不满足组学探针', clinical, omics });
  }

  if (!clinical && !omics) return done({ verdict: 'INDETERMINATE', pruned: true, pruneReason: 'no_criteria', reason: '需求既没有 CQL 也没有组学探针，无法评估' });
  const hints = clinical ? statementHints(elm as never, bundle, clinical).map((hint) => ({ statement: hint.statement, label: hint.label, resourceUids: hint.entries.map(uidOf).filter((uid): uid is string => !!uid) })) : [];
  return done({ verdict: combine(clinical?.verdict ?? 'PASS', omics?.verdict ?? 'PASS'), pruned: false, clinical, ...(omics ? { omics } : {}) }, hints);
}
