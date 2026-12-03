import { Injectable } from '@nestjs/common';
import { Prisma, type OutboundMessageStatus } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { lockRow } from '../../../shared/prisma/lock-row';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { isHourCycle } from '../../../shared/locations/location-regional';
import { parsePhone } from '../../../shared/phone/phone-number';
import { writeAuditEvent } from '../../audit/infrastructure/prisma-audit-event.repository';
import { configAuditEvent } from '../../audit/domain/config-audit';
import {
  auditDraftFromContext,
  type AuditRequestContext,
  type AuditRequestMeta,
} from '../../audit/domain/audit-request-context';
import {
  REMINDER_CATCH_UP_MS,
  REMINDER_LOOKAHEAD_MS,
} from '../../reminders/domain/reminder-window';
import { MONTHLY_CAP_REASON } from '../domain/whatsapp-failure';
import { REMINDER_CATEGORY, sumCostsUsd } from '../domain/whatsapp-cost';
import { sedeMonthRange } from '../domain/whatsapp-reminder-decision';
import {
  DEFAULT_WHATSAPP_LEAD_HOURS,
  type WhatsappLocationSettingsInput,
} from '../domain/whatsapp-settings';
import type { ProviderStatus } from '../domain/whatsapp-webhook-payload';
import { whatsappReplyAuditEvent } from '../domain/whatsapp-audit';
import type {
  LocationMonthStats,
  LocationWhatsappSettingsView,
  ReplyTarget,
  StatusApplyResult,
  StoredWhatsappChannel,
  WhatsappCandidate,
  WhatsappClaimInput,
  WhatsappClaimResult,
  WhatsappOutboundRow,
  WhatsappRepository,
  WhatsappSendContext,
} from '../domain/ports/whatsapp-repository.port';

const HOUR_MS = 3_600_000;
const TEMPLATE = 'appointment-reminder';
/** Una respuesta sin contexto se ata al último recordatorio de los 7 días. */
const UNSOLICITED_REPLY_WINDOW_MS = 7 * 24 * HOUR_MS;

const utc = (d: Date) =>
  Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

const CHANNEL_SELECT = {
  phoneNumberId: true,
  businessAccountId: true,
  displayPhone: true,
  accessTokenEnc: true,
  appSecretEnc: true,
  verifyTokenEnc: true,
  accessTokenLast4: true,
  templateName: true,
  templateLanguage: true,
  utilityRateUsd: true,
  updatedAt: true,
} as const satisfies Prisma.WhatsappChannelSelect;

type ChannelRow = Prisma.WhatsappChannelGetPayload<{
  select: typeof CHANNEL_SELECT;
}>;

function toChannel(row: ChannelRow): StoredWhatsappChannel {
  return {
    ...row,
    utilityRateUsd:
      row.utilityRateUsd === null ? null : Number(row.utilityRateUsd),
  };
}

const OUTBOUND_SELECT = {
  id: true,
  status: true,
  providerMessageId: true,
  confirmationId: true,
  attempts: true,
  payload: true,
} as const satisfies Prisma.OutboundMessageSelect;

function toRow(
  row: Prisma.OutboundMessageGetPayload<{ select: typeof OUTBOUND_SELECT }>,
): WhatsappOutboundRow {
  return {
    id: row.id,
    status: row.status,
    providerMessageId: row.providerMessageId,
    confirmationId: row.confirmationId,
    attempts: row.attempts,
    hasPayload: row.payload !== null,
  };
}

/** Rango de cada estado del proveedor: solo se avanza (Meta repite y desordena). */
const STATUS_RANK: Partial<Record<OutboundMessageStatus, number>> = {
  PENDING: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
};

/** Lo que cuenta para el tope: lo que salió o está saliendo. */
const COUNTED_FOR_CAP: OutboundMessageStatus[] = [
  'PENDING',
  'SENT',
  'DELIVERED',
  'READ',
];

const LOCATION_SETTINGS_SELECT = {
  enabled: true,
  leadHours: true,
  monthlyCap: true,
  updatedAt: true,
} as const satisfies Prisma.LocationWhatsappSettingsSelect;

