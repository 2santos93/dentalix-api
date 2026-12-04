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
  whatsappRecipient,
  type WhatsappRecipient,
  type WhatsappSkipReason,
} from '../domain/whatsapp-reminder-decision';
import { civilDateIn } from '../../../shared/time/civil-day';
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
  RESPONSIBLE_NO_MOBILE:
    'No se envió: el responsable que recibe los avisos del paciente no tiene un móvil válido.',
};

/**
 * DX-126-bis/ter: los motivos que dejan su fila «no enviado» aunque no hubiera
 * ninguna: el paciente no se puede alcanzar y la clínica puede arreglarlo
 * (pedir el consentimiento o un móvil). Los demás (cita cancelada, baja...)
 * solo cancelan la fila pendiente si ya la había.
 */
const RECORDED_SKIPS: ReadonlySet<WhatsappSkipReason> = new Set([
  'NO_OPT_IN',
  'NO_MOBILE',
  'RESPONSIBLE_NO_MOBILE',
]);

/**
 * DX-126-bis: plazo del envío en curso (SENDING). Holgado frente al tiempo de
 * espera del proveedor (≤ 60 s): al vencer sin confirmación la fila queda
 * «envío sin confirmar» y nunca se reenvía.
 */
export const SENDING_LEASE_MS = 15 * 60_000;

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
 * reclamo y la cola del mensaje. El tope mensual de la sede se comprueba al
 * reclamar, con el candado de la sede.
 *
 * DX-126-bis, candado de envío por fila: antes de llamar al proveedor la
 * fila pasa de PENDING a SENDING con un UPDATE condicional; solo quien lo
 * gana envía. De SENDING solo se sale con lo que se SABE: SENT (wamid),
 * FAILED (rechazo permanente o último intento) o de vuelta a PENDING cuando
 * el proveedor RECHAZÓ el envío (no salió) y quedan intentos. Si el
 * resultado es desconocido (tiempo de espera, 5xx, el worker muere a mitad)
 * la fila se queda SENDING: la decide el webhook de estado (por el wamid o
 * por el id de la fila que viaja como dato opaco) o, al vencer el plazo,
 * queda FAILED «envío sin confirmar». Nunca un doble envío.
 *
 * DX-126-bis, destinatario: la regla de DX-203 (la del email): un menor o un
 * paciente sin móvil va al móvil del responsable que recibe avisos.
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
    if (existing?.status === 'SENDING') {
      // Otro intento (quizá de un worker muerto) ya llamó al proveedor: este
      // no reenvía. Vencido el plazo, queda «envío sin confirmar».
      await this.settleStale(existing);
      return;
    }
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
    const recipient = whatsappRecipient({
      patient: {
        ...ctx.notice.patient,
        mobileE164: ctx.contact.mobileE164,
      },
      responsibles: ctx.notice.responsibles,
      majorityAge: ctx.notice.majorityAge,
      today: civilDateIn(now, timeZone),
      timeZone,
      majorityReview: ctx.notice.majorityReview,
      automatic: true,
    });
    const decision = decideWhatsappReminder({
      appointment: ctx.appointment,
      expectedStart: start,
      leadHours,
      settings: ctx.settings,
      channelConfigured: ctx.channel !== null,
      contact: {
        ...ctx.contact,
        mobileE164: recipient.mobileE164,
        responsibleWithoutMobile: recipient.responsibleWithoutMobile,
      },
      timeZone,
      now,
    });
    if (decision.action === 'SKIP') {
      if (existing) {
        await this.repo.cancelPending(existing.id, SKIP_TEXT[decision.reason]);
      } else if (RECORDED_SKIPS.has(decision.reason)) {
        // El motivo queda en el registro (panel «Mensajes», cifra «No
        // enviados»), sin teléfono.
        await this.repo.recordSkipped({
          id: randomUUID(),
          appointmentId,
          locationId: ctx.appointment.locationId,
          leadHours,
          start,
          recipientKind: recipient.kind,
          reason: SKIP_TEXT[decision.reason],
        });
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
      (await this.claim(
        ctx,
        recipient,
        tenantId,
        timeZone,
        leadHours,
        start,
        now,
      ));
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

    const accessToken = this.cipher.decryptSecret(
      channel.accessTokenEnc,
      tenantId,
      'accessToken',
    );

    // Última puerta antes del efecto externo, y el candado: solo quien pasa
    // la fila de PENDING a SENDING sigue.
    assertLeaseHeld(signal);
    const blob = await this.repo.beginSend(
      row.id,
      new Date(this.clock.now().getTime() + SENDING_LEASE_MS),
    );
    if (!blob) {
      this.logger.log({
        event: 'whatsapp.send_lost',
        appointmentId,
        outboundId: row.id,
      });
      return;
    }
    let message: PendingPayload;
    try {
      message = this.cipher.decryptPayload<PendingPayload>(
        blob,
        tenantId,
        row.id,
      );
    } catch (error) {
      // No llegó al proveedor: se devuelve la fila (y cuenta el intento).
      if (final) await this.repo.failSend(row.id, INTERNAL_FAILURE, now);
      else await this.repo.releaseSend(row.id, INTERNAL_FAILURE);
      throw error;
    }
    try {
      const sent = await this.provider.sendTemplate(
        { phoneNumberId: channel.phoneNumberId, accessToken },
        { ...message, callbackData: row.id },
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
        recipientKind: recipient.kind,
      });
    } catch (error) {
      if (!(error instanceof MessagingProviderError)) {
        // Después de llamar al proveedor (p. ej. la BD falló al guardar el
        // wamid): pudo salir. La fila se queda SENDING; la decide el webhook.
        this.logger.warn({
          event: 'whatsapp.send_unconfirmed',
          appointmentId,
          outboundId: row.id,
          error: error instanceof Error ? error.name : 'Error',
        });
        return;
      }
      if (error.outcome === 'UNKNOWN') {
        // Pudo salir: nunca se reintenta (ni se lanza: la cola no repite).
        this.logger.warn({
          event: 'whatsapp.send_unconfirmed',
          appointmentId,
          outboundId: row.id,
          code: error.code,
        });
        return;
      }
      const isFinal = error.permanent || final;
      if (isFinal) {
        await this.repo.failSend(
          row.id,
          finalFailureReason(error.reason),
          this.clock.now(),
        );
      } else {
        await this.repo.releaseSend(row.id, error.reason);
      }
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
   * Un SENDING que otro intento dejó: con el plazo vencido, «envío sin
   * confirmar» (el barrido hace lo mismo con todos los de la clínica).
   */
  private async settleStale(row: WhatsappOutboundRow): Promise<void> {
    const now = this.clock.now();
    if (row.sendingUntil && row.sendingUntil.getTime() <= now.getTime()) {
      const expired = await this.repo.expireSending(now);
      this.logger.warn({
        event: 'whatsapp.send_expired',
        outboundId: row.id,
        expired,
      });
    }
  }

  /**
   * Prepara el mensaje (plantilla con sus variables cerradas, cifrada) y lo
   * reclama. null = el tope mensual de la sede lo dejó sin enviar.
   */
  private async claim(
    ctx: WhatsappSendContext,
    recipient: WhatsappRecipient,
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
    // El móvil al que va: el del paciente o el de su responsable (DX-203).
    const to = recipient.mobileE164!;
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
      recipientKind: recipient.kind,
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
