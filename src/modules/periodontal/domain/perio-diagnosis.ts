import type {
  PerioExtent,
  PerioGrade,
  PerioSite,
  PerioStage,
} from '@prisma/client';
import type {
  PerioSiteMeasure,
  PerioToothMeasure,
} from './entities/perio-exam.entity';
import { wholePercent } from '../../../shared/format/whole-percent';
import { calMm, percent } from './perio-measures';

/**
 * DX-573: sugerencia de estadio, extensión y grado de periodontitis según la
 * clasificación de 2018 (AAP/EFP). Es una AYUDA: el diagnóstico lo confirma o
 * lo cambia el profesional, y lo que falta se pide, no se supone.
 *
 * Fuentes (los umbrales se copian de ellas, sin añadir ninguno):
 *   [T] Tonetti, Greenwell, Kornman 2018, doi:10.1111/jcpe.12945 (tablas 3 y 4).
 *   [P] Papapanou et al. 2018, doi:10.1111/jcpe.12946 (definición de caso).
 *   [R] Ravidà et al. 2021, doi:10.1002/JPER.20-0825 (aclaraciones del panel:
 *       extensión por dientes con la gravedad del estadio, y el estadio IV
 *       solo cuando ya se cumple la gravedad del III).
 */
export const PERIO_DIAGNOSIS_RULES_VERSION = 'AAP_EFP_2018_1';

export const PerioSmoking = {
  NON_SMOKER: 'NON_SMOKER',
  LESS_THAN_10: 'LESS_THAN_10',
  TEN_OR_MORE: 'TEN_OR_MORE',
} as const;
export type PerioSmoking = (typeof PerioSmoking)[keyof typeof PerioSmoking];

export const PerioDiabetes = {
  NO_DIABETES: 'NO_DIABETES',
  HBA1C_BELOW_7: 'HBA1C_BELOW_7',
  HBA1C_7_OR_MORE: 'HBA1C_7_OR_MORE',
} as const;
export type PerioDiabetes = (typeof PerioDiabetes)[keyof typeof PerioDiabetes];

/** Lo que el examen no sabe y contesta el profesional. `null` = sin dato. */
export interface PerioDiagnosisInputs {
  /** Pérdida ósea radiográfica del peor diente, en % de la raíz. */
  boneLossPercent: number | null;
  /** Dientes perdidos por periodontitis (incluye los de pronóstico imposible). */
  teethLostPerio: number | null;
  /** Pérdida ósea vertical de 3 mm o más. */
  verticalBoneLoss: boolean | null;
  /** Rehabilitación compleja: disfunción masticatoria, colapso de mordida… */
  complexRehabilitation: boolean | null;
  smoking: PerioSmoking | null;
  diabetes: PerioDiabetes | null;
}

export const EMPTY_PERIO_DIAGNOSIS_INPUTS: PerioDiagnosisInputs = {
  boneLossPercent: null,
  teethLostPerio: null,
  verticalBoneLoss: null,
  complexRehabilitation: null,
  smoking: null,
  diabetes: null,
};

export const BONE_LOSS_PERCENT_MAX = 100;
export const TEETH_LOST_MAX = 32;

export const PerioDiagnosisOutcome = {
  /** Cumple la definición de caso: hay propuesta. */
  SUGGESTED: 'SUGGESTED',
  /** Con lo medido no cumple la definición de caso. */
  NO_CASE: 'NO_CASE',
  /** Falta un dato sin el que no se puede proponer un estadio. */
  INSUFFICIENT: 'INSUFFICIENT',
} as const;
export type PerioDiagnosisOutcome =
  (typeof PerioDiagnosisOutcome)[keyof typeof PerioDiagnosisOutcome];

export const PerioStageCriterionCode = {
  CAL_INTERDENTAL: 'CAL_INTERDENTAL',
  BONE_LOSS: 'BONE_LOSS',
  TEETH_LOST: 'TEETH_LOST',
  PROBING_DEPTH: 'PROBING_DEPTH',
  FURCATION: 'FURCATION',
  VERTICAL_BONE_LOSS: 'VERTICAL_BONE_LOSS',
  MOBILITY: 'MOBILITY',
  FEW_TEETH: 'FEW_TEETH',
  COMPLEX_REHABILITATION: 'COMPLEX_REHABILITATION',
} as const;
export type PerioStageCriterionCode =
  (typeof PerioStageCriterionCode)[keyof typeof PerioStageCriterionCode];

