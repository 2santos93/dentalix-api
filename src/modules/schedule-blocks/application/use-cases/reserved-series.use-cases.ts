import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ScheduleBlockKind } from '@prisma/client';
import type { ScheduleBlock } from '../../domain/entities/schedule-block.entity';
import {
  SCHEDULE_BLOCK_REPOSITORY,
  type ScheduleBlockRepository,
  type ScheduleBlockScope,
} from '../../domain/ports/schedule-block-repository.port';
import { scheduleBlockScopeError } from '../../domain/schedule-block-rules';
import {
  SERIES_NOT_FOUND_MESSAGE,
  SERIES_NO_FUTURE_DAYS_MESSAGE,
  deriveSeriesRule,
  expandWeeklySeries,
  seriesRuleError,
  type SeriesOccurrence,
  type WeeklySeriesRule,
} from '../../domain/reserved-series';
import {
  SCHEDULE_BLOCK_CLOCK,
  systemScheduleBlockClock,
  type ScheduleBlockClock,
} from '../schedule-block-clock';
import {
  LOCATION_REPOSITORY,
  type LocationRepository,
} from '../../../locations/domain/ports/location-repository.port';
import {
  STAFF_REPOSITORY,
  type StaffRepository,
} from '../../../staff/domain/ports/staff-repository.port';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { zonedStartOfDay } from '../../../../shared/time/civil-day';
import {
  affectedMessage,
  assertCanWrite,
  assertLocationWritable,
  assertReservedValid,
  assertScopeBelongs,
  assertValid,
  cleanNote,
  withAffectedRace,
  type ScheduleBlockActor,
} from './schedule-blocks.use-cases';

/** DX-471: la regla de una serie de reservados y lo común a sus días. */
export interface ReservedSeriesInput {
  /** Primer día (zona de la sede); al editar, «desde este día». */
  fromDate: string;
  untilDate: string;
  weekdays: number[];
  startMinute: number;
  endMinute: number;
  reservedForTypeIds: string[];
  releaseAtMinute?: number | null;
  note?: string | null;
  /** Hay citas dentro de algún día y quien bloquea ya lo sabe. */
  confirmAffected?: boolean;
}

export interface CreateReservedSeriesInput extends ReservedSeriesInput {
  providerId?: string;
  locationId: string;
}

/** DX-471: la serie tal como la edita la agenda (regla leída de sus días). */
export interface ReservedSeriesView {
  /** El de la serie (igual que `seriesId`; lo lee la auditoría HTTP). */
  id: string;
  seriesId: string;
  locationId: string | null;
  providerId: string | null;
  timeZone: string;
  fromDate: string;
  untilDate: string;
  weekdays: number[];
  startMinute: number;
  endMinute: number;
  reservedForTypeIds: string[];
  releaseAtMinute: number | null;
  note: string | null;
  /** Días que quedan por delante (sin empezar). */
  upcoming: number;
}

function ruleOf(input: ReservedSeriesInput): WeeklySeriesRule {
  return {
    fromDay: input.fromDate,
    untilDay: input.untilDate,
    weekdays: [...input.weekdays],
    startMinute: input.startMinute,
    endMinute: input.endMinute,
  };
}

/** Zona de la sede de la serie (sin ella, el reservado no se puede crear). */
async function seriesTimeZone(
  repo: ScheduleBlockRepository,
  locationId: string | null,
): Promise<string> {
  const ctx = await repo.reservedContext(
    [],
    locationId !== null ? [locationId] : [],
  );
  const zone = locationId !== null ? ctx.timeZones.get(locationId) : undefined;
  if (!zone) {
    throw new BadRequestException(
      'Un hueco reservado es de una sede: indica la sede.',
    );
  }
  return zone;
}

/**
 * Valida la regla y la forma de un día (tipos de esta clínica y activos,
 * liberación antes del inicio, un solo día) y devuelve los días por delante.
 */
async function futureOccurrences(
  repo: ScheduleBlockRepository,
  locationId: string,
  input: ReservedSeriesInput,
  timeZone: string,
  now: Date,
): Promise<SeriesOccurrence[]> {
  const rule = ruleOf(input);
  assertValid(seriesRuleError(rule));
  const all = expandWeeklySeries(rule, timeZone);
  if (all.length === 0) {
    throw new BadRequestException(SERIES_NO_FUTURE_DAYS_MESSAGE);
  }
  const sample = all[0];
  await assertReservedValid(
    repo,
    {
      kind: ScheduleBlockKind.RESERVED,
      start: sample.start,
      end: sample.end,
      locationId,
      allowsBooking: false,
      reservedForTypeIds: [...new Set(input.reservedForTypeIds)],
      releaseAtMinute: input.releaseAtMinute ?? null,
    },
    true,
  );
  const future = all.filter((o) => o.start.getTime() > now.getTime());
  if (future.length === 0) {
    throw new BadRequestException(SERIES_NO_FUTURE_DAYS_MESSAGE);
  }
  return future;
}

