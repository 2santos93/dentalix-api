import { Logger } from '@nestjs/common';
import {
  MessagingProviderError,
  type InteractiveMessage,
  type MessagingCredentials,
  type MessagingProvider,
  type SendResult,
  type TemplateMessage,
} from '../domain/messaging-provider.port';
import {
  NETWORK_FAILURE,
  UNKNOWN_OUTCOME_REASON,
  failureReasonFor,
} from '../domain/whatsapp-failure';

/**
 * DX-126-bis: errores de red en los que la petición NO llegó a Meta (no se
 * resolvió el nombre o nadie aceptó la conexión): reintentar no duplica. Un
 * tiempo de espera o una conexión cortada a mitad sí pudieron llegar.
 */
const NOT_SENT_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

function networkErrorCode(error: unknown): string | null {
  const cause =
    error instanceof Error && typeof error.cause === 'object' && error.cause
      ? (error.cause as { code?: unknown })
      : null;
  const code = cause?.code ?? (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

function unknownOutcome(code: string): MessagingProviderError {
  return new MessagingProviderError(
    code,
    UNKNOWN_OUTCOME_REASON,
    false,
    'UNKNOWN',
  );
}

/** El cuerpo de `POST /{phone-number-id}/messages` para una plantilla. */
export function metaTemplateBody(message: TemplateMessage): object {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: message.to.replace(/^\+/, ''),
    type: 'template',
    template: {
      name: message.templateName,
      language: { code: message.languageCode },
      components: [
        {
          type: 'body',
          parameters: message.bodyParams.map((text) => ({
            type: 'text',
            text,
          })),
        },
        ...message.quickReplies.map((payload, index) => ({
          type: 'button',
          sub_type: 'quick_reply',
          index: String(index),
          parameters: [{ type: 'payload', payload }],
        })),
      ],
    },
    // DX-126-bis: Meta lo devuelve en los webhooks de estado.
    ...(message.callbackData
      ? { biz_opaque_callback_data: message.callbackData }
      : {}),
  };
}

/** Límites de Meta: tres botones de 20 caracteres; si no caben, una lista. */
const MAX_BUTTONS = 3;
const MAX_BUTTON_TITLE = 20;

/**
 * DX-575: el cuerpo de un mensaje del asistente. Sin opciones, texto (Meta no
 * admite pie en un texto: va al final); con ellas, botones o lista.
 */
export function metaInteractiveBody(message: InteractiveMessage): object {
  const { body, footer, choices } = message;
  const asButtons =
    choices.length <= MAX_BUTTONS &&
    choices.every(
      (c) => !c.description && [...c.title].length <= MAX_BUTTON_TITLE,
    );
  const content =
    choices.length === 0
      ? {
          type: 'text',
          text: { body: `${body}\n\n_${footer}_`, preview_url: false },
        }
      : {
          type: 'interactive',
          interactive: {
            type: asButtons ? 'button' : 'list',
            body: { text: body },
            footer: { text: footer },
            action: asButtons
              ? {
                  buttons: choices.map(({ id, title }) => ({
                    type: 'reply',
                    reply: { id, title },
                  })),
                }
              : { button: message.listButton, sections: [{ rows: choices }] },
          },
        };
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: message.to.replace(/^\+/, ''),
    ...content,
    ...(message.callbackData
      ? { biz_opaque_callback_data: message.callbackData }
      : {}),
  };
}

type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; json(): Promise<unknown> }>;

/**
 * DX-126: adaptador de la Cloud API de Meta (Graph API), directo y sin SDK:
 * `fetch` a `/{phone-number-id}/messages` con el token de la clínica. Solo
 * se usa con el canal de la clínica configurado. Lo que se registra de un
 * fallo es el CÓDIGO de Meta traducido a un motivo en español; nunca el
 * mensaje crudo (puede llevar el número) ni el token.
 */
export class MetaCloudApiProvider implements MessagingProvider {
  readonly name = 'meta';
  private readonly logger = new Logger('WhatsApp');

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  sendTemplate(
    credentials: MessagingCredentials,
    message: TemplateMessage,
  ): Promise<SendResult> {
    return this.post(credentials, metaTemplateBody(message));
  }

  sendInteractive(
    credentials: MessagingCredentials,
    message: InteractiveMessage,
  ): Promise<SendResult> {
    return this.post(credentials, metaInteractiveBody(message));
  }

  private async post(
    credentials: MessagingCredentials,
    payload: object,
  ): Promise<SendResult> {
    const url = `${this.baseUrl}/${encodeURIComponent(credentials.phoneNumberId)}/messages`;
    let status: number;
    let body: unknown;
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credentials.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = res.status;
      body = await res.json().catch(() => null);
    } catch (error) {
      const code = networkErrorCode(error);
      if (code && NOT_SENT_NETWORK_CODES.has(code)) {
        throw new MessagingProviderError(
          NETWORK_FAILURE.code,
          NETWORK_FAILURE.reason,
          false,
        );
      }
      // Tiempo de espera, conexión cortada o cuerpo ilegible: pudo salir.
      this.logger.warn({ event: 'whatsapp.provider_unknown', code });
      throw unknownOutcome('TIMEOUT');
    }
    const root =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>)
        : {};
    if (status >= 200 && status < 300) {
      const first = Array.isArray(root.messages)
        ? (root.messages[0] as Record<string, unknown> | undefined)
        : undefined;
      const id = typeof first?.id === 'string' ? first.id : null;
      if (id && id.length <= 200) return { providerMessageId: id };
      // Aceptado sin id: salió (o saldrá). Nunca se reintenta.
      throw unknownOutcome('NO_MESSAGE_ID');
    }
    const error =
      typeof root.error === 'object' && root.error !== null
        ? (root.error as Record<string, unknown>)
        : {};
    const rawCode = error.code;
    const code =
      typeof rawCode === 'number' || typeof rawCode === 'string'
        ? String(rawCode)
        : null;
    // Un 5xx de Meta no dice si el mensaje salió: no se reintenta.
    if (status >= 500) {
      this.logger.warn({
        event: 'whatsapp.provider_error',
        status,
        code: code ?? 'HTTP_5XX',
        outcome: 'UNKNOWN',
      });
      throw unknownOutcome(code ?? 'HTTP_5XX');
    }
    const failure = failureReasonFor(code);
    this.logger.warn({
      event: 'whatsapp.provider_error',
      status,
      code: failure.code,
      permanent: failure.permanent,
    });
    throw new MessagingProviderError(
      failure.code,
      failure.reason,
      failure.permanent,
    );
  }
}