export const PerioGradeCriterionCode = {
  /** Cambio de NIC en 5 años (evidencia directa). */
  PROGRESSION: 'PROGRESSION',
  /** % de pérdida ósea dividido por la edad (evidencia indirecta). */
  BONE_LOSS_BY_AGE: 'BONE_LOSS_BY_AGE',
  /** Sin evidencia: se parte del grado B. */
  ASSUMED_B: 'ASSUMED_B',
  SMOKING: 'SMOKING',
  DIABETES: 'DIABETES',
} as const;
export type PerioGradeCriterionCode =
  (typeof PerioGradeCriterionCode)[keyof typeof PerioGradeCriterionCode];

export const PerioDiagnosisMissing = {
  INTERDENTAL_PROBING: 'INTERDENTAL_PROBING',
  BONE_LOSS: 'BONE_LOSS',
  TEETH_LOST: 'TEETH_LOST',
  VERTICAL_BONE_LOSS: 'VERTICAL_BONE_LOSS',
  COMPLEX_REHABILITATION: 'COMPLEX_REHABILITATION',
  SMOKING: 'SMOKING',
  DIABETES: 'DIABETES',
  BIRTH_DATE: 'BIRTH_DATE',
} as const;
export type PerioDiagnosisMissing =
  (typeof PerioDiagnosisMissing)[keyof typeof PerioDiagnosisMissing];

export const PerioDiagnosisCaution = {
  /** Faltan medidas interproximales en dientes presentes. */
  PARTIAL_EXAM: 'PARTIAL_EXAM',
  /** El NIC que decide sale de un sitio sin recesión anotada (se tomó 0). */
  RECESSION_NOT_RECORDED: 'RECESSION_NOT_RECORDED',
  /** Ningún sondaje pasa de 3 mm ni hay recesión: puede ser encía sana. */
  SHALLOW_POCKETS: 'SHALLOW_POCKETS',
  /** Quedan menos de 20 dientes: solo cuenta si fue por periodontitis. */
  FEW_TEETH_CAUSE: 'FEW_TEETH_CAUSE',
  /** Hay factores del estadio IV sin la gravedad del III: no lo suben. */
  STAGE_IV_FACTORS_IGNORED: 'STAGE_IV_FACTORS_IGNORED',
  /** Un diagnóstico anterior confirmado tenía un estadio mayor. */
  PREVIOUS_STAGE_HIGHER: 'PREVIOUS_STAGE_HIGHER',
  /** El histórico no cubre 5 años: no basta para el grado. */
  SHORT_FOLLOW_UP: 'SHORT_FOLLOW_UP',
} as const;
export type PerioDiagnosisCaution =
  (typeof PerioDiagnosisCaution)[keyof typeof PerioDiagnosisCaution];

export interface PerioStageCriterion {
  code: PerioStageCriterionCode;
  /** El estadio al que apunta este criterio. */
  stage: PerioStage;
  /** Es de los que deciden el estadio propuesto. */
  decisive: boolean;
  /** mm, %, grado o nº de dientes, según el criterio; `null` si es sí/no. */
  value: number | null;
  /** Dientes FDI donde se ve. */
  teeth: number[];
}

export interface PerioGradeCriterion {
  code: PerioGradeCriterionCode;
  grade: PerioGrade;
  decisive: boolean;
  /** mm de cambio o cociente %/edad (2 decimales); `null` si no aplica. */
  value: number | null;
  teeth: number[];
  /** Examen con el que se compara (solo PROGRESSION), `YYYY-MM-DD`. */
  baselineExamDate: string | null;
}

export interface PerioExtentDetail {
  affectedTeeth: number;
  examinedTeeth: number;
  percent: number;
  /** NIC interproximal desde el que un diente cuenta como afectado. */
  thresholdMm: number;
}

