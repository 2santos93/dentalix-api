import { Injectable } from '@nestjs/common';
import { Prisma, type ContactChannel } from '@prisma/client';
import { locationTimeZoneRequired } from '../../../shared/locations/location-time-zone';
import { lockRow } from '../../../shared/prisma/lock-row';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { civilDateIn, isValidTimeZone } from '../../../shared/time/civil-day';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { writeAuditEvent } from '../../audit/infrastructure/prisma-audit-event.repository';
import {
  loadMajorityReview,
  loadNoticeResponsibles,
  loadTenantMajorityAge,
} from '../../patients/infrastructure/notices/notice-context';
import { uuidV7 } from '../../weekly-digest/domain/uuid-v7';
import {
  RecallNoticeQuotaExceededError,
  type LocationRecallNoticeSettingsView,
  type NoticeSweepLocation,
  type RecallNoticeRepository,
  type RecallNoticeSnapshot,
  type RecordRecallNoticeInput,
  type RecordRecallNoticeResult,
} from '../domain/ports/recall-notice-repository.port';
import { NOTICE_TOO_LATE_AFTER_DAYS } from '../domain/recall-notice-schedule';
import {
  RECALL_NOTICE_DEFAULTS,
  recallNoticeSettingsAuditEvent,
  type RecallNoticeSettingsValues,
} from '../domain/recall-notice-settings';
import { lockRecallCycles } from './recall-attempt-write';

type Tx = Prisma.TransactionClient;

/** Recalls por sede y pasada; el resto entra en la siguiente. */
const SWEEP_BATCH = 500;

const SETTINGS_SELECT = {
  enabled: true,
  daysBefore: true,
  repeatEveryDays: true,
  maxNotices: true,
  maxMonthsOverdue: true,
  sendFromHour: true,
  sendUntilHour: true,
} as const;

const civilOf = (date: Date): string => date.toISOString().slice(0, 10);

function valuesOf(row: RecallNoticeSettingsValues): RecallNoticeSettingsValues {
  return {
    enabled: row.enabled,
    daysBefore: row.daysBefore,
    repeatEveryDays: row.repeatEveryDays,
    maxNotices: row.maxNotices,
    maxMonthsOverdue: row.maxMonthsOverdue,
    sendFromHour: row.sendFromHour,
    sendUntilHour: row.sendUntilHour,
  };
}

/**
 * Cita futura (o en curso) del tipo de cita del recall; si el tipo de recall
 * no tiene uno enlazado, cualquiera. `pr` y `ty` son el recall y su tipo.
 */
const hasUpcoming = (now: Date) => Prisma.sql`EXISTS (
  SELECT 1 FROM "appointments" a
   WHERE a."tenantId" = pr."tenantId"
     AND a."patientId" = pr."patientId"
     AND a."deletedAt" IS NULL
     -- El predicado del índice parcial, literal (ver recallDueSql).
     AND a."status" IN ('SCHEDULED', 'CONFIRMED', 'ARRIVED', 'IN_CHAIR', 'READY_FOR_CHECKOUT')
     AND (a."status" NOT IN ('SCHEDULED', 'CONFIRMED') OR a."start" > ${now})
     AND (ty."appointmentTypeId" IS NULL
       OR a."appointmentTypeId" = ty."appointmentTypeId"))`;

interface SnapshotRow {
  recallId: string;
  patientId: string;
  dueAt: Date;
  active: boolean;
  disabledUntil: Date | null;
  skipUntil: Date | null;
  hasUpcoming: boolean;
  firstName: string;
  birthDate: Date | null;
  email: string | null;
  emergencyContactName: string | null;
  phone: string | null;
  preferredLanguage: string | null;
  contactChannel: ContactChannel;
  reminderOptOutAt: Date | null;
  patientArchived: boolean;
  consentRevoked: boolean;
  locationId: string;
  timeZone: string | null;
  locationPhone: string | null;
  defaultPhoneRegion: string | null;
  clinicName: string;
  onlineAppointmentTypeId: string | null;
}

