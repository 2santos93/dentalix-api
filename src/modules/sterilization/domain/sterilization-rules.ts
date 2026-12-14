/**
 * DX-192 · Libro de esterilización por autoclave: reglas puras (sin BD).
 *
 * - Una carga nace en CUARENTENA. Se LIBERA solo con los parámetros físicos y
 *   el indicador químico OK y, si lleva implantables, con el biológico
 *   NEGATIVO. Un fallo físico o químico la deja RECHAZADA al registrarla.
 * - Liberada o rechazada no se edita: lo único que cambia después es el
 *   biológico (un evento con autor en audit_events); un biológico POSITIVO
 *   rechaza la carga (también la liberada: sus paquetes ya no se usan).
 * - Afectados por un biológico positivo: los paquetes usados de esa carga y
 *   de las cargas del MISMO equipo desde el último biológico negativo
 *   anterior hasta el siguiente negativo (sin él, hasta hoy).
 * - Código de la etiqueta: `S<sede>-A<equipo>-<nº de carga>` (ver
 *   `sterilizationCode`).
 */
import { addCivilDays } from '../../../shared/time/civil-day';

export const STERILIZATION_CHECK_RESULTS = ['OK', 'FAIL'] as const;
export type SterilizationCheckCode =
  (typeof STERILIZATION_CHECK_RESULTS)[number];

export const STERILIZATION_BI_RESULTS = [
  'NOT_RUN',
  'PENDING',
  'NEGATIVE',
  'POSITIVE',
] as const;
export type SterilizationBiCode = (typeof STERILIZATION_BI_RESULTS)[number];

/** Al registrar la carga: sin biológico o en incubación (aún sin leer). */
export const STERILIZATION_BI_AT_CREATION = ['NOT_RUN', 'PENDING'] as const;
/** Lectura del biológico (después, con su propio evento). */
export const STERILIZATION_BI_READINGS = ['NEGATIVE', 'POSITIVE'] as const;
export type SterilizationBiReading = (typeof STERILIZATION_BI_READINGS)[number];

export const STERILIZATION_LOAD_STATUSES = [
  'QUARANTINE',
  'RELEASED',
  'REJECTED',
] as const;
export type SterilizationLoadStatusCode =
  (typeof STERILIZATION_LOAD_STATUSES)[number];

// Topes (los mismos CHECK en la BD, 20270219140200_dx192_sterilization).
export const STERILIZER_NAME_MAX = 120;
export const STERILIZER_TEXT_MAX = 80;
export const STERILIZER_NUMBER_MAX = 999;
export const LOAD_NUMBER_MAX = 9_999_999;
export const LOAD_PROGRAM_MAX = 80;
export const LOAD_CONTENTS_MAX = 1000;
export const LOAD_PACKAGES_MAX = 999;
export const LOAD_DURATION_MAX_MINUTES = 600;
export const LOAD_TEMPERATURE_MIN_C = 20;
export const LOAD_TEMPERATURE_MAX_C = 250;
export const LOAD_PRESSURE_MAX_BAR = 10;
export const REJECTION_REASON_MAX = 500;
/** Cabe entero en el después de la auditoría (tope 255). */
export const CORRECTION_REASON_MAX = 250;
export const PACKAGE_DESCRIPTION_MAX = 200;

/** Frecuencia mínima del biológico (Ajustes de la clínica). */
export const BI_MAX_DAYS_MIN = 1;
export const BI_MAX_DAYS_MAX = 30;
export const BI_MAX_DAYS_DEFAULT = 7;

/**
 * Vida útil del paquete si quien registra la carga no pone el vencimiento:
 * 30 días desde el día del ciclo (bolsa sellada). La etiqueta lo imprime.
 */
export const DEFAULT_SHELF_LIFE_DAYS = 30;
export const MAX_SHELF_LIFE_DAYS = 365;

/** Hasta cuánto en el futuro admite la hora del ciclo (relojes desfasados). */
export const START_FUTURE_TOLERANCE_MS = 10 * 60_000;

/** Motivos de rechazo que pone la API (el manual lo escribe la persona). */
export const AUTO_REJECTION = {
  physical: 'Fallo de los parámetros físicos del ciclo.',
  chemical: 'Fallo del indicador químico.',
  physicalAndChemical:
    'Fallo de los parámetros físicos y del indicador químico.',
  biological: 'Indicador biológico positivo.',
} as const;

