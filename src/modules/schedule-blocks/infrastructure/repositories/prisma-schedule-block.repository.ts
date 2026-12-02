import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppointmentStatus, Prisma, ScheduleBlockKind } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { resolveLocationTimeZones } from '../../../../shared/locations/location-time-zone';
import { loadLocationZones } from '../../../../shared/locations/location-time-zone';
import type {
  ReservedTypeRef,
  ScheduleBlock,
} from '../../domain/entities/schedule-block.entity';
import { IN_CLINIC_STATUSES } from '../../../appointments/domain/patient-flow';
import type {
  AffectingBlocks,
  AffectingBlocksQuery,
  AffectedAppointmentsPage,
  CreateScheduleBlockRepoInput,
  CreateSeriesRepoInput,
  ReplaceSeriesRepoInput,
  ListScheduleBlocksParams,
  ReservedContext,
  ScheduleBlockRepository,
  ScheduleBlockScope,
  UpdateScheduleBlockRepoInput,
} from '../../domain/ports/schedule-block-repository.port';
import { lockAgenda } from '../agenda-lock';
import { AffectedAppointmentsRaceError } from '../../domain/schedule-block-rules';

type PrismaScheduleBlock = Prisma.ScheduleBlockGetPayload<
  Record<string, never>
>;

