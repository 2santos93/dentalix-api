import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CreateConfirmationLinkUseCase } from '../../appointment-confirmations/application/use-cases/create-confirmation-link.use-case';
import { hashConfirmationToken } from '../../appointment-confirmations/application/confirmation-token';
import {
  APPOINTMENT_CONFIRMATION_REPOSITORY,
  type AppointmentConfirmationRepository,
} from '../../appointment-confirmations/domain/ports/appointment-confirmation-repository.port';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { requireLocationFormat } from '../../../shared/locations/location-regional';
import { requireLocationTimeZone } from '../../../shared/locations/location-time-zone';
import { maskRecipient } from '../../notifications/outbound/domain/mask-recipient';
import type { JobContext, JobPayload } from '../../jobs/domain/job';
import {
  MAX_LEAD_HOURS,
  MIN_LEAD_HOURS,
} from '../../reminders/domain/reminder-lead-hours';
import {
  MESSAGING_PROVIDER,
  MessagingProviderError,
  type MessagingProvider,
  type TemplateMessage,
} from '../domain/messaging-provider.port';
import {
  WHATSAPP_REPOSITORY,
  type WhatsappOutboundRow,
  type WhatsappRepository,
  type WhatsappSendContext,
} from '../domain/ports/whatsapp-repository.port';
import {
  decideWhatsappReminder,
  sedeMonthRange,
  type WhatsappSkipReason,
} from '../domain/whatsapp-reminder-decision';
import { buildReminderTemplate } from '../domain/whatsapp-template';
import { effectiveRateUsd } from '../domain/whatsapp-cost';
import { finalFailureReason } from '../domain/whatsapp-failure';
import {
  WHATSAPP_CIPHER,
  WhatsappCipher,
} from '../infrastructure/whatsapp-cipher';
import {
  WHATSAPP_CONFIG,
  type WhatsappConfig,
} from '../infrastructure/whatsapp-config';
import { WhatsappClock } from './whatsapp-clock';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Motivo (en español) con que se cancela un pendiente que ya no debe salir. */
const SKIP_TEXT: Record<WhatsappSkipReason, string> = {
  DELETED: 'No se envió: la cita se eliminó.',
  CANCELLED: 'No se envió: la cita se canceló.',
  COMPLETED: 'No se envió: la cita ya se atendió.',
  NO_SHOW: 'No se envió: la cita quedó como no asistida.',
  IN_CLINIC: 'No se envió: el paciente ya está en la clínica.',
  RESCHEDULED:
    'No se envió: la cita se reprogramó (el horario nuevo tiene el suyo).',
  CONFIRMED: 'No se envió: la cita ya estaba confirmada.',
  DISABLED: 'No se envió: la sede desactivó los recordatorios por WhatsApp.',
  NOT_CONFIGURED: 'No se envió: la clínica quitó su canal de WhatsApp.',
  TOO_LATE: 'No se envió: ya era tarde para este recordatorio.',
  OPTED_OUT: 'No se envió: el paciente se dio de baja de los recordatorios.',
  CHANNEL_NOT_WHATSAPP: 'No se envió: el paciente ya no prefiere WhatsApp.',
  NO_OPT_IN: 'No se envió: el paciente no aceptó recibir WhatsApp.',
  NO_MOBILE: 'No se envió: el paciente no tiene un móvil válido.',
};

const INTERNAL_FAILURE = 'Error interno al preparar el mensaje de WhatsApp.';

interface ParsedPayload {
  appointmentId: string;
  leadHours: number;
  start: Date;
}

/** Lo que va cifrado en el payload del mensaje pendiente. */
type PendingPayload = TemplateMessage;

function parsePayload(payload: JobPayload): ParsedPayload {
  const { appointmentId, leadHours, start } = payload;
  const startDate = typeof start === 'string' ? new Date(start) : null;
  if (
    typeof appointmentId !== 'string' ||
    !UUID.test(appointmentId) ||
    typeof leadHours !== 'number' ||
    !Number.isInteger(leadHours) ||
    leadHours < MIN_LEAD_HOURS ||
    leadHours > MAX_LEAD_HOURS ||
    !startDate ||
    Number.isNaN(startDate.getTime())
  ) {
    throw new Error('whatsapp.send-reminder: payload inválido');
  }
  return { appointmentId, leadHours, start: startDate };
}

