/**
 * International Patient Summary (docs/02 tool 9): an HL7 IPS-style FHIR
 * Bundle assembled from the vault, plus a one-page Markdown rendering for the
 * clinic visit. Chief complaint, active diagnoses, medication, allergies, key
 * labs and positive genetic findings lead; a focus specialty re-orders
 * sections rather than hiding anything.
 */
import type { FhirStoredResource, ProfileRecord } from '@lifemesh/dsh-health-core/contracts';

export type IpsLanguage = 'zh' | 'en' | 'bilingual';
export type FocusSpecialty = 'general' | 'cardiology' | 'endocrinology' | 'nephrology' | 'hepatology' | 'oncology' | 'neurology' | 'psychiatry' | 'respiratory' | 'rheumatology' | 'obstetrics' | 'pediatrics' | 'surgery' | 'ophthalmology' | 'dermatology';

export interface IpsOptions {
  language?: IpsLanguage;
  focusSpecialty?: FocusSpecialty | string;
  lookbackMonths?: number;
  chiefComplaint?: string;
  /** Pharmacogenomic phenotype calls to list under "positive genetic findings". */
  geneticFindings?: Array<{ gene: string; phenotype: string; diplotype?: string; note?: string }>;
  now?: Date;
  /** Highest provenance tier of the profile's records (Tier1–3), printed in the header. */
  highestProvenanceTier?: string;
}

export interface IpsResult {
  bundle: Record<string, unknown>;
  composition: Record<string, unknown>;
  markdown: string;
  counts: Record<string, number>;
}

interface SectionDef {
  key: string;
  code: string;
  display: string;
  zh: string;
  optional?: boolean;
}

export const IPS_SECTIONS: SectionDef[] = [
  { key: 'medications', code: '10160-0', display: 'Medication Summary', zh: '用药摘要' },
  { key: 'allergies', code: '48765-2', display: 'Allergies and Intolerances', zh: '过敏与不耐受' },
  { key: 'problems', code: '11450-4', display: 'Problem List', zh: '问题列表（活跃诊断）' },
  { key: 'immunizations', code: '11369-6', display: 'History of Immunizations', zh: '免疫接种史', optional: true },
  { key: 'results', code: '30954-2', display: 'Relevant diagnostic tests and laboratory data', zh: '关键化验与检查结果', optional: true },
  { key: 'vitals', code: '8716-3', display: 'Vital Signs', zh: '生命体征', optional: true },
  { key: 'history', code: '11348-0', display: 'History of past illness', zh: '既往史', optional: true },
  { key: 'procedures', code: '47519-4', display: 'History of Procedures', zh: '手术与操作史', optional: true },
  { key: 'social', code: '29762-2', display: 'Social history', zh: '社会史', optional: true },
  { key: 'pregnancy', code: '82810-3', display: 'Pregnancy status', zh: '妊娠状态', optional: true },
];

