import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { EmailOutbox } from '../../notifications/email/application/email-outbox.service';
import { withEmailQuotaAs429 } from '../../notifications/email/application/email-quota-http';
import { EmailQuotaExceededError } from '../../notifications/email/domain/email-quota-exceeded.error';
import type { EditableEmailTemplate } from '../../notifications/email/application/templates/editable-text';
import { maskEmail } from '../../../shared/privacy/mask-email';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  MESSAGE_CATALOG,
  LISTED_MESSAGE_KEYS,
  MESSAGE_CHANNELS,
  MESSAGE_GROUPS,
  MESSAGE_LANGUAGES,
  MESSAGE_SUBJECT_MAX,
  MESSAGE_SYNTAX_HELP,
  defaultMessageText,
  isMessageChannel,
  isMessageKey,
  isMessageLanguage,
  messageBodyMax,
  messageChannelSpec,
  offeredMessageLanguages,
  type MessageChannel,
  type MessageGroup,
  type MessageKey,
  type MessageLanguage,
  type MessageText,
} from '../domain/message-catalog';
import {
  storedMessageTemplateProblem,
  validateMessageTemplate,
  type MessageTemplateField,
} from '../domain/message-template-engine';
import {
  MESSAGE_VARIABLE_INFO,
  type MessageVariable,
} from '../domain/message-variables';
import {
  confirmationWhatsAppText,
  linkOfferWhatsAppText,
  replyOfferWhatsAppText,
} from '../domain/whatsapp-messages';
import {
  MESSAGE_TEMPLATE_REPOSITORY,
  type MessageTemplateId,
  type MessageTemplateRepository,
  type StoredMessageTemplate,
} from '../domain/ports/message-template-repository.port';
import {
  sampleConfirmationInput,
  sampleEmailFor,
  sampleLinkOfferInput,
  sampleLinkWhatsAppText,
  sampleReplyOfferInput,
} from './message-samples';

export const MESSAGE_TEMPLATE_NOT_FOUND_MESSAGE =
  'Ese mensaje no existe o no se envía por ese canal.';
export const MESSAGE_TEMPLATE_LANGUAGE_MESSAGE =
  'Ese mensaje no se puede escribir en ese idioma: elige uno de la lista de idiomas de los pacientes de la clínica (Ajustes › Idiomas de los pacientes).';
export const MESSAGE_TEMPLATE_TEST_WHATSAPP_MESSAGE =
  'La prueba solo se envía por email. Para WhatsApp, copia el texto de la vista previa.';
export const MESSAGE_TEMPLATE_NOT_VERIFIED_MESSAGE =
  'Confirma tu correo antes de pedir una prueba: solo se envía a correos confirmados.';
export const MESSAGE_TEMPLATE_TEST_PREFIX = '[Prueba] ';
/** Una prueba por persona cada 5 minutos (D4). */
export const MESSAGE_TEMPLATE_TEST_COOLDOWN_SECONDS = 5 * 60;

function testWaitMessage(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  return seconds < 60
    ? `Ya te enviamos una prueba hace un momento. Espera ${seconds} ${seconds === 1 ? 'segundo' : 'segundos'} para pedir otra.`
    : `Ya te enviamos una prueba hace un momento. Espera ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'} para pedir otra.`;
}

/** 400 con el campo (`subject` | `body`) para pintarlo junto a él. */
export function messageTemplateInvalid(
  field: MessageTemplateField,
  message: string,
): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    code: 'MESSAGE_TEMPLATE_INVALID',
    field,
    message,
  });
}

export interface MessageVariableView {
  name: MessageVariable;
  description: string;
  sample: string;
}

export interface MessageCustomView extends MessageText {
  updatedAt: Date;
  updatedByName: string | null;
  /**
   * H14: por qué este texto ya no sale (el catálogo cambió) y en su lugar
   * sale el de por defecto; null si sale.
   */
  invalid: string | null;
}

export interface MessageLanguageView {
  language: MessageLanguage;
  /** En la lista de idiomas de la clínica (si no, solo se puede restablecer). */
  offered: boolean;
  default: MessageText;
  /** El texto guardado, o null = sale el de por defecto. */
  custom: MessageCustomView | null;
}

