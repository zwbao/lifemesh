/**
 * Unit conversion in UCUM.
 *
 * Lab reports arrive in a mixture of SI and conventional units ("mmol/L" next to
 * "mg/dL", "×10⁹/L" next to "K/µL"). Everything LifeMesh stores is normalised to
 * the analyte's `siUnit` first, so one trend line can span hospitals and years.
 *
 * Mass ↔ molar crossings need the substance's molar mass (g/mol), which is why
 * the PRD's coefficients fall out of the table: glucose 10 / 180.182 = 1 / 18.0182,
 * cholesterol 10 / 386.65 = 1 / 38.67, creatinine 10 / 113.12 × 1000 = 88.4.
 */
import { analyteByKey, type AnalyteDef } from './terminology.ts';

/** A declared decimal separator never doubles as a grouping separator. Reject
 * overflow, underflow and lexemes that would alias a different stored decimal. */
export function measurementNumber(value: unknown, decimal: '.' | ',' = '.'): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || value.length > 64 || value.includes(decimal === '.' ? ',' : '.')) return;
  const text = value.replace(',', '.');
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d{1,3})?$/.test(text)) return;
  const n = Number(text);
  if (!Number.isFinite(n)) return;
  const exact = (s: string) => {
    const [mantissa, exponent = '0'] = s.split(/e/i);
    const [whole, fraction = ''] = mantissa!.replace(/^[+-]/, '').split('.');
    const digits = (whole + fraction).replace(/^0+/, '');
    return digits ? digits.replace(/0+$/, '') + 'e' + (Number(exponent) + digits.length - fraction.length) : '0';
  };
  if (exact(text) === exact(String(n))) return n;
}

export class UnitConversionError extends Error {
  readonly from: string;
  readonly to: string;
  constructor(
    from: string,
    to: string,
    reason: string,
  ) {
    super(`cannot convert ${from}${to ? ` → ${to}` : ''}: ${reason}`);
    this.from = from;
    this.to = to;
    this.name = 'UnitConversionError';
  }
}

interface UnitDef {
  family: string;
  /** multiply a value in this unit by `toBase` to get the family base unit */
  toBase: number;
  ucum: string;
  display: string;
}

const UNITS = new Map<string, UnitDef>();
const ALIASES = new Map<string, string>();

function add(ucum: string, display: string, family: string, toBase: number, aliases: readonly string[] = []): void {
  const key = ucum.toLowerCase();
  UNITS.set(key, { family, toBase, ucum, display });
  // What we show must parse back: "×10⁹/L", "°C", "斤" are all valid input.
  for (const alias of [ucum, display, ...aliases]) {
    const normalized = normalizeUnit(alias);
    if (normalized) ALIASES.set(normalized, key);
  }
}

const SUPERSCRIPTS = '⁰¹²³⁴⁵⁶⁷⁸⁹';

function normalizeUnit(raw: string): string {
  let s = raw
    .normalize('NFKC')
    .replace(/[µμ]/g, 'u')
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, (c) => `^${SUPERSCRIPTS.indexOf(c)}`)
    .replace(/\s+/g, '')
    .toLowerCase();
  s = s
    .replace(/^[×x✕]10\^?/, '10^')
    .replace(/10\^(\d+)\/l/g, '10*$1/l')
    .replace(/10e(\d+)\/l/g, '10*$1/l')
    .replace(/[·⋅]/g, '*');
  return s.replace(/^[[(](.*)[\])]$/, '$1');
}

// --- concentration families (base: g/L, mol/L, /L) ---
add('g/L', 'g/L', 'mass_conc', 1, ['克/升']);
add('g/dL', 'g/dL', 'mass_conc', 10, ['克/分升']);
add('mg/L', 'mg/L', 'mass_conc', 1e-3, ['毫克/升']);
add('mg/dL', 'mg/dL', 'mass_conc', 1e-2, ['毫克/分升', 'mg/100ml']);
add('mg/mL', 'mg/mL', 'mass_conc', 1);
add('ug/L', 'µg/L', 'mass_conc', 1e-6, ['微克/升']);
add('ug/dL', 'µg/dL', 'mass_conc', 1e-5, ['微克/分升', 'mcg/dl']);
add('ug/mL', 'µg/mL', 'mass_conc', 1e-3);
add('ng/L', 'ng/L', 'mass_conc', 1e-9, ['纳克/升']);
add('ng/dL', 'ng/dL', 'mass_conc', 1e-8);
add('ng/mL', 'ng/mL', 'mass_conc', 1e-6, ['纳克/毫升']);
add('pg/L', 'pg/L', 'mass_conc', 1e-12);
add('pg/dL', 'pg/dL', 'mass_conc', 1e-11);
add('pg/mL', 'pg/mL', 'mass_conc', 1e-9);

