import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  locationNotAllowed,
  type AllowedLocations,
} from '../../../../shared/tenancy/location-access';
import {
  checkPeriodDays,
  PERIOD_DAY_OUT_OF_RANGE_MESSAGE,
} from '../../../../shared/time/civil-day';
import {
  RECALL_FUNNEL_REPOSITORY,
  type RecallFunnelRepository,
} from '../../domain/ports/recall-funnel-repository.port';
import {
  recallFunnelBreakdown,
  sharedBookingGoal,
  type RecallFunnelBreakdown,
} from '../../domain/recall-funnel';
import { RECALL_CLOCK, type RecallClock } from './recall.use-cases';

export const RECALL_FUNNEL_MAX_DAYS = 366;
export const RECALL_FUNNEL_INVALID_PERIOD_MESSAGE =
  'El período no es válido: usa fechas AAAA-MM-DD con «desde» anterior o igual a «hasta».';
export const RECALL_FUNNEL_PERIOD_TOO_LONG_MESSAGE = `El período admite como mucho ${RECALL_FUNNEL_MAX_DAYS} días.`;

export interface RecallFunnelInput {
  from: string;
  to: string;
  locationId?: string;
  recallTypeId?: string;
  providerId?: string;
  /** Sedes del usuario (claim `loc`, DX-089). */
  allowedLocationIds: AllowedLocations;
}

export interface RecallFunnelReport extends RecallFunnelBreakdown {
  from: string;
  to: string;
  locationId: string | null;
  recallTypeId: string | null;
  providerId: string | null;
  /** El usuario solo ve algunas sedes: los totales son de ellas. */
  restrictedToLocations: boolean;
  bookingGoalPercent: number | null;
}

/** «Embudo de recall» (DX-391): vencidos → contactados → reservados → atendidos. */
@Injectable()
export class GetRecallFunnelUseCase {
  constructor(
    @Inject(RECALL_FUNNEL_REPOSITORY)
    private readonly repo: RecallFunnelRepository,
    @Inject(RECALL_CLOCK) private readonly now: RecallClock,
  ) {}

  async execute(input: RecallFunnelInput): Promise<RecallFunnelReport> {
    const period = checkPeriodDays(input.from, input.to);
    if (!period.ok) {
      throw new BadRequestException(
        period.problem === 'OUT_OF_RANGE'
          ? PERIOD_DAY_OUT_OF_RANGE_MESSAGE
          : RECALL_FUNNEL_INVALID_PERIOD_MESSAGE,
      );
    }
    if (period.days > RECALL_FUNNEL_MAX_DAYS) {
      throw new BadRequestException(RECALL_FUNNEL_PERIOD_TOO_LONG_MESSAGE);
    }
    const locations = (
      await this.repo.locations(input.allowedLocationIds)
    ).filter(
      (l) => input.locationId === undefined || l.id === input.locationId,
    );
    // Sede ajena a la clínica o no permitida: el MISMO 403, para no decir
    // qué sedes existen.
    if (input.locationId !== undefined && locations.length === 0) {
      throw locationNotAllowed();
    }
    const rows =
      locations.length === 0
        ? []
        : await this.repo.rows({
            from: period.from,
            to: period.to,
            locationIds: locations.map((l) => l.id),
            recallTypeId: input.recallTypeId,
            providerId: input.providerId,
            now: this.now(),
          });
    return {
      from: period.from,
      to: period.to,
      locationId: input.locationId ?? null,
      recallTypeId: input.recallTypeId ?? null,
      providerId: input.providerId ?? null,
      restrictedToLocations: input.allowedLocationIds !== 'ALL',
      bookingGoalPercent: sharedBookingGoal(
        locations.map((l) => l.bookingGoalPercent),
      ),
      ...recallFunnelBreakdown(rows),
    };
  }
}