/** Codes and classes a specialty cares about most; matching items float to the top of their section. */
const FOCUS: Record<string, { loinc: string[]; conditionPrefix: string[]; drugClass: string[]; title: string }> = {
  cardiology: { loinc: ['2093-3', '2085-9', '2089-1', '4548-4', '43396-1', '1988-5', '30934-4', '777-3', '2345-7', '4544-3', '2160-0', '2823-3', '8480-6', '8462-4', '8867-4', '9279-1', '33762-6'], conditionPrefix: ['I', 'E78', 'E78.5', 'I10', 'I11', 'I25', 'I48', 'I50', 'I21', 'I22', 'I63', 'I64', 'I65', 'I26', 'I70', 'I71', 'I73', 'Q20', 'Q21', 'Q22', 'Q23', 'Q24', 'Q25', 'Z95', 'E87'], drugClass: ['statin', 'anticoagulant', 'antiplatelet', 'beta-blocker', 'ace', 'arb', 'ccb-dhp', 'ccb-non-dhp', 'nitrate', 'digoxin'], title: '心血管' },
  endocrinology: { loinc: ['2345-7', '4548-4', '1558-6', '30000-4', '3016-3', '2951-2', '2885-2', '19926-5', '6299-2', '2990-0', '6768-6', '2843-5', '2141-0', '2143-6', '2243-4', '2888-6', '1751-7', '14959-1', '2984-8', '25428-4', '2842-7', '24331-1', '24323-8'], conditionPrefix: ['E', 'R73', 'O24', 'Z13', 'Z83'], drugClass: ['metformin', 'glimepiride', 'sitagliptin', 'empagliflozin', 'dapagliflozin', 'semaglutide', 'liraglutide', 'insulin', 'levothyroxine'], title: '内分泌' },
  nephrology: { loinc: ['2160-0', '48642-3', '48643-1', '33914-3', '2885-2', '2888-6', '2980-4', '2887-2', '3094-0', '19123-9', '2069-3', '2075-0', '1994-3', '22764-0', '2885-2', '59826-8', '62938-4', '28861-2', '15066-8'], conditionPrefix: ['N', 'I12', 'I13', 'E11.2', 'E08.2', 'Q60', 'Q61', 'Q62', 'Z94', 'Z99'], drugClass: [], title: '肾脏' },
  hepatology: { loinc: ['1742-6', '1920-8', '1963-8', '1975-2', '6768-6', '1975-2', '2845-1', '1751-7', '19123-9', '2842-7', '2843-5', '22764-0', '28526-3', '48326-1', '5196-8', '13955-5'], conditionPrefix: ['K', 'B15', 'B16', 'B17', 'B18', 'B19', 'C22', 'K70', 'K71', 'K72', 'K73', 'K74', 'K75', 'K76', 'K77', 'K80', 'K81', 'K82', 'K83', 'K85', 'K86', 'K87'], drugClass: [], title: '消化/肝脏' },
  oncology: { loinc: ['2141-0', '2143-6', '22764-0', '2038-7', '2039-5', '2885-2', '2888-6', '2842-7', '2843-5', '15066-8', '19123-9', '35198-0', '48642-3'], conditionPrefix: ['C', 'D0', 'D37', 'D38', 'D39', 'D40', 'D41', 'D42', 'D43', 'D44', 'D45', 'D46', 'D47', 'D48', 'Z08', 'Z85', 'Z51'], drugClass: ['fluorouracil', 'capecitabine', 'tamoxifen', 'anastrozole', 'letrozole', 'paclitaxel'], title: '肿瘤' },
  neurology: { loinc: [], conditionPrefix: ['G', 'I60', 'I61', 'I63', 'I64', 'I65', 'I67', 'I69', 'G00', 'G20', 'G30', 'G35', 'G40', 'G41', 'G45'], drugClass: ['anticonvulsant', 'carbamazepine', 'valproate', 'levetiracetam', 'lamotrigine', 'pregabalin', 'gabapentin'], title: '神经' },
  psychiatry: { loinc: [], conditionPrefix: ['F'], drugClass: ['ssri', 'snri', 'sertraline', 'fluoxetine', 'paroxetine', 'escitalopram', 'citalopram', 'venlafaxine', 'duloxetine', 'quetiapine', 'olanzapine', 'risperidone', 'aripiprazole', 'lithium', 'mirtazapine', 'bupropion'], title: '精神' },
  respiratory: { loinc: ['19483-2', '19506-6', '1960-1', '19598-7', '1968-4', '32673-6', '33762-6', '19926-5', '2842-7', '2843-5', '22764-0'], conditionPrefix: ['J', 'C34', 'C33', 'U07', 'Z91'], drugClass: ['salbutamol', 'budesonide', 'fluticasone', 'montelukast', 'salmeterol', 'tiotropium', 'theophylline', 'aminophylline'], title: '呼吸' },
  rheumatology: { loinc: ['4537-7', '4538-5', '1988-5', '2854-4', '2855-1', '11558-4', '1988-5', '4548-4', '2141-0'], conditionPrefix: ['M', 'L40', 'L88', 'G72'], drugClass: ['methotrexate', 'leflunomide', 'hydroxychloroquine', 'sulfasalazine', 'adalimumab', 'prednisone', 'naproxen', 'celecoxib', 'etoricoxib', 'ibuprofen', 'allopurinol', 'febuxostat', 'colchicine'], title: '风湿' },
  obstetrics: { loinc: ['2069-3', '2842-7', '2093-3', '2345-7', '2339-0', '4548-4', '19123-9', '2160-0', '48642-3', '62938-4'], conditionPrefix: ['O', 'Z32', 'Z33', 'Z34', 'Z3A', 'Z3B', 'Z3C', 'Z3D', 'Z3E'], drugClass: ['folic-acid', 'iron'], title: '产科' },
  pediatrics: { loinc: ['2069-3', '2823-3', '2160-0', '2345-7', '4544-3', '30350-3', '2885-2'], conditionPrefix: ['P', 'Q', 'E', 'F', 'H60', 'J', 'A', 'B'], drugClass: [], title: '儿科' },
  surgery: { loinc: ['2069-3', '2823-3', '2160-0', '2345-7', '4544-3', '3094-0', '2854-4', '6301-6', '2885-2'], conditionPrefix: ['K', 'C', 'D', 'M', 'S', 'T'], drugClass: ['heparin', 'enoxaparin', 'rivaroxaban', 'apixaban'], title: '外科' },
  ophthalmology: { loinc: ['2842-7', '2843-5', '2345-7', '4548-4'], conditionPrefix: ['H'], drugClass: [], title: '眼科' },
  dermatology: { loinc: ['2842-7', '2843-5', '1960-1', '4537-7'], conditionPrefix: ['L'], drugClass: [], title: '皮肤' },
};

