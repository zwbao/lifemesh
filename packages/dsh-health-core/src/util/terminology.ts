/**
 * Clinical terminology dictionary — the bridge between what a report prints
 * (Chinese or English, conventional or SI units) and the coded, SI-normalised
 * rows LifeMesh stores and CQL matches against.
 *
 * Every LOINC code below was resolved against the NLM Clinical Tables LOINC
 * table rather than recalled. Metrics whose code could not be confirmed carry
 * `loinc: undefined` and are matched on their stable `key` only.
 */

export type Sex = 'male' | 'female';

export type AnalyteCategory =
  | 'hematology'
  | 'coagulation'
  | 'liver'
  | 'kidney'
  | 'electrolytes'
  | 'metabolic'
  | 'lipids'
  | 'cardiac'
  | 'inflammation'
  | 'iron'
  | 'thyroid'
  | 'vitamins'
  | 'hormones'
  | 'tumor_marker'
  | 'vitals'
  | 'anthropometry';

export interface ReferenceRangeDef {
  low?: number;
  high?: number;
  sex?: Sex;
  /** Years. */
  ageMin?: number;
  ageMax?: number;
}

export interface AnalyteDef {
  /** Stable snake_case key used in code and in the API. */
  readonly key: string;
  readonly loinc: string | undefined;
  readonly en: string;
  readonly zh: string;
  /** Other names and abbreviations seen on reports, both languages. */
  readonly aliases: readonly string[];
  readonly category: AnalyteCategory;
  /** The UCUM unit LifeMesh normalises to. */
  readonly siUnit: string;
  /** Conventional (US, and many Chinese reports) unit, when different. */
  readonly conventionalUnit: string | undefined;
  /** g/mol — lets the unit engine cross between mass and molar concentration. */
  readonly molarMass: number | undefined;
  /** Decimal places to display in `siUnit`. */
  readonly precision: number;
  /**
   * Typical adult ranges in `siUnit`. They only fill in when the report
   * prints no range of its own; the report's range always wins.
   */
  readonly ranges: readonly ReferenceRangeDef[];
  readonly note?: string;
}

type Range = [low: number | undefined, high: number | undefined, sex?: Sex];

function q(
  key: string,
  loinc: string | undefined,
  en: string,
  zh: string,
  aliases: readonly string[],
  category: AnalyteCategory,
  siUnit: string,
  conventionalUnit: string | undefined,
  molarMass: number | undefined,
  precision: number,
  ranges: readonly Range[],
  note?: string,
): AnalyteDef {
  return {
    key,
    loinc,
    en,
    zh,
    aliases,
    category,
    siUnit,
    conventionalUnit,
    molarMass,
    precision,
    ranges: ranges.map(([low, high, sex]) => ({ ...(low === undefined ? {} : { low }), ...(high === undefined ? {} : { high }), ...(sex ? { sex } : {}) })),
    ...(note ? { note } : {}),
  };
}

const GLUCOSE_M = 180.182; // ÷18.0182 (PRD §5.2)
const CHOLESTEROL_M = 386.7; // ÷38.67 (PRD §5.2)
const CREATININE_M = 113.122; // ×88.4 (PRD §5.2)
const BILIRUBIN_M = 584.66;
const T4_M = 776.87;
const T3_M = 650.97;
const TRIGLYCERIDE_M = 885.7;

