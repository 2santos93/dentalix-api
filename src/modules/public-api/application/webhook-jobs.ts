import { Injectable, OnModuleInit } from '@nestjs/common';
import { JobRegistry } from '../../jobs/application/job-registry';
import {
  DELIVERY_MAX_ATTEMPTS,
  DELIVERY_RETRY_BASE_MS,
  DELIVER_WEBHOOK_JOB,
  webhookBody,
} from '../domain/webhook-events';
import {
  WEBHOOK_SIGNATURE_HEADER,
  signWebhook,
} from '../domain/webhook-signature';
import { PrismaIntegrationsRepository } from '../infrastructure/prisma-integrations.repository';
import { WebhookSecretCipher } from '../infrastructure/webhook-secret-cipher';
import { WebhookSender } from '../infrastructure/webhook-sender';

class WebhookNotDelivered extends Error {
  constructor(readonly code: string) {
    super('aviso no entregado');
    this.name = 'WebhookNotDelivered';
  }
}

/** DX-578: entrega de un aviso. Los reintentos y su espera son de la cola. */
@Injectable()
export class WebhookJobs implements OnModuleInit {
  constructor(
    private readonly registry: JobRegistry,
    private readonly repo: PrismaIntegrationsRepository,
    private readonly cipher: WebhookSecretCipher,
    private readonly sender: WebhookSender,
  ) {}

  onModuleInit(): void {
    this.registry.register<{ deliveryId: string }>({
      name: DELIVER_WEBHOOK_JOB,
      maxAttempts: DELIVERY_MAX_ATTEMPTS,
      retryBaseMs: DELIVERY_RETRY_BASE_MS,
      handle: ({ deliveryId }, { attempt, maxAttempts }) =>
        this.deliver(deliveryId, attempt >= maxAttempts),
      onExhausted: ({ deliveryId }) =>
        this.repo.failDelivery(deliveryId, 'INTERRUPTED'),
    });
  }

  private async deliver(id: string, last: boolean): Promise<void> {
    const delivery = await this.repo.findDelivery(id);
    if (!delivery || delivery.state !== 'PENDING') return;
    const { endpoint } = delivery;
    if (endpoint.deletedAt || !endpoint.active) {
      await this.repo.failDelivery(id, 'ENDPOINT_DISABLED');
      return;
    }
    const body = webhookBody(delivery);
    const secret = this.cipher.decrypt(
      endpoint.secretCipher,
      delivery.tenantId,
      endpoint.id,
    );
    const { status, errorCode, durationMs } = await this.sender.send({
      url: endpoint.url,
      body,
      headers: {
        [WEBHOOK_SIGNATURE_HEADER]: signWebhook(
          body,
          secret,
          Math.floor(Date.now() / 1000),
        ),
      },
    });
    const delivered = status !== null && status >= 200 && status < 300;
    await this.repo.recordAttempt(id, {
      state: delivered ? 'DELIVERED' : last ? 'FAILED' : 'PENDING',
      responseStatus: status,
      durationMs,
      errorCode,
    });
    if (!delivered) {
      throw new WebhookNotDelivered(errorCode ?? `HTTP_${status}`);
    }
    await this.repo.purgeDeliveries(endpoint.id, new Date());
  }
}