function t(language: IpsLanguage, en: string, zh: string): string {
  if (language === 'zh') return zh;
  if (language === 'en') return en;
  return `${zh} / ${en}`;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));

interface Dosage {
  text?: string;
  doseAndRate?: Array<{ doseQuantity?: { value?: number; unit?: string } }>;
}

function codeText(resource: Record<string, unknown>): string {
  const code = (resource.code ?? resource.medicationCodeableConcept ?? resource.vaccineCode ?? resource.exposureCode) as Record<string, unknown> | undefined;
  const coding = (code?.coding as Array<{ display?: string; code?: string; system?: string }> | undefined) ?? [];
  return str(code?.text) || coding.find((c) => c.display)?.display || coding[0]?.code || '—';
}

function codeOf(resource: Record<string, unknown>): string | undefined {
  const code = (resource.code ?? resource.medicationCodeableConcept ?? resource.vaccineCode) as Record<string, unknown> | undefined;
  const coding = (code?.coding as Array<{ code?: string }> | undefined) ?? [];
  return coding.find((c) => c.code)?.code;
}

function effectiveDate(resource: Record<string, unknown>): string | undefined {
  for (const key of ['effectiveDateTime', 'effectivePeriod', 'onsetDateTime', 'onsetPeriod', 'occurrenceDateTime', 'performedDateTime', 'recordedDate', 'issued', 'authoredOn', 'date', 'assertedDate']) {
    const value = resource[key];
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') {
      const period = value as Record<string, unknown>;
      if (typeof period.start === 'string') return period.start;
    }
  }
  return undefined;
}

function displayDate(iso: string | undefined): string {
  if (!iso) return '';
  return iso.slice(0, 10);
}

function quantityText(observation: Record<string, unknown>): { value: string; unit: string; flag?: string; low?: number; high?: number } {
  const quantity = observation.valueQuantity as { value?: number; unit?: string; code?: string } | undefined;
  if (quantity) {
    const ranges = (observation.referenceRange as Array<{ low?: { value?: number }; high?: { value?: number }; text?: string }> | undefined) ?? [];
    const low = ranges[0]?.low?.value;
    const high = ranges[0]?.high?.value;
    const interpretation = ((observation.interpretation as Array<{ coding?: Array<{ code?: string }> }> | undefined) ?? [])[0]?.coding?.[0]?.code;
    return { value: String(quantity.value), unit: quantity.unit ?? quantity.code ?? '', ...(interpretation ? { flag: interpretation } : {}), ...(low !== undefined ? { low } : {}), ...(high !== undefined ? { high } : {}) };
  }
  for (const key of ['valueString', 'valueInteger', 'valueBoolean']) if (observation[key] !== undefined) return { value: String(observation[key]), unit: '' };
  if (observation.valueCodeableConcept) return { value: codeText({ code: observation.valueCodeableConcept }), unit: '' };
  return { value: '', unit: '' };
}

