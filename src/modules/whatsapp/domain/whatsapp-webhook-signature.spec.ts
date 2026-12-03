import {
  isValidWebhookSignature,
  signWebhookBody,
} from './whatsapp-webhook-signature';

describe('firma del webhook de WhatsApp (DX-126)', () => {
  const secret = '0123456789abcdef0123456789abcdef';
  const body = Buffer.from('{"object":"whatsapp_business_account","entry":[]}');

  it('acepta el HMAC-SHA256 del cuerpo crudo con el app secret', () => {
    expect(
      isValidWebhookSignature(body, signWebhookBody(body, secret), secret),
    ).toBe(true);
  });

  it('acepta la cabecera en mayúsculas y como array (Express repite cabeceras)', () => {
    const header = signWebhookBody(body, secret)
      .toUpperCase()
      .replace('SHA256=', 'sha256=');
    expect(isValidWebhookSignature(body, [header], secret)).toBe(true);
  });

  it('rechaza otro secreto, otro cuerpo (un byte) o el JSON re-serializado', () => {
    const header = signWebhookBody(body, secret);
    expect(
      isValidWebhookSignature(body, header, `${secret.slice(0, -1)}0`),
    ).toBe(false);
    const tampered = Buffer.from(body);
    tampered[tampered.length - 2] = 0x20;
    expect(isValidWebhookSignature(tampered, header, secret)).toBe(false);
    const reserialized = Buffer.from(
      JSON.stringify(JSON.parse(body.toString()), null, 1),
    );
    expect(isValidWebhookSignature(reserialized, header, secret)).toBe(false);
  });

  it.each([
    ['ausente', undefined],
    ['vacía', ''],
    ['sin prefijo', 'a'.repeat(64)],
    ['sha1', `sha1=${'a'.repeat(40)}`],
    ['corta', `sha256=${'a'.repeat(63)}`],
    ['larga', `sha256=${'a'.repeat(66)}`],
    ['no hex', `sha256=${'z'.repeat(64)}`],
  ])('rechaza una cabecera %s sin lanzar', (_name, header) => {
    expect(isValidWebhookSignature(body, header, secret)).toBe(false);
  });

  it('sin cuerpo crudo o sin secreto, nunca es válida', () => {
    const header = signWebhookBody(body, secret);
    expect(isValidWebhookSignature(undefined, header, secret)).toBe(false);
    expect(isValidWebhookSignature(body, header, '')).toBe(false);
  });
});