export interface PerioDiagnosisSuggestion {
  rulesVersion: string;
  outcome: PerioDiagnosisOutcome;
  stage: PerioStage | null;
  extent: PerioExtent | null;
  grade: PerioGrade | null;
  stageCriteria: PerioStageCriterion[];
  gradeCriteria: PerioGradeCriterion[];
  extentDetail: PerioExtentDetail | null;
  missing: PerioDiagnosisMissing[];
  cautions: PerioDiagnosisCaution[];
}

export interface PerioDiagnosisExam {
  /** `YYYY-MM-DD`. */
  examDate: string;
  sites: readonly PerioSiteMeasure[];
  teeth: readonly PerioToothMeasure[];
}

export interface PerioDiagnosisContext {
  exam: PerioDiagnosisExam;
  /** Exámenes FINAL anteriores del paciente. */
  previousExams: readonly PerioDiagnosisExam[];
  inputs: PerioDiagnosisInputs;
  /** Edad en la fecha del examen; `null` si no hay fecha de nacimiento. */
  ageYears: number | null;
  /** El mayor estadio confirmado en exámenes anteriores. */
  previousStage: PerioStage | null;
}

const STAGES: readonly PerioStage[] = ['I', 'II', 'III', 'IV'];
const GRADES: readonly PerioGrade[] = ['A', 'B', 'C'];
export const stageRank = (stage: PerioStage): number => STAGES.indexOf(stage);
const gradeRank = (grade: PerioGrade): number => GRADES.indexOf(grade);

const INTERDENTAL: ReadonlySet<PerioSite> = new Set<PerioSite>([
  'MB',
  'DB',
  'ML',
  'DL',
]);

/** [T] tabla 3: NIC interproximal desde el que empieza cada estadio. */
const STAGE_CAL_MM = { I: 1, II: 3, III: 5 } as const;
/** [T] tabla 3: <15 % estadio I, 15–33 % II, más allá III. */
const BONE_LOSS_STAGE_II = 15;
const BONE_LOSS_STAGE_II_MAX = 33;
/** [T] tabla 3: 5 dientes o más perdidos por periodontitis, estadio IV. */
const TEETH_LOST_STAGE_IV = 5;
/** [T] tabla 3: sondaje máximo ≤4 en el I, ≤5 en el II, ≥6 en el III. */
const PROBING_STAGE_II = 5;
const PROBING_STAGE_III = 6;
const FURCATION_STAGE_III = 2;
const MOBILITY_STAGE_IV = 2;
const MIN_TEETH = 20;
/** [T] <30 % de los dientes, localizada. */
const LOCALIZED_BELOW = 0.3;
/** [T] tabla 4: ≥2 mm en 5 años, grado C. */
const PROGRESSION_C_MM = 2;
export const PROGRESSION_YEARS = 5;
/** [T] tabla 4: % de pérdida ósea / edad. */
const RATIO_B_FROM = 0.25;
const RATIO_B_TO = 1;

/** Posición en la arcada (18…28 y 48…38): dos dientes vecinos difieren en 1. */
function archPosition(fdi: number): { arch: number; index: number } {
  const quadrant = Math.floor(fdi / 10);
  const tooth = fdi % 10;
  const right = quadrant === 1 || quadrant === 4;
  return {
    arch: quadrant <= 2 ? 0 : 1,
    index: right ? 8 - tooth : 7 + tooth,
  };
}

function hasNonAdjacentPair(teeth: readonly number[]): boolean {
  const positions = teeth.map(archPosition);
  return positions.some((a, i) =>
    positions
      .slice(i + 1)
      .some((b) => a.arch !== b.arch || Math.abs(a.index - b.index) > 1),
  );
}

interface MeasuredExam {
  sites: PerioSiteMeasure[];
  /** NIC interproximal máximo por diente (solo dientes con sondaje ahí). */
  interdentalCal: Map<number, number>;
  skipped: Set<number>;
}

