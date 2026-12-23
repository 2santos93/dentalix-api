import { Inject, Injectable, Logger } from '@nestjs/common';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { RespondConfirmationByChannelUseCase } from '../../appointment-confirmations/application/use-cases/respond-confirmation-by-channel.use-case';
import { OptOutByMessageUseCase } from '../../reminders/application/use-cases/reminder-opt-out.use-cases';
import type { AuditRequestMeta } from '../../audit/domain/audit-request-context';
import {
  WHATSAPP_REPOSITORY,
  type ReplyTarget,
  type WhatsappRepository,
} from '../domain/ports/whatsapp-repository.port';
import type { QuickReplyPayload } from '../domain/messaging-provider.port';
import { mapReply } from '../domain/whatsapp-reply';
import { AnswerWhatsappAssistantUseCase } from './answer-whatsapp-assistant.use-case';
import {
  failureReasonFor,
  finalFailureReason,
} from '../domain/whatsapp-failure';
import { isValidWebhookSignature } from '../domain/whatsapp-webhook-signature';
import {
  parseWebhookEvents,
  webhookPhoneNumberIds,
  type MessageEvent,
  type StatusEvent,
} from '../domain/whatsapp-webhook-payload';
import {
  WHATSAPP_CIPHER,
  WhatsappCipher,
} from '../infrastructure/whatsapp-cipher';
import { WhatsappClock } from './whatsapp-clock';
import { dependentsNoticedAt } from '../domain/whatsapp-responsible';
import { parsePhone } from '../../../shared/phone/phone-number';

const RESPONSE: Record<QuickReplyPayload, 'CONFIRM' | 'CANCEL' | 'CALL_ME'> = {
  CONFIRM: 'CONFIRM',
  CANCEL: 'CANCEL',
  CALL_ME: 'CALL_ME',
};

const BUTTON_LABEL: Record<QuickReplyPayload, string> = {
  CONFIRM: 'Confirmar',
  CANCEL: 'Cancelar',
  CALL_ME: 'Llamarme',
};

/** El `hub.challenge` que se devuelve tal cual: Meta manda dígitos. */
const CHALLENGE = /^[A-Za-z0-9._-]{1,200}$/;

export type WebhookOutcome = 'OK' | 'UNAUTHORIZED';

/**
 * DX-126: webhook de la Cloud API de Meta.
 *
 * GET (alta): con `hub.mode=subscribe` y el verify token de ALGUNA clínica
 * (se busca por su HMAC, nunca en claro), devuelve el `hub.challenge`.
 *
 * POST: la clínica sale del número de DESTINO (`phone_number_id`) y el cuerpo
 * solo se cree si `X-Hub-Signature-256` es el HMAC del cuerpo crudo con el
 * app secret de ESA clínica. Firma ausente o inválida, o un número que no es
 * de nadie: 401 y no se toca nada. Después, cada evento bajo su clínica
 * (RLS): estados de entrega y respuestas (botones, texto libre, baja).
 * Idempotente: un wamid entrante repetido no hace nada; un estado repetido
 * no cambia nada (solo avanza).
 *
 * DX-575: lo que no es ni una baja ni la respuesta a un recordatorio lo
 * atiende el asistente, si alguna sede lo tiene encendido.
 */
@Injectable()
export class HandleWhatsappWebhookUseCase {
  private readonly logger = new Logger('WhatsApp');

  constructor(
    @Inject(WHATSAPP_REPOSITORY) private readonly repo: WhatsappRepository,
    @Inject(WHATSAPP_CIPHER) private readonly cipher: WhatsappCipher,
    private readonly tenantContext: TenantContextService,
    private readonly respond: RespondConfirmationByChannelUseCase,
    private readonly optOut: OptOutByMessageUseCase,
    private readonly clock: WhatsappClock,
    private readonly assistant: AnswerWhatsappAssistantUseCase,
  ) {}

  async verifySubscription(
    mode: string | undefined,
    token: string | undefined,
    challenge: string | undefined,
  ): Promise<string | null> {
    if (mode !== 'subscribe' || !token || token.length > 256) return null;
    if (!challenge || !CHALLENGE.test(challenge)) return null;
    const tenantId = await this.repo.tenantByVerifyTokenHash(
      this.cipher.hashVerifyToken(token),
    );
    if (!tenantId) return null;
    this.logger.log({ event: 'whatsapp.webhook_verified', tenantId });
    return challenge;
  }

  async receive(
    rawBody: Buffer | undefined,
    signature: string | string[] | undefined,
    body: unknown,
    request: AuditRequestMeta,
  ): Promise<WebhookOutcome> {
    const phoneNumberIds = webhookPhoneNumberIds(body);
    if (phoneNumberIds.length === 0 || !rawBody) return 'UNAUTHORIZED';
    const tenants = new Map<string, string>();
    for (const phoneNumberId of phoneNumberIds) {
      const tenantId = await this.repo.tenantByPhoneNumberId(phoneNumberId);
      const secretEnc = tenantId
        ? await this.repo.appSecretEnc(tenantId)
        : null;
      const valid =
        tenantId !== null &&
        secretEnc !== null &&
        isValidWebhookSignature(
          rawBody,
          signature,
          this.cipher.decryptSecret(secretEnc, tenantId, 'appSecret'),
        );
      if (!valid) {
        this.logger.warn({
          event: 'whatsapp.webhook_rejected',
          reason: tenantId ? 'BAD_SIGNATURE' : 'UNKNOWN_NUMBER',
        });
        return 'UNAUTHORIZED';
      }
      tenants.set(phoneNumberId, tenantId);
    }

    for (const event of parseWebhookEvents(body)) {
      const tenantId = tenants.get(event.phoneNumberId)!;
      await this.tenantContext.run(tenantId, () =>
        event.kind === 'STATUS'
          ? this.applyStatus(tenantId, event)
          : this.applyMessage(tenantId, event, request),
      );
    }
    return 'OK';
  }