/**
 * Avisos automáticos de recall (DX-391) bajo RLS: ajustes por sede, los
 * candidatos del barrido y el registro de cada etapa (UNIQUE por recall,
 * vencimiento y etapa).
 */
@Injectable()
export class PrismaRecallNoticeRepository implements RecallNoticeRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  // ---------------------------------------------------------------------------
  // Ajustes
  // ---------------------------------------------------------------------------

  listSettings(): Promise<LocationRecallNoticeSettingsView[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const locations = await tx.location.findMany({
        where: { deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          recallNoticeSettings: {
            select: { ...SETTINGS_SELECT, updatedAt: true },
          },
        },
      });
      return locations.map((l) => {
        const s = l.recallNoticeSettings[0];
        return {
          locationId: l.id,
          locationName: l.name,
          ...(s ? valuesOf(s) : RECALL_NOTICE_DEFAULTS),
          updatedAt: s?.updatedAt ?? null,
        };
      });
    });
  }

  saveSettings(
    locationId: string,
    input: RecallNoticeSettingsValues,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<LocationRecallNoticeSettingsView | null> {
    const tenantId = this.tenantContext.getTenantId();
    if (!tenantId) throw new Error('No tenant in context');
    return this.prisma.runWithTenant(async (tx) => {
      // La sede bloqueada serializa dos guardados a la vez: el antes de cada
      // evento es el después del anterior (DX-360).
      if (!(await lockRow(tx, 'locations', locationId, 'NO KEY UPDATE'))) {
        return null;
      }
      const location = await tx.location.findFirst({
        where: { id: locationId, deletedAt: null },
        select: {
          name: true,
          timeZone: true,
          recallNoticeSettings: { select: SETTINGS_SELECT },
        },
      });
      if (!location) return null;
      // Sin zona no hay «hoy» ni franja: no se activa (409 con código).
      if (
        input.enabled &&
        !(location.timeZone && isValidTimeZone(location.timeZone))
      ) {
        throw locationTimeZoneRequired(locationId);
      }
      const current = location.recallNoticeSettings[0];
      const data = { ...valuesOf(input), updatedById: audit.actor.userId };
      const saved = await tx.locationRecallNoticeSettings.upsert({
        where: { tenantId_locationId: { tenantId, locationId } },
        create: { id: uuidV7(now.getTime()), tenantId, locationId, ...data },
        update: data,
        select: { ...SETTINGS_SELECT, updatedAt: true },
      });
      const event = recallNoticeSettingsAuditEvent(
        audit,
        locationId,
        current ? valuesOf(current) : RECALL_NOTICE_DEFAULTS,
        valuesOf(saved),
      );
      if (event) await writeAuditEvent(tx, event);
      return {
        locationId,
        locationName: location.name,
        ...valuesOf(saved),
        updatedAt: saved.updatedAt,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Barrido
  // ---------------------------------------------------------------------------

  async dbNow(): Promise<Date> {
    const [row] = await this.prisma.$queryRaw<{ now: Date }[]>`
      SELECT pg_catalog.clock_timestamp() AS "now"`;
    return row.now;
  }

  async tenantIds(): Promise<string[]> {
    const rows = await this.prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => r.id);
  }

  sweepLocations(tenantId: string): Promise<NoticeSweepLocation[]> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      const rows = await tx.locationRecallNoticeSettings.findMany({
        where: { tenantId, enabled: true, location: { deletedAt: null } },
        select: {
          ...SETTINGS_SELECT,
          locationId: true,
          location: { select: { timeZone: true } },
        },
        orderBy: { locationId: 'asc' },
      });
      return rows.flatMap((r) => {
        const { timeZone } = r.location;
        return timeZone && isValidTimeZone(timeZone)
          ? [{ locationId: r.locationId, timeZone, settings: valuesOf(r) }]
          : [];
      });
    });
  }

  /**
   * La misma regla que `decideRecallNotice`, en SQL y sin la franja: solo
   * acota a quién se mira; quien decide es la función, con lo releído.
   */
  candidates(
    tenantId: string,
    location: NoticeSweepLocation,
    now: Date,
  ): Promise<string[]> {
    const { settings } = location;
    const today = Prisma.sql`${civilDateIn(now, location.timeZone)}::date`;
    const months = Prisma.sql`make_interval(months => ${settings.maxMonthsOverdue}::int)`;
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        WITH due AS (
          SELECT pr."id", pr."tenantId", pr."patientId", pr."recallTypeId",
                 pr."dueAt",
                 CASE WHEN pr."dueAt" > ${today} THEN 0
                      ELSE 1 + (${today} - pr."dueAt") / ${settings.repeatEveryDays}::int
                 END AS "stage"
            FROM "patient_recalls" pr
           WHERE pr."tenantId" = ${tenantId}::uuid
             AND pr."active"
             AND pr."dueAt" <= ${today} + ${settings.daysBefore}::int
             -- Cota del índice (el recorte de fin de mes mueve ≤ 3 días).
             AND pr."dueAt" >= (${today} - ${months})::date - 3
             AND (pr."dueAt" + ${months})::date >= ${today}
             AND coalesce(pr."visitLocationId", pr."locationId") = ${location.locationId}::uuid
             AND (pr."disabledUntil" IS NULL OR pr."disabledUntil" <= ${today})
             AND NOT (pr."cycleDueAt" = pr."dueAt" AND pr."skipUntil" > ${today}) IS TRUE
        ),
        pr AS (
          SELECT due.*,
                 CASE WHEN due."stage" = 0
                      THEN due."dueAt" - ${settings.daysBefore}::int
                      ELSE due."dueAt" + (due."stage" - 1) * ${settings.repeatEveryDays}::int
                 END AS "stageDay"
            FROM due
        )
        SELECT pr."id"
          FROM pr
          JOIN "recall_types" ty
            ON ty."tenantId" = pr."tenantId" AND ty."id" = pr."recallTypeId"
           AND ty."deletedAt" IS NULL
          JOIN "patients" pa
            ON pa."tenantId" = pr."tenantId" AND pa."id" = pr."patientId"
           AND pa."deletedAt" IS NULL
         WHERE ${today} - pr."stageDay" <= ${NOTICE_TOO_LATE_AFTER_DAYS}::int
           AND NOT EXISTS (
             SELECT 1 FROM "recall_notices" n
              WHERE n."tenantId" = pr."tenantId" AND n."recallId" = pr."id"
                AND n."dueAt" = pr."dueAt" AND n."stage" >= pr."stage")
           AND (
             SELECT count(*) FROM "recall_notices" n
              WHERE n."tenantId" = pr."tenantId" AND n."recallId" = pr."id"
                AND n."dueAt" = pr."dueAt" AND n."status" <> 'SKIPPED'
           ) < ${settings.maxNotices}::int
           AND NOT ${hasUpcoming(now)}
         ORDER BY pr."stageDay", pr."id"
         LIMIT ${SWEEP_BATCH}`;
      return rows.map((r) => r.id);
    });
  }

  snapshot(
    tenantId: string,
    recallId: string,
    now: Date,
  ): Promise<RecallNoticeSnapshot | null> {
    return this.prisma.runWithTenant(tenantId, (tx) =>
      this.loadSnapshot(tx, tenantId, recallId, now),
    );
  }

  private async loadSnapshot(
    tx: Tx,
    tenantId: string,
    recallId: string,
    now: Date,
  ): Promise<RecallNoticeSnapshot | null> {
    const [r] = await tx.$queryRaw<SnapshotRow[]>`
      SELECT pr."id" AS "recallId", pr."patientId", pr."dueAt",
             (pr."active" AND ty."deletedAt" IS NULL) AS "active",
             pr."disabledUntil",
             CASE WHEN pr."cycleDueAt" = pr."dueAt" THEN pr."skipUntil" END AS "skipUntil",
             ${hasUpcoming(now)} AS "hasUpcoming",
             pa."firstName", pa."birthDate", pa."email",
             pa."emergencyContactName", pa."phone", pa."preferredLanguage",
             pa."contactChannel"::text AS "contactChannel",
             pa."reminderOptOutAt",
             (pa."deletedAt" IS NOT NULL) AS "patientArchived",
             -- DX-037: rige la última fila del consentimiento GENERAL.
             coalesce((
               SELECT NOT c."granted" FROM "data_processing_consents" c
                WHERE c."tenantId" = pa."tenantId"
                  AND c."patientId" = pa."id" AND c."scope" = 'GENERAL'
                ORDER BY c."recordedAt" DESC, c."id" DESC
                LIMIT 1), false) AS "consentRevoked",
             lo."id" AS "locationId", lo."timeZone",
             lo."phone" AS "locationPhone", lo."defaultPhoneRegion",
             te."name" AS "clinicName",
             -- Lo mismo que ofrece la página /reservar (DX-016).
             (SELECT o."appointmentTypeId"
                FROM "appointment_type_online_settings" o
                JOIN "online_booking_settings" os
                  ON os."tenantId" = o."tenantId" AND os."enabled"
                JOIN "appointment_types" t
                  ON t."tenantId" = o."tenantId" AND t."id" = o."appointmentTypeId"
                 AND t."active" AND t."deletedAt" IS NULL
               WHERE o."tenantId" = ty."tenantId"
                 AND o."appointmentTypeId" = ty."appointmentTypeId"
                 AND o."visibleOnline"
                 AND lo."isActive"
                 AND (cardinality(o."locationIds") = 0
                   OR lo."id" = ANY (o."locationIds"))
             ) AS "onlineAppointmentTypeId"
        FROM "patient_recalls" pr
        JOIN "recall_types" ty
          ON ty."tenantId" = pr."tenantId" AND ty."id" = pr."recallTypeId"
        JOIN "patients" pa
          ON pa."tenantId" = pr."tenantId" AND pa."id" = pr."patientId"
        JOIN "locations" lo
          ON lo."tenantId" = pr."tenantId"
         AND lo."id" = coalesce(pr."visitLocationId", pr."locationId")
         AND lo."deletedAt" IS NULL
        JOIN "tenants" te ON te."id" = pr."tenantId"
       WHERE pr."tenantId" = ${tenantId}::uuid
         AND pr."id" = ${recallId}::uuid`;
    // Sin zona válida no hay «hoy» de la sede.
    if (!r?.timeZone || !isValidTimeZone(r.timeZone)) return null;
    const settings = await tx.locationRecallNoticeSettings.findFirst({
      where: { tenantId, locationId: r.locationId },
      select: SETTINGS_SELECT,
    });
    const recorded = await tx.recallNotice.findMany({
      where: { tenantId, recallId, dueAt: r.dueAt },
      select: { stage: true, status: true },
      orderBy: { stage: 'asc' },
    });
    const other = await tx.recallNotice.findFirst({
      where: {
        tenantId,
        patientId: r.patientId,
        status: { not: 'SKIPPED' },
        NOT: { recallId, dueAt: r.dueAt },
      },
      orderBy: { decidedAt: 'desc' },
      select: { decidedAt: true },
    });
    return {
      recallId: r.recallId,
      patientId: r.patientId,
      clinicName: r.clinicName,
      location: {
        id: r.locationId,
        timeZone: r.timeZone,
        phone: r.locationPhone,
        defaultPhoneRegion: r.defaultPhoneRegion,
      },
      settings: settings ? valuesOf(settings) : null,
      facts: {
        dueAt: civilOf(r.dueAt),
        active: r.active,
        disabledUntil: r.disabledUntil ? civilOf(r.disabledUntil) : null,
        skipUntil: r.skipUntil ? civilOf(r.skipUntil) : null,
        patientArchived: r.patientArchived,
        hasUpcomingAppointment: r.hasUpcoming,
        recorded,
        otherNoticeAt: other?.decidedAt ?? null,
      },
      contact: {
        contactChannel: r.contactChannel,
        reminderOptOutAt: r.reminderOptOutAt,
        consentRevoked: r.consentRevoked,
      },
      patient: {
        firstName: r.firstName,
        birthDate: r.birthDate,
        email: r.email,
        emergencyContactName: r.emergencyContactName,
        phone: r.phone,
        preferredLanguage: r.preferredLanguage,
      },
      responsibles: await loadNoticeResponsibles(tx, r.patientId),
      majorityReview: await loadMajorityReview(tx, r.patientId),
      majorityAge: await loadTenantMajorityAge(tx, tenantId),
      onlineAppointmentTypeId: r.onlineAppointmentTypeId,
    };
  }

  record(
    tenantId: string,
    input: RecordRecallNoticeInput,
  ): Promise<RecordRecallNoticeResult> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      // El paciente y luego el recall, bloqueados (orden de DX-465): dos
      // recalls suyos a la vez no mandan los dos (RECENT_NOTICE), y ni un
      // «Rechaza» ni la baja se cruzan con el envío.
      const locked = await lockRecallCycles(tx, tenantId, [input.recallId]);
      if (!locked.has(input.recallId)) return 'CHANGED';
      const snapshot = await this.loadSnapshot(
        tx,
        tenantId,
        input.recallId,
        input.now,
      );
      if (!snapshot) return 'CHANGED';
      if (snapshot.facts.recorded.some((n) => n.stage >= input.stage)) {
        return 'ALREADY_DONE';
      }
      if (!input.stillHolds(snapshot)) return 'CHANGED';

      const { notice } = input;
      const base = {
        id: input.id,
        tenantId,
        recallId: input.recallId,
        patientId: snapshot.patientId,
        locationId: snapshot.location.id,
        dueAt: new Date(`${snapshot.facts.dueAt}T00:00:00.000Z`),
        stage: input.stage,
        decidedAt: input.now,
      };
      if (notice.status !== 'SENT') {
        await tx.recallNotice.create({
          data: { ...base, ...notice },
          select: { id: true },
        });
        return 'DONE';
      }

      // El cupo propio, contado bajo un candado por clínica: los avisos no
      // gastan los correos del personal.
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${`dx391-notice-quota:${tenantId}`}, 0))`;
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS "n" FROM "email_outbox"
         WHERE "tenantId" = ${tenantId}::uuid
           AND "template" = 'recall-notice'
           AND "createdAt" >= (pg_catalog.now() AT TIME ZONE 'UTC') - interval '24 hours'`;
      if (n >= notice.dailyCap) throw new RecallNoticeQuotaExceededError();

      await tx.reminderOptOutLink.create({
        data: {
          tenantId,
          patientId: snapshot.patientId,
          tokenHash: notice.optOut.tokenHash,
          createdAt: input.now,
          expiresAt: notice.optOut.expiresAt,
        },
        select: { id: true },
      });
      if (notice.bookingLink) {
        await tx.recallBookingLink.create({
          data: {
            id: uuidV7(input.now.getTime()),
            tenantId,
            patientId: snapshot.patientId,
            recallId: input.recallId,
            locationId: snapshot.location.id,
            createdAt: input.now,
            ...notice.bookingLink,
          },
          select: { id: true },
        });
      }
      // En el historial del recall, sin tocar el ciclo de intentos: no es una
      // gestión de recepción (ni lo oculta de la lista ni gasta su tope).
      await tx.recallContact.create({
        data: {
          tenantId,
          recallId: input.recallId,
          patientId: snapshot.patientId,
          locationId: snapshot.location.id,
          channel: 'EMAIL',
          outcome: 'NOTICE_SENT',
          authorId: null,
        },
        select: { id: true },
      });
      // El email AL FINAL: si el tope no deja, se deshace todo.
      const { id: emailOutboxId } = await notice.insertEmail(tx);
      await tx.recallNotice.create({
        data: {
          ...base,
          status: 'SENT',
          recipientMasked: notice.recipientMasked,
          language: notice.language,
          emailOutboxId,
        },
        select: { id: true },
      });
      return 'DONE';
    });
  }
}