export const ANALYTES: readonly AnalyteDef[] = [
  // ---- Hematology ----
  q('wbc', '6690-2', 'White blood cell count', '白细胞计数', ['wbc', 'leukocytes', 'leukocyte count', '白细胞', '白细胞数', 'wbc计数'], 'hematology', '10*9/L', undefined, undefined, 2, [[3.5, 9.5]]),
  q('rbc', '789-8', 'Red blood cell count', '红细胞计数', ['rbc', 'erythrocytes', '红细胞', '红细胞数'], 'hematology', '10*12/L', undefined, undefined, 2, [[4.3, 5.8, 'male'], [3.8, 5.1, 'female']]),
  q('hgb', '718-7', 'Hemoglobin', '血红蛋白', ['hgb', 'hb', 'hemoglobin', '血红蛋白'], 'hematology', 'g/L', 'g/dL', undefined, 0, [[130, 175, 'male'], [115, 150, 'female']]),
  q('hct', '4544-3', 'Hematocrit', '红细胞压积', ['hct', 'hematocrit', 'packed cell volume', 'pcv', '红细胞压积', '红细胞比容'], 'hematology', '1', '%', undefined, 3, [[0.4, 0.5, 'male'], [0.35, 0.45, 'female']]),
  q('mcv', '787-2', 'Mean corpuscular volume', '平均红细胞体积', ['mcv', '平均红细胞体积'], 'hematology', 'fL', undefined, undefined, 1, [[82, 100]]),
  q('mch', '785-6', 'Mean corpuscular hemoglobin', '平均红细胞血红蛋白量', ['mch', '平均红细胞血红蛋白量'], 'hematology', 'pg', undefined, undefined, 1, [[27, 34]]),
  q('mchc', '786-4', 'Mean corpuscular hemoglobin concentration', '平均红细胞血红蛋白浓度', ['mchc', '平均红细胞血红蛋白浓度'], 'hematology', 'g/L', undefined, undefined, 0, [[316, 354]]),
  q('rdw_cv', '788-0', 'Red cell distribution width', '红细胞分布宽度', ['rdw', 'rdw-cv', 'rdwcv', '红细胞分布宽度', '红细胞分布宽度cv'], 'hematology', '%', undefined, undefined, 1, [[11.5, 14.5]]),
  q('plt', '777-3', 'Platelet count', '血小板计数', ['plt', 'platelets', 'platelet count', '血小板', '血小板数'], 'hematology', '10*9/L', undefined, undefined, 0, [[125, 350]]),
  q('neut_pct', '770-8', 'Neutrophils', '中性粒细胞百分比', ['neut%', 'neu%', 'ne%', 'n%', 'neutrophils', '中性粒细胞百分比', '中性粒细胞比率', '中性粒细胞'], 'hematology', '%', undefined, undefined, 1, [[40, 75]]),
  q('neut_abs', '751-8', 'Neutrophils (absolute)', '中性粒细胞绝对值', ['neut#', 'neu#', 'ne#', 'neutrophils absolute', '中性粒细胞绝对值', '中性粒细胞计数'], 'hematology', '10*9/L', undefined, undefined, 2, [[1.8, 6.3]]),
  q('lymph_pct', '731-0', 'Lymphocytes', '淋巴细胞百分比', ['lymph%', 'lym%', 'ly%', 'l%', 'lymphocytes', '淋巴细胞百分比', '淋巴细胞比率', '淋巴细胞'], 'hematology', '%', undefined, undefined, 1, [[20, 50]]),
  q('lymph_abs', '736-9', 'Lymphocytes (absolute)', '淋巴细胞绝对值', ['lymph#', 'lym#', 'ly#', 'lymphocytes absolute', '淋巴细胞绝对值'], 'hematology', '10*9/L', undefined, undefined, 2, [[1.1, 3.2]]),
  q('mono_pct', '5905-5', 'Monocytes', '单核细胞百分比', ['mono%', 'mo%', 'monocytes', '单核细胞百分比', '单核细胞比率', '单核细胞'], 'hematology', '%', undefined, undefined, 1, [[3, 10]]),
  q('mono_abs', '742-7', 'Monocytes (absolute)', '单核细胞绝对值', ['mono#', 'mo#', 'monocytes absolute', '单核细胞绝对值'], 'hematology', '10*9/L', undefined, undefined, 2, [[0.1, 0.6]]),
  q('eos_pct', '713-8', 'Eosinophils', '嗜酸性粒细胞百分比', ['eo%', 'eos%', 'e%', 'eosinophils', '嗜酸性粒细胞百分比', '嗜酸细胞比率', '嗜酸性粒细胞', '嗜酸细胞'], 'hematology', '%', undefined, undefined, 1, [[0.4, 8]]),
  q('eos_abs', '26449-9', 'Eosinophils (absolute)', '嗜酸性粒细胞绝对值', ['eo#', 'eos#', 'eosinophils absolute', '嗜酸性粒细胞绝对值', '嗜酸细胞绝对值'], 'hematology', '10*9/L', undefined, undefined, 2, [[0.02, 0.52]]),
  q('baso_pct', '706-2', 'Basophils', '嗜碱性粒细胞百分比', ['ba%', 'baso%', 'b%', 'basophils', '嗜碱性粒细胞百分比', '嗜碱细胞比率', '嗜碱性粒细胞'], 'hematology', '%', undefined, undefined, 1, [[0, 1]]),
  q('baso_abs', '26444-0', 'Basophils (absolute)', '嗜碱性粒细胞绝对值', ['ba#', 'baso#', 'basophils absolute', '嗜碱性粒细胞绝对值', '嗜碱细胞绝对值'], 'hematology', '10*9/L', undefined, undefined, 2, [[0, 0.06]]),
  q('esr', '30341-2', 'Erythrocyte sedimentation rate', '红细胞沉降率', ['esr', 'sed rate', 'sedimentation rate', '血沉', '沉降率'], 'hematology', 'mm/h', undefined, undefined, 0, [[0, 15, 'male'], [0, 20, 'female']]),

  // ---- Coagulation ----
  q('pt', '5902-2', 'Prothrombin time', '凝血酶原时间', ['pt', 'prothrombin time', '凝血酶原时间'], 'coagulation', 's', undefined, undefined, 1, [[11, 14]]),
  q('inr', '34714-6', 'International normalised ratio', '国际标准化比值', ['inr', '国际标准化比值', 'pt-inr'], 'coagulation', '1', undefined, undefined, 2, [[0.8, 1.2]]),
  q('aptt', '3173-2', 'Activated partial thromboplastin time', '活化部分凝血活酶时间', ['aptt', 'aptt', 'apttp', '活化部分凝血活酶时间'], 'coagulation', 's', undefined, undefined, 1, [[25, 37]]),
  q('d_dimer', '48065-7', 'D-dimer', 'D-二聚体', ['d-dimer', 'd dimer', 'ddimer', 'd二聚体', 'd-二聚体', 'd-dimer feu'], 'coagulation', 'mg/L', undefined, undefined, 2, [[0, 0.5]], 'FEU units; upper limit is assay dependent and rises with age.'),

  // ---- Liver ----
  q('alt', '1742-6', 'Alanine aminotransferase', '丙氨酸氨基转移酶', ['alt', 'gpt', 'sgpt', '谷丙转氨酶', '丙氨酸氨基转移酶', '谷丙'], 'liver', 'U/L', undefined, undefined, 0, [[7, 40]]),
  q('ast', '1920-8', 'Aspartate aminotransferase', '天门冬氨酸氨基转移酶', ['ast', 'got', 'sgot', '谷草转氨酶', '天门冬氨酸氨基转移酶', '天冬氨酸氨基转移酶', '谷草'], 'liver', 'U/L', undefined, undefined, 0, [[13, 35]]),
  q('alp', '6768-6', 'Alkaline phosphatase', '碱性磷酸酶', ['alp', 'akp', '碱性磷酸酶'], 'liver', 'U/L', undefined, undefined, 0, [[45, 125]]),
  q('ggt', '2324-2', 'Gamma glutamyl transferase', 'γ-谷氨酰转移酶', ['ggt', 'γ-gt', 'r-gt', 'gmt', '谷氨酰转肽酶', 'γ-谷氨酰基转移酶', '谷氨酰转移酶'], 'liver', 'U/L', undefined, undefined, 0, [[10, 60, 'male'], [7, 45, 'female']]),
  q('tp', '2885-2', 'Total protein', '总蛋白', ['tp', 'total protein', '总蛋白'], 'liver', 'g/L', 'g/dL', undefined, 0, [[65, 85]]),
  q('alb', '1751-7', 'Albumin', '白蛋白', ['alb', 'albumin', '白蛋白'], 'liver', 'g/L', 'g/dL', undefined, 0, [[40, 55]]),
  q('tbil', '1975-2', 'Total bilirubin', '总胆红素', ['tbil', 'tb', 'bilirubin total', 'total bilirubin', '总胆红素'], 'liver', 'umol/L', 'mg/dL', BILIRUBIN_M, 1, [[3.4, 20.5]]),
  q('dbil', '1968-7', 'Direct bilirubin', '直接胆红素', ['dbil', 'db', 'bilirubin direct', 'direct bilirubin', 'conjugated bilirubin', '直接胆红素'], 'liver', 'umol/L', 'mg/dL', BILIRUBIN_M, 1, [[0, 6.8]]),
  q('ibil', '1971-1', 'Indirect bilirubin', '间接胆红素', ['ibil', 'ib', 'bilirubin indirect', 'indirect bilirubin', 'unconjugated bilirubin', '间接胆红素'], 'liver', 'umol/L', 'mg/dL', BILIRUBIN_M, 1, [[1.7, 13.7]]),

  // ---- Kidney ----
  q('bun', '3094-0', 'Blood urea nitrogen', '尿素氮', ['bun', 'urea nitrogen', '尿素氮'], 'kidney', 'mmol/L', 'mg/dL', 28.014, 1, [[2.9, 8.2]]),
  q('creat', '2160-0', 'Creatinine', '肌酐', ['cr', 'cre', 'crea', 'creat', 'creatinine', '肌酐'], 'kidney', 'umol/L', 'mg/dL', CREATININE_M, 0, [[57, 97, 'male'], [41, 73, 'female']]),
  q('ua', '3084-1', 'Uric acid', '尿酸', ['ua', 'uric', 'uric acid', 'urate', '尿酸'], 'kidney', 'umol/L', 'mg/dL', 168.11, 0, [[208, 428, 'male'], [155, 357, 'female']]),
  q('egfr_mdrd', '48642-3', 'eGFR (MDRD)', '估算肾小球滤过率(MDRD)', ['egfr', 'gfr', 'egfr-mdrd', '估算肾小球滤过率', '肾小球滤过率'], 'kidney', 'mL/min/{1.73}m2', undefined, undefined, 0, [[90, 120]]),
  q('egfr_ckdepi', '62238-1', 'eGFR (CKD-EPI 2009)', '估算肾小球滤过率(CKD-EPI)', ['egfr-ckd-epi', 'egfr ckd-epi', 'ckd-epi', 'ckd-epi 2009'], 'kidney', 'mL/min/{1.73}m2', undefined, undefined, 0, [[90, 120]]),
  q('egfr_ckdepi2021', '98979-8', 'eGFR (CKD-EPI 2021)', '估算肾小球滤过率(CKD-EPI 2021)', ['egfr-ckd-epi 2021', 'e gfr ckd-epi 2021', 'ckd-epi 2021', 'ckd-epi(2021)'], 'kidney', 'mL/min/{1.73}m2', undefined, undefined, 0, [[90, 120]]),

  // ---- Electrolytes ----
  q('k', '2823-3', 'Potassium', '钾', ['k', 'k+', 'potassium', '钾', '血清钾'], 'electrolytes', 'mmol/L', undefined, undefined, 2, [[3.5, 5.3]]),
  q('na', '2951-2', 'Sodium', '钠', ['na', 'na+', 'sodium', '钠', '血清钠'], 'electrolytes', 'mmol/L', undefined, undefined, 0, [[137, 147]]),
  q('cl', '2075-0', 'Chloride', '氯', ['cl', 'cl-', 'chloride', '氯', '血清氯'], 'electrolytes', 'mmol/L', undefined, undefined, 0, [[99, 110]]),
  q('ca', '17861-6', 'Calcium (total)', '总钙', ['ca', 'ca2+', 'calcium', '钙', '总钙', '血清钙'], 'electrolytes', 'mmol/L', 'mg/dL', 40.078, 2, [[2.11, 2.52]]),
  q('mg', '19123-9', 'Magnesium', '镁', ['mg', 'mg2+', 'magnesium', '镁', '血清镁'], 'electrolytes', 'mmol/L', 'mg/dL', 24.305, 2, [[0.75, 1.02]]),
  q('p', '2777-1', 'Phosphorus', '磷', ['p', 'po4', 'ip', 'phosphorus', 'phosphate', '磷', '无机磷', '血磷'], 'electrolytes', 'mmol/L', 'mg/dL', 30.974, 2, [[0.85, 1.51]]),

  // ---- Metabolic ----
  q('glu', '2345-7', 'Glucose (serum/plasma)', '葡萄糖', ['glu', 'glucose', 'blood sugar', 'fpg', '葡萄糖', '血糖', '空腹血糖', '空腹葡萄糖'], 'metabolic', 'mmol/L', 'mg/dL', GLUCOSE_M, 2, [[3.9, 6.1]], 'Fasting range; OGTT 2-hour values use a different threshold (7.8 mmol/L).'),
  q('glu_cap', '51596-5', 'Glucose (capillary blood)', '末梢血糖', ['glucose capillary', 'glu capillary', '末梢血糖', '指尖血糖'], 'metabolic', 'mmol/L', 'mg/dL', GLUCOSE_M, 2, [[3.9, 6.1]]),
  q('hba1c', '4548-4', 'Hemoglobin A1c (NGSP)', '糖化血红蛋白', ['hba1c', 'a1c', 'hgb a1c', 'glycated hemoglobin', 'glycohemoglobin', '糖化血红蛋白', '糖化'], 'metabolic', '%', undefined, undefined, 1, [[4, 6]]),
  q('hba1c_ifcc', '59261-8', 'Hemoglobin A1c (IFCC)', '糖化血红蛋白(IFCC)', ['hba1c ifcc', 'a1c ifcc', 'hba1c-ifcc', 'hba1c mmol/mol', '糖化血红蛋白ifcc'], 'metabolic', 'mmol/mol', undefined, undefined, 0, [[20, 42]]),
  q('insulin', '20448-7', 'Insulin', '胰岛素', ['ins', 'insulin', 'iri', '胰岛素', '空腹胰岛素'], 'metabolic', 'pmol/L', 'u[IU]/mL', undefined, 0, [[18, 173]]),

  // ---- Lipids ----
  q('tc', '2093-3', 'Total cholesterol', '总胆固醇', ['tc', 'chol', 'tch', 'cholesterol', 'total cholesterol', '总胆固醇'], 'lipids', 'mmol/L', 'mg/dL', CHOLESTEROL_M, 2, [[3.1, 5.7]]),
  q('tg', '2571-8', 'Triglycerides', '甘油三酯', ['tg', 'trig', 'triglyceride', 'triglycerides', '甘油三酯'], 'lipids', 'mmol/L', 'mg/dL', TRIGLYCERIDE_M, 2, [[0.45, 1.69]]),
  q('hdl', '2085-9', 'HDL cholesterol', '高密度脂蛋白胆固醇', ['hdl', 'hdl-c', 'hdlc', 'hdl cholesterol', '高密度脂蛋白', '高密度脂蛋白胆固醇'], 'lipids', 'mmol/L', 'mg/dL', CHOLESTEROL_M, 2, [[1.16, 1.42, 'male'], [1.29, 1.55, 'female']]),
  q('ldl', '2089-1', 'LDL cholesterol', '低密度脂蛋白胆固醇', ['ldl', 'ldl-c', 'ldlc', 'ldl cholesterol', '低密度脂蛋白', '低密度脂蛋白胆固醇'], 'lipids', 'mmol/L', 'mg/dL', CHOLESTEROL_M, 2, [[2.07, 3.1]]),
  q('non_hdl', '43396-1', 'Non-HDL cholesterol', '非高密度脂蛋白胆固醇', ['non-hdl', 'non-hdl-c', 'nonhdl', '非高密度脂蛋白', '非高密度脂蛋白胆固醇'], 'lipids', 'mmol/L', 'mg/dL', CHOLESTEROL_M, 2, [[2.2, 4.1]]),
  q('apoa1', '1869-7', 'Apolipoprotein A-I', '载脂蛋白A-I', ['apoa1', 'apoa-i', 'apoa', 'apolipoprotein a-i', '载脂蛋白a1', '载脂蛋白a-i', '载脂蛋白a'], 'lipids', 'g/L', undefined, undefined, 2, [[1.2, 1.6]]),
  q('apob', '1884-6', 'Apolipoprotein B', '载脂蛋白B', ['apob', 'apo b', 'apolipoprotein b', '载脂蛋白b'], 'lipids', 'g/L', undefined, undefined, 2, [[0.6, 1.04]]),
  q('lpa', '10835-7', 'Lipoprotein(a)', '脂蛋白(a)', ['lp(a)', 'lpa', 'lp-a', 'lipoprotein(a)', 'lipoprotein a', '脂蛋白a', '脂蛋白(a)'], 'lipids', 'mg/L', undefined, undefined, 0, [[0, 300]], 'Reported in nmol/L by some labs; the mass ↔ molar relation is isoform dependent and not convertible here.'),

  // ---- Cardiac ----
  q('ck', '2157-6', 'Creatine kinase', '肌酸激酶', ['ck', 'cpk', 'creatine kinase', '肌酸激酶', '肌酸磷酸激酶'], 'cardiac', 'U/L', undefined, undefined, 0, [[50, 310, 'male'], [40, 200, 'female']]),
  q('troponin_i', '10839-9', 'Troponin I', '肌钙蛋白I', ['tni', 'ctni', 'troponin i', 'troponin', '肌钙蛋白i', '肌钙蛋白'], 'cardiac', 'ug/L', undefined, undefined, 3, [[0, 0.04]], 'Upper limit depends on the assay (99th percentile); the report range wins.'),
  q('nt_probnp', '33762-6', 'NT-proBNP', 'N末端B型利钠肽前体', ['nt-probnp', 'ntprobnp', 'nt-pro-bnp', 'probnp', 'nt末端脑钠肽前体', 'n末端脑钠肽前体', '脑利钠肽前体', '脑钠肽前体', 'bnp前体', '氨基末端脑钠肽前体'], 'cardiac', 'ng/L', undefined, undefined, 0, [[0, 125]], 'Threshold rises with age and renal impairment; pg/mL = ng/L.'),

  // ---- Inflammation ----
  q('crp', '1988-5', 'C-reactive protein', 'C反应蛋白', ['crp', 'c-reactive protein', 'c反应蛋白', 'c-反应蛋白'], 'inflammation', 'mg/L', undefined, undefined, 1, [[0, 10]]),
  q('hscrp', '30522-7', 'High-sensitivity C-reactive protein', '超敏C反应蛋白', ['hs-crp', 'hscrp', 'hs crp', 'high sensitivity c-reactive protein', '超敏c反应蛋白', '超敏crp', '超敏c-反应蛋白'], 'inflammation', 'mg/L', undefined, undefined, 2, [[0, 1]], 'Cardiovascular risk strata: <1 low, 1–3 average, >3 high.'),

  // ---- Iron ----
  q('ferritin', '2276-4', 'Ferritin', '铁蛋白', ['fer', 'ferritin', 'ferr', '铁蛋白'], 'iron', 'ug/L', 'ng/mL', undefined, 0, [[15, 200, 'male'], [12, 150, 'female']]),
  q('iron', '2498-4', 'Iron', '血清铁', ['fe', 'iron', 'serum iron', '血清铁', '铁'], 'iron', 'umol/L', 'ug/dL', 55.845, 1, [[11, 30, 'male'], [9, 27, 'female']]),
  q('tibc', '2500-7', 'Total iron binding capacity', '总铁结合力', ['tibc', 'total iron binding capacity', '总铁结合力'], 'iron', 'umol/L', 'ug/dL', 55.845, 1, [[50, 77]]),
  q('tsat', '2502-3', 'Transferrin saturation', '转铁蛋白饱和度', ['tsat', 'ts', 'transferrin saturation', 'iron saturation', '转铁蛋白饱和度', '铁饱和度'], 'iron', '%', undefined, undefined, 1, [[20, 55]]),

  // ---- Thyroid ----
  q('tsh', '3016-3', 'Thyroid stimulating hormone', '促甲状腺激素', ['tsh', '促甲状腺激素', '促甲状腺素'], 'thyroid', 'm[IU]/L', undefined, undefined, 2, [[0.27, 4.2]]),
  q('ft4', '3024-7', 'Free thyroxine', '游离甲状腺素', ['ft4', 'free t4', '游离t4', '游离甲状腺素'], 'thyroid', 'pmol/L', 'ng/dL', T4_M, 1, [[12, 22]]),
  q('ft3', '3051-0', 'Free triiodothyronine', '游离三碘甲状腺原氨酸', ['ft3', 'free t3', '游离t3', '游离三碘甲状腺原氨酸'], 'thyroid', 'pmol/L', 'pg/mL', T3_M, 1, [[3.1, 6.8]]),
  q('tt4', '3026-2', 'Total thyroxine', '总甲状腺素', ['t4', 'tt4', 'total t4', 'thyroxine', '总t4', '总甲状腺素', '甲状腺素'], 'thyroid', 'nmol/L', 'ug/dL', T4_M, 0, [[66, 181]]),
  q('tt3', '3053-6', 'Total triiodothyronine', '总三碘甲状腺原氨酸', ['t3', 'tt3', 'total t3', 'triiodothyronine', '总t3', '总三碘甲状腺原氨酸'], 'thyroid', 'nmol/L', 'ng/dL', T3_M, 2, [[1.3, 3.1]]),
  q('tg_ab', '56536-6', 'Thyroglobulin antibody', '甲状腺球蛋白抗体', ['tgab', 'tg-ab', 'tg ab', 'thyroglobulin antibody', '甲状腺球蛋白抗体'], 'thyroid', 'k[IU]/L', undefined, undefined, 0, [[0, 115]]),

  // ---- Vitamins ----
  q('vitd', '62292-8', '25-hydroxyvitamin D (total)', '25-羟基维生素D', ['25(oh)d', '25-oh-vd', '25ohvd', '25-ohd', 'vit d', 'vitd', '维生素d', '25-羟维生素d', '25羟基维生素d', '25-羟vd', '骨化二醇'], 'vitamins', 'nmol/L', 'ng/mL', 400.6, 1, [[50, 250]]),
  q('vitb12', '2132-9', 'Vitamin B12', '维生素B12', ['b12', 'vb12', 'vitb12', 'vitamin b12', '维生素b12', '钴胺素'], 'vitamins', 'pmol/L', 'pg/mL', 1355.4, 0, [[133, 675]]),
  q('folate', '2284-8', 'Folate', '叶酸', ['fa', 'fol', 'folate', 'folic acid', '叶酸'], 'vitamins', 'nmol/L', 'ng/mL', 441.4, 1, [[7, 45]]),

  // ---- Hormones ----
  q('testosterone', '2986-8', 'Testosterone (total)', '睾酮', ['testo', 'testosterone', 'total testosterone', '睾酮', '总睾酮', '睾丸酮'], 'hormones', 'nmol/L', 'ng/dL', 288.42, 2, [[9.9, 27.8, 'male'], [0.3, 2.6, 'female']]),
  q('estradiol', '2243-4', 'Estradiol', '雌二醇', ['e2', 'estradiol', '雌二醇'], 'hormones', 'pmol/L', 'pg/mL', 272.38, 0, [[41, 159, 'male'], [68, 606, 'female']], 'The female range spans the whole cycle; phase-specific limits are narrower.'),
  q('fsh', '15067-2', 'Follicle stimulating hormone', '促卵泡刺激素', ['fsh', '卵泡刺激素', '促卵泡刺激素', '促卵泡生成素', '促卵泡激素'], 'hormones', 'IU/L', undefined, undefined, 1, [[1.5, 12.4, 'male'], [3.5, 12.5, 'female']]),
  q('lh', '10501-5', 'Luteinising hormone', '促黄体生成素', ['lh', '黄体生成素', '促黄体生成素'], 'hormones', 'IU/L', undefined, undefined, 1, [[1.7, 8.6, 'male'], [2.4, 12.6, 'female']]),
  q('prolactin', '15081-3', 'Prolactin', '泌乳素', ['prl', 'prolactin', '泌乳素', '催乳素'], 'hormones', 'ug/L', 'ng/mL', undefined, 1, [[4, 15.2, 'male'], [4.8, 23.3, 'female']]),
  q('pth', '35219-5', 'Parathyroid hormone (intact)', '全段甲状旁腺激素', ['pth', 'ipth', 'parathyroid hormone', '甲状旁腺激素', '全段甲状旁腺激素'], 'hormones', 'ng/L', undefined, undefined, 0, [[15, 65]]),

  // ---- Tumour markers ----
  q('afp', '1834-1', 'Alpha-fetoprotein', '甲胎蛋白', ['afp', 'alpha-fetoprotein', 'alpha fetoprotein', '甲胎蛋白'], 'tumor_marker', 'ug/L', 'ng/mL', undefined, 1, [[0, 20]]),
  q('cea', '2039-6', 'Carcinoembryonic antigen', '癌胚抗原', ['cea', 'carcinoembryonic antigen', '癌胚抗原'], 'tumor_marker', 'ug/L', 'ng/mL', undefined, 1, [[0, 5]]),
  q('ca125', '10334-1', 'Cancer antigen 125', '糖类抗原125', ['ca125', 'ca-125', 'ca 125', '糖类抗原125', '糖类抗原ca125'], 'tumor_marker', 'k[IU]/mL', undefined, undefined, 1, [[0, 35]]),
  q('ca199', '24108-3', 'Cancer antigen 19-9', '糖类抗原19-9', ['ca19-9', 'ca199', 'ca 19-9', 'ca-199', '糖类抗原19-9', '糖类抗原ca19-9'], 'tumor_marker', 'k[IU]/mL', undefined, undefined, 1, [[0, 37]]),
  q('psa', '2857-1', 'Prostate specific antigen (total)', '总前列腺特异性抗原', ['psa', 'tpsa', 't-psa', 'total psa', '前列腺特异性抗原', '前列腺特异抗原', '总psa'], 'tumor_marker', 'ug/L', 'ng/mL', undefined, 2, [[0, 4]]),
  q('psa_free', '10886-0', 'Prostate specific antigen (free)', '游离前列腺特异性抗原', ['fpsa', 'f-psa', 'free psa', '游离psa', '游离前列腺特异性抗原'], 'tumor_marker', 'ug/L', 'ng/mL', undefined, 2, [[0, 1]]),

  // ---- Vitals & anthropometry (also Observation-coded in FHIR) ----
  q('sbp', '8480-6', 'Systolic blood pressure', '收缩压', ['sbp', 'systolic', '收缩压', '高压'], 'vitals', 'mm[Hg]', undefined, undefined, 0, [[90, 120]]),
  q('dbp', '8462-4', 'Diastolic blood pressure', '舒张压', ['dbp', 'diastolic', '舒张压', '低压'], 'vitals', 'mm[Hg]', undefined, undefined, 0, [[60, 80]]),
  q('hr', '8867-4', 'Heart rate', '心率', ['hr', 'pulse', 'heart rate', '心率', '脉搏'], 'vitals', '/min', undefined, undefined, 0, [[60, 100]]),
  q('rr', '9279-1', 'Respiratory rate', '呼吸频率', ['rr', 'respiratory rate', 'respiration', '呼吸频率', '呼吸'], 'vitals', '/min', undefined, undefined, 0, [[12, 20]]),
  q('spo2', '59408-5', 'Oxygen saturation', '血氧饱和度', ['spo2', 'oxygen saturation', '血氧饱和度', '血氧'], 'vitals', '%', undefined, undefined, 0, [[95, 100]]),
  q('temp', '8310-5', 'Body temperature', '体温', ['temp', 'temperature', '体温'], 'vitals', 'Cel', undefined, undefined, 1, [[36.3, 37.2]]),
  q('weight', '29463-7', 'Body weight', '体重', ['wt', 'weight', 'body weight', '体重'], 'anthropometry', 'kg', undefined, undefined, 1, []),
  q('height', '8302-2', 'Body height', '身高', ['ht', 'height', 'body height', '身高'], 'anthropometry', 'cm', undefined, undefined, 1, []),
  q('bmi', '39156-5', 'Body mass index', '体质指数', ['bmi', 'body mass index', '体质指数', '身体质量指数'], 'anthropometry', 'kg/m2', undefined, undefined, 1, [[18.5, 24]]),
];