export interface MessageChannelView {
  channel: MessageChannel;
  variables: MessageVariableView[];
  required: MessageVariable[];
  /** null en WhatsApp (sin asunto). */
  subjectMaxLength: number | null;
  bodyMaxLength: number;
  languages: MessageLanguageView[];
}

/** DX-565-bis: la variante de un mensaje para el responsable de un menor. */
export interface MessageVariantView {
  /** Su propia clave (la de las rutas de guardar, restablecer, vista previa y prueba). */
  key: MessageKey;
  title: string;
  description: string;
  channels: MessageChannelView[];
}

export interface MessageView {
  key: MessageKey;
  title: string;
  /** DX-565-ter: el grupo de la lista. */
  group: MessageGroup;
  description: string;
  /**
   * Al responsable de un menor le llega siempre el texto por defecto (el
   * mensaje no tiene variante propia). DX-565-bis: false si tiene `guardian`.
   */
  guardianUsesDefault: boolean;
  channels: MessageChannelView[];
  /** DX-565-bis: la versión para el responsable de un menor, o null. */
  guardian: MessageVariantView | null;
}

export interface MessageTemplatesView {
  /** Idiomas de la clínica con texto en el catálogo (es siempre primero). */
  languages: MessageLanguage[];
  /** La sintaxis y sus límites, para la ayuda del editor (H13). */
  syntaxHelp: string;
  messages: MessageView[];
}

export interface MessageTemplateView extends MessageLanguageView {
  key: MessageKey;
  channel: MessageChannel;
}

export interface MessagePreview {
  channel: MessageChannel;
  /** Email: asunto, HTML y texto plano. WhatsApp: solo `text`. */
  subject: string | null;
  html: string | null;
  text: string;
}

export interface MessageTestResult {
  /** El correo de quien la pidió, enmascarado. */
  sentTo: string;
}

function customOf(
  row: StoredMessageTemplate | undefined,
  id: { key: MessageKey; channel: MessageChannel },
): MessageCustomView | null {
  return row
    ? {
        subject: row.subject,
        body: row.body,
        updatedAt: row.updatedAt,
        updatedByName: row.updatedByName,
        invalid: storedMessageTemplateProblem(id.key, id.channel, {
          subject: row.subject,
          body: row.body,
        }),
      }
    : null;
}

/**
 * Los parámetros de la ruta: 404 si (clave, canal) no existe; 400 si el idioma
 * no tiene texto en el catálogo o, para escribir, la clínica no lo ofrece.
 */
function resolveId(
  raw: { key: string; channel: string; language: string },
  offered: readonly MessageLanguage[] | null,
): MessageTemplateId {
  const { key, channel, language } = raw;
  if (
    !isMessageKey(key) ||
    !isMessageChannel(channel) ||
    !messageChannelSpec(key, channel)
  ) {
    throw new NotFoundException(MESSAGE_TEMPLATE_NOT_FOUND_MESSAGE);
  }
  if (
    !isMessageLanguage(language) ||
    !defaultMessageText(key, channel, language) ||
    (offered && !offered.includes(language))
  ) {
    throw new BadRequestException(MESSAGE_TEMPLATE_LANGUAGE_MESSAGE);
  }
  return { key, channel, language };
}

function validated(
  id: MessageTemplateId,
  input: { subject?: string | null; body: string },
): MessageText {
  const result = validateMessageTemplate(id.key, id.channel, input);
  if (!result.ok) throw messageTemplateInvalid(result.field, result.message);
  return result.text;
}

/**
 * La plantilla de email de una clave con canal EMAIL (el catálogo lo
 * garantiza) y sus datos de ejemplo.
 */
function requireSampleEmail(
  id: MessageTemplateId,
  clinicName: string,
): { template: EditableEmailTemplate; vars: never } {
  const email = sampleEmailFor(id.key, clinicName, id.language);
  if (!email) throw new Error(`${id.key} no tiene plantilla de email`);
  return email as { template: EditableEmailTemplate; vars: never };
}

