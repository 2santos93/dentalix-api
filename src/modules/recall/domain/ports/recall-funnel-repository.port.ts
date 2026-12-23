import type { AllowedLocations } from '../../../../shared/tenancy/location-access';
import type { RecallFunnelRow } from '../recall-funnel';

export const RECALL_FUNNEL_REPOSITORY = Symbol('RECALL_FUNNEL_REPOSITORY');

export interface RecallFunnelLocation {
  id: string;
  bookingGoalPercent: number | null;
}

export interface RecallFunnelQuery {
  /** Días civiles, los dos incluidos. */
  from: string;
  to: string;
  locationIds: readonly string[];
  recallTypeId?: string;
  providerId?: string;
  now: Date;
}

export interface RecallFunnelRepository {
  /** Las sedes vivas de la clínica que ve quien consulta, con su meta. */
  locations(allowed: AllowedLocations): Promise<RecallFunnelLocation[]>;
  rows(query: RecallFunnelQuery): Promise<RecallFunnelRow[]>;
}
