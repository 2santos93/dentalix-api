import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ClinicRole, Prisma } from '@prisma/client';
import { isHourCycle } from '../../../shared/locations/location-regional';
import { lockRow } from '../../../shared/prisma/lock-row';
import { phoneInternational } from '../../../shared/phone/phone-number';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { civilDateIn, isValidTimeZone } from '../../../shared/time/civil-day';
import type {
  AuditRequestContext,
  AuditRequestMeta,
} from '../../audit/domain/audit-request-context';
import { configAuditEvent } from '../../audit/domain/config-audit';
import { writeAuditEvent } from '../../audit/infrastructure/prisma-audit-event.repository';
import { findCurrentPolicyInTx } from '../../cancellation-policies/infrastructure/current-policy';
import { computeCancellationNotice } from '../../cancellation-policies/domain/cancellation-policy';
import { firstNameOnly } from '../../appointment-confirmations/application/confirmation-token';
import type {
  AssistantSettingsView,
  ConverseInput,
  WhatsappAssistantRepository,
} from '../domain/ports/whatsapp-assistant-repository.port';
import {
  ASSISTANT_OPTIONS,
  nextRateWindow,
  type AssistantContext,
  type AssistantDecision,
  type AssistantEffect,
  type AssistantLocation,
  type AssistantOption,
  type AssistantSession,
  type Awaiting,
} from '../domain/whatsapp-assistant';
import {
  WHATSAPP_ASSISTANT_SETTINGS_UPDATED,
  assistantHandoffAuditEvent,
  assistantLeadAuditEvent,
} from '../domain/whatsapp-assistant-audit';
import {
  DEFAULT_ASSISTANT_SETTINGS,
  type AssistantSettingsInput,
} from '../domain/whatsapp-assistant-settings';
import { HANDOFF_TITLES, timeLabels } from '../domain/whatsapp-assistant-texts';

type Tx = Prisma.TransactionClient;
type Handoff = Extract<AssistantEffect, { kind: 'HANDOFF' }>;

const TEMPLATE = 'assistant';
/** Tope de staff_tasks."contactMessage" (CHECK). */
const MAX_CONTACT_MESSAGE = 500;
/** De sobra para un teléfono: con más pacientes se pasa a recepción. */
const MAX_PATIENTS = 20;
const MAX_APPOINTMENTS = 50;

const SETTINGS_SELECT = {
  enabled: true,
  welcomeText: true,
  options: true,
  attentionDays: true,
  attentionFromMinute: true,
  attentionUntilMinute: true,
  updatedAt: true,
} as const satisfies Prisma.LocationWhatsappAssistantSettingsSelect;

type SettingsRow = Prisma.LocationWhatsappAssistantSettingsGetPayload<{
  select: typeof SETTINGS_SELECT;
}>;

/** Lo que admite leads."phoneE164" (CHECK). */
const LEAD_PHONE = /^\+[1-9][0-9]{6,14}$/;

const isAwaiting = (value: string | null): value is Awaiting =>
  value === 'NAME' || value === 'REASON';
const isOption = (value: string): value is AssistantOption =>
  (ASSISTANT_OPTIONS as readonly string[]).includes(value);

function toView(
  location: { id: string; name: string },
  row: SettingsRow | null | undefined,
): AssistantSettingsView {
  return {
    ...DEFAULT_ASSISTANT_SETTINGS,
    ...(row ? { ...row, options: row.options.filter(isOption) } : {}),
    locationId: location.id,
    locationName: location.name,
    updatedAt: row?.updatedAt ?? null,
  };
}

/** Lo ya escrito y lo nuevo, una línea por mensaje; se conserva el final. */
export function appendContactMessage(
  previous: string | null,
  message: string,
): string {
  const chars = [...(previous ? `${previous}\n${message}` : message)];
  return chars.length > MAX_CONTACT_MESSAGE
    ? `…${chars.slice(1 - MAX_CONTACT_MESSAGE).join('')}`
    : chars.join('');
}

const ACTIVE = {
  enabled: true,
  location: { deletedAt: null, isActive: true },
} as const satisfies Prisma.LocationWhatsappAssistantSettingsWhereInput;