function viewOf(
  seriesId: string,
  rows: ScheduleBlock[],
  timeZone: string,
  now: Date,
): ReservedSeriesView {
  const upcoming = rows.filter((r) => r.start.getTime() > now.getTime());
  const base = upcoming.length > 0 ? upcoming : rows;
  const rule = deriveSeriesRule(base, timeZone);
  if (!rule) throw new NotFoundException(SERIES_NOT_FOUND_MESSAGE);
  // Tipos, liberación y nota: los del último día (la regla vigente).
  const head = base[base.length - 1];
  return {
    id: seriesId,
    seriesId,
    locationId: head.locationId,
    providerId: head.providerId,
    timeZone,
    fromDate: rule.fromDay,
    untilDate: rule.untilDay,
    weekdays: rule.weekdays,
    startMinute: rule.startMinute,
    endMinute: rule.endMinute,
    reservedForTypeIds: head.reservedForTypeIds,
    releaseAtMinute: head.releaseAtMinute,
    note: head.note,
    upcoming: upcoming.length,
  };
}

/**
 * «Repetir cada semana» (DX-471): un reservado por cada día elegido entre
 * «Desde» y «Hasta», a la misma hora de pared de la sede (también tras el
 * cambio de hora). Los días ya empezados no se crean. Como un bloqueo suelto:
 * nunca borra ni mueve citas; si hay alguna debajo, 409 hasta confirmar.
 */
@Injectable()
export class CreateReservedSeriesUseCase {
  constructor(
    @Inject(SCHEDULE_BLOCK_REPOSITORY)
    private readonly repo: ScheduleBlockRepository,
    @Inject(LOCATION_REPOSITORY)
    private readonly locations: LocationRepository,
    @Inject(STAFF_REPOSITORY)
    private readonly staff: StaffRepository,
    private readonly tenantContext: TenantContextService,
    @Optional()
    @Inject(SCHEDULE_BLOCK_CLOCK)
    private readonly clock: ScheduleBlockClock = systemScheduleBlockClock,
  ) {}

  async execute(
    input: CreateReservedSeriesInput,
    actor: ScheduleBlockActor,
  ): Promise<ReservedSeriesView> {
    const scope: ScheduleBlockScope = {
      providerId: input.providerId ?? null,
      locationId: input.locationId,
    };
    assertValid(scheduleBlockScopeError(scope));
    const note = cleanNote(input.note) ?? null;
    assertCanWrite(actor, scope.providerId);
    assertLocationWritable(this.tenantContext, scope.locationId);
    await assertScopeBelongs(scope, this.locations, this.staff);
    const timeZone = await seriesTimeZone(this.repo, input.locationId);
    const now = this.clock();
    const days = await futureOccurrences(
      this.repo,
      input.locationId,
      input,
      timeZone,
      now,
    );
    const ranges = days.map(({ start, end }) => ({ start, end }));
    if (!input.confirmAffected) {
      const total = await this.repo.countAffectedInRanges(scope, ranges);
      if (total > 0) throw new ConflictException(affectedMessage(total));
    }
    const rows = await withAffectedRace(() =>
      this.repo.createSeries({
        ...scope,
        ranges,
        reservedForTypeIds: [...new Set(input.reservedForTypeIds)],
        releaseAtMinute: input.releaseAtMinute ?? null,
        note,
        createdById: actor.userId,
        recheckAffected: !input.confirmAffected,
      }),
    );
    return viewOf(rows[0].seriesId as string, rows, timeZone, now);
  }
}

/** Las filas vivas de la serie, con permiso de lectura de su sede. */
async function loadSeries(
  repo: ScheduleBlockRepository,
  tenantContext: TenantContextService,
  seriesId: string,
): Promise<{ rows: ScheduleBlock[]; timeZone: string }> {
  const rows = await repo.listSeries(seriesId);
  if (rows.length === 0) throw new NotFoundException(SERIES_NOT_FOUND_MESSAGE);
  const locationId = rows[0].locationId;
  if (locationId !== null) tenantContext.assertLocationAllowed(locationId);
  return { rows, timeZone: await seriesTimeZone(repo, locationId) };
}