function assertLeaseHeld(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Intento abortado');
}

/**
 * DX-126: envío de UN recordatorio por WhatsApp (trabajo de la cola, con la
 * clínica del trabajo en el contexto). No se fía del payload: relee cita,
 * paciente, sede, ajustes y canal bajo RLS y decide JUSTO antes de enviar.
 *
 * Idempotente (la cola entrega «al menos una vez»): la fila de
 * outbound_messages, única por (cita, antelación, hora de inicio), es el
 * reclamo y la cola del mensaje. Un intento caído se retoma donde quedó: con
 * la fila PENDING se reenvía; en cualquier otro estado ya terminó. El tope
 * mensual de la sede se comprueba al reclamar, con el candado de la sede.
 *
 * Fallo del proveedor: uno permanente (número sin WhatsApp, plantilla no
 * aprobada, credenciales) deja el mensaje FAILED sin más intentos; uno
 * transitorio se reintenta y, en el último intento, queda FAILED. Siempre
 * con el motivo en español y sin el payload cifrado.
 */
@Injectable()
export class SendWhatsappReminder {
  private readonly logger = new Logger('WhatsApp');

  constructor(
    @Inject(WHATSAPP_REPOSITORY) private readonly repo: WhatsappRepository,
    @Inject(MESSAGING_PROVIDER) private readonly provider: MessagingProvider,
    @Inject(WHATSAPP_CIPHER) private readonly cipher: WhatsappCipher,
    @Inject(WHATSAPP_CONFIG) private readonly config: WhatsappConfig,
    private readonly createLink: CreateConfirmationLinkUseCase,
    @Inject(APPOINTMENT_CONFIRMATION_REPOSITORY)
    private readonly confirmations: AppointmentConfirmationRepository,
    private readonly tenantContext: TenantContextService,
    private readonly clock: WhatsappClock,
  ) {}

  async handle(payload: JobPayload, context?: JobContext): Promise<void> {
    const parsed = parsePayload(payload);
    const attempt = context?.attempt ?? 1;
    const maxAttempts = context?.maxAttempts ?? this.config.maxAttempts;
    const final = attempt >= maxAttempts && !context?.signal.aborted;
    let outboundId: string | null = null;
    try {
      await this.send(parsed, final, context?.signal, (id) => {
        outboundId = id;
      });
    } catch (error) {
      // Un error que no es del proveedor (BD, descifrado...): en el último
      // intento el mensaje no se queda PENDING para siempre.
      if (final && outboundId) {
        await this.repo.markAttemptFailed(
          outboundId,
          INTERNAL_FAILURE,
          true,
          this.clock.now(),
        );
      }
      throw error;
    }
  }

