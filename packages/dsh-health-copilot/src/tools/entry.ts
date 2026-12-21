/**
 * Tool 8 — `health_record_quick_entry`: things the user says in passing
 * ("today my BP was 130/85", "started atorvastatin", "penicillin gives me a
 * rash") become structured FHIR resources, marked Tier 3 (self-reported) and
 * returned as a confirmation card (docs/02 §2).
 */
import { codeableConcept, createAllergyIntolerance, createCondition, createNumericObservation, dosage } from '@lifemesh/dsh-health-core/util';
import { defineTool } from '@lifemesh/dsh-health-core/host';
import { auditTool, json, patientOf, render, resolveProfile, type CopilotServices, type JsonValue } from './context.ts';

export type EntryType = 'vital_signs' | 'lab' | 'symptom' | 'medication' | 'allergy' | 'note';

const VITALS: Record<string, { loinc: string; display: string; unit: string }> = {
  systolic: { loinc: '8480-6', display: 'Systolic blood pressure', unit: 'mm[Hg]' },
  diastolic: { loinc: '8462-4', display: 'Diastolic blood pressure', unit: 'mm[Hg]' },
  heart_rate: { loinc: '8867-4', display: 'Heart rate', unit: '/min' },
  weight_kg: { loinc: '29463-7', display: 'Body weight', unit: 'kg' },
  height_cm: { loinc: '8302-2', display: 'Body height', unit: 'cm' },
  temperature_c: { loinc: '8310-5', display: 'Body temperature', unit: 'Cel' },
  spo2: { loinc: '2708-2', display: 'Oxygen saturation in Arterial blood', unit: '%' },
  steps: { loinc: '41950-7', display: 'Number of steps in 24 hour', unit: '{steps}/d' },
};

const LABS: Record<string, { loinc: string; display: string; unit: string; low?: number; high?: number }> = {
  glucose: { loinc: '2345-7', display: 'Glucose (serum/plasma)', unit: 'mmol/L', low: 3.9, high: 6.1 },
  葡萄糖: { loinc: '2345-7', display: 'Glucose (serum/plasma)', unit: 'mmol/L', low: 3.9, high: 6.1 },
  血糖: { loinc: '2345-7', display: 'Glucose (serum/plasma)', unit: 'mmol/L', low: 3.9, high: 6.1 },
  hba1c: { loinc: '4548-4', display: 'Hemoglobin A1c/Hemoglobin.total in Blood', unit: '%', low: 4, high: 5.7 },
  糖化血红蛋白: { loinc: '4548-4', display: 'Hemoglobin A1c/Hemoglobin.total in Blood', unit: '%', low: 4, high: 5.7 },
  creatinine: { loinc: '2160-0', display: 'Creatinine in Serum or Plasma', unit: 'umol/L', low: 57, high: 111 },
  肌酐: { loinc: '2160-0', display: 'Creatinine in Serum or Plasma', unit: 'umol/L', low: 57, high: 111 },
  ldl: { loinc: '13457-7', display: 'LDL Cholesterol calc (Calc) in Serum or Plasma', unit: 'mmol/L', high: 3.4 },
  低密度脂蛋白: { loinc: '13457-7', display: 'LDL Cholesterol calc (Calc) in Serum or Plasma', unit: 'mmol/L', high: 3.4 },
  hdl: { loinc: '2085-9', display: 'HDL Cholesterol in Serum or Plasma', unit: 'mmol/L', low: 1.0 },
  高密度脂蛋白: { loinc: '2085-9', display: 'HDL Cholesterol in Serum or Plasma', unit: 'mmol/L', low: 1.0 },
  total_cholesterol: { loinc: '2093-3', display: 'Total cholesterol in Serum or Plasma', unit: 'mmol/L', high: 5.2 },
  总胆固醇: { loinc: '2093-3', display: 'Total cholesterol in Serum or Plasma', unit: 'mmol/L', high: 5.2 },
  triglycerides: { loinc: '2571-8', display: 'Triglyceride in Serum or Plasma', unit: 'mmol/L', high: 1.7 },
  甘油三酯: { loinc: '2571-8', display: 'Triglyceride in Serum or Plasma', unit: 'mmol/L', high: 1.7 },
  uric_acid: { loinc: '3084-1', display: 'Urate in Serum or Plasma', unit: 'umol/L', high: 420 },
  尿酸: { loinc: '3084-1', display: 'Urate in Serum or Plasma', unit: 'umol/L', high: 420 },
  potassium: { loinc: '2823-3', display: 'Potassium in Serum or Plasma', unit: 'mmol/L', low: 3.5, high: 5.2 },
  钾: { loinc: '2823-3', display: 'Potassium in Serum or Plasma', unit: 'mmol/L', low: 3.5, high: 5.2 },
  sodium: { loinc: '2951-2', display: 'Sodium in Serum or Plasma', unit: 'mmol/L', low: 137, high: 147 },
  alt: { loinc: '1742-6', display: 'Alanine aminotransferase in Serum or Plasma', unit: 'U/L', high: 40 },
  ast: { loinc: '1920-8', display: 'Aspartate aminotransferase in Serum or Plasma', unit: 'U/L', high: 40 },
  wbc: { loinc: '6690-2', display: 'Leukocytes in Blood by Automated count', unit: '10*3/uL', low: 3.5, high: 9.5 },
  hemoglobin: { loinc: '718-7', display: 'Hemoglobin in Blood', unit: 'g/dL', low: 11, high: 16 },
  tsh: { loinc: '3016-3', display: 'Thyrotropin in Serum or Plasma', unit: '[IU]/L', low: 0.27, high: 4.2 },
  crp: { loinc: '1988-5', display: 'C reactive protein in Serum or Plasma', unit: 'mg/L', high: 10 },
  vitamin_d: { loinc: '1989-3', display: '25-hydroxyvitamin D3 in Serum or Plasma', unit: 'ng/mL', low: 30 },
};