function measure(exam: PerioDiagnosisExam): MeasuredExam {
  const skipped = new Set(
    exam.teeth.filter((t) => t.skipped).map((t) => t.toothFdi),
  );
  const sites = exam.sites.filter((s) => !skipped.has(s.toothFdi));
  const interdentalCal = new Map<number, number>();
  for (const s of sites) {
    if (!INTERDENTAL.has(s.site)) continue;
    const cal = calMm(s.probingMm, s.recessionMm);
    if (cal === null) continue;
    interdentalCal.set(
      s.toothFdi,
      Math.max(cal, interdentalCal.get(s.toothFdi) ?? 0),
    );
  }
  return { sites, interdentalCal, skipped };
}

const byNumber = (a: number, b: number) => a - b;
const uniqueTeeth = (teeth: Iterable<number>): number[] =>
  [...new Set(teeth)].sort(byNumber);

function teethWithCal(m: MeasuredExam, minMm: number): number[] {
  return uniqueTeeth(
    [...m.interdentalCal].filter(([, cal]) => cal >= minMm).map(([t]) => t),
  );
}

/** [P]: NIC interproximal en ≥2 dientes no vecinos, o NIC vestibular/lingual
 *  ≥3 mm con bolsa ≥3 mm en ≥2 dientes. */
function isPeriodontitisCase(m: MeasuredExam): boolean {
  if (hasNonAdjacentPair(teethWithCal(m, 1))) return true;
  const facial = m.sites.filter(
    (s) =>
      !INTERDENTAL.has(s.site) &&
      (s.probingMm ?? 0) >= 3 &&
      (calMm(s.probingMm, s.recessionMm) ?? 0) >= 3,
  );
  return uniqueTeeth(facial.map((s) => s.toothFdi)).length >= 2;
}

/** Los 28 dientes sin contar cordales. */
const TEETH_28 = [1, 2, 3, 4].flatMap((q) =>
  [1, 2, 3, 4, 5, 6, 7].map((t) => q * 10 + t),
);

type StageDraft = Omit<PerioStageCriterion, 'decisive'>;
type GradeDraft = Omit<PerioGradeCriterion, 'decisive'>;

function boneLossStage(boneLoss: number): PerioStage {
  if (boneLoss < BONE_LOSS_STAGE_II) return 'I';
  return boneLoss <= BONE_LOSS_STAGE_II_MAX ? 'II' : 'III';
}

/** Gravedad de partida [T]: NIC interproximal y, si no hay, pérdida ósea. */
function severity(
  m: MeasuredExam,
  inputs: PerioDiagnosisInputs,
): StageDraft | null {
  const maxCal = Math.max(0, ...m.interdentalCal.values());
  if (maxCal >= STAGE_CAL_MM.I) {
    return {
      code: 'CAL_INTERDENTAL',
      stage:
        maxCal >= STAGE_CAL_MM.III
          ? 'III'
          : maxCal >= STAGE_CAL_MM.II
            ? 'II'
            : 'I',
      value: maxCal,
      teeth: teethWithCal(m, maxCal),
    };
  }
  const bone = inputs.boneLossPercent;
  if (bone !== null && bone > 0) {
    return {
      code: 'BONE_LOSS',
      stage: boneLossStage(bone),
      value: bone,
      teeth: [],
    };
  }
  return null;
}

/** Factores que pueden subir el estadio hasta el II o el III. */
function complexity(
  m: MeasuredExam,
  inputs: PerioDiagnosisInputs,
): StageDraft[] {
  const found: StageDraft[] = [];
  if (inputs.teethLostPerio !== null && inputs.teethLostPerio > 0) {
    found.push({
      code: 'TEETH_LOST',
      stage: inputs.teethLostPerio >= TEETH_LOST_STAGE_IV ? 'IV' : 'III',
      value: inputs.teethLostPerio,
      teeth: [],
    });
  }
  const maxProbing = Math.max(0, ...m.sites.map((s) => s.probingMm ?? 0));
  if (maxProbing >= PROBING_STAGE_II) {
    found.push({
      code: 'PROBING_DEPTH',
      stage: maxProbing >= PROBING_STAGE_III ? 'III' : 'II',
      value: maxProbing,
      teeth: uniqueTeeth(
        m.sites
          .filter((s) => s.probingMm === maxProbing)
          .map((s) => s.toothFdi),
      ),
    });
  }
  const furcated = m.sites.filter(
    (s) => (s.furcation ?? 0) >= FURCATION_STAGE_III,
  );
  if (furcated.length > 0) {
    found.push({
      code: 'FURCATION',
      stage: 'III',
      value: Math.max(...furcated.map((s) => s.furcation ?? 0)),
      teeth: uniqueTeeth(furcated.map((s) => s.toothFdi)),
    });
  }
  if (inputs.verticalBoneLoss) {
    found.push({
      code: 'VERTICAL_BONE_LOSS',
      stage: 'III',
      value: null,
      teeth: [],
    });
  }
  return found;
}

