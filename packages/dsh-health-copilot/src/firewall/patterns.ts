/**
 * Local detectors that run on every redaction pass regardless of the Python
 * sidecar (docs/02 §1.2): the identifiers hospitals print, the vault's own
 * known terms, the birth-date generalisation, and the genomic hard-protection
 * rule — raw sequence, VCF rows and bulk genotype tables never reach a cloud
 * prompt; only aggregated, annotated gene calls do.
 */
import type { PseudonymFamily } from './book.ts';

export interface DetectedEntity {
  /** Detector label, e.g. `CN_ID`, `KNOWN_PERSON`, `HOSPITAL`, `BIRTH_DATE`, `GENOMIC_SEQUENCE`. */
  type: string;
  text: string;
  start: number;
  end: number;
  score: number;
  source: 'known' | 'genomic' | 'birth-date' | 'presidio' | 'regex';
  family: PseudonymFamily | 'AGE' | 'GENOMIC';
}

/** Terms the vault already knows, by kind: `PERSON` (profiles), `DOCTOR`, `HOSPITAL`, `CONTACT`, `ADDR`, `ID`. */
export type KnownTerms = Record<string, string[]>;

const HAN = '\\u4e00-\\u9fff';
const GLOBAL = 'g';

const DOCTOR_TITLE = '(?:主任医师|副主任医师|主治医师|住院医师|执业医师|医师|医生|大夫|教授|护士长|药师|博士)';
const MRN_LABEL = '(?:门诊号|住院号|病历号|病案号|报告单号|报告编号|体检号|样本号|标本号|条码号|条码|申请单号|就诊卡号|医保号|医疗证号|MRN|Medical Record(?: Number| No\\.?)|Accession(?: Number| No\\.?)|Report(?: No\\.?| Number)|Specimen(?: No\\.?| ID)|Patient(?: ID| No\\.?))';
const HOSPITAL_SUFFIX = '(?:医院|卫生院|医学中心|医疗中心|体检中心|检验中心|检验所|诊断中心|诊所|门诊部|疗养院|保健院|妇幼保健院)';
// A generic reference to changing providers carries no provider name.
// Never exempt known vault terms, real proper names or arbitrary prefixes.
const genericVisit = new RegExp('^(?:我|我们|自己|这次|上次|本次|最近|之前|以前|今年|去年|前年|刚才|又|刚|现在|重新|已经|还|想|去|在|换|更换|改去|过|了|一家|一所|其他|不同|另|的|到|家|个|那|这|要不要|用不用|应该|需要|是否|能否|该|得|赶紧|尽快|马上|立即|现在就|建议|急着|不用|要|再|该不该|必须|换到|转到|别的|其他的|哪个)*'+HOSPITAL_SUFFIX+'$');
export const genericProvider = (text:string)=>text.length<=28 && genericVisit.test(text);
const ADDRESS_SUFFIX = '(?:号|楼|室|栋|幢|单元|村|组(?!学))';

const CN_PREFIX_STRIP: Record<string, readonly string[]> = {
  HOSPITAL: ['就诊于', '就诊在', '就诊', '住院于', '来自', '去的', '到了', '住', '去', '到', '在', '转', '经', '由', '从', '向', '和', '与', '及', '或', '为', '是', '的', '了', '于', '被', '把', '给', '让', '看', '自'],
  ADDRESS: ['现居住在', '现居住于', '现住在', '居住在', '居住于', '住在', '住址', '地址', '户籍地', '户籍', '家庭住址', '老家', '老宅', '现居', '居住', '位于', '来自', '住', '在', '于', '是', '为', '的'],
  DOCTOR: ['看的', '看过', '看的的', '请', '找', '给', '是', '和', '与', '及', '陪', '带', '跟', '向', '让', '经', '为', '的', '由', '看', '找', '诊'],
};
const DOCTOR_ROLE_NAME = '(?:副主任医师|主任医师|主治医师|住院医师|执业医师|主管医生|管床医生|经治医生|责任医生|接诊医生|护士长|医师|医生|大夫|教授|药师|博士|主管|管床|经治|接诊|首诊|责任|值班|手术|麻醉|会诊)';
const DOCTOR_NAME_SUFFIX = '(?:主任|医师|医生|大夫|教授|老师|博士|护士长|院长|科长|院长)';
/** Words that follow a title but are verbs, not names: "医生建议休息". */
const TITLE_FOLLOW_STOPLIST = new Set(['建议', '认为', '表示', '告诉', '询问', '解释', '说明', '推荐', '安排', '要求', '通知', '提醒', '确认', '检查', '复诊', '诊断', '考虑', '需要', '可以', '已经', '没有', '不是', '会让', '给我', '让我', "给我", '说需要']);
const CN_NAME_STOPLIST = new Set(['主', '主治', '副主', '副主任', '主任', '住', '住院', '执业', '助理', '首席', '见习', '医', '医师', '医生', '大夫', '教授', '博士', '药师', '护', '护士', '主任医', '主管', '管床', '经治', '接诊', '首诊', '责任', '值班', '手术', '麻醉', '会诊']);

