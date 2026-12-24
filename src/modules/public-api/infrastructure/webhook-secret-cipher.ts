import { ConfigService } from '@nestjs/config';
import { loadMfaMasterKey } from '../../../shared/crypto/mfa-secret-cipher';
import { deriveKey, open, seal } from '../../../shared/crypto/sealed-box';

/**
 * DX-578: el secreto con el que se firman los avisos, cifrado en reposo. A
 * diferencia de la clave de la API (solo su hash), hace falta en claro para
 * firmar. La clínica y el destino van en el AAD.
 */
export class WebhookSecretCipher {
  private readonly key: Buffer;

  constructor(masterKey: Buffer) {
    this.key = deriveKey(masterKey, 'dentalix-public-api-webhook-secrets');
  }

  encrypt(secret: string, tenantId: string, endpointId: string): string {
    const blob = seal(
      this.key,
      Buffer.from(secret, 'utf8'),
      `${tenantId}:${endpointId}`,
    );
    return `v1.${blob.toString('base64url')}`;
  }

  decrypt(stored: string, tenantId: string, endpointId: string): string {
    if (!stored.startsWith('v1.')) {
      throw new Error('secreto de aviso con formato desconocido');
    }
    return open(
      this.key,
      Buffer.from(stored.slice(3), 'base64url'),
      `${tenantId}:${endpointId}`,
    ).toString('utf8');
  }
}

export const webhookSecretCipherProvider = {
  provide: WebhookSecretCipher,
  inject: [ConfigService],
  useFactory: (config: ConfigService): WebhookSecretCipher =>
    new WebhookSecretCipher(loadMfaMasterKey((key) => config.get<string>(key))),
};