/** El WhatsApp de ejemplo de la vista previa, con el borrador. */
function sampleWhatsAppText(
  id: MessageTemplateId,
  clinicName: string,
  text: MessageText,
): string {
  switch (id.key) {
    case 'slot-offer':
      return linkOfferWhatsAppText(
        sampleLinkOfferInput(clinicName, id.language),
        text,
      );
    case 'slot-offer-reply':
      return replyOfferWhatsAppText(
        sampleReplyOfferInput(clinicName, id.language),
        { [id.language]: text },
      );
    case 'appointment-confirmation':
      return confirmationWhatsAppText(
        sampleConfirmationInput(clinicName, id.language),
        text,
      );
    // DX-565-quater: escribe a «Carlos», el responsable, por «Ana», la menor.
    case 'appointment-confirmation-guardian':
      return confirmationWhatsAppText(
        sampleConfirmationInput(clinicName, id.language, true),
        text,
      );
    // DX-565-ter: los WhatsApp con enlace que ya componía la API.
    case 'payment-link':
    case 'post-op-instructions':
    case 'external-order-copy':
    case 'external-order-copy-guardian':
    case 'satisfaction-survey': // DX-171
      return sampleLinkWhatsAppText(id.key, clinicName, id.language, text);
    default:
      throw new Error(`${id.key} no tiene WhatsApp`);
  }
}

const rowKey = (r: { key: string; channel: string; language: string }) =>
  `${r.key}|${r.channel}|${r.language}`;

/** `GET /message-templates`: el catálogo con los textos de la clínica. */
@Injectable()
export class ListMessageTemplatesUseCase {
  constructor(
    @Inject(MESSAGE_TEMPLATE_REPOSITORY)
    private readonly repo: MessageTemplateRepository,
  ) {}

  async execute(): Promise<MessageTemplatesView> {
    const [rows, patientLanguages] = await Promise.all([
      this.repo.list(),
      this.repo.patientLanguages(),
    ]);
    const offered = offeredMessageLanguages(patientLanguages);
    const byKey = new Map(rows.map((r) => [rowKey(r), r]));
    const channelsOf = (key: MessageKey) =>
      channelViews(key, offered, (id) => byKey.get(rowKey(id)));
    return {
      languages: offered,
      syntaxHelp: MESSAGE_SYNTAX_HELP,
      // DX-565-ter: ordenados por grupo (el orden del catálogo dentro de cada uno).
      messages: [...LISTED_MESSAGE_KEYS]
        .sort(
          (a, b) =>
            MESSAGE_GROUPS.indexOf(MESSAGE_CATALOG[a].group) -
            MESSAGE_GROUPS.indexOf(MESSAGE_CATALOG[b].group),
        )
        .map((key) => {
          const spec = MESSAGE_CATALOG[key];
          const variant = spec.guardianVariant
            ? MESSAGE_CATALOG[spec.guardianVariant]
            : null;
          return {
            key,
            title: spec.title,
            group: spec.group,
            description: spec.description,
            guardianUsesDefault: spec.guardianUsesDefault,
            channels: channelsOf(key),
            guardian: variant
              ? {
                  key: variant.key,
                  title: variant.title,
                  description: variant.description,
                  channels: channelsOf(variant.key),
                }
              : null,
          };
        }),
    };
  }
}

/**
 * Los canales de una clave con sus variables y, por idioma, el texto por
 * defecto y el guardado: los idiomas ofrecidos y, aunque la clínica lo haya
 * retirado, el que tenga un texto guardado (para restablecerlo).
 */
function channelViews(
  key: MessageKey,
  offered: readonly MessageLanguage[],
  rowOf: (id: MessageTemplateId) => StoredMessageTemplate | undefined,
): MessageChannelView[] {
  const spec = MESSAGE_CATALOG[key];
  return MESSAGE_CHANNELS.flatMap((channel) => {
    const ch = spec.channels[channel];
    if (!ch) return [];
    return [
      {
        channel,
        variables: ch.variables.map((name) => ({
          name,
          ...MESSAGE_VARIABLE_INFO[name],
          description:
            ch.variableDescriptions?.[name] ??
            MESSAGE_VARIABLE_INFO[name].description,
        })),
        required: [...ch.required],
        subjectMaxLength: channel === 'EMAIL' ? MESSAGE_SUBJECT_MAX : null,
        bodyMaxLength: messageBodyMax(channel),
        languages: MESSAGE_LANGUAGES.flatMap((language) => {
          const defaults = ch.defaults[language];
          const row = rowOf({ key, channel, language });
          if (!defaults || (!offered.includes(language) && !row)) return [];
          return [
            {
              language,
              offered: offered.includes(language),
              default: defaults,
              custom: customOf(row, { key, channel }),
            },
          ];
        }),
      },
    ];
  });
}

