import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { loadMfaMasterKey } from '../../../shared/crypto/mfa-secret-cipher';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 'v1';

export const WHATSAPP_CIPHER = Symbol('WHATSAPP_CIPHER');

/** Qué secreto del canal se cifra (va en el AAD: no se pueden intercambiar). */
export type ChannelSecretField = 'accessToken' | 'appSecret' | 'verifyToken';

function derive(master: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
}

function seal(key: Buffer, plain: Buffer, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function open(key: Buffer, blob: Buffer, aad: string): Buffer {
  if (blob.length <= IV_BYTES + TAG_BYTES) {
    throw new Error('dato cifrado de WhatsApp truncado');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    blob.subarray(0, IV_BYTES),
  );
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([
    decipher.update(blob.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]);
}

/**
 * DX-126: cifrado en reposo de lo sensible del canal de WhatsApp, con el
 * mismo esquema y la misma clave maestra que los secretos del MFA
 * (MFA_ENCRYPTION_KEY, `shared/crypto/mfa-secret-cipher.ts`), pero con
 * claves DERIVADAS propias (HKDF con otro `info`): una no revela la otra.
 *
 * - Credenciales de la clínica (token de acceso, app secret, verify token):
 *   AES-256-GCM con la clínica y el campo como AAD (copiar el secreto de una
 *   clínica a otra, o un campo a otro, no descifra). Formato `v1.<b64url>`.
 * - Payload del mensaje pendiente (destinatario y variables): AES-256-GCM
 *   con la clínica y el id del mensaje como AAD; se borra al terminar.
 * - Teléfono: HMAC-SHA256 (hex) del E.164, por clínica.
 * - Verify token: HMAC-SHA256 (hex) GLOBAL, para encontrar la clínica en el
 *   alta del webhook (GET) antes de conocerla.
 */
export class WhatsappCipher {
  private readonly secretKey: Buffer;
  private readonly payloadKey: Buffer;
  private readonly phoneKey: Buffer;
  private readonly verifyKey: Buffer;

  constructor(masterKey: Buffer) {
    if (masterKey.length !== 32) {
      throw new Error('La clave maestra de WhatsApp debe tener 32 bytes');
    }
    this.secretKey = derive(masterKey, 'dentalix-whatsapp-channel-secrets');
    this.payloadKey = derive(masterKey, 'dentalix-whatsapp-outbox-payload');
    this.phoneKey = derive(masterKey, 'dentalix-whatsapp-phone-hash');
    this.verifyKey = derive(masterKey, 'dentalix-whatsapp-verify-token');
  }

  encryptSecret(
    value: string,
    tenantId: string,
    field: ChannelSecretField,
  ): string {
    const blob = seal(
      this.secretKey,
      Buffer.from(value, 'utf8'),
      `${tenantId}:${field}`,
    );
    return `${VERSION}.${blob.toString('base64url')}`;
  }

  /** Lanza si no es de esta clave, de esta clínica o de este campo. */
  decryptSecret(
    stored: string,
    tenantId: string,
    field: ChannelSecretField,
  ): string {
    const [version, payload, ...rest] = stored.split('.');
    if (version !== VERSION || !payload || rest.length > 0) {
      throw new Error('secreto de WhatsApp con formato desconocido');
    }
    return open(
      this.secretKey,
      Buffer.from(payload, 'base64url'),
      `${tenantId}:${field}`,
    ).toString('utf8');
  }

  encryptPayload(value: unknown, tenantId: string, messageId: string): Buffer {
    return seal(
      this.payloadKey,
      Buffer.from(JSON.stringify(value), 'utf8'),
      `${tenantId}:${messageId}`,
    );
  }

  decryptPayload<T>(blob: Buffer, tenantId: string, messageId: string): T {
    return JSON.parse(
      open(this.payloadKey, blob, `${tenantId}:${messageId}`).toString('utf8'),
    ) as T;
  }

  hashPhone(e164: string, tenantId: string): string {
    return createHmac('sha256', this.phoneKey)
      .update(`${tenantId}:${e164}`, 'utf8')
      .digest('hex');
  }

  hashVerifyToken(token: string): string {
    return createHmac('sha256', this.verifyKey)
      .update(token, 'utf8')
      .digest('hex');
  }
}

export const whatsappCipherProvider = {
  provide: WHATSAPP_CIPHER,
  inject: [ConfigService],
  useFactory: (config: ConfigService): WhatsappCipher =>
    new WhatsappCipher(loadMfaMasterKey((key) => config.get<string>(key))),
};