/** Factores del estadio IV, que solo cuentan con la gravedad del III [R]. */
function stageFourFactors(
  m: MeasuredExam,
  exam: PerioDiagnosisExam,
  inputs: PerioDiagnosisInputs,
  partial: boolean,
): StageDraft[] {
  const found: StageDraft[] = [];
  const mobile = exam.teeth.filter(
    (t) => !t.skipped && (t.mobility ?? 0) >= MOBILITY_STAGE_IV,
  );
  if (mobile.length > 0) {
    found.push({
      code: 'MOBILITY',
      stage: 'IV',
      value: Math.max(...mobile.map((t) => t.mobility ?? 0)),
      teeth: uniqueTeeth(mobile.map((t) => t.toothFdi)),
    });
  }
  // Con el examen incompleto, un diente sin medir puede estar en boca.
  const remaining = partial ? 32 - m.skipped.size : m.interdentalCal.size;
  if (remaining < MIN_TEETH) {
    found.push({ code: 'FEW_TEETH', stage: 'IV', value: remaining, teeth: [] });
  }
  if (inputs.complexRehabilitation) {
    found.push({
      code: 'COMPLEX_REHABILITATION',
      stage: 'IV',
      value: null,
      teeth: [],
    });
  }
  return found;
}

function extentOf(
  m: MeasuredExam,
  base: StageDraft,
): { extent: PerioExtent; detail: PerioExtentDetail } | null {
  // Solo con NIC por diente: de la pérdida ósea se conoce un único valor.
  if (base.code !== 'CAL_INTERDENTAL') return null;
  const thresholdMm = STAGE_CAL_MM[base.stage as keyof typeof STAGE_CAL_MM];
  const affectedTeeth = teethWithCal(m, thresholdMm).length;
  const examinedTeeth = m.interdentalCal.size;
  const ratio = affectedTeeth / examinedTeeth;
  return {
    extent: ratio < LOCALIZED_BELOW ? 'LOCALIZED' : 'GENERALIZED',
    detail: {
      affectedTeeth,
      examinedTeeth,
      percent: percent(affectedTeeth, examinedTeeth),
      thresholdMm,
    },
  };
}

export function yearsBefore(date: string, years: number): string {
  const [y, rest] = [Number(date.slice(0, 4)), date.slice(4)];
  // 29-02 menos 5 años: el 28-02 (comparación de cadenas YYYY-MM-DD).
  return `${String(y - years).padStart(4, '0')}${rest === '-02-29' ? '-02-28' : rest}`;
}

/** Mayor aumento de NIC entre los mismos sitios interproximales. */
function calChange(
  before: PerioDiagnosisExam,
  now: MeasuredExam,
): { mm: number; teeth: number[] } | null {
  const old = new Map(
    measure(before).sites.map((s) => [`${s.toothFdi}:${s.site}`, s]),
  );
  const changes: { tooth: number; mm: number }[] = [];
  for (const s of now.sites) {
    if (!INTERDENTAL.has(s.site)) continue;
    const prev = old.get(`${s.toothFdi}:${s.site}`);
    const from = prev ? calMm(prev.probingMm, prev.recessionMm) : null;
    const to = calMm(s.probingMm, s.recessionMm);
    if (from !== null && to !== null) {
      changes.push({ tooth: s.toothFdi, mm: Math.max(0, to - from) });
    }
  }
  if (changes.length === 0) return null;
  const mm = Math.max(...changes.map((c) => c.mm));
  return {
    mm,
    teeth:
      mm === 0
        ? []
        : uniqueTeeth(changes.filter((c) => c.mm === mm).map((c) => c.tooth)),
  };
}