  private async applyStatus(
    tenantId: string,
    event: StatusEvent,
  ): Promise<void> {
    const reason =
      event.status === 'failed'
        ? finalFailureReason(failureReasonFor(event.errorCode).reason)
        : null;
    const result = await this.repo.applyStatus({
      providerMessageId: event.providerMessageId,
      status: event.status,
      at: event.at ?? this.clock.now(),
      failureReason: reason,
      // DX-126-bis: reconoce un envío sin confirmar por el id de su fila.
      callbackId: event.callbackId,
      recipientHash: event.recipientId
        ? this.cipher.hashPhone(`+${event.recipientId}`, tenantId)
        : null,
    });
    this.logger.log({
      event: 'whatsapp.status',
      status: event.status,
      result,
      ...(event.errorCode ? { code: event.errorCode } : {}),
    });
  }

  private async applyMessage(
    tenantId: string,
    event: MessageEvent,
    request: AuditRequestMeta,
  ): Promise<void> {
    const now = this.clock.now();
    const action = mapReply(event.content);
    const target = await this.repo.findReplyTarget(
      event.contextId,
      this.cipher.hashPhone(`+${event.from}`, tenantId),
      now,
    );
    // DX-575: primero la baja, después la respuesta a un recordatorio y, si
    // no es ninguna de las dos, el asistente (si alguna sede lo tiene).
    const assisted =
      action.kind === 'TEXT' &&
      (await this.assistant.shouldAnswer(event.content, target));
    const kind = assisted
      ? 'ASSISTANT'
      : action.kind === 'OPT_OUT' || target
        ? action.kind
        : 'UNMATCHED';
    if (
      !(await this.repo.claimInbound(
        event.providerMessageId,
        kind,
        assisted ? null : (target?.outboundMessageId ?? null),
      ))
    ) {
      this.logger.log({ event: 'whatsapp.inbound_duplicate', kind });
      return;
    }
    try {
      if (assisted) {
        await this.assistant.answer(tenantId, event, action.text, now, request);
      } else {
        await this.apply(tenantId, event, action, target, now, request);
      }
    } catch (error) {
      // Que Meta lo reintente: el wamid queda libre otra vez.
      await this.repo.releaseInbound(event.providerMessageId);
      throw error;
    }
    this.logger.log({ event: 'whatsapp.inbound', kind });
  }

  private async apply(
    tenantId: string,
    event: MessageEvent,
    action: ReturnType<typeof mapReply>,
    target: ReplyTarget | null,
    now: Date,
    request: AuditRequestMeta,
  ): Promise<void> {
    if (action.kind === 'OPT_OUT') {
      const fromPhone = `+${event.from}`;
      const mobile = parsePhone(fromPhone, null)?.e164 ?? fromPhone;
      // DX-126-ter: los pacientes cuyos recordatorios van a ESTE móvil por
      // ser el de su responsable de avisos (la regla del envío). Antes de la
      // baja por teléfono: si el responsable es paciente, su propia baja lo
      // sacaría de la regla y sus menores ya no resolverían a él.
      const dependents = dependentsNoticedAt(
        await this.repo.responsibleDependents(mobile, now),
        mobile,
      );
      // DX-128: la baja de todos los pacientes de ese móvil, auditada.
      await this.optOut.execute({
        tenantId,
        fromPhone,
        text: action.text,
        requestId: request.requestId,
      });
      // DX-126-ter: y la de todos los que tienen a ese móvil de responsable
      // de avisos (una madre con dos hijos pidió parar los dos), cada uno
      // auditado; solo en la clínica de este webhook (RLS).
      await this.optOut.optOutPatients({
        tenantId,
        patientIds: dependents,
        requestId: request.requestId,
      });
      // DX-126-bis: si responde el RESPONSIBLE a un recordatorio del menor,
      // la baja del paciente de esa cita (aunque la regla ya no resuelva a
      // ese móvil, p. ej. porque cambió el responsable).
      if (target?.recipientKind === 'RESPONSIBLE' && target.patientId) {
        await this.optOut.optOutPatient({
          tenantId,
          patientId: target.patientId,
          requestId: request.requestId,
        });
      }
      return;
    }
    if (!target) return;
    if (action.kind === 'TEXT') {
      await this.repo.recordTextReply(
        target.appointmentId,
        action.text,
        now,
        request,
      );
      return;
    }
    const label = BUTTON_LABEL[action.kind];
    if (!target.confirmationId) {
      await this.repo.recordTextReply(
        target.appointmentId,
        `Pulsó «${label}» en WhatsApp.`,
        now,
        request,
      );
      return;
    }
    const outcome = await this.respond.execute({
      confirmationId: target.confirmationId,
      response: RESPONSE[action.kind],
      now,
      request,
    });
    this.logger.log({ event: 'whatsapp.button', button: action.kind, outcome });
    if (outcome === 'ACK_REQUIRED') {
      await this.repo.recordTextReply(
        target.appointmentId,
        `Pulsó «${label}» en WhatsApp con menos aviso del que pide la política de cancelación: llámalo para gestionarlo.`,
        now,
        request,
      );
    } else if (outcome === 'EXPIRED' || outcome === 'NOT_FOUND') {
      await this.repo.recordTextReply(
        target.appointmentId,
        `Pulsó «${label}» en WhatsApp, pero la cita ya había cambiado.`,
        now,
        request,
      );
    }
  }
}