export function quickEntryTool(services: CopilotServices) {
  return defineTool({
    name: 'health_record_quick_entry',
    description:
      'Save something the user just said as a structured record (Tier 3 = self-reported): blood pressure and other vital signs, a lab value with unit, a symptom, a medication change, or an allergy. Returns the resource uid and a confirmation card. Always read the confirmation back to the user so they can correct it.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id. Omit for the active profile.' },
      entry_type: { type: 'string', enum: ['vital_signs', 'lab', 'symptom', 'medication', 'allergy', 'note'], required: true, description: 'Kind of record.' },
      structured_payload: {
        type: 'object',
        additionalProperties: true,
        required: true,
        description:
          'vital_signs: {measured_at, systolic?, diastolic?, heart_rate?, weight_kg?, height_cm?, temperature_c?, spo2?}. lab: {analyte, value, unit?, loinc_code?, collected_at?, flag?}. symptom: {text, severity?, onset?, body_site?}. medication: {name, dose?, frequency?, status?, started_at?, indication?}. allergy: {allergen, reaction?, severity?, category?}. note: {text, recorded_at?}.',
      },
      confirmed_by_user: { type: 'boolean', description: 'True when the user explicitly asked to save this (default true).' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      const payload = (args.structured_payload ?? {}) as Record<string, unknown>;
      const patient = await patientOf(services, profile.profileId);
      const now = new Date().toISOString();
      const fid = () => crypto.randomUUID();
      const resources: Array<{ resource: Record<string, unknown>; effectiveDate?: string; card: string }> = [];
      const text = (v: unknown) => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v));
      const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() && !Number.isNaN(Number(v)) ? Number(v) : undefined);

      switch (args.entry_type as EntryType) {
        case 'vital_signs': {
          const at = text(payload.measured_at) || now;
          for (const [key, def] of Object.entries(VITALS)) {
            const value = num(payload[key]);
            if (value === undefined) continue;
            const resource = createNumericObservation({ id: fid(), subject: patient.reference, effectiveDateTime: new Date(at).toISOString(), loincCode: def.loinc, loincDisplay: def.display, value, unit: def.unit, category: 'vital-signs' });
            resources.push({ resource, effectiveDate: at, card: `${def.display} ${value} ${def.unit} (${at.slice(0, 10)})` });
          }
          if (!resources.length) throw new Error('vital_signs needs at least one of systolic, diastolic, heart_rate, weight_kg, height_cm, temperature_c, spo2');
          break;
        }
        case 'lab': {
          const analyte = text(payload.analyte).toLowerCase();
          const known = payload.loinc_code ? undefined : LABS[analyte];
          const loinc = text(payload.loinc_code) || known?.loinc;
          const value = num(payload.value);
          if (!loinc || value === undefined) throw new Error('lab needs a value and either a known analyte name or a loinc_code');
          const unit = text(payload.unit) || known?.unit || '';
          const at = text(payload.collected_at) || now;
          const resource = createNumericObservation({ id: fid(), subject: patient.reference, effectiveDateTime: new Date(at).toISOString(), loincCode: loinc, loincDisplay: known?.display ?? analyte, value, unit, ...(payload.flag ? { interpretation: text(payload.flag) as 'H' } : {}), ...(known?.low !== undefined || known?.high !== undefined ? { refLow: known?.low, refHigh: known?.high } : {}) });
          resources.push({ resource, effectiveDate: at, card: `${known?.display ?? analyte} ${value} ${unit}${payload.flag ? ` (${text(payload.flag)})` : ''} (${at.slice(0, 10)})` });
          break;
        }
        case 'symptom': {
          const description = text(payload.text);
          if (!description) throw new Error('symptom needs text');
          const onset = text(payload.onset) || now;
          const resource = createCondition({
            id: fid(),
            subject: patient.reference,
            clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] } as never,
            verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'unconfirmed' }] } as never,
            category: [codeableConcept([], 'symptom')],
            ...(payload.severity ? { severity: codeableConcept([], text(payload.severity)) } : {}),
            code: codeableConcept([], description),
            ...(payload.body_site ? { bodySite: [codeableConcept([], text(payload.body_site))] } : {}),
            onsetDateTime: new Date(onset).toISOString(),
            recordedDate: now,
          });
          resources.push({ resource, effectiveDate: onset, card: `症状：${description}${payload.severity ? `（${text(payload.severity)}）` : ''} 自 ${onset.slice(0, 10)}` });
          break;
        }
        case 'medication': {
          const name = text(payload.name);
          if (!name) throw new Error('medication needs a name');
          const started = text(payload.started_at) || now;
          const doseText = [text(payload.dose), text(payload.frequency)].filter(Boolean).join(' ');
          const resource = {
            resourceType: 'MedicationStatement',
            id: fid(),
            status: text(payload.status) || 'active',
            medicationCodeableConcept: codeableConcept([], name),
            subject: patient.reference,
            effectiveDateTime: new Date(started).toISOString(),
            dateAsserted: now,
            ...(doseText ? { dosage: [dosage({ text: doseText })] } : {}),
            ...(payload.indication ? { reasonCode: [codeableConcept([], text(payload.indication))] } : {}),
            note: [{ text: 'Reported by the user in conversation (Tier 3)', time: now }],
          };
          resources.push({ resource, effectiveDate: started, card: `用药：${name}${doseText ? ` ${doseText}` : ''}${payload.indication ? `（${text(payload.indication)}）` : ''} 自 ${started.slice(0, 10)}` });
          break;
        }
        case 'allergy': {
          const allergen = text(payload.allergen);
          if (!allergen) throw new Error('allergy needs an allergen');
          const resource = createAllergyIntolerance({
            id: fid(),
            patient: patient.reference,
            clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active' }] } as never,
            verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification', code: 'unconfirmed' }] } as never,
            type: 'allergy',
            category: [text(payload.category) as 'medication' | 'food' | 'environment' | 'biologic' || 'medication'],
            ...(payload.severity === 'severe' || payload.severity === 'high' ? { criticality: 'high' } : { criticality: 'low' }),
            code: codeableConcept([], allergen),
            recordedDate: now,
            ...(payload.reaction ? { reaction: [{ manifestation: [codeableConcept([], text(payload.reaction))], ...(payload.severity ? { severity: text(payload.severity) as 'mild' | 'moderate' | 'severe' } : {}) }] } : {}),
          });
          resources.push({ resource, effectiveDate: now.slice(0, 10), card: `过敏：${allergen}${payload.reaction ? ` — ${text(payload.reaction)}` : ''}` });
          break;
        }
        case 'note': {
          const note = text(payload.text);
          if (!note) throw new Error('note needs text');
          const at = text(payload.recorded_at) || now;
          const resource = {
            resourceType: 'DocumentReference',
            id: fid(),
            status: 'current',
            docStatus: 'final',
            type: codeableConcept([], '患者笔记 / patient note'),
            subject: patient.reference,
            date: new Date(at).toISOString(),
            description: note,
            content: [{ attachment: { contentType: 'text/plain', title: 'note', data: Buffer.from(note, 'utf8').toString('base64') } }],
          };
          resources.push({ resource, effectiveDate: at, card: `笔记：${note.slice(0, 60)}${note.length > 60 ? '…' : ''}` });
          break;
        }
        default:
          throw new Error(`unknown entry_type ${String(args.entry_type)}`);
      }

      const attestation = await services.vault.createAttestation(profile.profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual', rawProof: { type: 'copilot_quick_entry', entryType: args.entry_type, confirmedByUser: args.confirmed_by_user !== false } });
      const saved: Array<{ resourceUid: string; resourceType: string; card: string }> = [];
      for (const entry of resources) {
        const resourceUid = await services.vault.upsertFhirResource(profile.profileId, entry.resource, attestation.attestationId, 'Tier3', undefined, { extractionConfidence: 1, userVerified: args.confirmed_by_user !== false, ...(entry.effectiveDate ? { effectiveDate: entry.effectiveDate } : {}) });
        saved.push({ resourceUid, resourceType: String(entry.resource.resourceType), card: entry.card });
      }
      await auditTool(services, 'health_record_quick_entry', args, profile.profileId, { entryType: args.entry_type, saved: saved.map((s) => s.resourceType) });
      return json({ profileId: profile.profileId, entryType: args.entry_type, tier: 'Tier3', saved, confirmationCard: { title: '已记录（自述，Tier 3）', lines: saved.map((s) => s.card), instruction: '请向用户复述以上内容并请其确认或更正。' } });
    },
  });
}