add('mol/L', 'mol/L', 'subst_conc', 1);
add('mmol/L', 'mmol/L', 'subst_conc', 1e-3, ['毫摩尔/升']);
add('umol/L', 'µmol/L', 'subst_conc', 1e-6, ['微摩尔/升']);
add('nmol/L', 'nmol/L', 'subst_conc', 1e-9, ['纳摩尔/升']);
add('pmol/L', 'pmol/L', 'subst_conc', 1e-12);
add('fmol/L', 'fmol/L', 'subst_conc', 1e-15);

add('/L', '/L', 'count_conc', 1);
add('10*9/L', '×10⁹/L', 'count_conc', 1e9, ['10^9/l', '10e9/l', '千/ul', 'k/ul']);
add('10*12/L', '×10¹²/L', 'count_conc', 1e12, ['10^12/l', '10e12/l', '百万/ul', 'm/ul']);
add('10*3/L', '×10³/L', 'count_conc', 1e3, ['10^3/l', '10e3/l']);
add('/uL', '/µL', 'count_conc', 1e6, ['/mm3', '/mm^3', '个/ul']);
add('/mL', '/mL', 'count_conc', 1e3);
add('/nL', '/nL', 'count_conc', 1e9);
add('万/uL', '万/µL', 'count_conc', 1e10);

// --- pure fractions (base: 1) ---
add('1', '', 'ratio', 1);
add('%', '%', 'ratio', 0.01, ['percentage']);
// A mass ratio, a substance ratio and a reported percentage need explicit
// assay evidence to bridge them, even though each is dimensionless.
add('g/g', 'g/g', 'mass_ratio', 1);
add('mg/g', 'mg/g', 'mass_ratio', 1e-3);
add('ug/g', 'µg/g', 'mass_ratio', 1e-6);
add('ng/g', 'ng/g', 'mass_ratio', 1e-9);
add('mg/mg', 'mg/mg', 'mass_ratio', 1);
add('ug/mg', 'µg/mg', 'mass_ratio', 1e-3);
add('ng/mg', 'ng/mg', 'mass_ratio', 1e-6);
add('mmol/mol', 'mmol/mol', 'substance_ratio', 1e-3);
add('umol/mol', 'µmol/mol', 'substance_ratio', 1e-6);

// --- enzyme / hormone activity (base: U/L) ---
add('U/L', 'U/L', 'activity', 1, ['iu/l']);
add('m[IU]/L', 'mIU/L', 'activity', 1e-3, ['mu/l', 'mui/l']);
add('u[IU]/L', 'µIU/L', 'activity', 1e-6);
add('k[IU]/L', 'kIU/L', 'activity', 1e3, ['ku/l']);
add('U/mL', 'U/mL', 'activity', 1e3);
add('IU/mL', 'IU/mL', 'activity', 1e3);
add('m[IU]/mL', 'mIU/mL', 'activity', 1, ['mu/ml']);
add('u[IU]/mL', 'µIU/mL', 'activity', 1e-3);
// 1 U = 1 µmol/min = 16.667 nkat, so 1 kat/L = 6e7 U/L and 1 µkat/L = 60 U/L.
add('kat/L', 'kat/L', 'activity', 6e7);
add('u[kat]/L', 'µkat/L', 'activity', 60);
add('n[kat]/L', 'nkat/L', 'activity', 0.06);

// --- absolute amounts ---
add('mol', 'mol', 'substance', 1);
add('mmol', 'mmol', 'substance', 1e-3);
add('umol', 'µmol', 'substance', 1e-6);
add('[IU]', 'IU', 'amount_activity', 1, ['ui']);
add('m[IU]', 'mIU', 'amount_activity', 1e-3);