export const STERILIZATION_CODES = {
  sterilizerNotFound: 'STERILIZER_NOT_FOUND',
  sterilizerInactive: 'STERILIZER_INACTIVE',
  sterilizerLimit: 'STERILIZER_LIMIT',
  loadNotFound: 'LOAD_NOT_FOUND',
  codeInvalid: 'STERILIZATION_CODE_INVALID',
  alreadyDecided: 'LOAD_ALREADY_DECIDED',
  physicalFailed: 'LOAD_PHYSICAL_FAILED',
  chemicalFailed: 'LOAD_CHEMICAL_FAILED',
  biologicalPositive: 'LOAD_BI_POSITIVE',
  implantsNeedNegativeBi: 'LOAD_IMPLANTS_NEED_NEGATIVE_BI',
  biSame: 'LOAD_BI_ALREADY_RECORDED',
  correctionReasonRequired: 'LOAD_BI_CORRECTION_REASON_REQUIRED',
  notPositive: 'LOAD_BI_NOT_POSITIVE',
  inQuarantine: 'LOAD_IN_QUARANTINE',
  rejected: 'LOAD_REJECTED',
  expired: 'LOAD_EXPIRED',
  appointmentNotFound: 'APPOINTMENT_NOT_FOUND',
  appointmentClosed: 'APPOINTMENT_NOT_USABLE',
  patientNotFound: 'PATIENT_NOT_FOUND',
  locationRequired: 'LOCATION_REQUIRED',
} as const;

export const STERILIZATION_MESSAGES = {
  sterilizerNotFound: 'El autoclave no existe en esta clínica.',
  sterilizerInactive:
    'El autoclave está desactivado: reactívalo para registrar cargas.',
  sterilizerLimit: `Una sede admite como mucho ${STERILIZER_NUMBER_MAX} autoclaves.`,
  loadNotFound: 'La carga no existe en esta clínica.',
  codeNotFound:
    'No hay ninguna carga con ese código en esta sede. Revisa la etiqueta.',
  codeInvalid:
    'El código no es válido: debe tener la forma S1-A1-125 (sede, autoclave y número de carga).',
  alreadyDecided:
    'La carga ya está liberada o rechazada: no se edita. Si el indicador biológico cambia, regístralo como nuevo resultado.',
  physicalFailed:
    'No se puede liberar: los parámetros físicos del ciclo fallaron.',
  chemicalFailed: 'No se puede liberar: el indicador químico falló.',
  biologicalPositive:
    'No se puede liberar: el indicador biológico salió positivo.',
  implantsNeedNegativeBi:
    'La carga lleva implantables: no se libera hasta registrar el indicador biológico NEGATIVO.',
  biSame: 'Ese resultado del indicador biológico ya está registrado.',
  correctionReasonRequired:
    'El indicador biológico ya tenía resultado: escribe el motivo de la corrección.',
  notPositive:
    'La lista de afectados solo existe para una carga con indicador biológico positivo.',
  inQuarantine:
    'La carga sigue en cuarentena: libérala antes de usar sus paquetes.',
  rejected: 'La carga está rechazada: sus paquetes no se usan.',
  expired: 'El paquete está vencido: hay que reesterilizarlo.',
  appointmentNotFound: 'La cita no existe en esta clínica.',
  appointmentClosed:
    'La cita está cancelada o no asistida: no se le anotan paquetes.',
  patientNotFound: 'El paciente no existe en esta clínica.',
  locationRequired:
    'Elige la sede del libro (locationId o la sede activa) para exportarlo.',
  rejectionReason: `Escribe el motivo del rechazo (hasta ${REJECTION_REASON_MAX} caracteres).`,
  correctionReason: `El motivo de la corrección admite hasta ${CORRECTION_REASON_MAX} caracteres.`,
  name: `El nombre del autoclave es obligatorio y admite hasta ${STERILIZER_NAME_MAX} caracteres en una línea.`,
  text: `La marca, el modelo y la serie admiten hasta ${STERILIZER_TEXT_MAX} caracteres en una línea.`,
  program: `El programa es obligatorio y admite hasta ${LOAD_PROGRAM_MAX} caracteres en una línea.`,
  contents: `Describe el contenido de los paquetes (hasta ${LOAD_CONTENTS_MAX} caracteres).`,
  packageDescription: `La descripción del paquete admite hasta ${PACKAGE_DESCRIPTION_MAX} caracteres en una línea.`,
  startedAtFuture: 'La hora del ciclo no puede estar en el futuro.',
  expiresBeforeStart:
    'El vencimiento no puede ser anterior al día del ciclo ni pasar de un año.',
  nextLoadNumber: `El siguiente número de carga debe ser un entero entre 1 y ${LOAD_NUMBER_MAX}, y no menor que el actual.`,
  biMaxDays: `La frecuencia mínima del indicador biológico es de ${BI_MAX_DAYS_MIN} a ${BI_MAX_DAYS_MAX} días.`,
  nothingToChange: 'No hay nada que cambiar.',
  range:
    'El rango de fechas no es válido (desde ≤ hasta, como mucho 400 días).',
} as const;