@Injectable()
export class GetReservedSeriesUseCase {
  constructor(
    @Inject(SCHEDULE_BLOCK_REPOSITORY)
    private readonly repo: ScheduleBlockRepository,
    private readonly tenantContext: TenantContextService,
    @Optional()
    @Inject(SCHEDULE_BLOCK_CLOCK)
    private readonly clock: ScheduleBlockClock = systemScheduleBlockClock,
  ) {}

  async execute(seriesId: string): Promise<ReservedSeriesView> {
    const { rows, timeZone } = await loadSeries(
      this.repo,
      this.tenantContext,
      seriesId,
    );
    return viewOf(seriesId, rows, timeZone, this.clock());
  }
}

/**
 * Editar «este día y los siguientes» (DX-471): los días de la serie desde
 * `fromDate` que aún no han empezado se sustituyen por los de la regla nueva
 * (mismo `seriesId`). Los anteriores y el que está en curso no se tocan.
 */
@Injectable()
export class UpdateReservedSeriesUseCase {
  constructor(
    @Inject(SCHEDULE_BLOCK_REPOSITORY)
    private readonly repo: ScheduleBlockRepository,
    private readonly tenantContext: TenantContextService,
    @Optional()
    @Inject(SCHEDULE_BLOCK_CLOCK)
    private readonly clock: ScheduleBlockClock = systemScheduleBlockClock,
  ) {}

  async execute(
    seriesId: string,
    input: ReservedSeriesInput,
    actor: ScheduleBlockActor,
  ): Promise<ReservedSeriesView> {
    const { rows, timeZone } = await loadSeries(
      this.repo,
      this.tenantContext,
      seriesId,
    );
    const head = rows[0];
    assertCanWrite(actor, head.providerId);
    assertLocationWritable(this.tenantContext, head.locationId);
    const locationId = head.locationId as string;
    const note = cleanNote(input.note) ?? null;
    const now = this.clock();
    const days = await futureOccurrences(
      this.repo,
      locationId,
      input,
      timeZone,
      now,
    );
    const ranges = days.map(({ start, end }) => ({ start, end }));
    const scope = { providerId: head.providerId, locationId };
    if (!input.confirmAffected) {
      const total = await this.repo.countAffectedInRanges(scope, ranges);
      if (total > 0) throw new ConflictException(affectedMessage(total));
    }
    const from = zonedStartOfDay(input.fromDate, timeZone).getTime();
    const retireIds = rows
      .filter(
        (r) => r.start.getTime() >= from && r.start.getTime() > now.getTime(),
      )
      .map((r) => r.id);
    const updated = await withAffectedRace(() =>
      this.repo.replaceSeries(seriesId, {
        retireIds,
        ranges,
        reservedForTypeIds: [...new Set(input.reservedForTypeIds)],
        releaseAtMinute: input.releaseAtMinute ?? null,
        note,
        updatedById: actor.userId,
        recheckAffected: !input.confirmAffected,
      }),
    );
    // DX-161: otra petición la retiró entera mientras tanto.
    if (!updated) throw new NotFoundException(SERIES_NOT_FOUND_MESSAGE);
    return viewOf(seriesId, updated, timeZone, now);
  }
}

/**
 * Quitar la serie «desde este día» (DX-471): borrado lógico de sus días desde
 * `fromDate` (por omisión, hoy en la sede) que aún no han empezado. Los
 * pasados quedan como historia.
 */
@Injectable()
export class DeleteReservedSeriesUseCase {
  constructor(
    @Inject(SCHEDULE_BLOCK_REPOSITORY)
    private readonly repo: ScheduleBlockRepository,
    private readonly tenantContext: TenantContextService,
    @Optional()
    @Inject(SCHEDULE_BLOCK_CLOCK)
    private readonly clock: ScheduleBlockClock = systemScheduleBlockClock,
  ) {}

  async execute(
    seriesId: string,
    fromDate: string | undefined,
    actor: ScheduleBlockActor,
  ): Promise<{ retired: number }> {
    const { rows, timeZone } = await loadSeries(
      this.repo,
      this.tenantContext,
      seriesId,
    );
    const head = rows[0];
    assertCanWrite(actor, head.providerId);
    assertLocationWritable(this.tenantContext, head.locationId);
    const now = this.clock();
    const from =
      fromDate !== undefined
        ? zonedStartOfDay(fromDate, timeZone).getTime()
        : 0;
    const ids = rows
      .filter(
        (r) => r.start.getTime() >= from && r.start.getTime() > now.getTime(),
      )
      .map((r) => r.id);
    return {
      retired: await this.repo.retireSeries(seriesId, ids, actor.userId),
    };
  }
}