/** `PUT /message-templates/:key/:channel/:language`. */
@Injectable()
export class SaveMessageTemplateUseCase {
  constructor(
    @Inject(MESSAGE_TEMPLATE_REPOSITORY)
    private readonly repo: MessageTemplateRepository,
  ) {}

  async execute(
    raw: { key: string; channel: string; language: string },
    input: { subject?: string | null; body: string },
    ctx: AuditRequestContext,
  ): Promise<MessageTemplateView> {
    const offered = offeredMessageLanguages(await this.repo.patientLanguages());
    const id = resolveId(raw, offered);
    const text = validated(id, input);
    const row = await this.repo.save(id, text, ctx);
    return {
      ...id,
      offered: true,
      default: defaultMessageText(id.key, id.channel, id.language)!,
      custom: customOf(row, id),
    };
  }
}

/** `DELETE /message-templates/:key/:channel/:language`: vuelve al texto por defecto. */
@Injectable()
export class ResetMessageTemplateUseCase {
  constructor(
    @Inject(MESSAGE_TEMPLATE_REPOSITORY)
    private readonly repo: MessageTemplateRepository,
  ) {}

  async execute(
    raw: { key: string; channel: string; language: string },
    ctx: AuditRequestContext,
  ): Promise<MessageTemplateView> {
    // Se puede restablecer también un idioma que la clínica ya retiró.
    const id = resolveId(raw, null);
    await this.repo.reset(id, ctx);
    const offered = offeredMessageLanguages(await this.repo.patientLanguages());
    return {
      ...id,
      offered: offered.includes(id.language),
      default: defaultMessageText(id.key, id.channel, id.language)!,
      custom: null,
    };
  }
}

/**
 * `POST …/preview`: el borrador renderizado con datos de ejemplo y la marca
 * de la clínica, sin guardar ni enviar nada.
 */
@Injectable()
export class PreviewMessageTemplateUseCase {
  constructor(
    @Inject(MESSAGE_TEMPLATE_REPOSITORY)
    private readonly repo: MessageTemplateRepository,
    private readonly email: EmailOutbox,
    private readonly tenantContext: TenantContextService,
  ) {}

  async execute(
    raw: { key: string; channel: string; language: string },
    input: { subject?: string | null; body: string },
  ): Promise<MessagePreview> {
    const offered = offeredMessageLanguages(await this.repo.patientLanguages());
    const id = resolveId(raw, offered);
    const text = validated(id, input);
    const clinicName = (await this.repo.clinicName()) ?? '';
    if (id.channel === 'WHATSAPP') {
      return {
        channel: id.channel,
        subject: null,
        html: null,
        text: sampleWhatsAppText(id, clinicName, text),
      };
    }
    const tenantId = this.tenantContext.getTenantId();
    if (!tenantId) throw new Error('No tenant in context');
    const { template, vars } = requireSampleEmail(id, clinicName);
    const email = await this.email.preview(tenantId, template, vars, {
      locale: id.language,
      messageText: text,
    });
    return { channel: id.channel, ...email };
  }
}

/**
 * `POST …/test`: el email con el borrador (o, sin cuerpo, lo guardado o el
 * texto por defecto) y datos de ejemplo, AHORA y solo a quien lo pide si su
 * correo está confirmado, con «[Prueba]» en el asunto. Una por persona cada 5
 * minutos (429), con los topes del outbox y auditada (VIEW de
 * CLINIC_SETTINGS) en la transacción que encola el email.
 */
@Injectable()
export class SendMessageTemplateTestUseCase {
  constructor(
    @Inject(MESSAGE_TEMPLATE_REPOSITORY)
    private readonly repo: MessageTemplateRepository,
    private readonly email: EmailOutbox,
  ) {}

