import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { parsePhone } from '../../../shared/phone/phone-number';
import { hashConfirmationToken } from '../../appointment-confirmations/application/confirmation-token';
import { CreateConfirmationLinkUseCase } from '../../appointment-confirmations/application/use-cases/create-confirmation-link.use-case';
import { RespondConfirmationByChannelUseCase } from '../../appointment-confirmations/application/use-cases/respond-confirmation-by-channel.use-case';
import {
  APPOINTMENT_CONFIRMATION_REPOSITORY,
  type AppointmentConfirmationRepository,
} from '../../appointment-confirmations/domain/ports/appointment-confirmation-repository.port';
import type { AuditRequestMeta } from '../../audit/domain/audit-request-context';
import { maskRecipient } from '../../notifications/outbound/domain/mask-recipient';
import {
  MESSAGING_PROVIDER,
  MessagingProviderError,
  type MessagingProvider,
} from '../domain/messaging-provider.port';
import {
  WHATSAPP_ASSISTANT_REPOSITORY,
  type WhatsappAssistantRepository,
} from '../domain/ports/whatsapp-assistant-repository.port';
import {
  WHATSAPP_REPOSITORY,
  type ReplyTarget,
  type WhatsappRepository,
} from '../domain/ports/whatsapp-repository.port';
import {
  assistantInput,
  decideAssistant,
  isAssistantChoiceId,
  type AssistantReply,
} from '../domain/whatsapp-assistant';
import {
  ASSISTANT_FOOTER,
  LIST_BUTTON,
} from '../domain/whatsapp-assistant-texts';
import { finalFailureReason } from '../domain/whatsapp-failure';
import { dependentsNoticedAt } from '../domain/whatsapp-responsible';
import type {
  InboundContent,
  MessageEvent,
} from '../domain/whatsapp-webhook-payload';
import {
  WHATSAPP_CIPHER,
  WhatsappCipher,
} from '../infrastructure/whatsapp-cipher';
import { AssistantBooking } from './assistant-booking';
import { AssistantReschedule } from './assistant-reschedule';
import { SENDING_LEASE_MS } from './send-whatsapp-reminder';
import { WhatsappClock } from './whatsapp-clock';

/** Lo que admite staff_tasks."contactPhone" (CHECK). */
const CONTACT_PHONE = /^\+[1-9][0-9]{5,19}$/;

/**
 * DX-575: contesta a quien escribe a la clínica por WhatsApp con un menú fijo
 * (sin IA): confirmar, cambiar o pedir cita, o pasar a recepción. La decisión es pura
 * (`decideAssistant`) y se toma con la conversación bloqueada; confirmar,
 * cambiar y enviar van después, fuera de esa transacción.
 *
 * El teléfono NO prueba quién escribe: nunca se contesta con apellidos,
 * importes ni datos clínicos. Solo se escribe en respuesta a un mensaje
 * entrante, así que siempre es dentro de la ventana de 24 h de Meta. Los
 * registros no llevan el teléfono ni el texto.
 */
@Injectable()
export class AnswerWhatsappAssistantUseCase {
  private readonly logger = new Logger('WhatsApp');

  constructor(
    @Inject(WHATSAPP_ASSISTANT_REPOSITORY)
    private readonly repo: WhatsappAssistantRepository,
    @Inject(WHATSAPP_REPOSITORY) private readonly whatsapp: WhatsappRepository,
    @Inject(WHATSAPP_CIPHER) private readonly cipher: WhatsappCipher,
    @Inject(MESSAGING_PROVIDER) private readonly provider: MessagingProvider,
    @Inject(APPOINTMENT_CONFIRMATION_REPOSITORY)
    private readonly confirmations: AppointmentConfirmationRepository,
    private readonly createLink: CreateConfirmationLinkUseCase,
    private readonly respond: RespondConfirmationByChannelUseCase,
    private readonly reschedule: AssistantReschedule,
    private readonly booking: AssistantBooking,
    private readonly clock: WhatsappClock,
  ) {}

  /**
   * ¿Lo atiende el asistente? Solo si alguna sede lo tiene encendido y:
   * - pulsó una opción del propio asistente; o
   * - no está citando un recordatorio y el último que se le envió (si lo
   *   hay) no es de una sede sin asistente. En esos casos lo lee recepción
   *   en la cita, como siempre (DX-126).
   */
  async shouldAnswer(
    content: InboundContent,
    target: ReplyTarget | null,
  ): Promise<boolean> {
    const own =
      content.type === 'BUTTON' && isAssistantChoiceId(content.payload);
    if (!own && target?.byContext) return false;
    const active = await this.repo.activeLocationIds();
    if (active.length === 0) return false;
    return (
      own ||
      !target ||
      (target.locationId !== null && active.includes(target.locationId))
    );
  }