/** Build the IPS bundle and its one-page rendering. */
export function buildIps(profile: ProfileRecord, patient: Record<string, unknown> | undefined, resources: FhirStoredResource[], options: IpsOptions = {}): IpsResult {
  const language = options.language ?? 'zh';
  const now = options.now ?? new Date();
  const focusKey = (options.focusSpecialty ?? 'general').toLowerCase();
  const focus = FOCUS[focusKey];
  const cutoff = options.lookbackMonths ? new Date(now.getTime() - options.lookbackMonths * 30.4 * 86_400_000).toISOString() : undefined;
  const priorityCodes = new Set(focus?.loinc ?? []);
  const fullUuid = `urn:uuid:${crypto.randomUUID()}`;

  const byType = (type: string) => resources.filter((r) => r.resourceType === type);
  /** Within the look-back window (everything, when no window is given). */
  const within = (json: Record<string, unknown>): boolean => !cutoff || (effectiveDate(json) ?? '') >= cutoff;
  const isActive = (json: Record<string, unknown>): boolean => ((json.clinicalStatus as Record<string, unknown> | undefined)?.coding as Array<{ code?: string }> | undefined)?.some((c) => c.code === 'active' || c.code === 'recurrence' || c.code === 'relapse') ?? false;

  const medications = [...byType('MedicationStatement'), ...byType('MedicationRequest')].filter((r) => str((r.fhirJson.status as string | undefined)) !== 'stopped' && str((r.fhirJson.status as string | undefined)) !== 'cancelled');
  const allergies = byType('AllergyIntolerance');
  const problems = byType('Condition').filter((r) => isActive(r.fhirJson) || (!cutoff && within(r.fhirJson)) || (within(r.fhirJson) && r.fhirJson.clinicalStatus === undefined));
  const immunizations = byType('Immunization').filter((r) => within(r.fhirJson));
  const observations = byType('Observation').filter((r) => within(r.fhirJson));
  const results = observations.filter((r) => {
    const category = str(((r.fhirJson.category as Array<{ coding?: Array<{ code?: string }> }> | undefined)?.[0]?.coding?.[0]?.code));
    return category !== 'vital-signs' && quantityText(r.fhirJson).value !== '';
  });
  const vitals = observations.filter((r) => str(((r.fhirJson.category as Array<{ coding?: Array<{ code?: string }> }> | undefined)?.[0]?.coding?.[0]?.code)) === 'vital-signs' || ['8480-6', '8462-4', '8867-4', '9279-1', '8310-5', '29463-7', '8302-2'].includes(codeOf(r.fhirJson) ?? ''));
  const history = byType('Condition').filter((r) => !problems.includes(r) && within(r.fhirJson));
  const procedures = byType('Procedure').filter((r) => within(r.fhirJson));
  const pregnancy = byType('Observation').filter((r) => codeOf(r.fhirJson) === '82810-3');
  const social: FhirStoredResource[] = [];

  const focusScore = (resource: FhirStoredResource): number => {
    if (!focus) return 0;
    const json = resource.fhirJson;
    const code = codeOf(json) ?? '';
    if (priorityCodes.has(code)) return 1;
    if (json.resourceType === 'Condition' && focus.conditionPrefix.some((p) => code.startsWith(p))) return 1;
    if (json.resourceType === 'MedicationStatement' || json.resourceType === 'MedicationRequest') {
      const text = codeText(json).toLowerCase();
      if (focus.drugClass.some((d) => text.includes(d))) return 1;
    }
    return 0;
  };
  const prioritise = (list: FhirStoredResource[]) => [...list].sort((a, b) => focusScore(b) - focusScore(a) || (effectiveDate(b.fhirJson) ?? '').localeCompare(effectiveDate(a.fhirJson) ?? ''));

  const patientReference = patient?.id ? `Patient/${str(patient.id)}` : `Patient/lifemesh-${profile.profileId}`;
  const entry = (resource: Record<string, unknown>) => ({ resource });

  const sections = new Map<string, { code: string; title: string; entries: FhirStoredResource[] }>();
  const put = (key: string, list: FhirStoredResource[]) => {
    const def = IPS_SECTIONS.find((s) => s.key === key)!;
    sections.set(key, { code: def.code, title: t(language, def.display, def.zh), entries: list });
  };
  put('medications', prioritise(medications));
  put('allergies', allergies);
  put('problems', prioritise(problems));
  put('immunizations', prioritise(immunizations));
  put('results', prioritise(results.slice().sort((a, b) => (effectiveDate(b.fhirJson) ?? '').localeCompare(effectiveDate(a.fhirJson) ?? ''))));
  put('vitals', vitals.slice(-10).reverse());
  put('history', history);
  put('procedures', procedures);
  put('social', social);
  put('pregnancy', pregnancy);

  const extensions = [
    ...(options.chiefComplaint ? [{ url: 'https://lifemesh.org/fhir/StructureDefinition/chief-complaint', valueString: options.chiefComplaint }] : []),
    ...(focus ? [{ url: 'https://lifemesh.org/fhir/StructureDefinition/focus-specialty', valueString: focus.title }] : []),
  ];
  const composition = {
    resourceType: 'Composition',
    id: `ips-${profile.profileId}-${now.toISOString().slice(0, 10)}`,
    status: 'final',
    type: { coding: [{ system: 'http://loinc.org', code: '60591-5', display: 'Patient Summary' }], text: 'International Patient Summary' },
    subject: { reference: patientReference, display: profile.displayName },
    date: now.toISOString(),
    author: [{ display: `LifeMesh (${t(language, 'patient-maintained summary', '患者自行维护的摘要')})` }],
    title: t(language, 'International Patient Summary', '国际患者摘要（就诊一页纸）'),
    ...(extensions.length ? { extension: extensions } : {}),
    section: [...sections.entries()]
      .filter(([, s]) => s.entries.length > 0 || !IPS_SECTIONS.find((d) => d.code === s.code)?.optional)
      .map(([key, s]) => {
        const md = renderSection(key, s.entries, language);
        return {
          title: s.title,
          code: { coding: [{ system: 'http://loinc.org', code: s.code, display: IPS_SECTIONS.find((d) => d.code === s.code)!.display }] },
          text: { status: 'generated', div: escapeDiv(mdToHtml(md)) },
          ...(s.entries.length ? { entry: s.entries.map((r) => ({ reference: `${r.resourceType}/${str(r.fhirJson.id) || r.resourceUid}` })) } : { emptyReason: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/list-empty-reason', code: 'nilknown', display: 'Nil Known' }] } }),
        };
      }),
  };

  const bundle = {
    resourceType: 'Bundle',
    id: `ips-bundle-${now.toISOString().slice(0, 10)}`,
    type: 'collection',
    timestamp: now.toISOString(),
    identifier: { system: 'https://lifemesh.org/ips', value: fullUuid },
    entry: [
      entry(composition),
      ...(patient ? [entry(patient)] : []),
      ...[...sections.values()]
        .flatMap((s) => s.entries)
        .filter((r, i, all) => all.findIndex((x) => x.resourceUid === r.resourceUid) === i)
        .map((r) => entry(r.fhirJson)),
    ],
  };

  const counts = Object.fromEntries([...sections.entries()].map(([key, s]) => [key, s.entries.length]));
  const markdown = renderMarkdown(profile, patient, sections, options, language, now, focus?.title);
  return { bundle, composition, markdown, counts };
}

function renderSection(key: string, entries: FhirStoredResource[], language: IpsLanguage): string {
  const lines: string[] = [];
  for (const stored of entries) {
    const r = stored.fhirJson;
    switch (r.resourceType) {
      case 'MedicationStatement':
      case 'MedicationRequest': {
        const dosage = (r.dosage as Dosage[] | undefined) ?? (r.dispenseRequest as { dosageInstruction?: Dosage[] } | undefined)?.dosageInstruction;
        const first = dosage?.[0];
        const dose = first?.text || (first?.doseAndRate?.[0]?.doseQuantity ? `${first.doseAndRate[0].doseQuantity.value}${first.doseAndRate[0].doseQuantity.unit ?? ''}` : '');
        const status = str(r.status);
        lines.push(`- ${codeText(r)}${dose ? ` ${dose}` : ''}${status && status !== 'active' && status !== 'recorded' ? ` (${status})` : ''}${r.note ? ` — ${str((r.note as Array<{ text?: string }>)[0]?.text)}` : ''}`);
        break;
      }
      case 'AllergyIntolerance': {
        const reaction = ((r.reaction as Array<{ manifestation?: Array<{ text?: string; coding?: Array<{ display?: string }> }>; severity?: string }> | undefined) ?? [])[0];
        const manifestations = (reaction?.manifestation ?? []).map((m) => str(m.text) || m.coding?.[0]?.display || '').filter(Boolean).join('、');
        lines.push(`- ${codeText(r)}${manifestations ? ` — ${manifestations}` : ''}${reaction?.severity ? ` (${reaction.severity})` : ''}`);
        break;
      }
      case 'Condition': {
        const onset = effectiveDate(r);
        const clinical = ((r.clinicalStatus as Record<string, unknown> | undefined)?.coding as Array<{ display?: string }> | undefined)?.[0]?.display;
        lines.push(`- ${codeText(r)}${onset ? `（${displayDate(onset)}${clinical ? `，${clinical}` : ''}）` : ''}`);
        break;
      }
      case 'Immunization': {
        lines.push(`- ${codeText(r)} — ${displayDate(effectiveDate(r))}`);
        break;
      }
      case 'Observation': {
        const q = quantityText(r);
        const range = q.low !== undefined || q.high !== undefined ? ` (参考 ${q.low ?? ''}–${q.high ?? ''})` : '';
        lines.push(`- ${codeText(r)}：${q.value}${q.unit ? ` ${q.unit}` : ''}${q.flag ? ` ${q.flag}` : ''}${range} — ${displayDate(effectiveDate(r))}`);
        break;
      }
      case 'Procedure': {
        lines.push(`- ${codeText(r)} — ${displayDate(effectiveDate(r))}`);
        break;
      }
      default: {
        lines.push(`- ${codeText(r)}`);
      }
    }
  }
  return lines.join('\n');
}

function renderMarkdown(profile: ProfileRecord, patient: Record<string, unknown> | undefined, sections: Map<string, { code: string; title: string; entries: FhirStoredResource[] }>, options: IpsOptions, language: IpsLanguage, now: Date, focusTitle?: string): string {
  const lines: string[] = [];
  const birthYear = str(patient?.birthDate).slice(0, 4) || (profile.birthYear ? String(profile.birthYear) : '');
  const sex = profile.biologicalSex === 'male' ? t(language, 'male', '男') : profile.biologicalSex === 'female' ? t(language, 'female', '女') : t(language, 'unspecified', '未说明');
  lines.push(`# ${t(language, 'International Patient Summary', '国际患者摘要（就诊一页纸）')}${focusTitle ? ` — ${focusTitle}` : ''}`, '');
  lines.push(`${t(language, 'Patient', '患者')}：${profile.displayName}　${t(language, 'Sex', '性别')}：${sex}　${t(language, 'Birth', '出生')}：${birthYear || '—'}${profile.ancestrySelfReport ? `　${t(language, 'Ancestry', '祖源')}：${profile.ancestrySelfReport}` : ''}`, '');
  lines.push(`${t(language, 'Generated', '生成时间')}：${now.toISOString().slice(0, 10)}　${t(language, 'Provenance', '数据可信度')}：${t(language, `highest tier ${options.highestProvenanceTier ?? '—'}`, `最高可信等级 ${options.highestProvenanceTier ?? '—'}`)}`, '');
  if (options.chiefComplaint) lines.push(`**${t(language, 'Chief complaint', '主诉')}**：${options.chiefComplaint}`, '');
  if (options.geneticFindings?.length) {
    lines.push(`## ${t(language, 'Positive genetic findings (PGx)', '阳性基因发现（药物基因组）')}`, '');
    for (const finding of options.geneticFindings) lines.push(`- ${finding.gene} ${finding.diplotype ?? ''} → ${finding.phenotype}${finding.note ? `（${finding.note}）` : ''}`);
    lines.push('');
  }
  for (const [key, section] of sections) {
    if (!section.entries.length) {
      if (section.code === '10160-0' || section.code === '48765-2' || section.code === '11450-4') lines.push(`## ${section.title}`, '', t(language, 'None recorded', '无记录'), '');
      continue;
    }
    lines.push(`## ${section.title}`, '', renderSection(key, section.entries, language), '');
  }
  lines.push('---', '', `_${t(language, 'Generated by LifeMesh from the patient\u2019s own encrypted records; verify against the source documents. This summary is an information aid, not a diagnosis or a prescription.', '由 LifeMesh 从患者本地加密记录生成；请以原始报告为准。本摘要为信息整理，不构成诊断或处方决定。')}_`);
  return lines.join('\n');
}

function escapeDiv(text: string): string {
  return `<div xmlns="http://www.w3.org/1999/xhtml">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br/>')}</div>`;
}

function mdToHtml(text: string): string {
  return text.replace(/^## (.+)$/gm, '<b>$1</b>');
}

export { FOCUS };