  execute(
    raw: { key: string; channel: string; language: string },
    input: { subject?: string | null; body?: string | null } | null,
    ctx: AuditRequestContext,
  ): Promise<MessageTestResult> {
    return withEmailQuotaAs429(() => this.send(raw, input, ctx));
  }

  private async send(
    raw: { key: string; channel: string; language: string },
    input: { subject?: string | null; body?: string | null } | null,
    ctx: AuditRequestContext,
  ): Promise<MessageTestResult> {
    const offered = offeredMessageLanguages(await this.repo.patientLanguages());
    const id = resolveId(raw, offered);
    if (id.channel !== 'EMAIL') {
      throw new BadRequestException(MESSAGE_TEMPLATE_TEST_WHATSAPP_MESSAGE);
    }
    // Con cuerpo, el borrador; sin él, lo guardado (lo lee el outbox) o el de siempre.
    const draft =
      input?.body != null
        ? validated(id, { subject: input.subject, body: input.body })
        : undefined;
    const me = await this.repo.testRecipient(ctx.actor.userId);
    if (!me) throw new NotFoundException(MESSAGE_TEMPLATE_NOT_FOUND_MESSAGE);
    if (!me.verified) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'EMAIL_NOT_VERIFIED',
        message: MESSAGE_TEMPLATE_NOT_VERIFIED_MESSAGE,
      });
    }
    // Aviso temprano; el que manda va bajo candado (reloj de la BD).
    const wait = await this.repo.testCooldownRemaining(
      ctx.actor.userId,
      MESSAGE_TEMPLATE_TEST_COOLDOWN_SECONDS,
    );
    if (wait > 0)
      throw new EmailQuotaExceededError(testWaitMessage(wait), wait);

    const { template, vars } = requireSampleEmail(
      id,
      (await this.repo.clinicName()) ?? '',
    );
    const prepared = await this.email.prepareInTx({
      tenantId: ctx.tenantId,
      to: me.email,
      template,
      locale: id.language,
      vars,
      ...(draft ? { messageText: draft } : {}),
      subjectPrefix: MESSAGE_TEMPLATE_TEST_PREFIX,
      // Lo pide una persona: aplica los topes de la clínica y del destinatario.
      enforceQuota: true,
    });
    const recorded = await this.repo.recordTestSend(
      prepared,
      id,
      draft !== undefined,
      ctx,
      MESSAGE_TEMPLATE_TEST_COOLDOWN_SECONDS,
    );
    if (!recorded.ok) {
      throw new EmailQuotaExceededError(
        testWaitMessage(recorded.retryAfterSeconds),
        recorded.retryAfterSeconds,
      );
    }
    prepared.kick();
    return { sentTo: maskEmail(me.email) };
  }
}

/**
 * DX-565: lee el texto guardado para un mensaje de WhatsApp de la clínica del
 * contexto (lo usan la confirmación y la oferta de hueco al crear el enlace).
 */
@Injectable()
export class MessageTemplateReader {
  constructor(
    @Inject(MESSAGE_TEMPLATE_REPOSITORY)
    private readonly repo: MessageTemplateRepository,
  ) {}

  /** Solo de un idioma que la clínica ofrece hoy (H8); si no, null. */
  async find(id: MessageTemplateId): Promise<MessageText | null> {
    const offered = offeredMessageLanguages(await this.repo.patientLanguages());
    return offered.includes(id.language) ? this.repo.find(id) : null;
  }

  /**
   * DX-565-bis: el texto guardado de (clave, canal) en cada idioma que la
   * clínica ofrece hoy, para elegir después el del paciente.
   */
  async findByLanguage(
    key: MessageKey,
    channel: MessageChannel,
  ): Promise<Partial<Record<MessageLanguage, MessageText | null>>> {
    const offered = offeredMessageLanguages(await this.repo.patientLanguages());
    const texts = await Promise.all(
      offered.map((language) => this.repo.find({ key, channel, language })),
    );
    return Object.fromEntries(offered.map((l, i) => [l, texts[i]]));
  }

  /** El nombre de la clínica del contexto (la variable `{clinica}`). */
  clinicName(): Promise<string | null> {
    return this.repo.clinicName();
  }
}
