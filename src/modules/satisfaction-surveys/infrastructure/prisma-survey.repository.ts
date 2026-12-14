import { Injectable } from '@nestjs/common';
import { ClinicRole, Prisma } from '@prisma/client';
import { whatsAppDigits } from '../../../shared/phone/phone-number';
import { lockRow } from '../../../shared/prisma/lock-row';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { locationTimeZoneRequired } from '../../../shared/locations/location-time-zone';
import { staffDisplayNameSql } from '../../../shared/staff/staff-display-name';
import type { AllowedLocations } from '../../../shared/tenancy/location-access';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { civilDateIn, isValidTimeZone } from '../../../shared/time/civil-day';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { writeAuditEvent } from '../../audit/infrastructure/prisma-audit-event.repository';
import type { MessageText } from '../../message-templates/domain/message-catalog';
import {
  loadMajorityReview,
  loadNoticeResponsibles,
  loadTenantMajorityAge,
} from '../../patients/infrastructure/notices/notice-context';
import { uuidV7 } from '../../weekly-digest/domain/uuid-v7';
import type {
  AppointmentSurveyView,
  LocationSurveySettingsView,
  PublicSurveyView,
  RecordDispatchInput,
  RecordDispatchResult,
  ReportLocation,
  RespondResult,
  SurveyCandidateFacts,
  SurveyCounts,
  SurveyReportQuery,
  SurveyReportRows,
  SurveyRepository,
  SweepCandidate,
  SweepLocation,
} from '../domain/ports/survey-repository.port';
import { withinMinInterval } from '../domain/survey-rules';
import {
  DEFAULT_SURVEY_SETTINGS,
  normalizeReviewUrl,
  surveySettingsAuditEvent,
  type SurveySettingsInput,
  type SurveySettingsSnapshot,
} from '../domain/survey-settings';

/** Comentarios que trae el informe (los más recientes). */
export const SURVEY_REPORT_MAX_COMMENTS = 200;

const SETTINGS_SELECT = {
  enabled: true,
  emailEnabled: true,
  whatsappEnabled: true,
  delayHours: true,
  minIntervalDays: true,
  sendFromHour: true,
  sendUntilHour: true,
  reviewUrl: true,
  enabledAt: true,
  updatedAt: true,
} as const;

function snapshotOf(row: {
  enabled: boolean;
  emailEnabled: boolean;
  whatsappEnabled: boolean;
  delayHours: number;
  minIntervalDays: number;
  sendFromHour: number;
  sendUntilHour: number;
  reviewUrl: string | null;
}): SurveySettingsSnapshot {
  return {
    enabled: row.enabled,
    emailEnabled: row.emailEnabled,
    whatsappEnabled: row.whatsappEnabled,
    delayHours: row.delayHours,
    minIntervalDays: row.minIntervalDays,
    sendFromHour: row.sendFromHour,
    sendUntilHour: row.sendUntilHour,
    reviewUrl: row.reviewUrl,
  };
}

const asLanguage = (value: string | null): 'es' | 'en' | null =>
  value === 'es' || value === 'en' ? value : null;

/** Los textos de la clínica del wa.me de la encuesta (DX-565), por idioma. */
async function whatsappTextsOf(
  tx: Prisma.TransactionClient,
  tenantId: string,
): Promise<Partial<Record<'es' | 'en', MessageText | null>>> {
  const rows = await tx.messageTemplate.findMany({
    where: { tenantId, key: 'satisfaction-survey', channel: 'WHATSAPP' },
    select: { language: true, subject: true, body: true },
  });
  const out: Partial<Record<'es' | 'en', MessageText | null>> = {};
  for (const r of rows) {
    const language = asLanguage(r.language);
    if (language) out[language] = { subject: r.subject, body: r.body };
  }
  return out;
}

/** DX-037: rige la última fila del consentimiento GENERAL; sin filas no bloquea. */
const CONSENT_REVOKED = (tenantId: string) => Prisma.sql`coalesce((
  SELECT NOT c."granted" FROM "data_processing_consents" c
   WHERE c."tenantId" = ${tenantId}::uuid
     AND c."patientId" = pa."id" AND c."scope" = 'GENERAL'
   ORDER BY c."recordedAt" DESC, c."id" DESC
   LIMIT 1), false)`;

