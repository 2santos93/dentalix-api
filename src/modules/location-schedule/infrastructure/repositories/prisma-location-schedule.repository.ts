import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { requireLocationTimeZone } from '../../../../shared/locations/location-time-zone';
import {
  LocationHolidays,
  LocationScheduleRepository,
  ReplaceScheduleInput,
} from '../../domain/ports/location-schedule-repository.port';
import type { LocationFormatSource } from '../../../../shared/locations/location-regional';
import { BusinessHours } from '../../application/business-hours';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { writeAuditEvent } from '../../../audit/infrastructure/prisma-audit-event.repository';
import { locationScheduleAuditEvent } from '../../domain/location-schedule-audit';

/// Los tramos se retiran en blando (ver `LocationScheduleRange` en el esquema),
/// así que la tabla acumula los horarios anteriores. Toda lectura pide SOLO los
/// vivos: sin este filtro el horario de la sede sería la unión de todo lo que
/// alguna vez estuvo configurado.
const LIVE_RANGES = {
  ranges: { where: { deletedAt: null }, orderBy: { weekday: 'asc' } },
} as const satisfies Prisma.LocationScheduleInclude;

type ScheduleWithRanges = Prisma.LocationScheduleGetPayload<{
  include: typeof LIVE_RANGES;
}>;

/// G1 (R4): la zona del horario es la de su sede (`Location.timeZone`).
function mapToBusinessHours(
  row: ScheduleWithRanges,
  timeZone: string,
): BusinessHours {
  return {
    timezone: timeZone,
    ranges: row.ranges.map((r) => ({
      weekday: r.weekday,
      startMinute: r.startMinute,
      endMinute: r.endMinute,
    })),
  };
}

@Injectable()
export class PrismaLocationScheduleRepository implements LocationScheduleRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /** Zona de la sede (`Location.timeZone`) o 409 `LOCATION_TIMEZONE_REQUIRED`. */
  private async locationTimeZone(
    tx: Prisma.TransactionClient,
    tenantId: string,
    locationId: string,
  ): Promise<string> {
    const location = await tx.location.findFirst({
      where: { id: locationId, tenantId },
      select: { id: true, timeZone: true },
    });
    return requireLocationTimeZone(
      location ?? { id: locationId, timeZone: null },
    );
  }

  private async scheduleOf(
    tx: Prisma.TransactionClient,
    tenantId: string,
    locationId: string,
  ): Promise<BusinessHours | null> {
    const row = await tx.locationSchedule.findFirst({
      where: { tenantId, locationId, deletedAt: null },
      include: LIVE_RANGES,
    });
    if (!row) return null;
    return mapToBusinessHours(
      row,
      await this.locationTimeZone(tx, tenantId, locationId),
    );
  }

  async findByLocation(locationId: string): Promise<BusinessHours | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) =>
      this.scheduleOf(tx, tenantId, locationId),
    );
  }

  async findForCurrentLocation(): Promise<BusinessHours | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // DX-089: la sede del request o la de escritura de la sesión (la
      // principal sin restricción): la misma en la que se agenda.
      const locationId = await this.tenantContext.writeLocationId(tx);
      return this.scheduleOf(tx, tenantId, locationId);
    });
  }

  async formatSourceOf(locationId?: string): Promise<LocationFormatSource> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const id = locationId ?? (await this.tenantContext.writeLocationId(tx));
      const location = await tx.location.findFirst({
        where: { id, tenantId },
        select: { id: true, locale: true, hourCycle: true },
      });
      // Sede que no existe: sin formato (409 al formatear), nunca otro.
      return location ?? { id, locale: null, hourCycle: null };
    });
  }

  async holidaysOf(locationId?: string): Promise<LocationHolidays> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const id = locationId ?? (await this.tenantContext.writeLocationId(tx));
      const rows = await tx.locationHoliday.findMany({
        where: { tenantId, locationId: id, deletedAt: null },
        select: { date: true, name: true, recurring: true },
      });
      if (rows.length === 0) return { timeZone: null, holidays: [] };
      return {
        timeZone: await this.locationTimeZone(tx, tenantId, id),
        // `@db.Date` llega como medianoche UTC: su día es el de la fila.
        holidays: rows.map((r) => ({
          date: r.date.toISOString().slice(0, 10),
          name: r.name,
          recurring: r.recurring,
        })),
      };
    });
  }

  async replaceForCurrentLocation(
    input: ReplaceScheduleInput,
    audit: AuditRequestContext,
  ): Promise<BusinessHours> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // DX-089: la sede del request o la de escritura de la sesión (la
      // principal sin restricción): la misma en la que se agenda.
      const locationId = await this.tenantContext.writeLocationId(tx);
      // FOR NO KEY UPDATE: choca con el FOR UPDATE de un cambio de zona en curso
      // (PATCH /locations/:id), así que aquí se lee la zona ya confirmada.
      // DX-360: y con otro reemplazo del horario de la misma sede, que espera:
      // el antes de su evento es la semana que deja este.
      const [location] = await tx.$queryRaw<{ id: string; timeZone: string }[]>`
        SELECT l."id", l."timeZone"
          FROM "locations" l
         WHERE l."id" = ${locationId}::uuid AND l."tenantId" = ${tenantId}::uuid
           FOR NO KEY UPDATE`;
      const timeZone = requireLocationTimeZone(
        location ?? { id: locationId, timeZone: null },
      );

      // Upsert manual (no `upsert`) porque la clave única es (tenantId,
      // locationId) y el tenantId lo pone el servidor, no el cliente.
      const existing = await tx.locationSchedule.findFirst({
        where: { locationId, deletedAt: null },
        select: { id: true, ...LIVE_RANGES },
      });
      const scheduleId = existing
        ? existing.id
        : (
            await tx.locationSchedule.create({
              data: { tenantId, locationId },
              select: { id: true },
            })
          ).id;

      if (existing) {
        // Reemplazo completo de la semana: los tramos viejos se RETIRAN (borrado
        // blando) y se insertan los nuevos, todo en la misma transacción. No se
        // borran de verdad — así el horario que regía en cualquier fecha pasada
        // sigue siendo reconstruible.
        await tx.locationScheduleRange.updateMany({
          where: { scheduleId, deletedAt: null },
          data: { deletedAt: new Date() },
        });
      }

      if (input.ranges.length > 0) {
        await tx.locationScheduleRange.createMany({
          data: input.ranges.map((r) => ({
            tenantId,
            scheduleId,
            weekday: r.weekday,
            startMinute: r.startMinute,
            endMinute: r.endMinute,
          })),
        });
      }

      const saved = mapToBusinessHours(
        await tx.locationSchedule.findFirstOrThrow({
          where: { id: scheduleId },
          include: LIVE_RANGES,
        }),
        timeZone,
      );
      const event = locationScheduleAuditEvent(
        audit,
        locationId,
        existing?.ranges ?? [],
        saved.ranges,
      );
      if (event) await writeAuditEvent(tx, event);
      return saved;
    });
  }
}