// Controles, separadores de línea y de párrafo: el texto va en UNA línea.
const NOT_ONE_LINE = /[\p{Cc}\u2028\u2029]/u;
// Controles salvo el salto de línea y el tabulador (texto de varias líneas).
// eslint-disable-next-line no-control-regex
const BAD_MULTILINE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;

export type Clean<T> = { ok: true; value: T } | { ok: false; message: string };

/** Texto de una línea obligatorio, recortado, con su tope. */
export function cleanLine(
  value: string,
  max: number,
  message: string,
): Clean<string> {
  const text = value.trim();
  if (text.length === 0 || [...text].length > max || NOT_ONE_LINE.test(text)) {
    return { ok: false, message };
  }
  return { ok: true, value: text };
}

/** Texto de una línea opcional: vacío o null → null. */
export function cleanOptionalLine(
  value: string | null | undefined,
  max: number,
  message: string,
): Clean<string | null> {
  if (value === undefined || value === null || value.trim() === '') {
    return { ok: true, value: null };
  }
  return cleanLine(value, max, message);
}

/** Texto de varias líneas obligatorio (contenido, motivo). */
export function cleanText(
  value: string,
  max: number,
  message: string,
): Clean<string> {
  const text = value.trim();
  if (text.length === 0 || [...text].length > max || BAD_MULTILINE.test(text)) {
    return { ok: false, message };
  }
  return { ok: true, value: text };
}

// ---------------------------------------------------------------------------
// Código de la etiqueta
// ---------------------------------------------------------------------------

export interface SterilizationCodeParts {
  /** Nº de la sede (S<n>): orden de alta de la sede en la clínica. */
  sede: number;
  /** Nº del autoclave en la sede (A<n>). */
  sterilizer: number;
  loadNumber: number;
}

/** `S1-A1-125`. */
export function sterilizationCode(parts: SterilizationCodeParts): string {
  return `S${parts.sede}-A${parts.sterilizer}-${parts.loadNumber}`;
}

const CODE = /^S(\d{1,4})-A(\d{1,3})-(\d{1,7})$/;

/**
 * Lee un código escrito o escaneado: sin distinguir mayúsculas, con blancos
 * alrededor y guiones tipográficos (un lector de códigos con otra
 * distribución de teclado). `null` si no tiene la forma.
 */
export function parseSterilizationCode(
  raw: string,
): SterilizationCodeParts | null {
  const text = raw
    .trim()
    .toUpperCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, '');
  const m = CODE.exec(text);
  if (!m) return null;
  const [sede, sterilizer, loadNumber] = [m[1], m[2], m[3]].map(Number);
  if (sede < 1 || sterilizer < 1 || loadNumber < 1) return null;
  return { sede, sterilizer, loadNumber };
}

// ---------------------------------------------------------------------------
// Numeración
// ---------------------------------------------------------------------------

/** El número (A<n>) de un autoclave nuevo en la sede: el siguiente al mayor. */
export function nextSterilizerNumber(existing: readonly number[]): number {
  return existing.reduce((max, n) => Math.max(max, n), 0) + 1;
}

/**
 * El contador guardado (`lastLoadNumber`) para que la próxima carga sea
 * `next` (al pasar del papel: el autoclave ya iba por la 125). Solo sube:
 * `null` si `next` no es válido o bajaría el contador.
 */
export function counterForNextLoad(
  next: number,
  currentLast: number,
): number | null {
  if (!Number.isInteger(next) || next < 1 || next > LOAD_NUMBER_MAX) {
    return null;
  }
  const last = next - 1;
  return last < currentLast ? null : last;
}

// ---------------------------------------------------------------------------
// Registro, liberación y biológico
// ---------------------------------------------------------------------------