// --- time (base: s) ---
add('s', 's', 'time', 1, ['sec', '秒']);
add('ms', 'ms', 'time', 1e-3, ['毫秒']);
add('min', 'min', 'time', 60, ['分', '分钟']);
add('h', 'h', 'time', 3600, ['hr', 'hrs', '小时']);
add('d', 'd', 'time', 86_400, ['day', '天', '日']);
add('wk', 'wk', 'time', 604_800, ['周', 'week']);

// --- frequency (base: /min) ---
add('/min', '/min', 'rate', 1, ['/minute', 'bpm', 'beats/min', 'breaths/min', '次/min', '次/分', '次/分钟', 'steps/min']);
add('/s', '/s', 'rate', 60, ['/sec']);
add('/h', '/h', 'rate', 1 / 60, ['/hr', '次/小时']);
add('/d', '/d', 'rate', 1 / 1440, ['/day', '次/天']);

// --- pressure, temperature, mass, length, energy, volume, area ---
add('mm[Hg]', 'mmHg', 'pressure', 1, ['torr', '毫米汞柱']);
add('kPa', 'kPa', 'pressure', 7.50062);
add('cm[H2O]', 'cmH₂O', 'pressure', 0.735559);
add('Cel', '°C', 'temperature', 1, ['celsius', '摄氏度']);
add('[degF]', '°F', 'temperature', 1, ['fahrenheit', '华氏度']);
add('kg', 'kg', 'mass', 1, ['公斤', '千克', 'kgs']);
add('g', 'g', 'mass', 1e-3, ['克']);
add('mg', 'mg', 'mass', 1e-6);
add('ug', 'µg', 'mass', 1e-9);
add('ng', 'ng', 'mass', 1e-12);
add('pg', 'pg', 'mass', 1e-15);
add('[lb_av]', 'lb', 'mass', 0.45359237, ['lb', 'lbs', '磅']);
add('jin', '斤', 'mass', 0.5, ['市斤']);
add('oz', 'oz', 'mass', 0.0283495231);
add('m', 'm', 'length', 1, ['米']);
add('cm', 'cm', 'length', 0.01, ['厘米', '公分']);
add('mm', 'mm', 'length', 0.001, ['毫米']);
add('km', 'km', 'length', 1000, ['公里', '千米']);
add('[in_i]', 'in', 'length', 0.0254, ['inch', 'in', '英寸']);
add('[ft_i]', 'ft', 'length', 0.3048, ['foot', 'ft', '英尺']);
add('[mi_i]', 'mi', 'length', 1609.344, ['mile', 'mi']);
add('kcal', 'kcal', 'energy', 1, ['千卡', '大卡', '[cal]']);
add('cal', 'cal', 'energy', 1e-3, ['卡']);
add('kJ', 'kJ', 'energy', 0.239006);
add('L', 'L', 'volume', 1, ['升']);
add('dL', 'dL', 'volume', 0.1);
add('mL', 'mL', 'volume', 1e-3, ['毫升']);
add('uL', 'µL', 'volume', 1e-6);
add('m2', 'm²', 'area', 1, ['㎡']);
add('cm2', 'cm²', 'area', 1e-4);
add('mosm/kg', 'mOsm/kg', 'singleton:mosm/kg', 1);
add('mmol/kg', 'mmol/kg', 'singleton:mmol/kg', 1);

// --- singletons that only ever appear on their own ---
add('fL', 'fL', 'singleton:fL', 1, ['um3', 'um^3']);
add('mm/h', 'mm/h', 'singleton:mm/h', 1, ['mm/hr', '毫米/小时', 'mm/1h']);
add('mL/kg/min', 'mL/kg/min', 'singleton:mL/kg/min', 1, ['ml*kg-1*min-1', 'ml/(kg*min)', 'ml/kg*min']);
add('mL/min/{1.73}m2', 'mL/min/1.73m²', 'singleton:mL/min/{1.73}m2', 1, ['ml/min/1.73m^2', 'ml/min/1.73㎡']);
add('kg/m2', 'kg/m²', 'singleton:kg/m2', 1, ['公斤/m2', '千克/m2']);
add('{steps}', 'steps', 'singleton:{steps}', 1, ['steps', '步', '步数']);
add('mg/mmol', 'mg/mmol', 'mass_per_mmol', 1);
add('ug/mmol', 'µg/mmol', 'mass_per_mmol', 1e-3);