  private async send(
    { appointmentId, leadHours, start }: ParsedPayload,
    final: boolean,
    signal: AbortSignal | undefined,
    onRow: (id: string) => void,
  ): Promise<void> {
    const tenantId = this.tenantContext.requireTenantId();
    const existing = await this.repo.findReminderOutbound(
      appointmentId,
      leadHours,
      start,
    );
    if (existing && existing.status !== 'PENDING') return;

    const ctx = await this.repo.loadSendContext(appointmentId);
    if (!ctx) {
      this.logger.warn({
        event: 'whatsapp.appointment_missing',
        appointmentId,
      });
      if (existing)
        await this.repo.cancelPending(existing.id, SKIP_TEXT.DELETED);
      return;
    }
    const now = this.clock.now();
    const timeZone = requireLocationTimeZone({
      id: ctx.appointment.locationId,
      timeZone: ctx.location.timeZone,
    });
    const decision = decideWhatsappReminder({
      appointment: ctx.appointment,
      expectedStart: start,
      leadHours,
      settings: ctx.settings,
      channelConfigured: ctx.channel !== null,
      contact: ctx.contact,
      timeZone,
      now,
    });
    if (decision.action === 'SKIP') {
      if (existing) {
        await this.repo.cancelPending(existing.id, SKIP_TEXT[decision.reason]);
      }
      this.logger.log({
        event: 'whatsapp.skipped',
        appointmentId,
        leadHours,
        reason: decision.reason,
      });
      return;
    }
    const channel = ctx.channel!;

    assertLeaseHeld(signal);
    const row =
      existing ??
      (await this.claim(ctx, tenantId, timeZone, leadHours, start, now));
    if (!row) return;
    onRow(row.id);
    if (row.status !== 'PENDING') return;

    // El enlace de confirmación que responden los botones (DX-005): el
    // automático conserva los que ya tenía el paciente.
    if (!row.confirmationId) {
      assertLeaseHeld(signal);
      const link = await this.createLink.execute({
        appointmentId,
        automatic: true,
      });
      const issued = await this.confirmations.findByTokenHash(
        hashConfirmationToken(link.token),
      );
      if (issued) {
        await this.repo.attachConfirmation(row.id, issued.confirmation.id);
      }
    }

    const blob = await this.repo.loadPayload(row.id);
    if (!blob) return;
    const message = this.cipher.decryptPayload<PendingPayload>(
      blob,
      tenantId,
      row.id,
    );
    const accessToken = this.cipher.decryptSecret(
      channel.accessTokenEnc,
      tenantId,
      'accessToken',
    );

    // Última puerta antes del efecto externo.
    assertLeaseHeld(signal);
    try {
      const sent = await this.provider.sendTemplate(
        { phoneNumberId: channel.phoneNumberId, accessToken },
        message,
      );
      await this.repo.markSent(
        row.id,
        sent.providerMessageId,
        this.clock.now(),
      );
      this.logger.log({
        event: 'whatsapp.sent',
        appointmentId,
        leadHours,
        outboundId: row.id,
        provider: this.provider.name,
      });
    } catch (error) {
      if (!(error instanceof MessagingProviderError)) throw error;
      const isFinal = error.permanent || final;
      await this.repo.markAttemptFailed(
        row.id,
        isFinal ? finalFailureReason(error.reason) : error.reason,
        isFinal,
        this.clock.now(),
      );
      this.logger.warn({
        event: isFinal ? 'whatsapp.failed' : 'whatsapp.retry',
        appointmentId,
        outboundId: row.id,
        code: error.code,
        permanent: error.permanent,
      });
      // Transitorio y quedan intentos: la cola lo reintenta con backoff.
      if (!isFinal) throw error;
    }
  }

  /**
   * Prepara el mensaje (plantilla con sus variables cerradas, cifrada) y lo
   * reclama. null = el tope mensual de la sede lo dejó sin enviar.
   */
  private async claim(
    ctx: WhatsappSendContext,
    tenantId: string,
    timeZone: string,
    leadHours: number,
    start: Date,
    now: Date,
  ): Promise<WhatsappOutboundRow | null> {
    const channel = ctx.channel!;
    const fmt = requireLocationFormat({
      id: ctx.appointment.locationId,
      locale: ctx.location.locale,
      hourCycle: ctx.location.hourCycle,
    });
    const to = ctx.contact.mobileE164!;
    const message = buildReminderTemplate({
      to,
      patientFirstName: ctx.patientFirstName,
      start: ctx.appointment.start,
      timeZone,
      locale: fmt.locale,
      hourCycle: fmt.hourCycle,
      locationName: ctx.location.name,
      templateName: channel.templateName,
      templateLanguage: channel.templateLanguage,
    });
    const id = randomUUID();
    const month = sedeMonthRange(now, timeZone);
    const claimed = await this.repo.claim({
      id,
      appointmentId: ctx.appointment.id,
      locationId: ctx.appointment.locationId,
      leadHours,
      start,
      recipientMasked: maskRecipient('WHATSAPP', to),
      recipientHash: this.cipher.hashPhone(to, tenantId),
      payload: this.cipher.encryptPayload(message, tenantId, id),
      language: message.languageCode.replace('_', '-'),
      costEstimateUsd: effectiveRateUsd(
        channel.utilityRateUsd,
        this.config.platformUtilityRateUsd,
      ),
      monthlyCap: ctx.settings?.whatsappMonthlyCap ?? null,
      monthFrom: month.from,
      monthTo: month.to,
    });
    if (claimed.kind === 'CAPPED') {
      this.logger.warn({
        event: 'whatsapp.monthly_cap_reached',
        locationId: ctx.appointment.locationId,
        appointmentId: ctx.appointment.id,
        used: claimed.used,
        cap: ctx.settings?.whatsappMonthlyCap ?? null,
      });
      return null;
    }
    return claimed.row;
  }
}
