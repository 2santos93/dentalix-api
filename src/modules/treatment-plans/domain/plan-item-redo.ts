import type { RedoReason } from '@prisma/client';
import { addCivilMonths, civilDateIn } from '../../../shared/time/civil-day';

/** Tope de la nota del motivo (CHECK treatment_plan_items_redo_check). */
export const REDO_REASON_NOTE_MAX = 300;

export const REDO_NOT_DONE_MESSAGE =
  'Solo se puede registrar el retratamiento de un tratamiento realizado.';
export const REDO_ALREADY_EXISTS_MESSAGE =
  'Este tratamiento ya tiene un retratamiento registrado.';
export const REDO_ORIGINAL_LOCKED_MESSAGE =
  'Este tratamiento tiene un retratamiento registrado: quita antes el retratamiento.';
export const REDO_NOTE_REQUIRED_MESSAGE =
  'Explica el motivo del retratamiento cuando eliges «Otro».';
export const REDO_COURTESY_NOTE_REQUIRED_MESSAGE =
  'Explica por qué no se cobra un retratamiento sin garantía vigente.';
export const REDO_COURTESY_FORBIDDEN_MESSAGE =
  'Solo la administración puede dejar sin cobro un retratamiento sin garantía vigente.';
export const REDO_PRICE_REQUIRED_MESSAGE =
  'Este procedimiento no tiene precio en el catálogo: ponle uno antes de registrar un retratamiento que se cobra.';
export const REDO_PLAN_CHANGED_MESSAGE =
  'El plan cambió mientras se registraba el retratamiento; vuelve a intentarlo.';
export const WAIVED_REDO_PRICE_MESSAGE =
  'Este retratamiento no se cobra: su precio y su descuento no se pueden cambiar.';

/** ¿Es un retratamiento SIN cobro (en garantía o por cortesía)? */
export function isWaivedRedo(item: {
  redoWaivedAmount?: number | null;
}): boolean {
  return item.redoWaivedAmount !== null && item.redoWaivedAmount !== undefined;
}

export interface Warranty {
  /** Último día cubierto, inclusive (YYYY-MM-DD en la zona de la sede). */
  until: string;
  active: boolean;
}

/**
 * La garantía de un ítem realizado: meses civiles desde el día en que se
 * realizó, en la zona de la sede donde se realizó y con el último día
 * incluido. `null` = sin garantía (sin meses en el catálogo, o un realizado sin
 * fecha o sin sede: no hay día desde el que contar).
 */
export function warrantyOf(
  item: {
    warrantyFrom: Date | null;
    timeZone: string | null;
    warrantyMonths: number | null;
  },
  now: Date,
): Warranty | null {
  if (!item.warrantyFrom || !item.timeZone || !item.warrantyMonths) return null;
  const until = addCivilMonths(
    civilDateIn(item.warrantyFrom, item.timeZone),
    item.warrantyMonths,
  );
  return { until, active: civilDateIn(now, item.timeZone) <= until };
}

/** Lo que queda escrito en el ítem que repite otro. */
export interface RedoStamp {
  reason: RedoReason;
  reasonNote: string | null;
  /** Lo que no se cobra, en la moneda del plan; null = se cobra. */
  waivedAmount: number | null;
  /** Sin cobro y sin garantía vigente: lo decidió un ADMIN. */
  courtesy: boolean;
}
