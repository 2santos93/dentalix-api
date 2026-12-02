import { Logger } from '@nestjs/common';
import {
  MessagingProviderError,
  type MessagingCredentials,
  type MessagingProvider,
  type SendResult,
  type TemplateMessage,
} from '../domain/messaging-provider.port';
import { NETWORK_FAILURE, failureReasonFor } from '../domain/whatsapp-failure';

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

  async sendTemplate(
    credentials: MessagingCredentials,
    message: TemplateMessage,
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
        body: JSON.stringify(metaTemplateBody(message)),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = res.status;
      body = await res.json().catch(() => null);
    } catch {
      throw new MessagingProviderError(
        NETWORK_FAILURE.code,
        NETWORK_FAILURE.reason,
        false,
      );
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
      throw new MessagingProviderError(
        'NO_MESSAGE_ID',
        'WhatsApp aceptó la petición pero no devolvió el id del mensaje; se reintentará.',
        false,
      );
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
    const failure =
      code === null && status >= 500 ? NETWORK_FAILURE : failureReasonFor(code);
    this.logger.warn({
      event: 'whatsapp.provider_error',
      status,
      code: failure.code,
      permanent: failure.permanent,
    });
    throw new MessagingProviderError(
      failure.code,
      failure.reason,
      failure.permanent && status < 500,
    );
  }
}