  async answer(
    tenantId: string,
    event: MessageEvent,
    text: string,
    now: Date,
    request: AuditRequestMeta,
  ): Promise<void> {
    const from = `+${event.from}`;
    const mobile = parsePhone(from, null)?.e164 ?? from;
    const phoneHash = this.cipher.hashPhone(from, tenantId);
    // La misma regla del envío: sus dependientes cuyos avisos le llegan.
    const dependentIds = dependentsNoticedAt(
      await this.whatsapp.responsibleDependents(mobile, now),
      mobile,
    );
    const input = assistantInput(event.content, text);
    const decision = await this.repo.converse(
      {
        phoneHash,
        mobile,
        contactPhone: CONTACT_PHONE.test(from) ? from : null,
        dependentIds,
        now,
        request,
      },
      (session, context) => decideAssistant(session, input, context),
    );
    if (!decision) {
      this.logger.warn({ event: 'whatsapp.assistant_ignored' });
      return;
    }
    let { reply } = decision;
    const { effect } = decision;
    if (effect.kind === 'CONFIRM') {
      const confirmed = await this.confirm(effect.appointmentId, now, request);
      if (!confirmed) reply = effect.fallback;
    } else if (effect.kind === 'OFFER_SLOTS') {
      reply = await this.reschedule.offer(effect, now);
    } else if (effect.kind === 'MOVE') {
      const { moved, ...answer } = await this.reschedule.move(
        effect,
        now,
        request,
      );
      if (moved) await this.repo.markAppointment(effect.appointmentId, now);
      reply = answer;
    } else if (effect.kind === 'OFFER_TYPES') {
      reply = await this.booking.types(effect);
    } else if (effect.kind === 'OFFER_BOOK_SLOTS') {
      reply = await this.booking.times(effect, now);
    } else if (effect.kind === 'BOOK') {
      const { appointmentId, ...answer } = await this.booking.book(
        effect,
        now,
        request,
      );
      if (appointmentId) await this.repo.markAppointment(appointmentId, now);
      reply = answer;
    }
    this.logger.log({
      event: 'whatsapp.assistant',
      effect: effect.kind,
      replied: reply !== null,
    });
    if (reply) await this.send(tenantId, from, phoneHash, reply);
  }

  /**
   * Confirma por el enlace de DX-005 (se emite uno y se responde): los
   * mismos efectos, reglas y auditoría que si el paciente lo abriera. false =
   * la cita ya no se puede confirmar (cambió, se canceló o ya empezó).
   */
  private async confirm(
    appointmentId: string,
    now: Date,
    request: AuditRequestMeta,
  ): Promise<boolean> {
    let token: string;
    try {
      ({ token } = await this.createLink.execute({
        appointmentId,
        automatic: true,
      }));
    } catch (error) {
      // 404, 409 o 400: la cita cambió entre medias. Lo demás se propaga.
      if (error instanceof HttpException && error.getStatus() < 500) {
        return false;
      }
      throw error;
    }
    const link = await this.confirmations.findByTokenHash(
      hashConfirmationToken(token),
    );
    if (!link) return false;
    const outcome = await this.respond.execute({
      confirmationId: link.confirmation.id,
      response: 'CONFIRM',
      now,
      request,
      origin: 'ASSISTANT',
    });
    if (outcome !== 'OK') return false;
    await this.repo.markAppointment(appointmentId, now);
    return true;
  }

  /**
   * Un fallo del envío no se lanza: lo que el paciente pidió ya está hecho y
   * que Meta repitiera el entrante lo haría dos veces. Queda registrado.
   */
  private async send(
    tenantId: string,
    to: string,
    recipientHash: string,
    reply: AssistantReply,
  ): Promise<void> {
    const channel = await this.whatsapp.findChannel();
    if (!channel) return;
    const id = randomUUID();
    await this.repo.recordOutgoing({
      id,
      recipientMasked: maskRecipient('WHATSAPP', to),
      recipientHash,
      sendingUntil: new Date(this.clock.now().getTime() + SENDING_LEASE_MS),
    });
    try {
      const { providerMessageId } = await this.provider.sendInteractive(
        {
          phoneNumberId: channel.phoneNumberId,
          accessToken: this.cipher.decryptSecret(
            channel.accessTokenEnc,
            tenantId,
            'accessToken',
          ),
        },
        {
          to,
          ...reply,
          footer: ASSISTANT_FOOTER,
          listButton: LIST_BUTTON,
          callbackData: id,
        },
      );
      await this.whatsapp.markSent(id, providerMessageId, this.clock.now());
    } catch (error) {
      const known =
        error instanceof MessagingProviderError && error.outcome === 'REJECTED';
      if (known) {
        await this.whatsapp.failSend(
          id,
          finalFailureReason(error.reason),
          this.clock.now(),
        );
      }
      // Si pudo salir, la fila sigue SENDING: la decide el webhook de estado.
      this.logger.warn({
        event: known
          ? 'whatsapp.assistant_failed'
          : 'whatsapp.assistant_unconfirmed',
        outboundId: id,
        error: error instanceof MessagingProviderError ? error.code : 'Error',
      });
    }
  }
}
