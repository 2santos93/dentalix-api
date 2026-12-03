import { Prisma } from '@prisma/client';
import { effectiveRateUsd, parseRateUsd, sumCostsUsd } from './whatsapp-cost';
import {
  failureReasonFor,
  finalFailureReason,
  NETWORK_FAILURE,
} from './whatsapp-failure';
import {
  CHANNEL_MESSAGES,
  MONTHLY_CAP_MESSAGE,
  whatsappChannelError,
  whatsappLocationSettingsError,
  type WhatsappChannelInput,
} from './whatsapp-settings';

const channel = (
  over: Partial<WhatsappChannelInput> = {},
): WhatsappChannelInput => ({
  phoneNumberId: '106540352242922',
  businessAccountId: null,
  displayPhone: '+584121112233',
  templateName: 'recordatorio_cita',
  templateLanguage: null,
  utilityRateUsd: '0.0080',
  accessToken: 'EAAG'.padEnd(40, 'x'),
  appSecret: '0123456789abcdef0123456789abcdef',
  verifyToken: 'mi-token-de-verificacion',
  ...over,
});

describe('ajustes del canal de WhatsApp (DX-126)', () => {
  it('un alta completa es válida', () => {
    expect(whatsappChannelError(channel(), true)).toBeNull();
  });

  it('al dar de alta, los tres secretos son obligatorios; al editar, no', () => {
    const noSecrets = channel({
      accessToken: undefined,
      appSecret: undefined,
      verifyToken: undefined,
    });
    expect(whatsappChannelError(noSecrets, true)).toBe(
      CHANNEL_MESSAGES.secretsRequired,
    );
    expect(whatsappChannelError(noSecrets, false)).toBeNull();
  });

  it.each([
    [{ phoneNumberId: '+58 412' }, CHANNEL_MESSAGES.phoneNumberId],
    [{ displayPhone: '04141234567' }, CHANNEL_MESSAGES.displayPhone],
    [{ templateName: 'Recordatorio Cita' }, CHANNEL_MESSAGES.templateName],
    [{ templateLanguage: 'español' }, CHANNEL_MESSAGES.templateLanguage],
    [{ utilityRateUsd: '-1' }, CHANNEL_MESSAGES.utilityRateUsd],
    [{ accessToken: 'corto' }, CHANNEL_MESSAGES.accessToken],
    [{ appSecret: 'no-es-hex' }, CHANNEL_MESSAGES.appSecret],
    [{ verifyToken: 'con espacios dentro!' }, CHANNEL_MESSAGES.verifyToken],
  ])('rechaza %j con su mensaje en español', (over, message) => {
    expect(whatsappChannelError(channel(over), true)).toBe(message);
  });

  it('WhatsApp de una sede: antelaciones del email y tope 1..1 000 000 o vacío', () => {
    expect(
      whatsappLocationSettingsError({
        enabled: true,
        leadHours: [48, 2],
        monthlyCap: 500,
      }),
    ).toBeNull();
    expect(
      whatsappLocationSettingsError({
        enabled: false,
        leadHours: [],
        monthlyCap: null,
      }),
    ).toBeNull();
    expect(
      whatsappLocationSettingsError({
        enabled: true,
        leadHours: [],
        monthlyCap: null,
      }),
    ).toMatch(/al menos una/);
    expect(
      whatsappLocationSettingsError({
        enabled: true,
        leadHours: [200],
        monthlyCap: null,
      }),
    ).toMatch(/168/);
    expect(
      whatsappLocationSettingsError({
        enabled: true,
        leadHours: [2],
        monthlyCap: 0,
      }),
    ).toBe(MONTHLY_CAP_MESSAGE);
    expect(
      whatsappLocationSettingsError({
        enabled: true,
        leadHours: [2],
        monthlyCap: 1.5,
      }),
    ).toBe(MONTHLY_CAP_MESSAGE);
  });
});

describe('coste estimado por categoría (DX-126)', () => {
  it('la tarifa de la clínica manda; si no, la de la plataforma; si no, sin estimación', () => {
    expect(effectiveRateUsd(0.01, 0.008)).toBe(0.01);
    expect(effectiveRateUsd(null, 0.008)).toBe(0.008);
    expect(effectiveRateUsd(null, null)).toBeNull();
    expect(effectiveRateUsd(0, 0.008)).toBe(0);
  });

  it('lee tarifas de 0 a 10 con hasta 4 decimales', () => {
    expect(parseRateUsd('0.0080')).toBe(0.008);
    expect(parseRateUsd('10')).toBe(10);
    expect(parseRateUsd('10.5')).toBeNull();
    expect(parseRateUsd('0.00001')).toBeNull();
    expect(parseRateUsd('abc')).toBeNull();
    expect(parseRateUsd(undefined)).toBeNull();
  });

  it('suma exacta a 4 decimales', () => {
    expect(
      sumCostsUsd([
        new Prisma.Decimal('0.0081'),
        new Prisma.Decimal('0.0081'),
        new Prisma.Decimal('0.0081'),
        null,
      ]),
    ).toBe(0.0243);
    expect(sumCostsUsd([])).toBe(0);
  });
});

describe('motivo del fallo del proveedor en español (DX-126)', () => {
  it('permanentes y transitorios por código de Meta', () => {
    expect(failureReasonFor('131026')).toMatchObject({ permanent: true });
    expect(failureReasonFor('132001').reason).toMatch(/plantilla/);
    expect(failureReasonFor('130429')).toMatchObject({ permanent: false });
    expect(failureReasonFor('999999')).toEqual({
      code: '999999',
      reason: 'WhatsApp no pudo enviar el mensaje (código 999999).',
      permanent: false,
    });
    expect(failureReasonFor(null).code).toBe('UNKNOWN');
  });

  it('el motivo final no promete otro intento', () => {
    expect(finalFailureReason(NETWORK_FAILURE.reason)).toBe(
      'No pudimos conectar con WhatsApp.',
    );
    expect(finalFailureReason(failureReasonFor('131026').reason)).toBe(
      failureReasonFor('131026').reason,
    );
  });
});