@Injectable()
export class PrismaWhatsappRepository implements WhatsappRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  // -------------------------------------------------------------------------
  // Barrido
  // -------------------------------------------------------------------------

  async tenantIdsWithChannel(): Promise<string[]> {
    const rows = await this.prisma.tenant.findMany({
      where: { deletedAt: null, whatsappPhoneNumberId: { not: null } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => r.id);
  }

  /**
   * Mismas ventanas que el email (reminder-window.ts), con las antelaciones
   * de WhatsApp de cada sede activa: un SELECT por ventana con sus cotas como
   * constantes (DX-225), unidos con UNION ALL. Solo los pacientes que pueden
   * recibirlo (canal WHATSAPP, con opt-in, sin baja y con móvil E.164); el
   * envío vuelve a revisarlo todo. Sin las citas de un lote importado cuyos
   * recordatorios no activó el ADMIN (DX-263).
   */
  dueCandidates(tenantId: string, now: Date): Promise<WhatsappCandidate[]> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      const channel = await tx.whatsappChannel.findFirst({
        select: { tenantId: true },
      });
      if (!channel) return [];
      // Tabla propia sin relación Prisma con locations (la FK está en SQL):
      // las sedes retiradas se quitan aquí.
      const live = new Set(
        (
          await tx.location.findMany({
            where: { deletedAt: null },
            select: { id: true },
          })
        ).map((l) => l.id),
      );
      const settings = await tx.locationWhatsappSettings.findMany({
        where: { tenantId, enabled: true },
        orderBy: { locationId: 'asc' },
        select: { locationId: true, leadHours: true },
      });
      const t = now.getTime();
      const windows = settings
        .filter((row) => live.has(row.locationId))
        .flatMap(({ locationId, leadHours }) =>
          [...new Set(leadHours)].map((lead) => ({
            locationId,
            leadHours: lead,
            lo: new Date(
              Math.max(t, t + lead * HOUR_MS - REMINDER_CATCH_UP_MS),
            ),
            hi: new Date(t + lead * HOUR_MS + REMINDER_LOOKAHEAD_MS),
          })),
        );
      if (windows.length === 0) return [];
      const selects = windows.map(
        (w) => Prisma.sql`
        SELECT a."id" AS "appointmentId", ${w.leadHours}::int AS "leadHours", a."start"
          FROM "appointments" a
          JOIN "patients" p
            ON p."tenantId" = a."tenantId"
           AND p."id" = a."patientId"
         WHERE a."tenantId" = ${tenantId}::uuid
           AND a."locationId" = ${w.locationId}::uuid
           AND a."start" > ${utc(w.lo)}
           AND a."start" <= ${utc(w.hi)}
           AND a."deletedAt" IS NULL
           AND a."status" IN ('SCHEDULED', 'CONFIRMED')
           AND p."contactChannel" = 'WHATSAPP'
           AND p."whatsappOptInAt" IS NOT NULL
           AND p."reminderOptOutAt" IS NULL
           AND p."phoneE164" IS NOT NULL
           AND (a."import_batch_id" IS NULL OR EXISTS (
                 SELECT 1 FROM "patient_import_batches" b
                  WHERE b."tenantId" = a."tenantId"
                    AND b."id" = a."import_batch_id"
                    AND b."appointmentRemindersEnabledAt" IS NOT NULL))`,
      );
      return tx.$queryRaw<WhatsappCandidate[]>(
        Prisma.sql`${Prisma.join(selects, '\n UNION ALL')} ORDER BY "start"`,
      );
    });
  }

  // -------------------------------------------------------------------------
  // Envío
  // -------------------------------------------------------------------------

  loadSendContext(appointmentId: string): Promise<WhatsappSendContext | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // RLS: una cita de otra clínica (id manipulado en el payload) no aparece.
      const appointment = await tx.appointment.findFirst({
        where: { id: appointmentId, tenantId },
        select: {
          id: true,
          start: true,
          status: true,
          deletedAt: true,
          locationId: true,
          patient: {
            select: {
              firstName: true,
              contactChannel: true,
              whatsappOptInAt: true,
              reminderOptOutAt: true,
              phoneE164: true,
            },
          },
          location: {
            select: {
              name: true,
              timeZone: true,
              locale: true,
              hourCycle: true,
            },
          },
        },
      });
      if (!appointment) return null;
      const [settings, channel] = await Promise.all([
        tx.locationWhatsappSettings.findFirst({
          where: { locationId: appointment.locationId },
          select: { enabled: true, leadHours: true, monthlyCap: true },
        }),
        tx.whatsappChannel.findFirst({ select: CHANNEL_SELECT }),
      ]);
      const phone = parsePhone(appointment.patient.phoneE164, null);
      return {
        appointment: {
          id: appointment.id,
          status: appointment.status,
          start: appointment.start,
          deleted: appointment.deletedAt !== null,
          locationId: appointment.locationId,
        },
        patientFirstName: appointment.patient.firstName,
        contact: {
          contactChannel: appointment.patient.contactChannel,
          whatsappOptInAt: appointment.patient.whatsappOptInAt,
          reminderOptOutAt: appointment.patient.reminderOptOutAt,
          mobileE164: phone?.mobile ? phone.e164 : null,
        },
        location: {
          name: appointment.location.name,
          timeZone: appointment.location.timeZone ?? '',
          locale: appointment.location.locale,
          hourCycle: isHourCycle(appointment.location.hourCycle)
            ? appointment.location.hourCycle
            : null,
        },
        settings: settings
          ? {
              whatsappEnabled: settings.enabled,
              whatsappLeadHours: settings.leadHours,
              whatsappMonthlyCap: settings.monthlyCap,
            }
          : null,
        channel: channel ? toChannel(channel) : null,
      };
    });
  }

  async findReminderOutbound(
    appointmentId: string,
    leadHours: number,
    start: Date,
  ): Promise<WhatsappOutboundRow | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.outboundMessage.findFirst({
        where: {
          channel: 'WHATSAPP',
          appointmentId,
          reminderLeadHours: leadHours,
          reminderStart: start,
        },
        select: OUTBOUND_SELECT,
      }),
    );
    return row ? toRow(row) : null;
  }

  /**
   * En UNA transacción con el candado de la sede (pg_advisory_xact_lock): dos
   * workers no pueden pasarse del tope a la vez. Cuenta lo del mes civil de
   * la sede que salió o está saliendo; con el tope lleno, deja la fila
   * CANCELLED con el motivo (el panel lo cuenta y avisa). El índice único
   * parcial (cita, antelación, inicio) hace que un segundo intento devuelva
   * la fila que ya hay.
   */
  claim(input: WhatsappClaimInput): Promise<WhatsappClaimResult> {
    return this.prisma.runWithTenant(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(
        hashtextextended(${`whatsapp-cap:${input.locationId}`}, 0))`;
      const existing = await tx.outboundMessage.findFirst({
        where: {
          channel: 'WHATSAPP',
          appointmentId: input.appointmentId,
          reminderLeadHours: input.leadHours,
          reminderStart: input.start,
        },
        select: OUTBOUND_SELECT,
      });
      if (existing) return { kind: 'EXISTING', row: toRow(existing) };

      const used =
        input.monthlyCap === null
          ? 0
          : await tx.outboundMessage.count({
              where: {
                channel: 'WHATSAPP',
                locationId: input.locationId,
                status: { in: COUNTED_FOR_CAP },
                createdAt: { gte: input.monthFrom, lt: input.monthTo },
              },
            });
      const capped = input.monthlyCap !== null && used >= input.monthlyCap;
      const created = await tx.outboundMessage.create({
        data: {
          id: input.id,
          tenantId: this.tenantContext.requireTenantId(),
          channel: 'WHATSAPP',
          template: TEMPLATE,
          recipientMasked: input.recipientMasked,
          recipientHash: input.recipientHash,
          appointmentId: input.appointmentId,
          locationId: input.locationId,
          reminderLeadHours: input.leadHours,
          reminderStart: input.start,
          language: input.language,
          status: capped ? 'CANCELLED' : 'PENDING',
          lastError: capped ? MONTHLY_CAP_REASON : null,
          payload: capped ? null : new Uint8Array(input.payload),
          costCategory: capped ? null : REMINDER_CATEGORY,
          costEstimateUsd: capped ? null : input.costEstimateUsd,
        },
        select: OUTBOUND_SELECT,
      });
      return capped
        ? { kind: 'CAPPED', used }
        : { kind: 'CLAIMED', row: toRow(created) };
    });
  }

  async loadPayload(outboundId: string): Promise<Buffer | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.outboundMessage.findFirst({
        where: { id: outboundId, status: 'PENDING' },
        select: { payload: true },
      }),
    );
    return row?.payload ? Buffer.from(row.payload) : null;
  }

  async attachConfirmation(
    outboundId: string,
    confirmationId: string,
  ): Promise<void> {
    await this.prisma.runWithTenant((tx) =>
      tx.outboundMessage.updateMany({
        where: { id: outboundId, confirmationId: null },
        data: { confirmationId },
      }),
    );
  }

  async markSent(
    outboundId: string,
    providerMessageId: string,
    now: Date,
  ): Promise<void> {
    await this.prisma.runWithTenant((tx) =>
      tx.outboundMessage.updateMany({
        where: { id: outboundId, status: 'PENDING' },
        data: {
          status: 'SENT',
          sentAt: now,
          providerMessageId,
          payload: null,
          lastError: null,
          attempts: { increment: 1 },
        },
      }),
    );
  }

  async cancelPending(outboundId: string, reason: string): Promise<void> {
    await this.prisma.runWithTenant((tx) =>
      tx.outboundMessage.updateMany({
        where: { id: outboundId, status: 'PENDING' },
        data: {
          status: 'CANCELLED',
          payload: null,
          lastError: reason.slice(0, 200),
        },
      }),
    );
  }

  async markAttemptFailed(
    outboundId: string,
    reason: string,
    final: boolean,
    now: Date,
  ): Promise<void> {
    await this.prisma.runWithTenant((tx) =>
      tx.outboundMessage.updateMany({
        where: { id: outboundId, status: 'PENDING' },
        data: {
          attempts: { increment: 1 },
          lastError: reason.slice(0, 200),
          ...(final ? { status: 'FAILED', failedAt: now, payload: null } : {}),
        },
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Ajustes
  // -------------------------------------------------------------------------

  async findChannel(): Promise<StoredWhatsappChannel | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.whatsappChannel.findFirst({ select: CHANNEL_SELECT }),
    );
    return row ? toChannel(row) : null;
  }

  /**
   * Canal y ruteo en la MISMA transacción: el número y el hash del verify
   * token en `tenants` (únicos en la BD: un número no puede ser de dos
   * clínicas) y las credenciales cifradas en whatsapp_channels. Auditado
   * (CLINIC_SETTINGS) con los campos cambiados; los secretos solo por nombre.
   */
  saveChannel(
    data: Omit<StoredWhatsappChannel, 'updatedAt'> & {
      verifyTokenHash: string;
    },
    audit: AuditRequestContext,
    changedFields: string[],
  ): Promise<StoredWhatsappChannel> {
    const tenantId = this.tenantContext.requireTenantId();
    const { verifyTokenHash, ...channel } = data;
    return this.prisma.runWithTenant(async (tx) => {
      await tx.tenant.update({
        where: { id: tenantId },
        data: {
          whatsappPhoneNumberId: channel.phoneNumberId,
          whatsappVerifyTokenHash: verifyTokenHash,
        },
      });
      const saved = await tx.whatsappChannel.upsert({
        where: { tenantId },
        create: { tenantId, ...channel, updatedById: audit.actor.userId },
        update: { ...channel, updatedById: audit.actor.userId },
        select: CHANNEL_SELECT,
      });
      if (changedFields.length > 0) {
        await writeAuditEvent(
          tx,
          auditDraftFromContext(audit, {
            action: 'UPDATE',
            resourceType: 'CLINIC_SETTINGS',
            resourceId: tenantId,
            metadata: { reason: 'WHATSAPP_CHANNEL_UPDATED', changedFields },
          }),
        );
      }
      return toChannel(saved);
    });
  }

  deleteChannel(audit: AuditRequestContext): Promise<boolean> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // eslint-disable-next-line no-restricted-syntax -- DX-126: quitar el canal BORRA las credenciales cifradas (no se guardan secretos retirados); el cambio queda en la auditoría.
      const { count } = await tx.whatsappChannel.deleteMany({
        where: { tenantId },
      });
      await tx.tenant.update({
        where: { id: tenantId },
        data: { whatsappPhoneNumberId: null, whatsappVerifyTokenHash: null },
      });
      if (count > 0) {
        await writeAuditEvent(
          tx,
          auditDraftFromContext(audit, {
            action: 'UPDATE',
            resourceType: 'CLINIC_SETTINGS',
            resourceId: tenantId,
            metadata: { reason: 'WHATSAPP_CHANNEL_REMOVED' },
          }),
        );
      }
      return count > 0;
    });
  }

  listLocationSettings(): Promise<LocationWhatsappSettingsView[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const [locations, rows] = await Promise.all([
        tx.location.findMany({
          where: { deletedAt: null },
          orderBy: [{ createdAt: 'asc' }, { name: 'asc' }],
          select: { id: true, name: true },
        }),
        tx.locationWhatsappSettings.findMany({
          select: { locationId: true, ...LOCATION_SETTINGS_SELECT },
        }),
      ]);
      const byLocation = new Map(rows.map((row) => [row.locationId, row]));
      return locations.map((l) => {
        const s = byLocation.get(l.id);
        return {
          locationId: l.id,
          locationName: l.name,
          enabled: s?.enabled ?? false,
          leadHours: s?.leadHours ?? [...DEFAULT_WHATSAPP_LEAD_HOURS],
          monthlyCap: s?.monthlyCap ?? null,
          updatedAt: s?.updatedAt ?? null,
        };
      });
    });
  }

  /**
   * La fila de WhatsApp de la sede (location_whatsapp_settings, tabla propia
   * de DX-126; la sede se bloquea para serializar dos guardados). Auditado
   * como REMINDER_SETTINGS con el antes y el después; sin evento si nada
   * cambia.
   */
  saveLocationSettings(
    locationId: string,
    input: WhatsappLocationSettingsInput,
    audit: AuditRequestContext,
  ): Promise<LocationWhatsappSettingsView | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      if (!(await lockRow(tx, 'locations', locationId, 'NO KEY UPDATE'))) {
        return null;
      }
      const location = await tx.location.findFirst({
        where: { id: locationId, deletedAt: null },
        select: { id: true, name: true },
      });
      if (!location) return null;
      const before = (await tx.locationWhatsappSettings.findFirst({
        where: { locationId },
        select: LOCATION_SETTINGS_SELECT,
      })) ?? {
        enabled: false,
        leadHours: [...DEFAULT_WHATSAPP_LEAD_HOURS],
        monthlyCap: null,
      };
      const data = {
        enabled: input.enabled,
        leadHours: input.leadHours,
        monthlyCap: input.monthlyCap,
        updatedById: audit.actor.userId,
      };
      const saved = await tx.locationWhatsappSettings.upsert({
        where: { tenantId_locationId: { tenantId, locationId } },
        create: { tenantId, locationId, ...data },
        update: data,
        select: LOCATION_SETTINGS_SELECT,
      });
      const event = configAuditEvent(audit, {
        action: 'UPDATE',
        resourceType: 'REMINDER_SETTINGS',
        resourceId: locationId,
        locationId,
        reason: 'WHATSAPP_REMINDER_SETTINGS_UPDATED',
        before: {
          whatsappEnabled: before.enabled,
          whatsappLeadHours: before.leadHours,
          whatsappMonthlyCap: before.monthlyCap,
        },
        after: {
          whatsappEnabled: saved.enabled,
          whatsappLeadHours: saved.leadHours,
          whatsappMonthlyCap: saved.monthlyCap,
        },
      });
      if (event) await writeAuditEvent(tx, event);
      return {
        locationId: location.id,
        locationName: location.name,
        enabled: saved.enabled,
        leadHours: saved.leadHours,
        monthlyCap: saved.monthlyCap,
        updatedAt: saved.updatedAt,
      };
    });
  }

  /**
   * Panel «Mensajes»: por sede viva, lo del MES CIVIL de la sede (su zona).
   * Enviados = salieron (SENT, DELIVERED o READ); entregados = DELIVERED o
   * READ; el coste suma la estimación de los que salieron.
   */
  monthStats(now: Date): Promise<LocationMonthStats[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const locations = await tx.location.findMany({
        where: { deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, timeZone: true },
      });
      const caps = new Map(
        (
          await tx.locationWhatsappSettings.findMany({
            select: { locationId: true, monthlyCap: true },
          })
        ).map((c) => [c.locationId, c.monthlyCap]),
      );
      const out: LocationMonthStats[] = [];
      for (const l of locations) {
        const range = sedeMonthRange(now, l.timeZone || 'UTC');
        const rows = await tx.outboundMessage.groupBy({
          by: ['status'],
          where: {
            channel: 'WHATSAPP',
            locationId: l.id,
            createdAt: { gte: range.from, lt: range.to },
          },
          _count: { _all: true },
          _sum: { costEstimateUsd: true },
        });
        const count = (s: OutboundMessageStatus) =>
          rows.find((r) => r.status === s)?._count._all ?? 0;
        const cost = (s: OutboundMessageStatus) => {
          const v = rows.find((r) => r.status === s)?._sum.costEstimateUsd;
          return v == null ? null : Number(v);
        };
        const read = count('READ');
        const delivered = count('DELIVERED') + read;
        out.push({
          locationId: l.id,
          locationName: l.name,
          month: range.month,
          sent: count('SENT') + delivered,
          delivered,
          read,
          failed: count('FAILED'),
          capped: count('CANCELLED'),
          pending: count('PENDING'),
          estimatedCostUsd: sumCostsUsd([
            cost('SENT'),
            cost('DELIVERED'),
            cost('READ'),
          ]),
          monthlyCap: caps.get(l.id) ?? null,
        });
      }
      return out;
    });
  }

  // -------------------------------------------------------------------------
  // Webhook
  // -------------------------------------------------------------------------

  async tenantByPhoneNumberId(phoneNumberId: string): Promise<string | null> {
    // `tenants` no tiene RLS: es el ruteo previo a conocer la clínica, como
    // el host. Solo devuelve el id.
    const row = await this.prisma.tenant.findFirst({
      where: { whatsappPhoneNumberId: phoneNumberId, deletedAt: null },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  async tenantByVerifyTokenHash(hash: string): Promise<string | null> {
    const row = await this.prisma.tenant.findFirst({
      where: { whatsappVerifyTokenHash: hash, deletedAt: null },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  async appSecretEnc(tenantId: string): Promise<string | null> {
    const row = await this.prisma.runWithTenant(tenantId, (tx) =>
      tx.whatsappChannel.findFirst({ select: { appSecretEnc: true } }),
    );
    return row?.appSecretEnc ?? null;
  }

  /**
   * Estado del proveedor por wamid, bajo la clínica ya resuelta. Solo avanza
   * (SENT → DELIVERED → READ): un «delivered» repetido o que llega después
   * de «read» no cambia nada. «failed» solo desde SENT (Meta no lo entregó).
   */
  applyStatus(
    providerMessageId: string,
    status: ProviderStatus,
    at: Date,
    failureReason: string | null,
  ): Promise<StatusApplyResult> {
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.outboundMessage.findFirst({
        where: { providerMessageId },
        select: { id: true, status: true },
      });
      if (!row) return 'UNKNOWN';
      if (status === 'failed') {
        const { count } = await tx.outboundMessage.updateMany({
          where: { id: row.id, status: 'SENT' },
          data: {
            status: 'FAILED',
            failedAt: at,
            sentAt: null,
            lastError: (
              failureReason ?? 'WhatsApp no entregó el mensaje.'
            ).slice(0, 200),
          },
        });
        return count > 0 ? 'UPDATED' : 'UNCHANGED';
      }
      const target: OutboundMessageStatus =
        status === 'read'
          ? 'READ'
          : status === 'delivered'
            ? 'DELIVERED'
            : 'SENT';
      const from = STATUS_RANK[row.status];
      if (from === undefined || from === 0 || from >= STATUS_RANK[target]!) {
        return 'UNCHANGED';
      }
      const lower = (
        Object.keys(STATUS_RANK) as OutboundMessageStatus[]
      ).filter(
        (s) => STATUS_RANK[s]! >= 1 && STATUS_RANK[s]! < STATUS_RANK[target]!,
      );
      const { count } = await tx.outboundMessage.updateMany({
        where: { id: row.id, status: { in: lower } },
        data: {
          status: target,
          ...(target === 'DELIVERED' || target === 'READ'
            ? { deliveredAt: at }
            : {}),
          ...(target === 'READ' ? { readAt: at } : {}),
        },
      });
      return count > 0 ? 'UPDATED' : 'UNCHANGED';
    });
  }

  async claimInbound(
    providerMessageId: string,
    kind: string,
    outboundMessageId: string | null,
  ): Promise<boolean> {
    const rows = await this.prisma.runWithTenant(
      (tx) =>
        tx.$queryRaw<{ id: string }[]>`
        INSERT INTO "whatsapp_inbound_messages"
          ("id", "tenantId", "providerMessageId", "outboundMessageId", "kind")
        VALUES (gen_random_uuid(),
                NULLIF(current_setting('app.current_tenant', true), '')::uuid,
                ${providerMessageId}, ${outboundMessageId}::uuid, ${kind})
        ON CONFLICT ("tenantId", "providerMessageId") DO NOTHING
        RETURNING "id"`,
    );
    return rows.length > 0;
  }

  async releaseInbound(providerMessageId: string): Promise<void> {
    await this.prisma.runWithTenant((tx) =>
      // eslint-disable-next-line no-restricted-syntax -- DX-126: libera el reclamo técnico de un wamid cuyo efecto falló, para que el reintento de Meta lo procese.
      tx.whatsappInboundMessage.deleteMany({ where: { providerMessageId } }),
    );
  }

  /**
   * El recordatorio al que responde: el del `context.id` (botón o
   * «Responder»); sin contexto, el último enviado a ese teléfono en 7 días.
   * Siempre bajo la clínica del número de destino.
   */
  async findReplyTarget(
    contextId: string | null,
    recipientHash: string,
    now: Date,
  ): Promise<ReplyTarget | null> {
    const select = {
      id: true,
      appointmentId: true,
      confirmationId: true,
    } as const;
    const row = await this.prisma.runWithTenant(async (tx) => {
      if (contextId) {
        const byContext = await tx.outboundMessage.findFirst({
          where: { channel: 'WHATSAPP', providerMessageId: contextId },
          select,
        });
        if (byContext) return byContext;
      }
      return tx.outboundMessage.findFirst({
        where: {
          channel: 'WHATSAPP',
          recipientHash,
          providerMessageId: { not: null },
          createdAt: {
            gte: new Date(now.getTime() - UNSOLICITED_REPLY_WINDOW_MS),
          },
        },
        orderBy: { createdAt: 'desc' },
        select,
      });
    });
    if (!row?.appointmentId) return null;
    return {
      outboundMessageId: row.id,
      appointmentId: row.appointmentId,
      confirmationId: row.confirmationId,
    };
  }

  recordTextReply(
    appointmentId: string,
    text: string,
    now: Date,
    request: AuditRequestMeta | null,
  ): Promise<boolean> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const appointment = await tx.appointment.findFirst({
        where: { id: appointmentId, deletedAt: null },
        select: { id: true, locationId: true },
      });
      if (!appointment) return false;
      await tx.appointment.update({
        where: { id: appointment.id },
        data: { whatsappReplyAt: now, whatsappReplyText: text },
      });
      await writeAuditEvent(
        tx,
        whatsappReplyAuditEvent(request, {
          tenantId,
          appointmentId: appointment.id,
          locationId: appointment.locationId,
        }),
      );
      return true;
    });
  }
}