const zero = (): SurveyCounts => ({
  sent: 0,
  answered: 0,
  promoters: 0,
  passives: 0,
  detractors: 0,
});

/**
 * Encuesta de satisfacción (DX-171) bajo RLS: ajustes por sede, el barrido
 * (un envío por cita, UNIQUE), el panel de la cita, la página pública (una
 * respuesta por envío y la tarea «Detractor») y el informe.
 */
@Injectable()
export class PrismaSurveyRepository implements SurveyRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  private tenantId(): string {
    const tenantId = this.tenantContext.getTenantId();
    if (!tenantId) throw new Error('No tenant in context');
    return tenantId;
  }

  // ---------------------------------------------------------------------------
  // Ajustes
  // ---------------------------------------------------------------------------

  listSettings(): Promise<LocationSurveySettingsView[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const locations = await tx.location.findMany({
        where: { deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          satisfactionSurveySettings: { select: SETTINGS_SELECT },
        },
      });
      return locations.map((l) => {
        const s = l.satisfactionSurveySettings[0];
        return {
          locationId: l.id,
          locationName: l.name,
          ...(s ? snapshotOf(s) : DEFAULT_SURVEY_SETTINGS),
          updatedAt: s?.updatedAt ?? null,
        };
      });
    });
  }

  saveSettings(
    locationId: string,
    input: SurveySettingsInput,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<LocationSurveySettingsView | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // Bajo RLS una sede de otra clínica no existe. La sede bloqueada
      // serializa dos guardados a la vez: el antes de cada evento es el
      // después del anterior (DX-360).
      if (!(await lockRow(tx, 'locations', locationId, 'NO KEY UPDATE'))) {
        return null;
      }
      const location = await tx.location.findFirst({
        where: { id: locationId, deletedAt: null },
        select: {
          id: true,
          name: true,
          timeZone: true,
          satisfactionSurveySettings: { select: SETTINGS_SELECT },
        },
      });
      if (!location) return null;
      // Sin zona no hay franja: no se activa (409 con código).
      if (
        input.enabled &&
        !(location.timeZone && isValidTimeZone(location.timeZone))
      ) {
        throw locationTimeZoneRequired(locationId);
      }
      const current = location.satisfactionSurveySettings[0];
      const before = current ? snapshotOf(current) : DEFAULT_SURVEY_SETTINGS;
      const data = {
        enabled: input.enabled,
        emailEnabled: input.emailEnabled,
        whatsappEnabled: input.whatsappEnabled,
        delayHours: input.delayHours,
        minIntervalDays: input.minIntervalDays,
        sendFromHour: input.sendFromHour,
        sendUntilHour: input.sendUntilHour,
        reviewUrl: normalizeReviewUrl(input.reviewUrl),
        // Al activarla (o seguir activa) cuenta desde la primera activación:
        // las citas completadas antes no reciben la encuesta.
        enabledAt: input.enabled
          ? current?.enabled && current.enabledAt
            ? current.enabledAt
            : now
          : null,
        updatedById: audit.actor.userId,
      };
      const saved = await tx.locationSatisfactionSurveySettings.upsert({
        where: { tenantId_locationId: { tenantId, locationId } },
        create: { id: uuidV7(now.getTime()), tenantId, locationId, ...data },
        update: data,
        select: SETTINGS_SELECT,
      });
      const event = surveySettingsAuditEvent(
        audit,
        locationId,
        before,
        snapshotOf(saved),
      );
      if (event) await writeAuditEvent(tx, event);
      return {
        locationId: location.id,
        locationName: location.name,
        ...snapshotOf(saved),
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

  sweepLocations(tenantId: string): Promise<SweepLocation[]> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      const rows = await tx.locationSatisfactionSurveySettings.findMany({
        where: { tenantId, enabled: true, location: { deletedAt: null } },
        select: {
          locationId: true,
          emailEnabled: true,
          whatsappEnabled: true,
          delayHours: true,
          minIntervalDays: true,
          sendFromHour: true,
          sendUntilHour: true,
          enabledAt: true,
          location: { select: { timeZone: true } },
        },
        orderBy: { locationId: 'asc' },
      });
      // Sin zona válida no hay franja: la sede no entra.
      return rows
        .filter(
          (r): r is typeof r & { enabledAt: Date } =>
            r.enabledAt !== null &&
            !!r.location.timeZone &&
            isValidTimeZone(r.location.timeZone),
        )
        .map((r) => ({
          locationId: r.locationId,
          enabledAt: r.enabledAt,
          settings: {
            delayHours: r.delayHours,
            minIntervalDays: r.minIntervalDays,
            sendFromHour: r.sendFromHour,
            sendUntilHour: r.sendUntilHour,
            emailEnabled: r.emailEnabled,
            whatsappEnabled: r.whatsappEnabled,
            timeZone: r.location.timeZone,
          },
        }));
    });
  }

  sweepCandidates(
    tenantId: string,
    locationId: string,
    since: Date,
    until: Date,
  ): Promise<SweepCandidate[]> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      // appointments_tenant_location_completed_idx: las completadas y vivas de
      // la sede en la ventana, sin envío registrado.
      return tx.$queryRaw<SweepCandidate[]>`
        SELECT a."id" AS "appointmentId", a."completedAt"
          FROM "appointments" a
         WHERE a."tenantId" = ${tenantId}::uuid
           AND a."locationId" = ${locationId}::uuid
           AND a."status" = 'COMPLETED'
           AND a."deletedAt" IS NULL
           AND a."completedAt" IS NOT NULL
           AND a."completedAt" >= ${since}
           AND a."completedAt" <= ${until}
           AND NOT EXISTS (
             SELECT 1 FROM "satisfaction_survey_dispatches" d
              WHERE d."tenantId" = ${tenantId}::uuid
                AND d."appointmentId" = a."id")
         ORDER BY a."completedAt", a."id"
         LIMIT 500`;
    });
  }

  candidateFacts(
    tenantId: string,
    appointmentId: string,
  ): Promise<SurveyCandidateFacts | null> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      const appointment = await tx.appointment.findFirst({
        where: {
          id: appointmentId,
          status: 'COMPLETED',
          deletedAt: null,
          completedAt: { not: null },
        },
        select: {
          id: true,
          patientId: true,
          providerId: true,
          locationId: true,
          completedAt: true,
          start: true,
          location: {
            select: {
              timeZone: true,
              locale: true,
              hourCycle: true,
              defaultPhoneRegion: true,
            },
          },
        },
      });
      if (!appointment?.completedAt) return null;
      const [patient] = await tx.$queryRaw<
        {
          firstName: string;
          birthDate: Date | null;
          email: string | null;
          emergencyContactName: string | null;
          phone: string | null;
          contactChannel: 'EMAIL' | 'WHATSAPP' | 'NONE';
          reminderOptOutAt: Date | null;
          consentRevoked: boolean;
          preferredLanguage: string | null;
          deletedAt: Date | null;
        }[]
      >`
        SELECT pa."firstName", pa."birthDate", pa."email",
               pa."emergencyContactName", pa."phone",
               pa."contactChannel"::text AS "contactChannel",
               pa."reminderOptOutAt", pa."preferredLanguage", pa."deletedAt",
               ${CONSENT_REVOKED(tenantId)} AS "consentRevoked"
          FROM "patients" pa
         WHERE pa."tenantId" = ${tenantId}::uuid
           AND pa."id" = ${appointment.patientId}::uuid`;
      // Un paciente archivado no recibe nada (ni se registra: no hay a quién).
      if (!patient || patient.deletedAt) return null;
      const contactChannel = patient.contactChannel;
      const [tenant, responsibles, majorityReview, majorityAge, last, done] =
        await Promise.all([
          tx.tenant.findUniqueOrThrow({
            where: { id: tenantId },
            select: { name: true },
          }),
          loadNoticeResponsibles(tx, appointment.patientId),
          loadMajorityReview(tx, appointment.patientId),
          loadTenantMajorityAge(tx, tenantId),
          tx.satisfactionSurveyDispatch.findFirst({
            where: {
              patientId: appointment.patientId,
              status: { not: 'SKIPPED' },
            },
            orderBy: { decidedAt: 'desc' },
            select: { decidedAt: true },
          }),
          tx.satisfactionSurveyDispatch.count({
            where: { appointmentId: appointment.id },
          }),
        ]);
      return {
        appointmentId: appointment.id,
        patientId: appointment.patientId,
        providerId: appointment.providerId,
        locationId: appointment.locationId,
        completedAt: appointment.completedAt,
        start: appointment.start,
        clinicName: tenant.name,
        location: appointment.location,
        patient: {
          firstName: patient.firstName,
          birthDate: patient.birthDate,
          email: patient.email,
          emergencyContactName: patient.emergencyContactName,
          phone: patient.phone,
          contactChannel,
          reminderOptOutAt: patient.reminderOptOutAt,
          consentRevoked: patient.consentRevoked,
          preferredLanguage: patient.preferredLanguage,
        },
        responsibles,
        majorityReview,
        majorityAge,
        whatsappTexts:
          contactChannel === 'WHATSAPP'
            ? await whatsappTextsOf(tx, tenantId)
            : {},
        lastSurveyAt: last?.decidedAt ?? null,
        alreadyDecided: done > 0,
      };
    });
  }

  recordDispatch(
    tenantId: string,
    input: RecordDispatchInput,
  ): Promise<RecordDispatchResult> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      // Un candado por paciente: dos citas suyas completadas a la vez no
      // pasan las dos el intervalo (el UNIQUE por cita cubre las pasadas).
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${`dx171-survey:${tenantId}:${input.patientId}`}, 0))`;
      const exists = await tx.satisfactionSurveyDispatch.count({
        where: { appointmentId: input.appointmentId },
      });
      if (exists > 0) return 'ALREADY_DONE';
      const base = {
        id: input.id,
        tenantId,
        appointmentId: input.appointmentId,
        patientId: input.patientId,
        locationId: input.locationId,
        providerId: input.providerId,
        decidedAt: input.now,
      };
      const { outcome } = input;
      if (outcome.status !== 'SKIPPED') {
        const last = await tx.satisfactionSurveyDispatch.findFirst({
          where: { patientId: input.patientId, status: { not: 'SKIPPED' } },
          orderBy: { decidedAt: 'desc' },
          select: { decidedAt: true },
        });
        if (
          withinMinInterval(
            last?.decidedAt ?? null,
            input.minIntervalDays,
            input.now,
          )
        ) {
          await tx.satisfactionSurveyDispatch.create({
            data: { ...base, status: 'SKIPPED', reason: 'RECENT_SURVEY' },
            select: { id: true },
          });
          return 'RECENT';
        }
      }
      switch (outcome.status) {
        case 'SKIPPED':
          await tx.satisfactionSurveyDispatch.create({
            data: { ...base, status: 'SKIPPED', reason: outcome.reason },
            select: { id: true },
          });
          return 'DONE';
        case 'PENDING_WHATSAPP':
          await tx.satisfactionSurveyDispatch.create({
            data: {
              ...base,
              status: 'PENDING_WHATSAPP',
              channel: 'WHATSAPP',
              tokenHash: outcome.tokenHash,
              recipientMasked: outcome.recipientMasked,
              language: outcome.language,
            },
            select: { id: true },
          });
          return 'DONE';
        case 'SENT': {
          // La baja del email, en la MISMA transacción (si la encuesta no
          // sale, no queda un enlace de baja suelto).
          if (outcome.optOut) {
            await tx.reminderOptOutLink.create({
              data: {
                tenantId,
                patientId: input.patientId,
                tokenHash: outcome.optOut.tokenHash,
                createdAt: input.now,
                expiresAt: outcome.optOut.expiresAt,
              },
              select: { id: true },
            });
          }
          // El email AL FINAL: si el tope no deja, se deshace todo.
          const { id: emailOutboxId } = await outcome.insertEmail(tx);
          await tx.satisfactionSurveyDispatch.create({
            data: {
              ...base,
              status: 'SENT',
              channel: 'EMAIL',
              tokenHash: outcome.tokenHash,
              recipientMasked: outcome.recipientMasked,
              language: outcome.language,
              toGuardian: outcome.toGuardian,
              emailOutboxId,
              sentAt: input.now,
              expiresAt: outcome.expiresAt,
            },
            select: { id: true },
          });
          return 'DONE';
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Panel de la cita
  // ---------------------------------------------------------------------------

  appointmentSurvey(
    appointmentId: string,
  ): Promise<AppointmentSurveyView | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const appointment = await tx.appointment.findFirst({
        where: { id: appointmentId, deletedAt: null },
        select: {
          id: true,
          patientId: true,
          locationId: true,
          status: true,
          start: true,
          patient: {
            select: {
              firstName: true,
              phone: true,
              reminderOptOutAt: true,
              contactChannel: true,
            },
          },
          location: {
            select: {
              timeZone: true,
              locale: true,
              hourCycle: true,
              defaultPhoneRegion: true,
            },
          },
          satisfactionSurveyDispatches: {
            select: {
              id: true,
              status: true,
              channel: true,
              reason: true,
              recipientMasked: true,
              language: true,
              sentAt: true,
              expiresAt: true,
              decidedAt: true,
              responses: { select: { score: true, respondedAt: true } },
            },
          },
        },
      });
      if (!appointment) return null;
      const d = appointment.satisfactionSurveyDispatches[0] ?? null;
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { name: true },
      });
      const texts =
        d?.channel === 'WHATSAPP' ? await whatsappTextsOf(tx, tenantId) : {};
      return {
        appointment: {
          id: appointment.id,
          patientId: appointment.patientId,
          locationId: appointment.locationId,
          status: appointment.status,
          start: appointment.start,
        },
        dispatch: d
          ? {
              id: d.id,
              status: d.status,
              channel: d.channel,
              reason: d.reason,
              recipientMasked: d.recipientMasked,
              language: asLanguage(d.language),
              sentAt: d.sentAt,
              expiresAt: d.expiresAt,
              decidedAt: d.decidedAt,
            }
          : null,
        response: d?.responses[0] ?? null,
        whatsapp: {
          firstName: appointment.patient.firstName,
          digits: whatsAppDigits(
            appointment.patient.phone,
            appointment.location.defaultPhoneRegion,
          ),
          clinicName: tenant.name,
          timeZone: appointment.location.timeZone,
          locale: appointment.location.locale,
          hourCycle: appointment.location.hourCycle,
          texts,
          optedOut:
            appointment.patient.reminderOptOutAt !== null ||
            appointment.patient.contactChannel === 'NONE',
        },
      };
    });
  }

  markWhatsAppSent(
    dispatchId: string,
    userId: string,
    sentAt: Date,
    expiresAt: Date,
  ): Promise<boolean> {
    return this.prisma.runWithTenant(async (tx) => {
      const { count } = await tx.satisfactionSurveyDispatch.updateMany({
        where: { id: dispatchId, status: 'PENDING_WHATSAPP' },
        data: { status: 'SENT', sentAt, expiresAt, sentById: userId },
      });
      return count === 1;
    });
  }

  // ---------------------------------------------------------------------------
  // Página pública
  // ---------------------------------------------------------------------------

  findByTokenHash(tokenHash: string): Promise<PublicSurveyView | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const d = await tx.satisfactionSurveyDispatch.findFirst({
        where: { tokenHash },
        select: {
          id: true,
          status: true,
          expiresAt: true,
          language: true,
          locationId: true,
          appointment: { select: { start: true } },
          patient: { select: { deletedAt: true } },
          location: {
            select: {
              timeZone: true,
              locale: true,
              hourCycle: true,
              satisfactionSurveySettings: { select: { reviewUrl: true } },
            },
          },
          responses: { select: { id: true } },
        },
      });
      if (!d) return null;
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { name: true },
      });
      return {
        dispatchId: d.id,
        locationId: d.locationId,
        status: d.status,
        expiresAt: d.expiresAt,
        clinicName: tenant.name,
        appointmentStart: d.appointment.start,
        timeZone: d.location.timeZone,
        locale: d.location.locale,
        hourCycle: d.location.hourCycle,
        language: asLanguage(d.language),
        reviewUrl: d.location.satisfactionSurveySettings[0]?.reviewUrl ?? null,
        answered: d.responses.length > 0,
        patientArchived: d.patient.deletedAt !== null,
      };
    });
  }

  respond(input: {
    dispatchId: string;
    responseId: string;
    taskId: string;
    score: number;
    comment: string | null;
    detractorTitle: string | null;
  }): Promise<RespondResult> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const d = await tx.satisfactionSurveyDispatch.findFirst({
        where: { id: input.dispatchId, status: 'SENT' },
        select: {
          appointmentId: true,
          patientId: true,
          locationId: true,
          providerId: true,
          location: { select: { timeZone: true } },
        },
      });
      if (!d) return { ok: false, reason: 'NOT_FOUND' };
      // Un solo uso: el UNIQUE por envío decide entre dos envíos a la vez.
      const inserted = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO "satisfaction_survey_responses"
          ("id", "tenantId", "dispatchId", "appointmentId", "patientId",
           "locationId", "providerId", "score", "comment", "respondedAt")
        VALUES (${input.responseId}::uuid, ${tenantId}::uuid,
                ${input.dispatchId}::uuid, ${d.appointmentId}::uuid,
                ${d.patientId}::uuid, ${d.locationId}::uuid,
                ${d.providerId}::uuid, ${input.score}::smallint,
                ${input.comment}, pg_catalog.timezone('UTC', pg_catalog.now()))
        ON CONFLICT ("tenantId", "dispatchId") DO NOTHING
        RETURNING "id"`;
      if (inserted.length === 0)
        return { ok: false, reason: 'ALREADY_ANSWERED' };
      if (!input.detractorTitle) return { ok: true, detractorTaskId: null };
      // La tarea «Detractor» (DX-201): al ADMIN de la sede, prioridad alta,
      // vence hoy (día de la sede). Sin autor (la abre la encuesta) y sin el
      // comentario: el título es fijo.
      const [today] = await tx.$queryRaw<{ day: string }[]>`
        SELECT to_char(pg_catalog.timezone(${d.location.timeZone}, pg_catalog.now()), 'YYYY-MM-DD') AS "day"`;
      await tx.staffTask.create({
        data: {
          id: input.taskId,
          tenantId,
          locationId: d.locationId,
          title: input.detractorTitle,
          assigneeRole: ClinicRole.ADMIN,
          dueOn: new Date(`${today.day}T00:00:00.000Z`),
          priority: 'HIGH',
          patientId: d.patientId,
          appointmentId: d.appointmentId,
          surveyResponseId: input.responseId,
        },
        select: { id: true },
      });
      return { ok: true, detractorTaskId: input.taskId };
    });
  }

  // ---------------------------------------------------------------------------
  // Informe
  // ---------------------------------------------------------------------------

  reportLocations(allowed: AllowedLocations): Promise<ReportLocation[]> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.location.findMany({
        where: {
          tenantId,
          deletedAt: null,
          ...(allowed === 'ALL' ? {} : { id: { in: [...allowed] } }),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true, timeZone: true },
      });
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        timeZone: r.timeZone && isValidTimeZone(r.timeZone) ? r.timeZone : null,
      }));
    });
  }

  reportProviders(): Promise<{ id: string; name: string }[]> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(
      async (tx) =>
        tx.$queryRaw<{ id: string; name: string }[]>`
        SELECT DISTINCT d."providerId" AS "id",
               ${staffDisplayNameSql(Prisma.sql`u."id"`, Prisma.sql`u."fullName"`, tenantId)} AS "name"
          FROM "satisfaction_survey_dispatches" d
          JOIN "users" u ON u."id" = d."providerId"
         WHERE d."tenantId" = ${tenantId}::uuid AND d."status" = 'SENT'
         ORDER BY 2, 1`,
    );
  }

  reportRows(query: SurveyReportQuery): Promise<SurveyReportRows> {
    const tenantId = this.tenantId();
    const empty: SurveyReportRows = {
      byMonth: [],
      byLocation: [],
      byProvider: [],
      comments: [],
      commentsTotal: 0,
    };
    if (query.periods.length === 0) return Promise.resolve(empty);
    // Los envíos de cada sede en SU período (sentAt, días de su zona), con su
    // respuesta si la hay: «sale la encuesta» es el hecho que se cuenta.
    const periods = Prisma.join(
      query.periods.map(
        (p) =>
          Prisma.sql`(d."locationId" = ${p.locationId}::uuid AND d."sentAt" >= ${p.from} AND d."sentAt" < ${p.to})`,
      ),
      ' OR ',
    );
    const provider = query.providerId
      ? Prisma.sql`AND d."providerId" = ${query.providerId}::uuid`
      : Prisma.empty;
    const base = Prisma.sql`
      FROM "satisfaction_survey_dispatches" d
      JOIN "locations" l ON l."id" = d."locationId"
      LEFT JOIN "satisfaction_survey_responses" r
        ON r."tenantId" = d."tenantId" AND r."dispatchId" = d."id"
     WHERE d."tenantId" = ${tenantId}::uuid AND d."status" = 'SENT'
       AND (${periods}) ${provider}`;
    const counts = Prisma.sql`
      count(*)::int AS "sent",
      count(r."id")::int AS "answered",
      count(*) FILTER (WHERE r."score" >= 9)::int AS "promoters",
      count(*) FILTER (WHERE r."score" BETWEEN 7 AND 8)::int AS "passives",
      count(*) FILTER (WHERE r."score" <= 6)::int AS "detractors"`;
    return this.prisma.runWithTenant(async (tx) => {
      const byMonth = await tx.$queryRaw<(SurveyCounts & { month: string })[]>`
        SELECT to_char(pg_catalog.timezone(l."timeZone", d."sentAt" AT TIME ZONE 'UTC'), 'YYYY-MM') AS "month",
               ${counts}
        ${base}
        GROUP BY 1 ORDER BY 1`;
      const byLocation = await tx.$queryRaw<
        (SurveyCounts & { locationId: string })[]
      >`
        SELECT d."locationId", ${counts}
        ${base}
        GROUP BY d."locationId" ORDER BY d."locationId"`;
      const byProvider = await tx.$queryRaw<
        (SurveyCounts & { providerId: string; providerName: string })[]
      >`
        SELECT d."providerId",
               ${staffDisplayNameSql(Prisma.sql`d."providerId"`, Prisma.sql`(SELECT u."fullName" FROM "users" u WHERE u."id" = d."providerId")`, tenantId)} AS "providerName",
               ${counts}
        ${base}
        GROUP BY d."providerId" ORDER BY 2, 1`;
      const comments = await tx.$queryRaw<
        SurveyReportRows['comments'][number][]
      >`
        SELECT r."respondedAt", d."sentAt", r."score"::int AS "score",
               r."comment", d."locationId", l."timeZone",
               ${staffDisplayNameSql(Prisma.sql`d."providerId"`, Prisma.sql`(SELECT u."fullName" FROM "users" u WHERE u."id" = d."providerId")`, tenantId)} AS "providerName"
        ${base}
          AND r."comment" IS NOT NULL
        ORDER BY r."respondedAt" DESC, r."id" DESC
        LIMIT ${SURVEY_REPORT_MAX_COMMENTS}`;
      const [total] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS "n" ${base} AND r."comment" IS NOT NULL`;
      return {
        byMonth,
        byLocation,
        byProvider,
        comments,
        commentsTotal: total?.n ?? 0,
      };
    });
  }
}

/** Para el informe: los recuentos vacíos de un grupo sin envíos. */
export const emptySurveyCounts = zero;

/**
 * DX-171 · Supresión parcial del paciente (DX-039): el comentario de sus
 * respuestas es dato personal y se borra; la nota se conserva (sin el
 * paciente, cuenta en el NPS). En la transacción de la supresión; la marca la
 * pone la BD (dx_satisfaction_survey_responses_guard).
 */
export async function suppressPatientSurveyCommentsInTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  patientId: string,
): Promise<number> {
  return tx.$executeRaw`
    UPDATE "satisfaction_survey_responses" SET
      "comment" = NULL,
      "commentSuppressedAt" = pg_catalog.timezone('UTC', pg_catalog.now())
     WHERE "tenantId" = ${tenantId}::uuid AND "patientId" = ${patientId}::uuid
       AND "comment" IS NOT NULL`;
}

/** La fecha civil (YYYY-MM-DD) de un instante en una zona (para el CSV). */
export const civilDayOf = civilDateIn;