/** Conversions that no physical relation covers (IU-based assays, isoform-dependent mass). */
const ANALYTE_CONVERSIONS: Record<string, ReadonlyArray<{ from: string; to: string; factor: number }>> = {
  // 1 µIU/mL insulin ≈ 6.945 pmol/L (WHO 1st IRP 66/304).
  insulin: [{ from: 'u[iu]/ml', to: 'pmol/l', factor: 6.945 }],
  // Albumin/creatinine ratio: 1 mmol creatinine = 0.11312 g.
  u_acr: [
    { from: 'mg/mmol', to: 'mg/g', factor: 1 / 0.11312 },
    { from: 'mg/g', to: 'mg/mmol', factor: 0.11312 },
  ],
};

function resolveUnit(unit: string): UnitDef {
  const normalized = normalizeUnit(unit);
  const direct = UNITS.get(normalized);
  if (direct) return direct;
  const aliased = UNITS.get(ALIASES.get(normalized) ?? '');
  if (aliased) return aliased;
  throw new UnitConversionError(unit, '', `unrecognised unit "${unit}"`);
}

const MOLAR_CROSS: Record<string, string> = { mass_conc: 'subst_conc', subst_conc: 'mass_conc', mass: 'substance', substance: 'mass' };

export interface ConvertOptions {
  /** g/mol, needed whenever mass and molar units are mixed. */
  molarMass?: number;
  /** Analyte (or its key) enabling the IU-based overrides. */
  analyte?: AnalyteDef | string;
  /** A difference has a scale but no temperature offset. */
  temperature?: 'difference';
}

function analyteOf(analyte: AnalyteDef | string | undefined): AnalyteDef | undefined {
  if (!analyte) return undefined;
  return typeof analyte === 'string' ? analyteByKey(analyte) : analyte;
}

/** Factor to multiply a `from` value by to express it in `to`. Throws when the pair is not convertible. */
export function conversionFactor(fromUnit: string, toUnit: string, options: ConvertOptions = {}): number {
  const from = resolveUnit(fromUnit);
  const to = resolveUnit(toUnit);
  if (from.ucum === to.ucum) return 1;
  const analyte = analyteOf(options.analyte);
  const key = typeof options.analyte === 'string' ? options.analyte : analyte?.key;
  if (key && Object.hasOwn(ANALYTE_CONVERSIONS, key)) {
    const override = ANALYTE_CONVERSIONS[key]?.find((c) => c.from === from.ucum.toLowerCase() && c.to === to.ucum.toLowerCase());
    if (override) return override.factor;
  }
  if (from.family === 'temperature' || to.family === 'temperature') {
    if (from.family === to.family && options.temperature === 'difference') return from.ucum === '[degF]' ? 5 / 9 : 9 / 5;
    throw new UnitConversionError(fromUnit, toUnit, 'temperature is an offset scale; use convertUnit');
  }
  if (from.family === to.family) return from.toBase / to.toBase;
  if (MOLAR_CROSS[from.family] === to.family) {
    const molarMass = options.molarMass ?? analyte?.molarMass;
    if (!molarMass || !Number.isFinite(molarMass) || molarMass <= 0) throw new UnitConversionError(fromUnit, toUnit, 'positive molar mass required');
    const perMole = from.family.startsWith('mass') ? 1 / molarMass : molarMass;
    return (from.toBase * perMole) / to.toBase;
  }
  throw new UnitConversionError(fromUnit, toUnit, `incompatible dimensions (${from.family} vs ${to.family})`);
}

