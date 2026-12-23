import { Inject, Injectable } from '@nestjs/common';
import {
  isLocationAllowed,
  locationNotAllowed,
  type AllowedLocations,
} from '../../../../shared/tenancy/location-access';
import {
  PRODUCTION_BY_PROCEDURE_REPOSITORY,
  type ProductionByProcedureRepository,
  type ProductionLocation,
  type ProductionProfessional,
} from '../../domain/ports/production-by-procedure-repository.port';
import {
  REDOS_REPOSITORY,
  type RedosRepository,
} from '../../domain/ports/redos-repository.port';
import { buildRedoReport, type RedoReport } from '../../domain/redos';
import { productionPeriod } from './get-production-by-procedure.use-case';

export interface RedosInput {
  from: string;
  to: string;
  locationId?: string;
  professionalId?: string;
  /** Sedes del usuario (claim `loc`, DX-089). */
  allowedLocationIds: AllowedLocations;
}

export interface RedosView extends RedoReport {
  from: string;
  to: string;
  filters: {
    locationId: string | null;
    locationName: string | null;
    professionalId: string | null;
    professionalName: string | null;
  };
  options: {
    locations: ProductionLocation[];
    professionals: ProductionProfessional[];
  };
}

/**
 * «Retratamientos» (DX-217): de lo realizado en el período, cuánto se tuvo que
 * rehacer y cuánto se dejó de cobrar, por quien realizó el original y por
 * tratamiento. Las sedes y los profesionales del filtro, y sus reglas, son los
 * de «Producción por procedimiento».
 */
@Injectable()
export class GetRedosUseCase {
  constructor(
    @Inject(REDOS_REPOSITORY)
    private readonly redos: RedosRepository,
    @Inject(PRODUCTION_BY_PROCEDURE_REPOSITORY)
    private readonly scopes: Pick<
      ProductionByProcedureRepository,
      'listLocations' | 'locationInClinic' | 'listProfessionals'
    >,
  ) {}

  async execute(input: RedosInput): Promise<RedosView> {
    const period = productionPeriod(input.from, input.to);
    // Sede ajena a la clínica o no permitida: el MISMO 403.
    if (
      input.locationId !== undefined &&
      (!isLocationAllowed(input.allowedLocationIds, input.locationId) ||
        !(await this.scopes.locationInClinic(input.locationId)))
    ) {
      throw locationNotAllowed();
    }
    const locations = await this.scopes.listLocations(input.allowedLocationIds);
    const locationIds = locations
      .map((l) => l.id)
      .filter(
        (id) => input.locationId === undefined || id === input.locationId,
      );
    const [sums, professionals] = await Promise.all([
      this.redos.aggregate(period, {
        locationIds,
        ...(input.professionalId !== undefined
          ? { professionalId: input.professionalId }
          : {}),
      }),
      this.scopes.listProfessionals(locations.map((l) => l.id)),
    ]);
    const professional = professionals.find(
      (p) => p.userId === input.professionalId,
    );
    return {
      from: period.from,
      to: period.to,
      filters: {
        locationId: input.locationId ?? null,
        locationName:
          locations.find((l) => l.id === input.locationId)?.name ?? null,
        professionalId: input.professionalId ?? null,
        professionalName: professional?.fullName ?? null,
      },
      options: { locations, professionals },
      ...buildRedoReport(sums),
    };
  }
}