export interface LoadChecks {
  physicalResult: SterilizationCheckCode;
  chemicalResult: SterilizationCheckCode;
}

/** Motivo del rechazo automático al registrar, o `null` si no falla nada. */
export function autoRejectionReason(checks: LoadChecks): string | null {
  const physical = checks.physicalResult === 'FAIL';
  const chemical = checks.chemicalResult === 'FAIL';
  if (physical && chemical) return AUTO_REJECTION.physicalAndChemical;
  if (physical) return AUTO_REJECTION.physical;
  if (chemical) return AUTO_REJECTION.chemical;
  return null;
}

export interface LoadReleaseState extends LoadChecks {
  status: SterilizationLoadStatusCode;
  biologicalResult: SterilizationBiCode;
  containsImplants: boolean;
}

export type Decision =
  | { ok: true }
  | {
      ok: false;
      code: (typeof STERILIZATION_CODES)[keyof typeof STERILIZATION_CODES];
      message: string;
    };

/**
 * ¿Se puede liberar? Solo en cuarentena; con físico y químico OK; nunca con
 * el biológico positivo; con implantables, solo con el biológico NEGATIVO.
 */
export function releaseDecision(load: LoadReleaseState): Decision {
  if (load.status !== 'QUARANTINE') {
    return {
      ok: false,
      code: STERILIZATION_CODES.alreadyDecided,
      message: STERILIZATION_MESSAGES.alreadyDecided,
    };
  }
  if (load.physicalResult !== 'OK') {
    return {
      ok: false,
      code: STERILIZATION_CODES.physicalFailed,
      message: STERILIZATION_MESSAGES.physicalFailed,
    };
  }
  if (load.chemicalResult !== 'OK') {
    return {
      ok: false,
      code: STERILIZATION_CODES.chemicalFailed,
      message: STERILIZATION_MESSAGES.chemicalFailed,
    };
  }
  if (load.biologicalResult === 'POSITIVE') {
    return {
      ok: false,
      code: STERILIZATION_CODES.biologicalPositive,
      message: STERILIZATION_MESSAGES.biologicalPositive,
    };
  }
  if (load.containsImplants && load.biologicalResult !== 'NEGATIVE') {
    return {
      ok: false,
      code: STERILIZATION_CODES.implantsNeedNegativeBi,
      message: STERILIZATION_MESSAGES.implantsNeedNegativeBi,
    };
  }
  return { ok: true };
}

/** Rechazo manual: solo en cuarentena. */
export function rejectDecision(load: {
  status: SterilizationLoadStatusCode;
}): Decision {
  return load.status === 'QUARANTINE'
    ? { ok: true }
    : {
        ok: false,
        code: STERILIZATION_CODES.alreadyDecided,
        message: STERILIZATION_MESSAGES.alreadyDecided,
      };
}

export type BiResultDecision =
  | {
      ok: true;
      /** Ya había lectura: es una corrección (con motivo). */
      correction: boolean;
      /** El estado tras anotarlo (POSITIVE rechaza la carga). */
      status: SterilizationLoadStatusCode;
      /** Motivo del rechazo si lo provoca el positivo. */
      rejectionReason: string | null;
    }
  | {
      ok: false;
      code: (typeof STERILIZATION_CODES)[keyof typeof STERILIZATION_CODES];
      message: string;
      /** 400 (falta el motivo) o 409 (nada que cambiar). */
      kind: 'bad-request' | 'conflict';
    };

/**
 * Anotar (o corregir) la lectura del biológico. Una corrección (ya había
 * NEGATIVE o POSITIVE) exige motivo. POSITIVE rechaza la carga en cuarentena
 * o liberada; una carga rechazada sigue rechazada aunque se corrija a
 * NEGATIVE (el rechazo es final: se reesteriliza).
 */
export function biResultDecision(
  load: Pick<LoadReleaseState, 'status' | 'biologicalResult'>,
  result: SterilizationBiReading,
  correctionReason: string | null,
): BiResultDecision {
  if (load.biologicalResult === result) {
    return {
      ok: false,
      code: STERILIZATION_CODES.biSame,
      message: STERILIZATION_MESSAGES.biSame,
      kind: 'conflict',
    };
  }
  const correction =
    load.biologicalResult === 'NEGATIVE' ||
    load.biologicalResult === 'POSITIVE';
  if (correction && !correctionReason) {
    return {
      ok: false,
      code: STERILIZATION_CODES.correctionReasonRequired,
      message: STERILIZATION_MESSAGES.correctionReasonRequired,
      kind: 'bad-request',
    };
  }
  if (result === 'POSITIVE' && load.status !== 'REJECTED') {
    return {
      ok: true,
      correction,
      status: 'REJECTED',
      rejectionReason: AUTO_REJECTION.biological,
    };
  }
  return { ok: true, correction, status: load.status, rejectionReason: null };
}

