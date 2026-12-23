import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  isLocationAllowed,
  locationNotAllowed,
  type AllowedLocations,
} from '../../../../shared/tenancy/location-access';
import {
  checkPeriodDays,
  PERIOD_DAY_OUT_OF_RANGE_MESSAGE,
} from '../../../../shared/time/civil-day';
import {
  signalFigures,
  urgencyFigures,
  type UrgenciesFacts,
  type UrgencyFigures,
  type UrgencySignalFigures,
} from '../../domain/urgencies';
import {
  URGENCIES_REPOSITORY,
  type UrgenciesRepository,
} from '../../domain/ports/urgencies-repository.port';

export const URGENCIES_MAX_DAYS = 366;

export const URGENCIES_INVALID_PERIOD_MESSAGE =
  'El período no es válido: usa fechas AAAA-MM-DD con «desde» anterior o igual a «hasta».';
export const URGENCIES_PERIOD_TOO_LONG_MESSAGE = `El período admite como mucho ${URGENCIES_MAX_DAYS} días.`;

/** El reloj del informe: qué plazos y qué huecos se han cumplido. */
export const URGENCIES_CLOCK = Symbol('URGENCIES_CLOCK');
export type UrgenciesClock = () => Date;

export interface UrgenciesInput {
  from: string;
  to: string;
  locationId?: string;
  /** Sedes del usuario (claim `loc`, DX-089). */
  allowedLocationIds: AllowedLocations;
}

export type LocationUrgencies = {
  locationId: string;
  locationName: string;
} & UrgencyFigures;

export interface UrgenciesReport {
  from: string;
  to: string;
  locationId: string | null;
  /** El usuario solo ve algunas sedes (DX-089): los totales son de ellas. */
  restrictedToLocations: boolean;
  totals: UrgencyFigures;
  signals: UrgencySignalFigures[];
  byLocation: LocationUrgencies[];
}

/**
 * «Urgencias» (DX-471-bis): las atendidas con y sin cita, sus señales más
 * frecuentes, a cuántas se les presentó un plan en 30 días y qué pasó con los
 * huecos reservados. Solo las sedes que ve quien consulta (DX-089).
 */
@Injectable()
export class GetUrgenciesUseCase {
  constructor(
    @Inject(URGENCIES_REPOSITORY)
    private readonly repo: UrgenciesRepository,
    @Inject(URGENCIES_CLOCK) private readonly clock: UrgenciesClock,
  ) {}

  async execute(input: UrgenciesInput): Promise<UrgenciesReport> {
    const period = checkPeriodDays(input.from, input.to);
    if (!period.ok) {
      throw new BadRequestException(
        period.problem === 'OUT_OF_RANGE'
          ? PERIOD_DAY_OUT_OF_RANGE_MESSAGE
          : URGENCIES_INVALID_PERIOD_MESSAGE,
      );
    }
    if (period.days > URGENCIES_MAX_DAYS) {
      throw new BadRequestException(URGENCIES_PERIOD_TOO_LONG_MESSAGE);
    }
    if (
      input.locationId !== undefined &&
      !isLocationAllowed(input.allowedLocationIds, input.locationId)
    ) {
      throw locationNotAllowed();
    }
    const visible = await this.repo.listLocations(input.allowedLocationIds);
    const locations = visible.filter(
      (l) => input.locationId === undefined || l.id === input.locationId,
    );
    // Sede ajena a la clínica: el MISMO 403 que una no permitida, para no
    // decir qué sedes existen.
    if (input.locationId !== undefined && locations.length === 0) {
      throw locationNotAllowed();
    }
    const facts: UrgenciesFacts =
      locations.length === 0
        ? { urgencies: [], signals: [], slots: [] }
        : await this.repo.load(
            { from: period.from, to: period.to },
            locations.map((l) => l.id),
            this.clock(),
          );
    const totals = urgencyFigures(facts.urgencies, facts.slots);
    return {
      from: period.from,
      to: period.to,
      locationId: input.locationId ?? null,
      restrictedToLocations: input.allowedLocationIds !== 'ALL',
      totals,
      signals: signalFigures(facts.signals, totals.withSignals),
      byLocation: locations.map((l) => ({
        locationId: l.id,
        locationName: l.name,
        ...urgencyFigures(
          facts.urgencies.filter((u) => u.locationId === l.id),
          facts.slots.filter((s) => s.locationId === l.id),
        ),
      })),
    };
  }
}