interface Rule {
  type: string;
  family: PseudonymFamily;
  re: RegExp;
  group: number;
  score: number;
  strip?: keyof typeof CN_PREFIX_STRIP;
  /** Captured values in this set are ordinary words, not names. */
  stoplist?: Set<string>;
  /** Skip the capture when it is itself a title (the title-first rule would otherwise match "医生大夫"). */
  notTitle?: boolean;
}

const RULES: Rule[] = [
  { type: 'PROFILE_ID', family: 'ID', re: /\b(?:prf|res)_[a-z0-9_-]{8,}\b/gi, group: 0, score: 1 },
  { type: 'CN_ID', family: 'ID', re: new RegExp('(?<![0-9A-Za-z])[1-9]\\d{5}(?:19|20)\\d{2}(?:0[1-6]|1[0-2])(?:[0-2]\\d|3[01])\\d{3}[\\dXx](?![0-9A-Za-z])', GLOBAL), group: 0, score: 0.95 },
  { type: 'EMAIL_ADDRESS', family: 'CONTACT', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, group: 0, score: 1 },
  { type: 'PHONE_NUMBER', family: 'CONTACT', re: /(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)|(?<!\d)0\d{2,3}-\d{7,8}(?!\d)/g, group: 0, score: 0.9 },
  { type: 'PASSPORT', family: 'ID', re: /(?<![A-Za-z0-9])[EG]\d{8}(?![A-Za-z0-9])/g, group: 0, score: 0.8 },
  { type: 'MEDICAL_RECORD_NUMBER', family: 'MRN', re: new RegExp(`${MRN_LABEL}\\s*[:：#]?\\s*([A-Za-z0-9][A-Za-z0-9-]{3,})`, 'gi'), group: 1, score: 0.9 },
  { type: 'HOSPITAL', family: 'HOSPITAL', re: new RegExp(`[${HAN}']{2,16}${HOSPITAL_SUFFIX}`, GLOBAL), group: 0, score: 0.9, strip: 'HOSPITAL' },
  { type: 'HOSPITAL', family: 'HOSPITAL', re: /\b(?:[A-Z][A-Za-z&.'-]*\s+){1,5}(?:Hospital|Medical Center|Medical Centre|Clinic|Medical Laboratory|Laboratory|Health System|Health Center|Health Centre|Polyclinic|Infirmary)\b/g, group: 0, score: 0.8 },
  { type: 'DOCTOR', family: 'DOCTOR', re: new RegExp(`([${HAN}]{1,3})${DOCTOR_TITLE}`, GLOBAL), group: 1, score: 0.85, strip: 'DOCTOR' },
  // "主管医生王主任" / "主治医师李明": the title first, then the name — up to three characters that are not a verb.
  // "主管医生王主任" / "主治医师李明。": the title first, then the name — a short name that ends in a role suffix, or two
  // characters that end at a boundary (never a verb that runs on into the sentence: "医生开的华法林").
  { type: 'DOCTOR', family: 'DOCTOR', re: new RegExp(`(?:${DOCTOR_ROLE_NAME})(?:\\s*${DOCTOR_TITLE})?\\s*[:：]?\\s*([${HAN}]{1,3}${DOCTOR_NAME_SUFFIX}|[${HAN}]{2}(?![${HAN}]))`, GLOBAL), group: 1, score: 0.8, stoplist: TITLE_FOLLOW_STOPLIST, notTitle: true },
  { type: 'DOCTOR', family: 'DOCTOR', re: new RegExp(`${DOCTOR_TITLE}(?:签名|签字)?\\s*[:：]\\s*([${HAN}]{2,3})|(?:检验者|审核者|检查者|报告医师|开单医师|送检医师|操作者|采集者|录入者)\\s*[:：]\\s*([${HAN}]{2,3})`, 'g'), group: 0, score: 0.85 },
  { type: 'DOCTOR', family: 'DOCTOR', re: /\b(?:Dr|Dr\.|Doctor|Prof|Prof\.|Professor)\s+([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})/g, group: 1, score: 0.85 },
  { type: 'PATIENT_NAME', family: 'PATIENT', re: new RegExp(`(?:患者姓名|病人姓名|被保险人姓名|姓名)\\s*[:：]\\s*([${HAN}]{2,4})`, GLOBAL), group: 1, score: 0.95 },
  { type: 'PATIENT_NAME', family: 'PATIENT', re: /\b(?:Patient Name|Name)\s*[:：]\s*([A-Z][a-z]+(?:\s+[A-Z][A-Za-z.'-]+){1,2})|\bPatient\s+([A-Z][a-z]+\s+[A-Z][A-Za-z.'-]+)\b/g, group: 0, score: 0.85 },
  { type: 'ADDRESS', family: 'ADDR', re: new RegExp(`(?<![${HAN}0-9A-Za-z-])[${HAN}0-9A-Za-z-]{6,40}${ADDRESS_SUFFIX}(?![0-9A-Za-z-])`, GLOBAL), group: 0, score: 0.75, strip: 'ADDRESS' },
  { type: 'ADDRESS', family: 'ADDR', re: /\b\d{1,5}\s+[A-Z][A-Za-z.'-]+\s+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct|Place|Pl)\.?(?:\s+(?:Apt|Apartment|Suite|Ste|Unit)\s*[A-Za-z0-9]+)?(?:,\s*(?:[A-Z][A-Za-z.'-]+\s*){1,3}[A-Z]{2}\s*\d{5})?/g, group: 0, score: 0.8 },
];

function stripPrefix(text: string, kind: keyof typeof CN_PREFIX_STRIP, minimum: number): string {
  let changed = true;
  while (changed && text.length > minimum) {
    changed = false;
    if (kind==='HOSPITAL' && text.startsWith('去年')) break;
    for (const prefix of CN_PREFIX_STRIP[kind]!) {
      if (text.startsWith(prefix) && text.length - prefix.length >= minimum) {
        text = text.slice(prefix.length);
        changed = true;
        break;
      }
    }
  }
  return text;
}

/** The identifier patterns above, on their own (fallback when the sidecar is unavailable). */
export function regexEntities(text: string): DetectedEntity[] {
  const out: DetectedEntity[] = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (const match of text.matchAll(rule.re)) {
      // Group 1 is the value without its label whenever the rule has one.
      const captured = rule.group === 0 && match.length === 1 ? match[0] : (match[1] ?? match[2] ?? match[0]);
      if (!captured) continue;
      const start = match[0].indexOf(captured) + match.index!;
      const end = start + captured.length;
      let value = captured;
      let entityStart = start;
      if (rule.strip) {
        const minimum = rule.type === 'DOCTOR' ? 1 : 2;
        value = stripPrefix(captured, rule.strip, minimum);
        entityStart = end - value.length;
      }
      if (rule.type==='HOSPITAL' && (genericProvider(captured) || genericProvider(value))) continue;
      if (rule.type === 'DOCTOR' && CN_NAME_STOPLIST.has(value)) continue;
      // A title followed by a verb ("医生建议休息") is not a name; so is a capture that merely repeats the title.
      if (rule.stoplist && (rule.stoplist.has(captured) || rule.stoplist.has(value) || [...rule.stoplist].some((word) => captured.startsWith(word)))) continue;
      if (rule.notTitle && new RegExp(`^${DOCTOR_ROLE_NAME}\$`).test(captured)) continue;
      if (end - entityStart >= (rule.type === 'DOCTOR' ? 1 : 2)) {
        out.push({ type: rule.type, text: value, start: entityStart, end, score: rule.score, source: 'regex', family: rule.family });
      }
    }
  }
  return out;
}

/** Terms the vault knows, matched by substring (`\b` does not exist between Han characters). */
export function knownEntities(text: string, known: KnownTerms): DetectedEntity[] {
  const out: DetectedEntity[] = [];
  const lower = text.toLowerCase();
  for (const [kind, terms] of Object.entries(known)) {
    const family = familyOfType(`KNOWN_${kind.toUpperCase()}`);
    for (const term of terms) {
      if (term.length < 2) continue;
      const needle = term.toLowerCase();
      const latin = /^[A-Za-z0-9 .'-]+$/.test(term);
      let from = 0;
      while (from <= text.length) {
        const index = lower.indexOf(needle, from);
        if (index < 0) break;
        const end = index + term.length;
        from = end;
        if (latin) {
          const before = index > 0 ? text[index - 1]! : ' ';
          const after = end < text.length ? text[end]! : ' ';
          if (/[A-Za-z0-9]/.test(before) || /[A-Za-z0-9]/.test(after)) continue;
        }
        out.push({ type: `KNOWN_${kind.toUpperCase()}`, text: text.slice(index, end), start: index, end, score: 1, source: 'known', family });
      }
    }
  }
  return out;
}

/** Which pseudonym family a detector label belongs to. */
export function familyOfType(type: string): PseudonymFamily {
  const t = type.replace(/^KNOWN_/, '').toUpperCase();
  if (/PASSPORT|SSN|CN_ID|NATIONAL_ID|ID_NUMBER|_ID$/.test(t)) return 'ID';
  if (/PHONE|EMAIL|CONTACT/.test(t)) return 'CONTACT';
  if (/ADDRESS|LOCATION/.test(t)) return 'ADDR';
  if (/HOSPITAL|ORGANIZATION|ORG$/.test(t)) return 'HOSPITAL';
  if (/MRN|MEDICAL_RECORD/.test(t)) return 'MRN';
  if (/DOCTOR|PRACTITIONER|PHYSICIAN/.test(t)) return 'DOCTOR';
  return 'PATIENT';
}

const BIRTH_DATE_RE = /(?:出生(?:日期|时间)?|生于|生日|DOB|Date of Birth|born(?:\s+on)?|birth(?:date)?)\s*[:：]?\s*((?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/gi;

/** Exact birth dates become an age bracket: `1980-05-12` → `[AGE_46_YRS]`. */
export function birthDateEntities(text: string, now = new Date()): Array<DetectedEntity & { placeholder: string }> {
  const out: Array<DetectedEntity & { placeholder: string }> = [];
  for (const match of text.matchAll(BIRTH_DATE_RE)) {
    const raw = match[1]!;
    const parsed = new Date(raw.replace(/\//g, '-').replace(/\./g, '-'));
    if (Number.isNaN(parsed.getTime()) || parsed > now) continue;
    let age = now.getFullYear() - parsed.getFullYear();
    const beforeBirthday = now.getMonth() < parsed.getMonth() || (now.getMonth() === parsed.getMonth() && now.getDate() < parsed.getDate());
    if (beforeBirthday) age -= 1;
    const start = match.index! + match[0].indexOf(raw);
    out.push({ type: 'BIRTH_DATE', text: raw, start, end: start + raw.length, score: 0.95, source: 'birth-date', family: 'AGE', placeholder: `[AGE_${age}_YRS]` });
  }
  return out;
}

export const GENOMIC_NOTE = {
  sequence: '[GENOMIC_SEQUENCE_WITHHELD: raw DNA never leaves this device; cite aggregated gene calls instead]',
  variants: (rows: number) => `[GENOMIC_VARIANT_TABLE_WITHHELD: ${rows} raw variant rows — query genes one at a time with the local omics tool]`,
};

const SEQUENCE_RE = /[ACGTN\s]{60,}/gi;
const VCF_ROW_RE = /^(?:chr[\w.]*|[0-9XYM]+)\t[0-9]+\t[^\t]*\t[ACGTNacgtn]+\t[ACGTNacgtn,]+\t/mg;
const GENOTYPE_TABLE_RE = /(?:^|\n)([^\n]*\brs\d{4,}\s*[=:|]\s*\d\s*[/|]\s*\d[^\n]*(?:\n[^\n]*\brs\d{4,}\s*[=:|]\s*\d\s*[/|]\s*\d[^\n]*){2,})/g;

/** Raw sequence, VCF rows and bulk rsID/genotype tables are removed outright (never merely pseudonymised). */
export function genomicEntities(text: string): DetectedEntity[] {
  const out: DetectedEntity[] = [];
  for (const match of text.matchAll(SEQUENCE_RE)) {
    const letters = match[0].replace(/[^ACGTN]/gi, '').length;
    if (letters < 50) continue;
    // Trim the leading/trailing whitespace so the note lands where the bases were.
    const raw = match[0];
    const lead = raw.length - raw.trimStart().length;
    const start = match.index! + lead;
    const end = start + raw.trim().length;
    out.push({ type: 'GENOMIC_SEQUENCE', text: raw.trim(), start, end, score: 1, source: 'genomic', family: 'GENOMIC' });
  }
  const covered = (index: number) => out.some((e) => index >= e.start && index < e.end);
  const rows = [...text.matchAll(VCF_ROW_RE)].filter((m) => !covered(m.index!));
  if (rows.length >= 3) {
    const start = rows[0]!.index!;
    const end = rows[rows.length - 1]!.index! + rows[rows.length - 1]![0].length;
    out.push({ type: 'GENOMIC_VARIANT_TABLE', text: text.slice(start, end), start, end, score: 1, source: 'genomic', family: 'GENOMIC' });
  }
  for (const match of text.matchAll(GENOTYPE_TABLE_RE)) {
    if (covered(match.index!)) continue;
    const body = match[1]!;
    const start = match.index! + match[0].indexOf(body);
    out.push({ type: 'GENOMIC_VARIANT_TABLE', text: body, start, end: start + body.length, score: 1, source: 'genomic', family: 'GENOMIC' });
  }
  return out;
}

/** CJK share decides which Presidio language model to prefer. */
export function detectLanguage(text: string): 'zh' | 'en' {
  const han = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return han > latin / 4 ? 'zh' : 'en';
}