/** Codes used by the HL7 Genomics Reporting IG (LOINC). */
export const GENOMICS_LOINC = {
  variantAssessment: '69548-6',
  haplotypeName: '84414-2',
  genotypeName: '84413-4',
  geneticAnalysisMasterPanel: '55233-1',
  geneticAnalysisSummaryPanel: '55232-3',
  geneStudied: '48018-6',
  genomicReferenceSequence: '48013-7',
  transcriptReferenceSequence: '51958-7',
  genomicAlleleStartEnd: '81254-5',
  dbsnpId: '81255-2',
  cytogeneticLocation: '48001-2',
  referenceNucleotide: '69547-8',
  allelicState: '53034-5',
  allelicPhase: '82120-7',
  genomicSourceClass: '48002-0',
  dnaChange: '48004-6',
  dnaChangeType: '48019-4',
  aminoAcidChange: '48005-3',
  aminoAcidChangeType: '48006-1',
  dnaSeqVarId: '48003-8',
  dnaSeqVarDisplayName: '47998-0',
  variantCategory: '83005-9',
  genomicCoordSystem: '92822-6',
  medicationAssessed: '51963-7',
} as const;

/** LOINC answer codes for allelic state (`53034-5`). */
export const ALLELIC_STATE = {
  homozygous: 'LA6704-0',
  heterozygous: 'LA6706-5',
  hemizygous: 'LA6705-7',
  homoplasmic: 'LA26322-0',
  heteroplasmic: 'LA26323-8',
  noVariantDetected: 'LA9650-1',
} as const;