/**
 * Evidencia directa [T]: 2 mm o más dentro de los últimos 5 años bastan para
 * el C. Para A (sin pérdida) o B (menos de 2 mm) el histórico tiene que
 * cubrir los 5 años; si no, no dice nada.
 */
function progression(
  exam: PerioDiagnosisExam,
  m: MeasuredExam,
  previous: readonly PerioDiagnosisExam[],
): { criterion: GradeDraft | null; short: boolean } {
  const windowStart = yearsBefore(exam.examDate, PROGRESSION_YEARS);
  const compared = previous
    .filter((p) => p.examDate < exam.examDate)
    .map((p) => ({ date: p.examDate, change: calChange(p, m) }))
    .flatMap(({ date, change }) => (change ? [{ date, ...change }] : []))
    .sort((a, b) => b.date.localeCompare(a.date));
  if (compared.length === 0) return { criterion: null, short: false };
  const draft = (
    grade: PerioGrade,
    c: (typeof compared)[number],
  ): GradeDraft => ({
    code: 'PROGRESSION',
    grade,
    value: c.mm,
    teeth: c.teeth,
    baselineExamDate: c.date,
  });
  const fast = compared
    .filter((c) => c.date >= windowStart && c.mm >= PROGRESSION_C_MM)
    .sort((a, b) => b.mm - a.mm)[0];
  if (fast) return { criterion: draft('C', fast), short: false };
  const old = compared.find((c) => c.date <= windowStart);
  if (old && old.mm < PROGRESSION_C_MM) {
    return { criterion: draft(old.mm === 0 ? 'A' : 'B', old), short: false };
  }
  return { criterion: null, short: true };
}

function gradeOf(
  context: PerioDiagnosisContext,
  m: MeasuredExam,
): { drafts: GradeDraft[]; grade: PerioGrade; short: boolean } {
  const { inputs, ageYears } = context;
  const plain = { teeth: [], baselineExamDate: null };
  const direct = progression(context.exam, m, context.previousExams);
  let evidence = direct.criterion;
  if (
    !evidence &&
    inputs.boneLossPercent !== null &&
    ageYears !== null &&
    ageYears > 0
  ) {
    const ratio = inputs.boneLossPercent / ageYears;
    evidence = {
      code: 'BONE_LOSS_BY_AGE',
      grade: ratio < RATIO_B_FROM ? 'A' : ratio <= RATIO_B_TO ? 'B' : 'C',
      value: wholePercent(ratio) / 100,
      ...plain,
    };
  }
  const drafts: GradeDraft[] = [
    evidence ?? { code: 'ASSUMED_B', grade: 'B', value: null, ...plain },
  ];
  // Los factores de riesgo suben el grado, nunca lo bajan.
  if (inputs.smoking !== null && inputs.smoking !== 'NON_SMOKER') {
    drafts.push({
      code: 'SMOKING',
      grade: inputs.smoking === 'TEN_OR_MORE' ? 'C' : 'B',
      value: null,
      ...plain,
    });
  }
  if (inputs.diabetes !== null && inputs.diabetes !== 'NO_DIABETES') {
    drafts.push({
      code: 'DIABETES',
      grade: inputs.diabetes === 'HBA1C_7_OR_MORE' ? 'C' : 'B',
      value: null,
      ...plain,
    });
  }
  const grade = GRADES[Math.max(...drafts.map((d) => gradeRank(d.grade)))];
  return { drafts, grade, short: direct.short };
}

