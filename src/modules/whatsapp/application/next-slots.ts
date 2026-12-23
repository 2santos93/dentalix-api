import { addCivilDays, civilDateIn } from '../../../shared/time/civil-day';
import { MAX_ONLINE_SLOT_DAYS } from '../../online-booking/domain/online-slots';
import { spreadSlots } from '../domain/spread-slots';
import { MAX_SLOTS } from '../domain/whatsapp-assistant';

/**
 * DX-575: las próximas `MAX_SLOTS` horas libres, repartidas por días, mirando
 * por ventanas del tope del cálculo hasta la antelación máxima.
 */
export async function nextSlots(
  free: (fromDay: string, days: number) => Promise<Date[]>,
  timeZone: string,
  maxAdvanceDays: number,
  now: Date,
): Promise<Date[]> {
  const today = civilDateIn(now, timeZone);
  const found: Date[] = [];
  for (
    let day = 0;
    day <= maxAdvanceDays && found.length < MAX_SLOTS;
    day += MAX_ONLINE_SLOT_DAYS
  ) {
    const starts = await free(addCivilDays(today, day), MAX_ONLINE_SLOT_DAYS);
    found.push(...spreadSlots(starts, timeZone, MAX_SLOTS - found.length));
  }
  return found;
}
