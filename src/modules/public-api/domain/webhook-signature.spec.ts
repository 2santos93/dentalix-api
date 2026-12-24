import { signWebhook, verifyWebhookSignature } from './webhook-signature';

describe('firma de los avisos (DX-578)', () => {
  const body = '{"type":"payment.created"}';
  const now = 1_800_000_000;
  const header = signWebhook(body, 'secreto', now);

  it('coincide con un HMAC calculado fuera (openssl)', () => {
    expect(header).toBe(
      `t=${now},v1=550c7e8215a3e70a31ba4beaea795936c9ee9ab317ec8c1156ec2ed6447e3977`,
    );
  });

  it('acepta la suya y rechaza cuerpo, secreto u hora cambiados', () => {
    expect(verifyWebhookSignature(body, header, 'secreto', now)).toBe(true);
    expect(verifyWebhookSignature(`${body} `, header, 'secreto', now)).toBe(
      false,
    );
    expect(verifyWebhookSignature(body, header, 'otro', now)).toBe(false);
    const moved = header.replace(`t=${now}`, `t=${now + 1}`);
    expect(verifyWebhookSignature(body, moved, 'secreto', now)).toBe(false);
  });

  it('rechaza un aviso viejo y una cabecera mal formada', () => {
    expect(verifyWebhookSignature(body, header, 'secreto', now + 300)).toBe(
      true,
    );
    expect(verifyWebhookSignature(body, header, 'secreto', now + 301)).toBe(
      false,
    );
    expect(verifyWebhookSignature(body, 'v1=abc', 'secreto', now)).toBe(false);
  });
});
