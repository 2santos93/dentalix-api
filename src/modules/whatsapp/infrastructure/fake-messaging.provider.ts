import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { maskRecipient } from '../../notifications/outbound/domain/mask-recipient';
import {
  MessagingProviderError,
  type InteractiveMessage,
  type MessagingCredentials,
  type MessagingProvider,
  type SendResult,
  type TemplateMessage,
} from '../domain/messaging-provider.port';

/** Lo que el adaptador falso recuerda de cada envío (tests y e2e). */
export interface FakeSentMessage {
  providerMessageId: string;
  phoneNumberId: string;
  message: TemplateMessage;
}

/** DX-575: una respuesta del asistente que «salió». */
export interface FakeSentInteractive {
  providerMessageId: string;
  phoneNumberId: string;
  message: InteractiveMessage;
}

/**
 * DX-126: adaptador de DESARROLLO, tests y e2e (`WHATSAPP_TRANSPORT=console`
 * o `file`, como MAIL_TRANSPORT). No llama a nadie: inventa un wamid
 * (`wamid.fake.<uuid>`), guarda el envío en memoria y, con `file`, lo deja
 * como `<ms>-<uuid>.json` (0600) en la carpeta. El log solo lleva el número
 * enmascarado. La validación del arranque lo prohíbe en producción.
 *
 * `failNext` deja simular fallos del proveedor (e2e: «fallo → FAILED»).
 */
export class FakeMessagingProvider implements MessagingProvider {
  private readonly logger = new Logger('WhatsApp');
  readonly sent: FakeSentMessage[] = [];
  /** DX-575: aparte de los recordatorios, que miran `sent`. */
  readonly interactive: FakeSentInteractive[] = [];
  private failures: MessagingProviderError[] = [];

  constructor(
    readonly name: 'console' | 'file',
    private readonly dir: string | null = null,
  ) {}

  /** Los próximos `times` envíos fallan con este error. */
  failNext(error: MessagingProviderError, times = 1): void {
    for (let i = 0; i < times; i += 1) this.failures.push(error);
  }

  reset(): void {
    this.sent.length = 0;
    this.interactive.length = 0;
    this.failures = [];
  }

  async sendTemplate(
    credentials: MessagingCredentials,
    message: TemplateMessage,
  ): Promise<SendResult> {
    const providerMessageId = await this.deliver(message);
    this.sent.push({
      providerMessageId,
      phoneNumberId: credentials.phoneNumberId,
      message,
    });
    this.logSent(message.to, providerMessageId, {
      template: message.templateName,
      language: message.languageCode,
    });
    return { providerMessageId };
  }

  async sendInteractive(
    credentials: MessagingCredentials,
    message: InteractiveMessage,
  ): Promise<SendResult> {
    const providerMessageId = await this.deliver(message);
    this.interactive.push({
      providerMessageId,
      phoneNumberId: credentials.phoneNumberId,
      message,
    });
    this.logSent(message.to, providerMessageId, { template: 'assistant' });
    return { providerMessageId };
  }

  /** El fallo simulado o el wamid inventado (y el fichero, con `file`). */
  private async deliver(
    message: TemplateMessage | InteractiveMessage,
  ): Promise<string> {
    const failure = this.failures.shift();
    if (failure) throw failure;
    const providerMessageId = `wamid.fake.${randomUUID()}`;
    if (this.name === 'file' && this.dir) {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFile(
        join(this.dir, `${Date.now()}-${randomUUID()}.json`),
        JSON.stringify({ providerMessageId, ...message }),
        { mode: 0o600 },
      );
    }
    return providerMessageId;
  }

  private logSent(
    to: string,
    providerMessageId: string,
    detail: Record<string, string>,
  ): void {
    this.logger.log({
      event: 'whatsapp.fake_sent',
      transport: this.name,
      to: maskRecipient('WHATSAPP', to),
      ...detail,
      providerMessageId,
    });
  }
}
