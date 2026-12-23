import type { AllowedLocations } from '../../../../shared/tenancy/location-access';
import type { CivilPeriod } from '../comparison-period';
import type { UrgenciesFacts } from '../urgencies';

export interface UrgenciesLocation {
  id: string;
  name: string;
}

export const URGENCIES_REPOSITORY = Symbol('URGENCIES_REPOSITORY');

export interface UrgenciesRepository {
  /** Sedes vivas de la clínica que el usuario ve, por nombre. */
  listLocations(allowed: AllowedLocations): Promise<UrgenciesLocation[]>;
  /**
   * Los hechos de las sedes en el período (días civiles de la zona de cada
   * una). `now` decide qué plazos se han cerrado y qué huecos han terminado.
   */
  load(
    period: CivilPeriod,
    locationIds: readonly string[],
    now: Date,
  ): Promise<UrgenciesFacts>;
}