@Injectable()
export class PrismaWhatsappAssistantRepository implements WhatsappAssistantRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async activeLocationIds(): Promise<string[]> {
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.locationWhatsappAssistantSettings.findMany({
        where: ACTIVE,
        select: { locationId: true },
      }),
    );
    return rows.map((r) => r.locationId);
  }

  converse(
    input: ConverseInput,
    decide: (
      session: AssistantSession,
      context: AssistantContext,
    ) => AssistantDecision,
  ): Promise<AssistantDecision | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const [{ id }] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO "whatsapp_assistant_sessions"
          ("id", "tenantId", "phoneHash", "updatedAt")
        VALUES (${randomUUID()}::uuid, ${tenantId}::uuid, ${input.phoneHash},
                pg_catalog.timezone('UTC', pg_catalog.now()))
        ON CONFLICT ("tenantId", "phoneHash")
          DO UPDATE SET "phoneHash" = EXCLUDED."phoneHash"
        RETURNING "id"`;
      await lockRow(tx, 'whatsapp_assistant_sessions', id);
      const row = await tx.whatsappAssistantSession.findUniqueOrThrow({
        where: { id },
      });
      const window = nextRateWindow(
        { startedAt: row.windowStartedAt, count: row.windowCount },
        input.now,
      );
      const windowData = {
        windowStartedAt: window.startedAt,
        windowCount: window.count,
      };
      const context = window.allowed
        ? await this.context(tx, tenantId, input)
        : null;
      if (!context || context.locations.length === 0) {
        await tx.whatsappAssistantSession.update({
          where: { id },
          data: windowData,
        });
        return null;
      }
      const decision = decide(
        {
          locationId: row.locationId,
          misses: row.misses,
          lastSeenAt: row.lastSeenAt,
          pausedUntil: row.pausedUntil,
          awaiting: isAwaiting(row.awaiting) ? row.awaiting : null,
        },
        context,
      );
      await tx.whatsappAssistantSession.update({
        where: { id },
        data: { ...windowData, ...decision.session },
      });
      if (decision.effect.kind === 'HANDOFF') {
        await this.handoff(tx, tenantId, id, decision.effect, context, input);
      } else if (decision.effect.kind === 'CREATE_LEAD') {
        await this.createLead(tx, tenantId, decision.effect, input);
      } else if (decision.effect.kind === 'LEAD_REASON') {
        await this.leadReason(tx, tenantId, decision.effect.reason, input);
      }
      return decision;
    });
  }

  private async context(
    tx: Tx,
    tenantId: string,
    input: ConverseInput,
  ): Promise<AssistantContext> {
    const { now } = input;
    const settings = await tx.locationWhatsappAssistantSettings.findMany({
      where: ACTIVE,
      select: {
        ...SETTINGS_SELECT,
        location: {
          select: {
            id: true,
            name: true,
            timeZone: true,
            locale: true,
            hourCycle: true,
          },
        },
      },
      orderBy: [{ location: { createdAt: 'asc' } }, { locationId: 'asc' }],
    });
    const locations = settings.flatMap((s): AssistantLocation[] => {
      const { id, name, timeZone, locale, hourCycle } = s.location;
      // Sin zona o formato no se pueden decir horas: esa sede no atiende.
      if (!timeZone || !isValidTimeZone(timeZone)) return [];
      if (!locale || !isHourCycle(hourCycle)) return [];
      return [
        {
          id,
          name,
          timeZone,
          locale,
          hourCycle,
          welcomeText: s.welcomeText,
          options: s.options.filter(isOption),
          attention: {
            days: s.attentionDays,
            fromMinute: s.attentionFromMinute,
            untilMinute: s.attentionUntilMinute,
          },
        },
      ];
    });
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { name: true },
    });
    const patients = await tx.patient.findMany({
      where: {
        deletedAt: null,
        OR: [
          { phoneE164: input.mobile },
          { id: { in: [...input.dependentIds] } },
        ],
      },
      select: { id: true, firstName: true },
      orderBy: [{ firstName: 'asc' }, { id: 'asc' }],
      take: MAX_PATIENTS,
    });
    const appointments = await tx.appointment.findMany({
      where: {
        deletedAt: null,
        patientId: { in: patients.map((p) => p.id) },
        locationId: { in: locations.map((l) => l.id) },
        status: { in: ['SCHEDULED', 'CONFIRMED'] },
        start: { gt: now },
      },
      select: {
        id: true,
        patientId: true,
        locationId: true,
        status: true,
        start: true,
      },
      orderBy: [{ start: 'asc' }, { id: 'asc' }],
      take: MAX_APPOINTMENTS,
    });
    const noticeHours = new Map<string, number | null>();
    for (const locationId of new Set(appointments.map((a) => a.locationId))) {
      const policy = await findCurrentPolicyInTx(tx, locationId);
      noticeHours.set(locationId, policy?.noticeHours ?? null);
    }
    return {
      now,
      clinicName: tenant.name,
      locations,
      patients: patients.map((p) => ({
        id: p.id,
        firstName: firstNameOnly(p.firstName) ?? 'Paciente',
      })),
      appointments: appointments.map((a) => {
        const sede = locations.find((l) => l.id === a.locationId)!;
        return {
          id: a.id,
          patientId: a.patientId,
          locationId: a.locationId,
          status: a.status === 'CONFIRMED' ? 'CONFIRMED' : 'SCHEDULED',
          start: a.start,
          ...timeLabels(a.start, sede),
          // La misma cuenta que una cancelación del paciente (DX-279).
          lateChange: computeCancellationNotice({
            start: a.start,
            cancelledAt: now,
            byKind: 'PATIENT_LINK',
            noticeHours: noticeHours.get(a.locationId) ?? null,
          }).lateCancellation,
        };
      }),
      canCreateLead:
        patients.length === 0 &&
        LEAD_PHONE.test(input.mobile) &&
        (await tx.lead.count({ where: { phoneE164: input.mobile } })) === 0,
    };
  }

  /**
   * El prospecto de un número desconocido (DX-556): sin autor ni responsable.
   * Si recepción lo dio de alta a la vez, gana el suyo.
   */
  private async createLead(
    tx: Tx,
    tenantId: string,
    effect: Extract<AssistantEffect, { kind: 'CREATE_LEAD' }>,
    input: ConverseInput,
  ): Promise<void> {
    const id = randomUUID();
    const { count } = await tx.lead.createMany({
      data: {
        id,
        tenantId,
        locationId: effect.locationId,
        fullName: effect.fullName,
        phone: phoneInternational(input.mobile, null) ?? input.mobile,
        phoneE164: input.mobile,
        channel: 'WHATSAPP',
        fromAssistant: true,
      },
      skipDuplicates: true,
    });
    if (count === 0) return;
    await writeAuditEvent(
      tx,
      assistantLeadAuditEvent(input.request, {
        tenantId,
        locationId: effect.locationId,
        leadId: id,
        reason: 'LEAD_CREATED',
      }),
    );
  }

  /** El motivo, solo en el prospecto que abrió el asistente y aún sin él. */
  private async leadReason(
    tx: Tx,
    tenantId: string,
    reason: string,
    input: ConverseInput,
  ): Promise<void> {
    const pending = {
      phoneE164: input.mobile,
      fromAssistant: true,
      interestReason: null,
      stage: 'NEW',
    } as const;
    const lead = await tx.lead.findFirst({
      where: pending,
      select: { id: true, locationId: true },
    });
    if (!lead) return;
    const { count } = await tx.lead.updateMany({
      where: { ...pending, id: lead.id },
      data: { interestReason: reason },
    });
    if (count === 0) return;
    await writeAuditEvent(
      tx,
      assistantLeadAuditEvent(input.request, {
        tenantId,
        locationId: lead.locationId,
        leadId: lead.id,
        reason: 'LEAD_UPDATED',
      }),
    );
  }

  /**
   * La tarea de recepción de esta conversación: una abierta como mucho (la
   * sesión está bloqueada). Si recepción ya la cerró, el mensaje abre otra.
   */
  private async handoff(
    tx: Tx,
    tenantId: string,
    sessionId: string,
    effect: Handoff,
    context: AssistantContext,
    input: {
      now: Date;
      contactPhone: string | null;
      request: AuditRequestMeta | null;
    },
  ): Promise<void> {
    const open = await tx.staffTask.findFirst({
      where: {
        whatsappSessionId: sessionId,
        status: 'OPEN',
        suppressedAt: null,
      },
      select: { id: true, contactMessage: true },
      orderBy: { createdAt: 'desc' },
    });
    if (open) {
      if (!effect.message) return;
      const { count } = await tx.staffTask.updateMany({
        where: { id: open.id, status: 'OPEN', suppressedAt: null },
        data: {
          contactMessage: appendContactMessage(
            open.contactMessage,
            effect.message,
          ),
        },
      });
      // Si la cerraron justo ahora, sigue abajo y abre otra.
      if (count > 0) return;
    }
    const sede = context.locations.find((l) => l.id === effect.locationId)!;
    const task = await tx.staffTask.create({
      data: {
        tenantId,
        locationId: effect.locationId,
        title: HANDOFF_TITLES[effect.reason],
        assigneeRole: ClinicRole.RECEPTION,
        dueOn: new Date(
          `${civilDateIn(input.now, sede.timeZone)}T00:00:00.000Z`,
        ),
        priority: 'HIGH',
        patientId: effect.patientId,
        appointmentId: effect.appointmentId,
        whatsappSessionId: sessionId,
        contactPhone: input.contactPhone,
        contactMessage: effect.message
          ? appendContactMessage(null, effect.message)
          : null,
      },
      select: { id: true },
    });
    if (effect.appointmentId) {
      await this.mark(tx, effect.appointmentId, input.now);
    }
    await writeAuditEvent(
      tx,
      assistantHandoffAuditEvent(input.request, {
        tenantId,
        locationId: effect.locationId,
        taskId: task.id,
        patientId: effect.patientId,
      }),
    );
  }

  private async mark(tx: Tx, appointmentId: string, now: Date): Promise<void> {
    await tx.appointment.updateMany({
      where: { id: appointmentId, deletedAt: null },
      data: { whatsappAssistantAt: now },
    });
  }

  async markAppointment(appointmentId: string, now: Date): Promise<void> {
    await this.prisma.runWithTenant((tx) => this.mark(tx, appointmentId, now));
  }

  async recordOutgoing(input: {
    id: string;
    recipientMasked: string;
    recipientHash: string;
    sendingUntil: Date;
  }): Promise<void> {
    await this.prisma.runWithTenant((tx) =>
      tx.outboundMessage.create({
        data: {
          ...input,
          tenantId: this.tenantContext.requireTenantId(),
          channel: 'WHATSAPP',
          template: TEMPLATE,
          status: 'SENDING',
        },
        select: { id: true },
      }),
    );
  }

  listSettings(): Promise<AssistantSettingsView[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const locations = await tx.location.findMany({
        where: { deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          name: true,
          whatsappAssistantSettings: { select: SETTINGS_SELECT },
        },
      });
      return locations.map((l) => toView(l, l.whatsappAssistantSettings[0]));
    });
  }

  saveSettings(
    locationId: string,
    input: AssistantSettingsInput,
    audit: AuditRequestContext,
  ): Promise<AssistantSettingsView | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // La sede serializa dos guardados (como el resto de sus ajustes).
      if (!(await lockRow(tx, 'locations', locationId, 'NO KEY UPDATE'))) {
        return null;
      }
      const location = await tx.location.findFirst({
        where: { id: locationId, deletedAt: null },
        select: { id: true, name: true },
      });
      if (!location) return null;
      const before = toView(
        location,
        await tx.locationWhatsappAssistantSettings.findFirst({
          where: { locationId },
          select: SETTINGS_SELECT,
        }),
      );
      const data = { ...input, updatedById: audit.actor.userId };
      const saved = toView(
        location,
        await tx.locationWhatsappAssistantSettings.upsert({
          where: { tenantId_locationId: { tenantId, locationId } },
          create: { tenantId, locationId, ...data },
          update: data,
          select: SETTINGS_SELECT,
        }),
      );
      const event = configAuditEvent(audit, {
        action: 'UPDATE',
        resourceType: 'REMINDER_SETTINGS',
        resourceId: locationId,
        locationId,
        reason: WHATSAPP_ASSISTANT_SETTINGS_UPDATED,
        before: snapshot(before),
        after: snapshot(saved),
        hiddenFields: ['assistantWelcomeText'],
      });
      if (event) await writeAuditEvent(tx, event);
      return saved;
    });
  }
}

const snapshot = (s: AssistantSettingsInput) => ({
  assistantEnabled: s.enabled,
  assistantWelcomeText: s.welcomeText,
  assistantOptions: s.options,
  assistantDays: s.attentionDays,
  assistantFromMinute: s.attentionFromMinute,
  assistantUntilMinute: s.attentionUntilMinute,
});