function mapToEntity(row: PrismaScheduleBlock): ScheduleBlock {
  return {
    id: row.id,
    tenantId: row.tenantId,
    locationId: row.locationId,
    providerId: row.providerId,
    start: row.start,
    end: row.end,
    kind: row.kind,
    allowsBooking: row.allowsBooking,
    note: row.note,
    reservedForTypeIds: row.reservedForTypeIds,
    releaseAtMinute: row.releaseAtMinute,
    seriesId: row.seriesId,
    createdById: row.createdById,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Solape medio abierto con `[from, to)`: `start < to AND end > from`. */
function overlapping(from: Date, to: Date): Prisma.ScheduleBlockWhereInput {
  return { deletedAt: null, start: { lt: to }, end: { gt: from } };
}

/** Bloqueos que afectan a `providerId` en `locationId` (ver `blockAffects`). */
function affectingWhere(
  providerId: string,
  locationId: string,
): Prisma.ScheduleBlockWhereInput {
  return {
    OR: [
      { providerId, locationId: null },
      { providerId, locationId },
      { providerId: null, locationId },
    ],
  };
}

/** Las citas que caen bajo el alcance de un bloqueo. */
/** DX-149: el candado que comparte el bloqueo con las citas a las que afecta. */
function blockLockScope(scope: ScheduleBlockScope): {
  providerId: string | null;
  locationId: string | null;
} {
  return scope.providerId !== null
    ? { providerId: scope.providerId, locationId: null }
    : { providerId: null, locationId: scope.locationId };
}

/** DX-149: las citas vivas bajo el bloqueo, dentro de su transacción. */
function countAffectedIn(
  tx: Prisma.TransactionClient,
  scope: ScheduleBlockScope,
  start: Date,
  end: Date,
): Promise<number> {
  return tx.appointment.count({
    where: {
      ...affectedAppointmentsWhere(scope),
      deletedAt: null,
      status: {
        in: [
          AppointmentStatus.SCHEDULED,
          AppointmentStatus.CONFIRMED,
          ...IN_CLINIC_STATUSES,
        ],
      },
      start: { lt: end },
      end: { gt: start },
    },
  });
}

/** DX-471: las citas vivas bajo el alcance en alguno de los rangos. */
function countAffectedInRangesTx(
  tx: Prisma.TransactionClient,
  scope: ScheduleBlockScope,
  ranges: readonly { start: Date; end: Date }[],
): Promise<number> {
  if (ranges.length === 0) return Promise.resolve(0);
  return tx.appointment.count({
    where: {
      ...affectedAppointmentsWhere(scope),
      deletedAt: null,
      status: {
        in: [
          AppointmentStatus.SCHEDULED,
          AppointmentStatus.CONFIRMED,
          ...IN_CLINIC_STATUSES,
        ],
      },
      OR: ranges.map((r) => ({ start: { lt: r.end }, end: { gt: r.start } })),
    },
  });
}

function affectedAppointmentsWhere(
  scope: ScheduleBlockScope,
): Prisma.AppointmentWhereInput {
  if (scope.providerId === null) {
    // `scheduleBlockScopeError` ya lo descartó: nunca se lista "todo".
    if (scope.locationId === null)
      throw new Error('Bloqueo sin sede ni profesional');
    return { locationId: scope.locationId };
  }
  return {
    providerId: scope.providerId,
    ...(scope.locationId !== null ? { locationId: scope.locationId } : {}),
  };
}

/** DX-446: tipos vivos (activos o no) de la clínica en contexto (RLS). */
async function findTypeRefs(
  tx: Prisma.TransactionClient,
  tenantId: string,
  ids: readonly string[],
): Promise<ReservedTypeRef[]> {
  if (ids.length === 0) return [];
  return tx.appointmentType.findMany({
    // tenantId explícito además de RLS (defensa en profundidad, SEC-004).
    where: { id: { in: [...ids] }, tenantId, deletedAt: null },
    select: { id: true, name: true, color: true, isUrgent: true, active: true },
    orderBy: { name: 'asc' },
  });
}

@Injectable()
export class PrismaScheduleBlockRepository implements ScheduleBlockRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  list(params: ListScheduleBlocksParams): Promise<ScheduleBlock[]> {
    // Sede explícita (ya permitida) > la del request > las permitidas (DX-089)
    // > vista consolidada (sin filtro).
    const { locationId } = params.locationId
      ? { locationId: params.locationId }
      : this.tenantContext.locationScope();
    const and: Prisma.ScheduleBlockWhereInput[] = [
      overlapping(params.from, params.to),
    ];
    // Con sede: los de esa sede y los de profesional "en todas las sedes".
    if (locationId) and.push({ OR: [{ locationId }, { locationId: null }] });
    // Con profesionales: los suyos y los de toda la sede.
    if (params.providerIds) {
      and.push({
        OR: [{ providerId: { in: params.providerIds } }, { providerId: null }],
      });
    }
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.scheduleBlock.findMany({
        where: { AND: and },
        orderBy: [{ start: 'asc' }, { id: 'asc' }],
      });
      return rows.map(mapToEntity);
    });
  }

  findById(id: string): Promise<ScheduleBlock | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.scheduleBlock.findFirst({
        where: { id, deletedAt: null },
      });
      return row ? mapToEntity(row) : null;
    });
  }

  async create(input: CreateScheduleBlockRepoInput): Promise<ScheduleBlock> {
    const tenantId = this.tenantContext.requireTenantId();
    const row = await this.prisma.runWithTenant(async (tx) => {
      // DX-149: con el candado de la agenda, una cita creada a la vez ya se ve.
      await lockAgenda(tx, tenantId, blockLockScope(input));
      if (input.recheckAffected) {
        const total = await countAffectedIn(tx, input, input.start, input.end);
        if (total > 0) throw new AffectedAppointmentsRaceError(total);
      }
      return tx.scheduleBlock.create({
        data: {
          tenantId,
          providerId: input.providerId,
          locationId: input.locationId,
          start: input.start,
          end: input.end,
          kind: input.kind,
          allowsBooking: input.allowsBooking,
          note: input.note,
          reservedForTypeIds: input.reservedForTypeIds,
          releaseAtMinute: input.releaseAtMinute,
          createdById: input.createdById,
          updatedById: input.createdById,
        },
      });
    });
    return mapToEntity(row);
  }

  /**
   * Por `id` bajo RLS, solo si sigue vivo (DX-161): si otra petición lo retiró
   * entre la lectura del use-case y aquí, `null` y no se toca.
   */
  async update(
    id: string,
    patch: UpdateScheduleBlockRepoInput,
  ): Promise<ScheduleBlock | null> {
    const tenantId = this.tenantContext.requireTenantId();
    const row = await this.prisma.runWithTenant(async (tx) => {
      const current = await tx.scheduleBlock.findFirst({
        where: { id, deletedAt: null },
        select: { providerId: true, locationId: true, start: true, end: true },
      });
      if (!current) return null;
      // DX-149: con el candado de la agenda, una cita creada a la vez ya se ve.
      await lockAgenda(tx, tenantId, blockLockScope(current));
      if (patch.recheckAffected) {
        const total = await countAffectedIn(
          tx,
          current,
          patch.start ?? current.start,
          patch.end ?? current.end,
        );
        if (total > 0) throw new AffectedAppointmentsRaceError(total);
      }
      const { count } = await tx.scheduleBlock.updateMany({
        where: { id, deletedAt: null },
        data: {
          start: patch.start,
          end: patch.end,
          kind: patch.kind,
          allowsBooking: patch.allowsBooking,
          note: patch.note,
          reservedForTypeIds: patch.reservedForTypeIds,
          releaseAtMinute: patch.releaseAtMinute,
          updatedById: patch.updatedById,
        },
      });
      return count === 0
        ? null
        : tx.scheduleBlock.findUnique({ where: { id } });
    });
    return row ? mapToEntity(row) : null;
  }

  /**
   * Borrado lógico, solo si sigue vivo (DX-161): de dos borrados a la vez, el
   * segundo no pisa `updatedById` (la auditoría conserva al primer autor). `false`
   * si ya estaba retirado.
   */
  async softDelete(id: string, deletedById: string): Promise<boolean> {
    const { count } = await this.prisma.runWithTenant((tx) =>
      tx.scheduleBlock.updateMany({
        where: { id, deletedAt: null },
        data: { deletedAt: new Date(), updatedById: deletedById },
      }),
    );
    return count > 0;
  }

  findAffecting(query: AffectingBlocksQuery): Promise<AffectingBlocks> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // La misma resolución de sede que usa el alta de la cita (sede del
      // request o la de escritura de la sesión): validar contra los bloqueos de
      // una sede y escribir en otra sería una validación que miente.
      const locationId =
        query.locationId ?? (await this.tenantContext.writeLocationId(tx));
      const rows = await tx.scheduleBlock.findMany({
        where: {
          AND: [
            overlapping(query.start, query.end),
            affectingWhere(query.providerId, locationId),
          ],
        },
        orderBy: { start: 'asc' },
      });
      const zoneOf = await resolveLocationTimeZones(tx, tenantId, [locationId]);
      // G1-B: formato y reloj en crudo, solo si hay algo que pintar; los pide
      // quien pinta (I4).
      const regional =
        rows.length === 0
          ? null
          : await tx.location.findFirst({
              where: { id: locationId, tenantId },
              select: { locale: true, hourCycle: true },
            });
      const typeIds = [...new Set(rows.flatMap((r) => r.reservedForTypeIds))];
      return {
        locationId,
        timeZone: zoneOf(locationId),
        locale: regional?.locale ?? null,
        hourCycle: regional?.hourCycle ?? null,
        blocks: rows.map(mapToEntity),
        reservedTypes: await findTypeRefs(tx, tenantId, typeIds),
      };
    });
  }

  findAffectedAppointments(
    scope: ScheduleBlockScope & { start: Date; end: Date },
    limit: number,
  ): Promise<AffectedAppointmentsPage> {
    const where: Prisma.AppointmentWhereInput = {
      ...affectedAppointmentsWhere(scope),
      deletedAt: null,
      // DX-200: una cita en curso (paciente en la clínica) también se ve afectada.
      status: {
        in: [
          AppointmentStatus.SCHEDULED,
          AppointmentStatus.CONFIRMED,
          ...IN_CLINIC_STATUSES,
        ],
      },
      start: { lt: scope.end },
      end: { gt: scope.start },
    };
    return this.prisma.runWithTenant(async (tx) => {
      const [rows, total] = await Promise.all([
        tx.appointment.findMany({
          where,
          orderBy: [{ start: 'asc' }, { id: 'asc' }],
          take: limit,
          select: {
            id: true,
            locationId: true,
            providerId: true,
            start: true,
            end: true,
            status: true,
            patient: { select: { firstName: true, lastName: true } },
          },
        }),
        tx.appointment.count({ where }),
      ]);
      return {
        items: rows.map((r) => ({
          id: r.id,
          locationId: r.locationId,
          providerId: r.providerId,
          start: r.start,
          end: r.end,
          status: r.status,
          patientFirstName: r.patient.firstName,
          patientLastName: r.patient.lastName,
        })),
        total,
      };
    });
  }

  reservedContext(
    typeIds: readonly string[],
    locationIds: readonly string[],
  ): Promise<ReservedContext> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const zones = await loadLocationZones(tx, tenantId, locationIds);
      return {
        types: await findTypeRefs(tx, tenantId, typeIds),
        timeZones: zones.configured,
      };
    });
  }
  countAffectedInRanges(
    scope: ScheduleBlockScope,
    ranges: readonly { start: Date; end: Date }[],
  ): Promise<number> {
    return this.prisma.runWithTenant((tx) =>
      countAffectedInRangesTx(tx, scope, ranges),
    );
  }

  async createSeries(input: CreateSeriesRepoInput): Promise<ScheduleBlock[]> {
    const tenantId = this.tenantContext.requireTenantId();
    const seriesId = randomUUID();
    const rows = await this.prisma.runWithTenant(async (tx) => {
      // DX-149: con el candado de la agenda, una cita creada a la vez ya se ve.
      await lockAgenda(tx, tenantId, blockLockScope(input));
      if (input.recheckAffected) {
        const total = await countAffectedInRangesTx(tx, input, input.ranges);
        if (total > 0) throw new AffectedAppointmentsRaceError(total);
      }
      await tx.scheduleBlock.createMany({
        data: input.ranges.map((r) => ({
          tenantId,
          providerId: input.providerId,
          locationId: input.locationId,
          start: r.start,
          end: r.end,
          kind: ScheduleBlockKind.RESERVED,
          allowsBooking: false,
          note: input.note,
          reservedForTypeIds: input.reservedForTypeIds,
          releaseAtMinute: input.releaseAtMinute,
          seriesId,
          createdById: input.createdById,
          updatedById: input.createdById,
        })),
      });
      return tx.scheduleBlock.findMany({
        where: { seriesId, deletedAt: null },
        orderBy: [{ start: 'asc' }, { id: 'asc' }],
      });
    });
    return rows.map(mapToEntity);
  }

  listSeries(seriesId: string): Promise<ScheduleBlock[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.scheduleBlock.findMany({
        where: { seriesId, deletedAt: null },
        orderBy: [{ start: 'asc' }, { id: 'asc' }],
      });
      return rows.map(mapToEntity);
    });
  }

  async replaceSeries(
    seriesId: string,
    input: ReplaceSeriesRepoInput,
  ): Promise<ScheduleBlock[] | null> {
    const tenantId = this.tenantContext.requireTenantId();
    const rows = await this.prisma.runWithTenant(async (tx) => {
      const anchor = await tx.scheduleBlock.findFirst({
        where: { seriesId, deletedAt: null },
        select: { providerId: true, locationId: true },
      });
      if (!anchor) return null;
      await lockAgenda(tx, tenantId, blockLockScope(anchor));
      if (input.recheckAffected) {
        const total = await countAffectedInRangesTx(tx, anchor, input.ranges);
        if (total > 0) throw new AffectedAppointmentsRaceError(total);
      }
      if (input.retireIds.length > 0) {
        await tx.scheduleBlock.updateMany({
          where: { id: { in: input.retireIds }, seriesId, deletedAt: null },
          data: { deletedAt: new Date(), updatedById: input.updatedById },
        });
      }
      if (input.ranges.length > 0) {
        await tx.scheduleBlock.createMany({
          data: input.ranges.map((r) => ({
            tenantId,
            providerId: anchor.providerId,
            locationId: anchor.locationId,
            start: r.start,
            end: r.end,
            kind: ScheduleBlockKind.RESERVED,
            allowsBooking: false,
            note: input.note,
            reservedForTypeIds: input.reservedForTypeIds,
            releaseAtMinute: input.releaseAtMinute,
            seriesId,
            createdById: input.updatedById,
            updatedById: input.updatedById,
          })),
        });
      }
      return tx.scheduleBlock.findMany({
        where: { seriesId, deletedAt: null },
        orderBy: [{ start: 'asc' }, { id: 'asc' }],
      });
    });
    return rows ? rows.map(mapToEntity) : null;
  }

  async retireSeries(
    seriesId: string,
    ids: readonly string[],
    deletedById: string,
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const { count } = await this.prisma.runWithTenant((tx) =>
      tx.scheduleBlock.updateMany({
        where: { id: { in: [...ids] }, seriesId, deletedAt: null },
        data: { deletedAt: new Date(), updatedById: deletedById },
      }),
    );
    return count;
  }
}