export function convertUnit(value: number, fromUnit: string, toUnit: string, options: ConvertOptions = {}): number {
  const from = resolveUnit(fromUnit);
  const to = resolveUnit(toUnit);
  if (!Number.isFinite(value)) throw new UnitConversionError(fromUnit, toUnit, 'non-finite value');
  if (from.ucum === to.ucum) return value;
  if (from.family === 'temperature' || to.family === 'temperature') {
    if (from.family !== 'temperature' || to.family !== 'temperature') {
      throw new UnitConversionError(fromUnit, toUnit, 'temperature converts only to temperature');
    }
    if (options.temperature === 'difference') return value * conversionFactor(fromUnit, toUnit, options);
    const celsius = from.ucum === '[degF]' ? ((value - 32) * 5) / 9 : value;
    return to.ucum === '[degF]' ? (celsius * 9) / 5 + 32 : celsius;
  }
  // Scale the source decimal before materialising the destination double.
  // In particular, 0.07 * 10 would otherwise conflict with a recorded 0.7.
  const sourcePower = Math.log10(from.toBase);
  const targetPower = Math.log10(to.toBase);
  if (from.family === to.family && Number.isInteger(sourcePower) && Number.isInteger(targetPower)) {
    const [mantissa, exp = '0'] = String(value).split('e');
    const shifted = measurementNumber(mantissa + 'e' + (Number(exp) + sourcePower - targetPower));
    if (shifted === undefined) throw new UnitConversionError(fromUnit, toUnit, 'loss of precision');
    return shifted;
  }
  const result = value * conversionFactor(fromUnit, toUnit, options);
  if (!Number.isFinite(result) || (value !== 0 && result === 0)) throw new UnitConversionError(fromUnit, toUnit, 'out of range');
  return result;
}

export function tryConvertUnit(value: number, fromUnit: string, toUnit: string, options: ConvertOptions = {}): number | undefined {
  try {
    const out = convertUnit(value, fromUnit, toUnit, options);
    return Number.isFinite(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

export function isConvertible(fromUnit: string, toUnit: string, options: ConvertOptions = {}): boolean {
  try {
    conversionFactor(fromUnit, toUnit, options);
    return true;
  } catch {
    return false;
  }
}

/** True when the two spellings denote the same quantity per unit ("ng/mL" vs "ug/L"). */
export function areUnitsEqual(a: string, b: string): boolean {
  try {
    const ua = resolveUnit(a);
    const ub = resolveUnit(b);
    if (ua.family === 'temperature' || ub.family === 'temperature') return ua.ucum === ub.ucum;
    return ua.family === ub.family && ua.toBase === ub.toBase;
  } catch {
    return normalizeUnit(a) === normalizeUnit(b);
  }
}

/** Known unit → canonical UCUM spelling ("mg/dl" → "mg/dL"); unknown units are returned trimmed as-is. */
export function ucumUnit(unit: string): string {
  try {
    return resolveUnit(unit).ucum;
  } catch {
    return unit.trim();
  }
}

/** Unit as shown to a person ("10*9/L" → "×10⁹/L", "Cel" → "°C"). */
export function displayUnit(unit: string | undefined): string {
  if (!unit) return '';
  try {
    return resolveUnit(unit).display;
  } catch {
    return unit.trim();
  }
}

/**
 * Express a measured value in the analyte's `siUnit`. Handles the analyte-level
 * bridge cases (HbA1c NGSP ↔ IFCC, insulin IU → molar) and returns undefined
 * when the unit is unknown or not convertible.
 */
export function normalizeToSi(value: number, unit: string, analyte: AnalyteDef): number | undefined {
  if (!Number.isFinite(value)) return;
  if (areUnitsEqual(unit, analyte.siUnit)) return value;
  if (analyte.key === 'hba1c' && areUnitsEqual(unit, 'mmol/mol')) return hba1cIfccToNgsp(value);
  if (analyte.key === 'hba1c_ifcc' && areUnitsEqual(unit, '%')) return hba1cNgspToIfcc(value);
  return tryConvertUnit(value, unit, analyte.siUnit, { molarMass: analyte.molarMass, analyte });
}

/** HbA1c: NGSP (%) → IFCC (mmol/mol), the Master Equation. */
export function hba1cNgspToIfcc(ngspPercent: number): number {
  return (ngspPercent - 2.152) / 0.09148;
}

/** HbA1c: IFCC (mmol/mol) → NGSP (%). */
export function hba1cIfccToNgsp(ifccMmolPerMol: number): number {
  return 0.09148 * ifccMmolPerMol + 2.152;
}

/** Estimated average glucose (mg/dL) from HbA1c NGSP %. */
export function eagFromHba1cMgDl(ngspPercent: number): number {
  return 28.7 * ngspPercent - 46.7;
}

export function eagFromHba1cMmolL(ngspPercent: number): number {
  return eagFromHba1cMgDl(ngspPercent) / 18.0182;
}
