import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolveLocationTimeZones } from '../../../shared/locations/location-time-zone';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import {
  staffDisplayName,
  staffNameSelect,
} from '../../../shared/staff/staff-display-name';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { civilDateIn } from '../../../shared/time/civil-day';
import type {
  LinkPhotoOutcome,
  PhotoSeries,
  PhotoSeriesRepository,
} from '../domain/photo-series.repository';

const seriesInclude = (tenantId: string) =>
  ({
    createdBy: { select: staffNameSelect(tenantId) },
    voidedBy: { select: staffNameSelect(tenantId) },
    items: {
      where: { replacedAt: null },
      orderBy: { position: 'asc' },
      include: {
        linkedBy: { select: staffNameSelect(tenantId) },
        document: {
          select: { originalName: true, mimeType: true, voidedAt: true },
        },
      },
    },
  }) satisfies Prisma.PatientPhotoSeriesInclude;

type Row = Prisma.PatientPhotoSeriesGetPayload<{
  include: ReturnType<typeof seriesInclude>;
}>;

function mapRow(row: Row): PhotoSeries {
  return {
    id: row.id,
    patientId: row.patientId,
    locationId: row.locationId,
    template: row.template,
    takenOn: row.takenOn.toISOString().slice(0, 10),
    label: row.label,
    createdById: row.createdById,
    createdByName: staffDisplayName(row.createdBy),
    createdAt: row.createdAt,
    voidedAt: row.voidedAt,
    voidedByName: row.voidedBy ? staffDisplayName(row.voidedBy) : null,
    voidReason: row.voidReason,
    photos: row.items.map((item) => ({
      position: item.position,
      documentId: item.documentId,
      originalName: item.document.originalName,
      mimeType: item.document.mimeType,
      documentVoided: item.document.voidedAt !== null,
      linkedAt: item.linkedAt,
      linkedByName: staffDisplayName(item.linkedBy),
    })),
  };
}

/** Todo bajo `runWithTenant` (RLS FORCE): lo de otra clínica no existe. */
@Injectable()
export class PrismaPhotoSeriesRepository implements PhotoSeriesRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async listByPatient(patientId: string): Promise<PhotoSeries[]> {
    const include = seriesInclude(this.tenantContext.requireTenantId());
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.patientPhotoSeries.findMany({
        where: { patientId },
        orderBy: [{ takenOn: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        include,
      }),
    );
    return rows.map(mapRow);
  }

  async findById(patientId: string, id: string): Promise<PhotoSeries | null> {
    const include = seriesInclude(this.tenantContext.requireTenantId());
    const row = await this.prisma.runWithTenant((tx) =>
      tx.patientPhotoSeries.findFirst({ where: { id, patientId }, include }),
    );
    return row ? mapRow(row) : null;
  }

  writeLocation(now: Date): Promise<{ locationId: string; today: string }> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const locationId = await this.tenantContext.writeLocationId(tx);
      const zoneOf = await resolveLocationTimeZones(tx, tenantId, [locationId]);
      return { locationId, today: civilDateIn(now, zoneOf(locationId)) };
    });
  }

  async create(
    input: Parameters<PhotoSeriesRepository['create']>[0],
  ): Promise<string> {
    const tenantId = this.tenantContext.requireTenantId();
    const { takenOn, ...rest } = input;
    const row = await this.prisma.runWithTenant((tx) =>
      tx.patientPhotoSeries.create({
        data: {
          ...rest,
          tenantId,
          takenOn: new Date(`${takenOn}T00:00:00.000Z`),
        },
        select: { id: true },
      }),
    );
    return row.id;
  }

  linkPhoto(
    input: Parameters<PhotoSeriesRepository['linkPhoto']>[0],
  ): Promise<LinkPhotoOutcome> {
    const { patientId, seriesId, position, documentId, userId } = input;
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // La fila de la serie serializa enlaces y anulación. El documento
      // también se bloquea: anularlo a la vez espera a este enlace.
      const [series] = await tx.$queryRaw<{ voidedAt: Date | null }[]>`
        SELECT "voidedAt" FROM "patient_photo_series"
         WHERE "id" = ${seriesId}::uuid AND "patientId" = ${patientId}::uuid
         FOR UPDATE`;
      if (!series) return 'SERIES_NOT_FOUND';
      if (series.voidedAt) return 'SERIES_VOIDED';
      const [doc] = await tx.$queryRaw<
        { category: string; mimeType: string; voidedAt: Date | null }[]
      >`
        SELECT "category"::text AS "category", "mimeType", "voidedAt"
          FROM "patient_documents"
         WHERE "id" = ${documentId}::uuid AND "patientId" = ${patientId}::uuid
         FOR UPDATE`;
      if (!doc) return 'DOCUMENT_NOT_FOUND';
      if (doc.category !== 'PHOTO' || !doc.mimeType.startsWith('image/')) {
        return 'NOT_A_PHOTO';
      }
      if (doc.voidedAt) return 'DOCUMENT_VOIDED';

      const live = await tx.patientPhotoSeriesItem.findMany({
        where: { seriesId, replacedAt: null },
        select: { id: true, position: true, documentId: true },
      });
      const same = live.find((item) => item.documentId === documentId);
      if (same) {
        return same.position === position ? 'UNCHANGED' : 'IN_ANOTHER_SLOT';
      }
      const previous = live.find((item) => item.position === position);
      if (previous) {
        await tx.patientPhotoSeriesItem.update({
          where: { id: previous.id },
          data: { replacedAt: new Date(), replacedById: userId },
        });
      }
      await tx.patientPhotoSeriesItem.create({
        data: { tenantId, seriesId, position, documentId, linkedById: userId },
      });
      return previous ? 'REPLACED' : 'LINKED';
    });
  }

  async void(id: string, userId: string, reason: string): Promise<boolean> {
    const { count } = await this.prisma.runWithTenant((tx) =>
      tx.patientPhotoSeries.updateMany({
        where: { id, voidedAt: null },
        data: { voidedAt: new Date(), voidedById: userId, voidReason: reason },
      }),
    );
    return count === 1;
  }
}