// ---------------------------------------------------------------------------
// Afectados por un biológico positivo
// ---------------------------------------------------------------------------

export interface AffectedWindow {
  /** Nº de la última carga con biológico NEGATIVO anterior (excluida), o null. */
  afterLoadNumber: number | null;
  /** Nº de la siguiente carga con biológico NEGATIVO posterior (excluida), o null. */
  beforeLoadNumber: number | null;
}

/**
 * Ventana de cargas del MISMO equipo afectadas por el positivo de la carga
 * `positiveLoadNumber`: desde el último biológico NEGATIVO anterior (sin él,
 * desde la primera carga) hasta el siguiente NEGATIVO (sin él, hasta hoy),
 * ambos excluidos: un negativo prueba que el equipo esterilizaba en ese
 * ciclo. `negativeLoadNumbers`: los nº de carga con biológico NEGATIVO.
 */
export function affectedWindow(
  positiveLoadNumber: number,
  negativeLoadNumbers: readonly number[],
): AffectedWindow {
  let after: number | null = null;
  let before: number | null = null;
  for (const n of negativeLoadNumbers) {
    if (n < positiveLoadNumber && (after === null || n > after)) after = n;
    if (n > positiveLoadNumber && (before === null || n < before)) before = n;
  }
  return { afterLoadNumber: after, beforeLoadNumber: before };
}

export function inAffectedWindow(
  loadNumber: number,
  window: AffectedWindow,
): boolean {
  return (
    (window.afterLoadNumber === null || loadNumber > window.afterLoadNumber) &&
    (window.beforeLoadNumber === null || loadNumber < window.beforeLoadNumber)
  );
}

// ---------------------------------------------------------------------------
// Aviso de frecuencia del biológico y vencimiento
// ---------------------------------------------------------------------------

export interface BiFrequencyInput {
  maxDays: number;
  now: Date;
  /** Hora del ciclo de la última carga con biológico NEGATIVO de la sede. */
  lastNegativeAt: Date | null;
  /** Hora del ciclo de la primera carga de la sede (sin negativo aún). */
  firstLoadAt: Date | null;
}

export interface BiFrequencyState {
  overdue: boolean;
  lastNegativeAt: Date | null;
  /** Días enteros desde el último negativo (o desde la primera carga). */
  daysWithoutNegative: number | null;
  maxDays: number;
}

/**
 * La sede supera la frecuencia mínima si pasaron MÁS de `maxDays` días desde
 * el último biológico negativo (o, sin ninguno, desde su primera carga). Sin
 * cargas no hay aviso.
 */
export function biFrequency(input: BiFrequencyInput): BiFrequencyState {
  const reference = input.lastNegativeAt ?? input.firstLoadAt;
  if (reference === null) {
    return {
      overdue: false,
      lastNegativeAt: null,
      daysWithoutNegative: null,
      maxDays: input.maxDays,
    };
  }
  const days = Math.max(
    0,
    Math.floor((input.now.getTime() - reference.getTime()) / 86_400_000),
  );
  return {
    overdue: days > input.maxDays,
    lastNegativeAt: input.lastNegativeAt,
    daysWithoutNegative: days,
    maxDays: input.maxDays,
  };
}

/** Vencimiento por defecto: el día del ciclo + 30 días. */
export function defaultExpiresOn(startDay: string): string {
  return addCivilDays(startDay, DEFAULT_SHELF_LIFE_DAYS);
}

/** ¿Vale el vencimiento pedido? Desde el día del ciclo, hasta un año. */
export function expiresOnValid(expiresOn: string, startDay: string): boolean {
  return (
    expiresOn >= startDay &&
    expiresOn <= addCivilDays(startDay, MAX_SHELF_LIFE_DAYS)
  );
}

/** Vencido: el día de hoy (de la sede) es posterior al vencimiento. */
export function isExpired(expiresOn: string, today: string): boolean {
  return today > expiresOn;
}

export function biMaxDaysValid(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= BI_MAX_DAYS_MIN &&
    value <= BI_MAX_DAYS_MAX
  );
}