function missingInputs(
  context: PerioDiagnosisContext,
  m: MeasuredExam,
): PerioDiagnosisMissing[] {
  const { inputs, ageYears } = context;
  const missing: PerioDiagnosisMissing[] = [];
  if (m.interdentalCal.size === 0) missing.push('INTERDENTAL_PROBING');
  if (inputs.boneLossPercent === null) missing.push('BONE_LOSS');
  if (inputs.teethLostPerio === null) missing.push('TEETH_LOST');
  if (inputs.verticalBoneLoss === null) missing.push('VERTICAL_BONE_LOSS');
  if (inputs.complexRehabilitation === null) {
    missing.push('COMPLEX_REHABILITATION');
  }
  if (inputs.smoking === null) missing.push('SMOKING');
  if (inputs.diabetes === null) missing.push('DIABETES');
  if (ageYears === null) missing.push('BIRTH_DATE');
  return missing;
}

export function suggestPerioDiagnosis(
  context: PerioDiagnosisContext,
): PerioDiagnosisSuggestion {
  const { exam, inputs, previousStage } = context;
  const m = measure(exam);
  const partial = TEETH_28.some(
    (t) => !m.skipped.has(t) && !m.interdentalCal.has(t),
  );
  const missing = missingInputs(context, m);
  const cautions = new Set<PerioDiagnosisCaution>();
  if (partial) cautions.add('PARTIAL_EXAM');
  const nothing = (
    outcome: PerioDiagnosisOutcome,
  ): PerioDiagnosisSuggestion => ({
    rulesVersion: PERIO_DIAGNOSIS_RULES_VERSION,
    outcome,
    stage: null,
    extent: null,
    grade: null,
    stageCriteria: [],
    gradeCriteria: [],
    extentDetail: null,
    missing,
    cautions: [...cautions],
  });

  if (m.interdentalCal.size > 0 && !isPeriodontitisCase(m)) {
    if (previousStage !== null) cautions.add('PREVIOUS_STAGE_HIGHER');
    // A medio medir no se puede descartar.
    return nothing(partial ? 'INSUFFICIENT' : 'NO_CASE');
  }
  const base = severity(m, inputs);
  if (!base) return nothing('INSUFFICIENT');

  const stageDrafts = [base, ...complexity(m, inputs)];
  const fourth = stageFourFactors(m, exam, inputs, partial);
  if (base.stage === 'III') {
    stageDrafts.push(...fourth);
    if (fourth.some((c) => c.code === 'FEW_TEETH')) {
      cautions.add('FEW_TEETH_CAUSE');
    }
  } else if (fourth.length > 0) {
    cautions.add('STAGE_IV_FACTORS_IGNORED');
  }
  const stage = STAGES[Math.max(...stageDrafts.map((c) => stageRank(c.stage)))];

  const decidingTeeth = new Set(base.teeth);
  if (
    base.code === 'CAL_INTERDENTAL' &&
    m.sites.some(
      (s) =>
        decidingTeeth.has(s.toothFdi) &&
        INTERDENTAL.has(s.site) &&
        s.recessionMm === null &&
        s.probingMm === base.value,
    )
  ) {
    cautions.add('RECESSION_NOT_RECORDED');
  }
  if (
    m.interdentalCal.size > 0 &&
    m.sites.every((s) => (s.probingMm ?? 0) <= 3 && (s.recessionMm ?? 0) <= 0)
  ) {
    cautions.add('SHALLOW_POCKETS');
  }
  if (previousStage !== null && stageRank(previousStage) > stageRank(stage)) {
    cautions.add('PREVIOUS_STAGE_HIGHER');
  }

  const extent = extentOf(m, base);
  const { drafts, grade, short } = gradeOf(context, m);
  if (short) cautions.add('SHORT_FOLLOW_UP');

  return {
    rulesVersion: PERIO_DIAGNOSIS_RULES_VERSION,
    outcome: 'SUGGESTED',
    stage,
    extent: extent?.extent ?? null,
    grade,
    stageCriteria: stageDrafts.map((c) => ({
      ...c,
      decisive: c.stage === stage,
    })),
    gradeCriteria: drafts.map((c) => ({ ...c, decisive: c.grade === grade })),
    extentDetail: extent?.detail ?? null,
    missing,
    cautions: [...cautions],
  };
}
