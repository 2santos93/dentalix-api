import { createHmac, timingSafeEqual } from 'node:crypto';

const HEADER_PATTERN = /^sha256=([0-9a-f]{64})$/i;

/** `sha256=<hex>`: la firma que Meta manda en `X-Hub-Signature-256`. */
export function signWebhookBody(rawBody: Buffer, appSecret: string): string {
  const digest = createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return `sha256=${digest}`;
}

/**
 * DX-126: ¿la cabecera `X-Hub-Signature-256` es el HMAC-SHA256 del cuerpo
 * CRUDO (los bytes tal como llegaron, no el JSON re-serializado) con el app
 * secret de la clínica? Comparación en tiempo constante sobre los 32 bytes;
 * una cabecera ausente, mal formada o con otra longitud es `false` sin
 * comparar nada.
 */
export function isValidWebhookSignature(
  rawBody: Buffer | null | undefined,
  header: string | string[] | null | undefined,
  appSecret: string,
): boolean {
  if (!rawBody || !appSecret) return false;
  const value = Array.isArray(header) ? header[0] : header;
  const match = value ? HEADER_PATTERN.exec(value.trim()) : null;
  if (!match) return false;
  const received = Buffer.from(match[1].toLowerCase(), 'hex');
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}
