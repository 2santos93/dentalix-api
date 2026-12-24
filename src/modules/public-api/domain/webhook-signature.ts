import { createHmac, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_SIGNATURE_HEADER = 'Dentalix-Signature';
/** Antigüedad máxima recomendada al receptor (contra repeticiones). */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

function digest(body: string, secret: string, timestamp: number): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest();
}

/**
 * DX-578: `t=<unix>,v1=<hex>`, con el HMAC-SHA256 de `<t>.<cuerpo>`. La hora
 * va DENTRO de lo firmado: quien capture un aviso no puede cambiarle la fecha.
 */
export function signWebhook(
  body: string,
  secret: string,
  timestamp: number,
): string {
  return `t=${timestamp},v1=${digest(body, secret, timestamp).toString('hex')}`;
}

/**
 * La comprobación que hace el receptor. Aquí la usan las pruebas y es la
 * referencia del ejemplo de la documentación.
 */
export function verifyWebhookSignature(
  body: string,
  header: string,
  secret: string,
  nowSeconds: number,
): boolean {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (Math.abs(nowSeconds - timestamp) > WEBHOOK_TOLERANCE_SECONDS) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(match[2], 'hex'),
    digest(body, secret, timestamp),
  );
}
