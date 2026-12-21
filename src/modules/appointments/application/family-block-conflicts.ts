import { ConflictException } from '@nestjs/common';
import type { SeriesConflictReason } from './series-conflicts';
import { SERIES_CONFLICT_CODES } from './series-conflicts';

/** Los códigos de una cita suelta o de serie, más el choque dentro del bloque. */
export const FAMILY_BLOCK_CONFLICT_CODES = [
  ...SERIES_CONFLICT_CODES.filter((c) => c !== 'SERIES_OVERLAP'),
  'BLOCK_OVERLAP',
] as const;
export type FamilyBlockConflictCode =
  (typeof FAMILY_BLOCK_CONFLICT_CODES)[number];

export interface FamilyBlockConflictReason {
  code: FamilyBlockConflictCode;
  message: string;
  holiday?: SeriesConflictReason['holiday'];
}

export interface FamilyBlockConflict {
  patientId: string;
  start: Date;
  end: Date;
  reasons: FamilyBlockConflictReason[];
}

export const APPOINTMENT_FAMILY_BLOCK_CONFLICT_CODE =
  'APPOINTMENT_FAMILY_BLOCK_CONFLICT';
export const APPOINTMENT_FAMILY_BLOCK_STALE_CODE =
  'APPOINTMENT_FAMILY_BLOCK_STALE';

export const FAMILY_BLOCK_MESSAGES = {
  conflict:
    'Alguna de las citas ya no se puede agendar a esa hora. No se creó ninguna: elige otro hueco.',
  blockOverlap: 'Choca con otra cita de la misma familia en este bloque.',
  busy: 'Otra persona estaba agendando a la vez y no se pudo terminar. Vuelve a intentarlo.',
  size: 'Agenda entre 2 y 6 citas de la familia a la vez.',
  duplicated: 'Cada miembro de la familia va una sola vez en el bloque.',
  notFamily: 'Solo se pueden agendar juntos miembros del mismo grupo familiar.',
  sameDay: 'Todas las citas del bloque tienen que ser el mismo día.',
  anchorNotFound: 'Cita no encontrada',
  anchorNotPending:
    'Esa cita ya pasó, está en curso o está cancelada: elige una cita pendiente.',
  stale:
    'La cita cambió mientras tanto (otra persona la movió, la canceló o la atendió). Vuelve a abrirla y repite.',
} as const;

/** 409 con TODAS las citas que chocan; vacío = reintentar. */
export function familyBlockConflict(
  conflicts: readonly FamilyBlockConflict[],
): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: APPOINTMENT_FAMILY_BLOCK_CONFLICT_CODE,
    message: conflicts.length
      ? FAMILY_BLOCK_MESSAGES.conflict
      : FAMILY_BLOCK_MESSAGES.busy,
    conflicts: conflicts.map((c) => ({
      patientId: c.patientId,
      start: c.start.toISOString(),
      end: c.end.toISOString(),
      reasons: c.reasons,
    })),
  });
}

/** 409: la cita de partida ya no está como se leyó. */
export function familyBlockStale(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: APPOINTMENT_FAMILY_BLOCK_STALE_CODE,
    message: FAMILY_BLOCK_MESSAGES.stale,
  });
}