export const GENOMIC_SOURCE_CLASS = {
  germline: 'LA10468-6',
  somatic: 'LA10467-8',
  fetal: 'LA10464-5',
  inherited: 'LA10465-2',
} as const;

export interface WearableMetricDef {
  readonly metricType: string;
  readonly loinc: string | undefined;
  readonly en: string;
  readonly zh: string;
  readonly aliases: readonly string[];
  /** UCUM unit used in `wearable_timeseries.unit`. */
  readonly unit: string;
  /** Other units that may arrive from an export and convert to `unit`. */
  readonly acceptedUnits: readonly string[];
  /** Apple HealthKit identifier, when one exists. */
  readonly appleHealth: string | undefined;
  readonly defaultWindowSeconds: number;
}

const W = (
  metricType: string,
  loinc: string | undefined,
  en: string,
  zh: string,
  aliases: readonly string[],
  unit: string,
  acceptedUnits: readonly string[],
  appleHealth: string | undefined,
  defaultWindowSeconds = 60,
): WearableMetricDef => ({ metricType, loinc, en, zh, aliases, unit, acceptedUnits, appleHealth, defaultWindowSeconds });

export const WEARABLE_METRICS: readonly WearableMetricDef[] = [
  W('heart_rate', '8867-4', 'Heart rate', '心率', ['heart rate', 'hr', '心率'], '/min', ['bpm', 'beats/min', '次/min', '次/分'], 'HKQuantityTypeIdentifierHeartRate'),
  W('resting_hr', '40443-4', 'Resting heart rate', '静息心率', ['resting heart rate', 'resting hr', 'rhr', '静息心率'], '/min', ['bpm'], 'HKQuantityTypeIdentifierRestingHeartRate', 86_400),
  W('hrv_rmssd', undefined, 'Heart rate variability (RMSSD)', '心率变异性(RMSSD)', ['rmssd', 'hrv rmssd'], 'ms', ['s'], undefined, 86_400),
  W('hrv_sdnn', '112429-6', 'Heart rate variability (SDNN)', '心率变异性(SDNN)', ['sdnn', 'hrv sdnn'], 'ms', ['s'], 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN', 86_400),
  W('spo2', '59408-5', 'Oxygen saturation', '血氧饱和度', ['oxygen saturation', 'spo2', '血氧'], '%', ['%'], 'HKQuantityTypeIdentifierOxygenSaturation'),
  W('respiratory_rate', '9279-1', 'Respiratory rate', '呼吸频率', ['respiratory rate', 'rr', '呼吸'], '/min', ['breaths/min', '次/min'], 'HKQuantityTypeIdentifierRespiratoryRate'),
  W('skin_temp_delta', '39106-0', 'Skin temperature deviation', '皮肤温度偏差', ['skin temperature delta', 'temperature deviation', '皮温偏差'], 'Cel', ['[degF]', '℃'], undefined, 86_400),
  W('blood_glucose_cgm', '99504-3', 'Glucose (interstitial fluid)', '连续血糖监测', ['cgm', 'continuous glucose', '连续血糖'], 'mmol/L', ['mg/dL'], 'HKQuantityTypeIdentifierBloodGlucose'),
  W('bp_systolic', '8480-6', 'Systolic blood pressure', '收缩压', ['systolic', 'sbp', '收缩压'], 'mm[Hg]', ['kPa'], 'HKQuantityTypeIdentifierBloodPressureSystolic'),
  W('bp_diastolic', '8462-4', 'Diastolic blood pressure', '舒张压', ['diastolic', 'dbp', '舒张压'], 'mm[Hg]', ['kPa'], 'HKQuantityTypeIdentifierBloodPressureDiastolic'),
  W('steps', '55423-8', 'Step count', '步数', ['steps', 'step count', '步数', '步数计数'], '{steps}', [], 'HKQuantityTypeIdentifierStepCount', 86_400),
  W('active_kcal', '41981-2', 'Active energy', '活动能量', ['active energy', 'kcal', 'calories', 'active calories', '活动能量', '活动卡路里', '千卡'], 'kcal', ['kJ', 'Cal'], 'HKQuantityTypeIdentifierActiveEnergyBurned', 86_400),
  W('sleep_stage_deep_min', '93831-6', 'Deep sleep', '深睡', ['deep sleep', '深睡', '深度睡眠'], 'min', ['s', 'h'], 'HKCategoryValueSleepAnalysisDeepSleep', 86_400),
  W('sleep_stage_rem_min', '93829-0', 'REM sleep', '快速眼动睡眠', ['rem sleep', 'rem', '快速眼动', 'rem睡眠'], 'min', ['s', 'h'], 'HKCategoryValueSleepAnalysisREM', 86_400),
  W('sleep_stage_light_min', '93830-8', 'Light sleep', '浅睡', ['light sleep', '浅睡', 'core sleep'], 'min', ['s', 'h'], 'HKCategoryValueSleepAnalysisAsleepCore', 86_400),
  W('sleep_stage_awake_min', '103215-0', 'Time awake after sleep onset', '入睡后清醒', ['awake', 'wake after sleep onset', '清醒', '入睡后清醒'], 'min', ['s', 'h'], 'HKCategoryValueSleepAnalysisAsleepAWAKE', 86_400),
  W('vo2_max', undefined, 'VO₂ max', '最大摄氧量', ['vo2 max', 'vo2max', '最大摄氧量', '最大摄氧'], 'mL/kg/min', ['ml/kg/min', 'l/min/kg'], 'HKQuantityTypeIdentifierVO2Max', 86_400),
  W('body_weight_kg', '29463-7', 'Body weight', '体重', ['weight', 'body weight', '体重'], 'kg', ['g', 'lb', '斤'], 'HKQuantityTypeIdentifierBodyMass', 86_400),
  W('body_fat_pct', '41982-0', 'Body fat percentage', '体脂率', ['body fat', 'body fat percentage', '体脂', '体脂率'], '%', ['%'], 'HKQuantityTypeIdentifierBodyFatPercentage', 86_400),
];

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

export function normalizeTerm(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[（(].*?[)）]/g, '')
    .replace(/[\s,，、;；:：.。]+/g, '')
    .replace(/[-_–—]/g, '')
    .replace(/[^\p{L}\p{N}%#^+\-/()[\]]/gu, '')
    .trim();
}

const termIndex = new Map<string, AnalyteDef>();
const loincIndex = new Map<string, AnalyteDef>();
const sortedTerms: Array<{ term: string; analyte: AnalyteDef }> = [];

for (const analyte of ANALYTES) {
  if (analyte.loinc) loincIndex.set(analyte.loinc, analyte);
  for (const term of [analyte.key, analyte.en, analyte.zh, ...analyte.aliases]) {
    const normalized = normalizeTerm(term);
    if (!normalized) continue;
    if (!termIndex.has(normalized)) termIndex.set(normalized, analyte);
    sortedTerms.push({ term: normalized, analyte });
  }
}
sortedTerms.sort((a, b) => b.term.length - a.term.length);

export const ANALYTE_BY_LOINC: ReadonlyMap<string, AnalyteDef> = loincIndex;

export function analyteByKey(key: string): AnalyteDef | undefined {
  return ANALYTES.find((a) => a.key === key);
}

/** Exact lookup by LOINC code (case-insensitive), undefined for unknown codes. */
export function analyteByLoinc(code: string | undefined | null): AnalyteDef | undefined {
  if (!code) return undefined;
  return loincIndex.get(code.trim());
}

/**
 * Resolve a printed analyte name — "谷丙转氨酶", "ALT(GPT)", "HbA1c", "肌酐 Cr",
 * a bare LOINC code — to its dictionary entry. Exact matches win; otherwise the
 * longest known term contained in the text.
 */
export function findAnalyte(text: string | undefined | null): AnalyteDef | undefined {
  if (!text) return undefined;
  const normalized = normalizeTerm(text);
  if (!normalized) return undefined;
  const exact = termIndex.get(normalized) ?? loincIndex.get(text.trim());
  if (exact) return exact;
  let best: { term: string; analyte: AnalyteDef } | undefined;
  for (const candidate of sortedTerms) {
    if (candidate.term.length < 2) continue;
    // One- and two-letter Latin abbreviations ("tp", "hr", "t4") match too much inside longer words; exact only.
    if (candidate.term.length <= 2 && /^[a-z0-9]+$/.test(candidate.term)) continue;
    if (normalized.includes(candidate.term)) {
      // On ties prefer the longer term; equal lengths keep the first seen (dictionary order).
      if (!best || candidate.term.length > best.term.length) best = candidate;
    }
  }
  return best?.analyte;
}

const wearableIndex = new Map<string, WearableMetricDef>();
const wearableTerms: Array<{ term: string; metric: WearableMetricDef }> = [];
// Parentheses can carry the measurement method or specimen. Unlike a
// printed lab alias these qualifiers are part of the wearable concept.
const wearableTerm = (name: string) => normalizeTerm(name.normalize('NFKC').replace(/[()[\]]/g, ''));
for (const metric of WEARABLE_METRICS) {
  wearableIndex.set(metric.metricType, metric);
  for (const term of [metric.metricType, metric.en, metric.zh, ...metric.aliases]) {
    const normalized = wearableTerm(term);
    if (normalized) wearableTerms.push({ term: normalized, metric });
  }
}
wearableTerms.sort((a, b) => b.term.length - a.term.length);

/** ACMG SF v3.3 secondary-findings genes (Lee et al., Genet Med 2025, PMID 40568962: the 81 v3.2 genes plus ABCD1, CYP27A1, PLN). Built-in snapshot for prioritisation only, not for clinical reporting. */
export const ACMG_SF_GENES: ReadonlySet<string> = new Set('APC+RET+BRCA1+BRCA2+PALB2+SDHD+SDHAF2+SDHC+SDHB+MAX+TMEM127+BMPR1A+SMAD4+TP53+MLH1+MSH2+MSH6+PMS2+MEN1+MUTYH+NF2+STK11+PTEN+RB1+TSC1+TSC2+VHL+WT1+FBN1+TGFBR1+TGFBR2+SMAD3+ACTA2+MYH11+PKP2+DSP+DSC2+TMEM43+DSG2+RYR2+CASQ2+TRDN+TNNT2+LMNA+FLNC+TTN+BAG3+DES+RBM20+TNNC1+PLN+COL3A1+LDLR+APOB+PCSK9+MYH7+MYBPC3+TNNI3+TPM1+MYL3+ACTC1+PRKAG2+MYL2+KCNQ1+KCNH2+SCN5A+CALM1+CALM2+CALM3+BTD+CYP27A1+GLA+HFE+OTC+GAA+ABCD1+ACVRL1+ENG+TTR+RYR1+CACNA1S+HNF1A+RPE65+ATP7B'.split('+'));

export function wearableByMetricType(metricType: string): WearableMetricDef | undefined {
  return wearableIndex.get(metricType);
}

export function findWearableMetric(text: string | undefined | null, options: { exactOnly?: boolean; method?: string } = {}): WearableMetricDef | undefined {
  if (!text) return undefined;
  const normalized = wearableTerm(text);
  const method = options.method?.trim().toLowerCase();
  if (['hrv', 'heartratevariability', '心率变异性'].includes(normalized)) {
    return method ? wearableIndex.get('hrv_' + method) : undefined;
  }
  if (normalized.includes('sdnn') && normalized.includes('rmssd')) return;
  const exact = wearableTerms.find((t) => t.term === normalized)?.metric;
  if (exact?.metricType.startsWith('hrv_') && method && exact.metricType !== 'hrv_' + method) return;
  if (exact || options.exactOnly) return exact;
  const candidate = wearableTerms.find((t) => t.term.length >= 3 && normalized.includes(t.term))?.metric;
  if (/(?:hrv|heartratevariability|心率变异性)/.test(normalized) && !candidate?.metricType.startsWith('hrv_')) return;
  if (candidate?.metricType.startsWith('hrv_') && method && candidate.metricType !== 'hrv_' + method) return;
  return candidate;
}

// ---------------------------------------------------------------------------
// Interpretation
// ---------------------------------------------------------------------------

export type InterpretationFlag = 'L' | 'LL' | 'N' | 'H' | 'HH' | 'A' | 'POS' | 'NEG';

const POSITIVE = /^(pos|positive|reactive|detected|\+{1,4}|present|检出|阳性)$/;
const NEGATIVE = /^(neg|negative|non-?reactive|not detected|absent|-{1,2}|未检出|阴性)$/;
const WEAK = /^(weak positive|weakly positive|trace|borderline|\+-|±|弱阳性|可疑)$/;

/** Map a printed qualitative result to a flag; undefined when the text is not recognised. */
export function qualitativeFlag(text: string | undefined | null): InterpretationFlag | undefined {
  if (!text) return undefined;
  const t = text.trim().toLowerCase().normalize('NFKC').replace(/[.!。]+$/, '');
  if (POSITIVE.test(t)) return 'POS';
  if (NEGATIVE.test(t)) return 'NEG';
  if (WEAK.test(t)) return 'A';
  return undefined;
}

/** Number of `+` signs in a semi-quantitative result such as "+++", else undefined. */
export function plusGrade(text: string | undefined | null): number | undefined {
  if (!text) return undefined;
  const m = /^(\+{1,4}|\-+)$/.exec(text.trim().normalize('NFKC'));
  return m ? m[1]!.length : undefined;
}

/** Pick the applicable range for an adult of the given sex and age (years). */
export function referenceRangeFor(analyte: AnalyteDef, sex?: Sex, ageYears?: number): ReferenceRangeDef | undefined {
  const scored = analyte.ranges
    .map((range) => {
      let score = 0;
      if (range.sex !== undefined) {
        if (range.sex !== sex) return undefined;
        score += 2;
      }
      if (range.ageMin !== undefined && (ageYears === undefined || ageYears < range.ageMin)) return undefined;
      if (range.ageMax !== undefined && (ageYears === undefined || ageYears > range.ageMax)) return undefined;
      if (range.ageMin !== undefined || range.ageMax !== undefined) score += 1;
      return { range, score };
    })
    .filter((x): x is { range: ReferenceRangeDef; score: number } => x !== undefined);
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.range;
}

/** Flag a numeric value against an explicit range. Critical (LL/HH) flags are only taken from the report. */
export function flagAgainstRange(value: number, low?: number, high?: number): InterpretationFlag {
  if (low !== undefined && value < low) return 'L';
  if (high !== undefined && value > high) return 'H';
  if (low === undefined && high === undefined) return 'A';
  return 'N';
}

/** The report's own flag text ("↑", "H", "偏高", "L*"), mapped to the stored flag set. */
export function parsePrintedFlag(text: string | undefined | null): InterpretationFlag | undefined {
  if (!text) return undefined;
  const t = text.trim().toLowerCase().normalize('NFKC');
  if (!t) return undefined;
  if (/^(n|normal|正常|-)$/.test(t)) return 'N';
  if (/^(ll|critically low|<<<|↓{2,3}|极低|严重偏低|危急低)$/.test(t)) return 'LL';
  if (/^(hh|critically high|>>>|↑{2,3}|极高|严重偏高|危急高)$/.test(t)) return 'HH';
  if (/^(l|low|<|↓|偏低|低于|低于正常|低于参考范围|低于参考值|低)$/.test(t)) return 'L';
  if (/^(h|high|>|↑|偏高|高于|高于正常|高于参考范围|高于参考值|高)$/.test(t)) return 'H';
  if (/^(a|abnormal|异常)$/.test(t)) return 'A';
  return qualitativeFlag(t);
}

export function displayName(analyte: AnalyteDef, locale: 'zh' | 'en' = 'zh'): string {
  return locale === 'zh' ? `${analyte.zh} ${analyte.en}` : analyte.en;
}
