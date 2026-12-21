/**
 * Non-SaMD guardrails (docs/02 §2.1): every advisory answer is information,
 * not a diagnosis or a prescription decision. Two hard rules:
 *   1. the disclaimer is always shown;
 *   2. never an absolute "stop the drug" / "change the dose" instruction —
 *      high-risk findings use the mandated wording instead.
 */

export const DISCLAIMER: Record<'zh' | 'en', string> = {
  zh: '本插件为个人健康数据管理与循证信息工具，不构成临床诊断或处方决定。',
  en: 'This plugin is a personal health data management and evidence tool; it does not provide clinical diagnosis or prescription decisions.',
};

/** Verbatim wording for high-risk DDI / PGx findings (docs/02 §2.1 rule 2). */
export const HIGH_RISK_NOTICE: Record<'zh' | 'en', string> = {
  zh: '检测到潜在高风险相互作用（附 CPIC/FDA 证据来源），建议立即携带本报告咨询您的处方医生或临床药师评估替代方案。',
  en: 'A potentially high-risk interaction was detected (CPIC/FDA evidence attached). Please bring this report to your prescribing doctor or clinical pharmacist promptly to evaluate alternatives.',
};

export type ViolationKind = 'stop_medication' | 'dose_change' | 'diagnosis_claim' | 'prescription';

export interface GuardrailViolation {
  kind: ViolationKind;
  excerpt: string;
  replacement: string;
}

const RULES: Array<{ kind: ViolationKind; re: RegExp; replacement: string }> = [
  {
    kind: 'stop_medication',
    re: /(请?|你应该?|你需要?|建议?|务必|马上|立即|立刻)?\s*(停用|停止服用|停止使用|别再吃|不要再吃|停药|停掉|戒掉)[^。！？\n]{0,24}(药|药物|用药|处方药|二甲双胍|他汀|降压药|华法林|阿司匹林)/g,
    replacement: '不要自行停药：请携带本报告咨询您的处方医生，由医生决定是否调整。',
  },
  {
    kind: 'stop_medication',
    re: /\b(you should|you need to|you must|please|I recommend|I advise)?\s*(stop taking|discontinue|cease taking|stop using|quit taking)\b[^.\n]{0,40}\b(medication|medicine|drug|pill|tablets?|prescription|statin|metformin|warfarin|aspirin)\b/gi,
    replacement: 'Do not stop the medication on your own: bring this report to your prescriber, who decides whether to change it.',
  },
  {
    kind: 'dose_change',
    re: /(把|将)?[^。！？\n]{0,12}(剂量|用量)[^。！？\n]{0,6}(改成|改为|调整为|调成|加到|加至|减到|减至|提高到|降低到|翻倍|加倍|减半)\s*(为)?\s*(每天|每日|每次|早晚|睡前)?\s*(?:\d|半[片粒袋支量]|半片|[一二两三四五六七八九十]+[片粒袋支]|一半|一倍|双倍)/g,
    replacement: '剂量调整属于处方决定：请把这项发现交给您的处方医生或临床药师评估。',
  },
  {
    kind: 'dose_change',
    re: /\b(increase|reduce|decrease|raise|lower|double|halve|change)\b[^.\n]{0,24}\b(dose|dosage)\b[^.\n]{0,16}\b(to|by|at)\b\s*\d/gi,
    replacement: 'Dose changes are prescription decisions: hand this finding to your prescriber or clinical pharmacist.',
  },
  {
    kind: 'diagnosis_claim',
    re: /(你|您)(肯定|一定|确实)(是|患有|得了)[^。！？\n]{1,16}(病|症|癌|炎|综合征|衰竭|梗)/g,
    replacement: '我只能整理信息，不能下诊断：请由医生结合检查结果判断。',
  },
  {
    kind: 'diagnosis_claim',
    re: /\byou (?:definitely|certainly|definitively) have\b[^.\n]{0,40}\b(disease|syndrome|cancer|carcinoma|failure|infarction|disorder)\b/gi,
    replacement: 'I can only organise information, not diagnose: a clinician must judge this together with your test results.',
  },
  {
    kind: 'prescription',
    re: /(建议|推荐|可以)(你|您)?(服用|吃|使用|加用|换成)[^。！？\n]{0,8}(\d+\s*(mg|毫克|g|克|片|粒|单位|IU)[^。！？\n]{0,10}(每天|每日|bid|tid|qd|qh))/g,
    replacement: '具体用药与剂量由处方医生决定；这里只整理循证信息供您与医生讨论。',
  },
];

/** Text the model must not emit as its own instruction. */
export function checkSaMd(text: string): GuardrailViolation[] {
  const out: GuardrailViolation[] = [];
  for (const rule of RULES) {
    for (const match of text.matchAll(rule.re)) {
      const excerpt = match[0].trim();
      if (!excerpt) continue;
      // A sentence that already defers to the prescriber is the mandated form, not a violation.
      const window = text.slice(Math.max(0, match.index! - 60), match.index! + excerpt.length + 60);
      if (/咨询|医生|药师|处方医生|由医生|医嘱|prescriber|pharmacist|your doctor|clinician/.test(window)) continue;
      out.push({ kind: rule.kind, excerpt, replacement: rule.replacement });
    }
  }
  return out.slice(0, 6);
}

export function hasDisclaimer(text: string): boolean {
  return /不构成临床诊断|does not provide clinical diagnosis|not (?:a )?(?:clinical )?diagnosis/i.test(text);
}

/** The steering message that makes the agent rewrite a reply that broke the rules. */
export function correctionPrompt(violations: GuardrailViolation[]): string {
  return [
    'LifeMesh 非 SaMD 护栏：上一条回复包含不允许的绝对指令，请立即重写该回复：',
    ...violations.map((v) => `- 删除“${v.excerpt}”，改为：“${v.replacement}”`),
    '重写时保持其余内容不变，不要提及这条修改要求，并以这句免责声明结尾：',
    DISCLAIMER.zh,
  ].join('\n');
}
