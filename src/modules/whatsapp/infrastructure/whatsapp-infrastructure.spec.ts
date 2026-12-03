import { randomBytes } from 'node:crypto';
import {
  MessagingProviderError,
  type TemplateMessage,
} from '../domain/messaging-provider.port';
import {
  MetaCloudApiProvider,
  metaTemplateBody,
} from './meta-cloud-api.provider';
import { WhatsappCipher } from './whatsapp-cipher';
import { loadWhatsappConfig, whatsappEnvProblems } from './whatsapp-config';

const MESSAGE: TemplateMessage = {
  to: '+584141234567',
  templateName: 'recordatorio_cita',
  languageCode: 'es',
  bodyParams: ['Ana', 'jueves 17 de diciembre', '10:00 a. m.', 'Sede Altamira'],
  quickReplies: ['CONFIRM', 'CANCEL', 'CALL_ME'],
};
const CREDS = { phoneNumberId: '106540352242922', accessToken: 'EAAG-secreto' };

function fakeFetch(status: number, body: unknown) {
  const calls: {
    url: string;
    init: { headers: Record<string, string>; body: string };
  }[] = [];
  const impl = (
    url: string,
    init: { headers: Record<string, string>; body: string },
  ) => {
    calls.push({ url, init });
    return Promise.resolve({ status, json: () => Promise.resolve(body) });
  };
  return { calls, impl };
}

describe('adaptador de la Cloud API de Meta (DX-126)', () => {
  it('POST /{phone-number-id}/messages con la plantilla, el token y los botones', async () => {
    const f = fakeFetch(200, { messages: [{ id: 'wamid.OK' }] });
    const provider = new MetaCloudApiProvider(
      'https://graph.example/v21.0',
      1000,
      f.impl,
    );
    await expect(provider.sendTemplate(CREDS, MESSAGE)).resolves.toEqual({
      providerMessageId: 'wamid.OK',
    });
    expect(f.calls[0].url).toBe(
      'https://graph.example/v21.0/106540352242922/messages',
    );
    expect(f.calls[0].init.headers.Authorization).toBe('Bearer EAAG-secreto');
    expect(JSON.parse(f.calls[0].init.body)).toEqual(metaTemplateBody(MESSAGE));
    expect(metaTemplateBody(MESSAGE)).toMatchObject({
      to: '584141234567',
      type: 'template',
      template: {
        name: 'recordatorio_cita',
        language: { code: 'es' },
        components: [
          {
            type: 'body',
            parameters: MESSAGE.bodyParams.map((text) => ({
              type: 'text',
              text,
            })),
          },
          {
            type: 'button',
            sub_type: 'quick_reply',
            index: '0',
            parameters: [{ type: 'payload', payload: 'CONFIRM' }],
          },
          {
            type: 'button',
            sub_type: 'quick_reply',
            index: '1',
            parameters: [{ type: 'payload', payload: 'CANCEL' }],
          },
          {
            type: 'button',
            sub_type: 'quick_reply',
            index: '2',
            parameters: [{ type: 'payload', payload: 'CALL_ME' }],
          },
        ],
      },
    });
  });

  it('un error de Meta sale como motivo en español, sin el mensaje crudo', async () => {
    const f = fakeFetch(400, {
      error: {
        code: 131026,
        message: 'Recipient +584141234567 is not a WhatsApp user',
      },
    });
    const provider = new MetaCloudApiProvider(
      'https://graph.example',
      1000,
      f.impl,
    );
    const error = await provider
      .sendTemplate(CREDS, MESSAGE)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MessagingProviderError);
    expect(error).toMatchObject({ code: '131026', permanent: true });
    expect((error as Error).message).not.toContain('584141234567');
  });

  it('un 5xx o un fallo de red es transitorio', async () => {
    const f = fakeFetch(503, null);
    const provider = new MetaCloudApiProvider(
      'https://graph.example',
      1000,
      f.impl,
    );
    await expect(provider.sendTemplate(CREDS, MESSAGE)).rejects.toMatchObject({
      code: 'NETWORK',
      permanent: false,
    });
    const down = new MetaCloudApiProvider('https://graph.example', 1000, () =>
      Promise.reject(new Error('ECONNRESET')),
    );
    await expect(down.sendTemplate(CREDS, MESSAGE)).rejects.toMatchObject({
      permanent: false,
    });
  });
});

describe('cifrado del canal de WhatsApp (DX-126)', () => {
  const cipher = new WhatsappCipher(randomBytes(32));
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';

  it('un secreto cifrado solo se abre con su clínica y su campo', () => {
    const enc = cipher.encryptSecret('EAAG-token', A, 'accessToken');
    expect(enc).toMatch(/^v1\.[A-Za-z0-9_-]+$/);
    expect(enc).not.toContain('EAAG');
    expect(cipher.decryptSecret(enc, A, 'accessToken')).toBe('EAAG-token');
    expect(() => cipher.decryptSecret(enc, B, 'accessToken')).toThrow();
    expect(() => cipher.decryptSecret(enc, A, 'appSecret')).toThrow();
  });

  it('el hash del teléfono depende de la clínica; el del verify token es global', () => {
    expect(cipher.hashPhone('+584141234567', A)).toMatch(/^[0-9a-f]{64}$/);
    expect(cipher.hashPhone('+584141234567', A)).not.toBe(
      cipher.hashPhone('+584141234567', B),
    );
    expect(cipher.hashVerifyToken('x')).toBe(cipher.hashVerifyToken('x'));
  });
});

describe('configuración de WhatsApp (DX-126)', () => {
  const env = (vars: Record<string, string>) => (k: string) => vars[k];

  it('meta en producción y console fuera, por defecto', () => {
    expect(loadWhatsappConfig(env({ NODE_ENV: 'production' })).transport).toBe(
      'meta',
    );
    expect(loadWhatsappConfig(env({ NODE_ENV: 'test' })).transport).toBe(
      'console',
    );
    expect(
      loadWhatsappConfig(env({ WHATSAPP_UTILITY_RATE_USD: '0.0080' }))
        .platformUtilityRateUsd,
    ).toBe(0.008);
  });

  it('valida el entorno en español', () => {
    expect(whatsappEnvProblems(env({}))).toEqual([]);
    expect(whatsappEnvProblems(env({ WHATSAPP_TRANSPORT: 'sms' }))[0]).toMatch(
      /WHATSAPP_TRANSPORT/,
    );
    expect(whatsappEnvProblems(env({ WHATSAPP_TRANSPORT: 'file' }))[0]).toMatch(
      /WHATSAPP_FILE_DIR/,
    );
    expect(
      whatsappEnvProblems(
        env({ NODE_ENV: 'production', WHATSAPP_TRANSPORT: 'console' }),
      )[0],
    ).toMatch(/producción/);
    expect(
      whatsappEnvProblems(env({ WHATSAPP_UTILITY_RATE_USD: 'gratis' }))[0],
    ).toMatch(/USD/);
  });
});
