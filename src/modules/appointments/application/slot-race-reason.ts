import {
  SCHEDULE_BLOCKED_RACE_MESSAGE,
  ScheduleBlockedRaceError,
} from '../../schedule-blocks/domain/schedule-block-rules';
import {
  OVERLAP_MESSAGES,
  overlapExclusionScope,
} from './appointment-overlap-error';
import type { ChairAssignmentService } from './chair-assignment';
import type { SeriesConflictReason } from './series-conflicts';

/**
 * Por qué la BD rechazó una cita al escribirla (un bloqueo creado a la vez o
 * la EXCLUDE), con el texto de la cita suelta; `null` si es otro error. Lo
 * comparten las series (DX-562) y el bloque familiar (DX-563).
 */
export async function slotRaceReason(
  cause: unknown,
  slot: { start: Date; end: Date; chairId: string | null } | null,
  chairs: ChairAssignmentService,
): Promise<SeriesConflictReason | null> {
  if (cause instanceof ScheduleBlockedRaceError) {
    return { code: 'SCHEDULE_BLOCKED', message: SCHEDULE_BLOCKED_RACE_MESSAGE };
  }
  const scope = overlapExclusionScope(cause);
  if (scope === 'provider' || scope === 'patient') {
    return {
      code: scope === 'provider' ? 'PROVIDER_OVERLAP' : 'PATIENT_OVERLAP',
      message: OVERLAP_MESSAGES[scope],
    };
  }
  if (scope === 'chair' && slot?.chairId) {
    const { message } = await chairs.raceConflict(slot.chairId, slot);
    return { code: 'CHAIR_OVERLAP', message };
  }
  return null;
}
