import { regionalFormat } from '../../../shared/format/regional-format';
import { defaultMessageText } from './message-catalog';
import {
  CONFIRMATION_MESSAGE_MAX,
  confirmationMessageLanguage,
  confirmationWhatsAppText,
  linkOfferWhatsAppText,
  replyOfferWhatsAppText,
  sedeDayAndTime,
  type ConfirmationWhatsAppInput,
  type LinkOfferWhatsAppInput,
  type ReplyOfferWhatsAppInput,
} from './whatsapp-messages';

const FMT = regionalFormat({ locale: 'es-VE', hourCycle: 'h12' });
const FMT_24 = regionalFormat({ locale: 'es-VE', hourCycle: 'h23' });
const ZONE = 'America/Caracas';
// 14:00 UTC = 10:00 a. m. en Caracas, martes 20 de octubre.
const START = new Date('2026-10-20T14:00:00.000Z');

const confirmation = (
  over: Partial<ConfirmationWhatsAppInput> = {},
): ConfirmationWhatsAppInput => ({
  url: 'https://demo.dentalix.app/confirmar/tok',
  patientFirstName: 'Ana',
  ...sedeDayAndTime(START, ZONE, FMT),
  providerName: 'Dra. Pérez',
  locationName: 'Sede Norte',
  locationAddress: 'Av. Libertador 100',
  clinicName: 'Clínica Dental Altamira',
  anamnesisUrl: null,
  anamnesisPending: false,
  patientLanguage: null,
  preVisitInstructions: null,
  ...over,
});

const offer = (
  over: Partial<LinkOfferWhatsAppInput> = {},
): LinkOfferWhatsAppInput => ({
  firstName: 'Ana María',
  ...sedeDayAndTime(START, ZONE, FMT),
  locationName: 'Sede Norte',
  providerName: null,
  clinicName: 'Clínica Dental Altamira',
  url: 'https://demo.dentalix.app/hueco/abc',
  expiresAtLabel: 'martes 20 de octubre de 2026 a las 9:00 a. m.',
  ...over,
});

describe('DX-565: textos de wa.me en la API', () => {
  describe('confirmación (antes `confirmationMessage` de la web)', () => {
    it('sin plantilla: el texto de siempre, palabra por palabra', () => {
      expect(confirmationWhatsAppText(confirmation(), null)).toBe(
        'Hola Ana, te recordamos tu cita del martes, 20 de octubre a las 10:00 a. m. con Dra. Pérez en Sede Norte (Av. Libertador 100). ' +
          'Confírmala, cancélala o pide que te llamemos aquí: https://demo.dentalix.app/confirmar/tok',
      );
      expect(
        confirmationWhatsAppText(
          confirmation({
            patientFirstName: null,
            providerName: null,
            locationAddress: null,
            locationName: 'Sede principal',
            url: 'u',
          }),
          null,
        ),
      ).toBe(
        'Hola, te recordamos tu cita del martes, 20 de octubre a las 10:00 a. m. en Sede principal. ' +
          'Confírmala, cancélala o pide que te llamemos aquí: u',
      );
    });

    it('el texto por defecto del catálogo da lo mismo en todos los casos y en los dos idiomas', () => {
      const cases = [
        confirmation(),
        confirmation({ patientFirstName: null }),
        confirmation({ providerName: null, locationAddress: null }),
        confirmation({ anamnesisUrl: 'https://demo.dentalix.app/anamnesis/x' }),
        confirmation({ anamnesisPending: true }),
        confirmation({ preVisitInstructions: { es: 'Ven en ayunas.' } }),
        confirmation(sedeDayAndTime(START, ZONE, FMT_24)),
      ];
      for (const language of ['es', 'en'] as const) {
        const text = defaultMessageText(
          'appointment-confirmation',
          'WHATSAPP',
          language,
        );
        for (const c of cases) {
          const input = { ...c, patientLanguage: language };
          expect(confirmationWhatsAppText(input, text)).toBe(
            confirmationWhatsAppText(input, null),
          );
        }
      }
    });

    it('DX-565-quater: la variante del responsable da por defecto el texto de siempre, byte a byte, en los dos idiomas', () => {
      const cases = [
        confirmation(),
        confirmation({ patientFirstName: null }),
        confirmation({ providerName: null, locationAddress: null }),
        confirmation({
          providerName: 'Dr. Luis R.',
          clinicName: 'Odontología C.A.',
        }),
        confirmation({ anamnesisUrl: 'https://demo.dentalix.app/anamnesis/x' }),
        confirmation({ anamnesisPending: true }),
        confirmation({
          preVisitInstructions: { es: 'Ven en ayunas.', en: 'Come fasting.' },
        }),
        confirmation(sedeDayAndTime(START, ZONE, FMT_24)),
      ];
      for (const language of ['es', 'en'] as const) {
        const variant = defaultMessageText(
          'appointment-confirmation-guardian',
          'WHATSAPP',
          language,
        );
        expect(variant).toEqual(
          defaultMessageText('appointment-confirmation', 'WHATSAPP', language),
        );
        for (const c of cases) {
          for (const guardian of [
            { firstName: 'Carlos' },
            { firstName: null },
          ]) {
            const input = { ...c, patientLanguage: language, guardian };
            expect(confirmationWhatsAppText(input, variant)).toBe(
              confirmationWhatsAppText({ ...input, guardian: null }, null),
            );
          }
        }
      }
    });

    it('DX-565-quater: al responsable, la variante con {responsable} y {paciente} = el menor', () => {
      const text = confirmationWhatsAppText(
        confirmation({
          patientFirstName: 'Sofía',
          guardian: { firstName: 'Carlos' },
        }),
        {
          subject: null,
          body: 'Hola {responsable}, la cita de {paciente} es el {fecha}. {enlace}',
        },
      );
      expect(text).toBe(
        'Hola Carlos, la cita de Sofía es el martes, 20 de octubre. https://demo.dentalix.app/confirmar/tok',
      );
      // Sin nombre del responsable, el tramo opcional se cae.
      expect(
        confirmationWhatsAppText(
          confirmation({
            patientFirstName: 'Sofía',
            guardian: { firstName: null },
          }),
          {
            subject: null,
            body: 'Hola[ {responsable}], cita de {paciente}: {enlace}',
          },
        ),
      ).toBe('Hola, cita de Sofía: https://demo.dentalix.app/confirmar/tok');
    });

    it('DX-565-quater: un texto de la variante que no vale (variable ajena, sin enlace) sale como el de siempre', () => {
      const input = confirmation({ guardian: { firstName: 'Carlos' } });
      const byDefault = confirmationWhatsAppText(
        { ...input, guardian: null },
        null,
      );
      expect(
        confirmationWhatsAppText(input, {
          subject: null,
          body: 'Hola {responsable}',
        }),
      ).toBe(byDefault);
      expect(
        confirmationWhatsAppText(input, { subject: null, body: '   ' }),
      ).toBe(byDefault);
      // Al paciente, {responsable} no existe: el texto no vale y sale el de siempre.
      expect(
        confirmationWhatsAppText(
          { ...input, guardian: null },
          { subject: null, body: 'Hola {responsable} {enlace}' },
        ),
      ).toBe(byDefault);
    });

    it('con plantilla: el cuerpo de la clínica y detrás, fijos, anamnesis e indicaciones', () => {
      const text = confirmationWhatsAppText(
        confirmation({
          anamnesisPending: true,
          preVisitInstructions: { es: 'Ven en ayunas.' },
        }),
        { subject: null, body: '{paciente}: tu cita es el {fecha}. {enlace}' },
      );
      expect(text).toBe(
        'Ana: tu cita es el martes, 20 de octubre. https://demo.dentalix.app/confirmar/tok' +
          ' Si aún no completaste el cuestionario de salud, usa el enlace que te enviamos.' +
          '\n\nAntes de tu cita: Ven en ayunas.',
      );
    });

    it('en inglés, con las indicaciones en inglés', () => {
      const text = confirmationWhatsAppText(
        confirmation({
          patientLanguage: 'en-GB',
          preVisitInstructions: { es: 'Ven en ayunas.', en: 'Come fasting.' },
        }),
        null,
      );
      expect(text.startsWith('Hello Ana, this is a reminder')).toBe(true);
      expect(text.endsWith('\n\nBefore your appointment: Come fasting.')).toBe(
        true,
      );
    });

    it('H2: con datos larguísimos, el texto de la clínica no sale si se pasa del tope: sale el de siempre', () => {
      const input = confirmation({ locationAddress: 'd'.repeat(1400) });
      expect(
        confirmationWhatsAppText(input, {
          subject: null,
          body: '{direccion} {enlace}',
        }),
      ).toBe(confirmationWhatsAppText(input, null));
    });

    it('no pasa de 1500 caracteres: se recortan las indicaciones', () => {
      const long = 'x'.repeat(3000);
      const text = confirmationWhatsAppText(
        confirmation({ preVisitInstructions: { es: long } }),
        null,
      );
      expect([...text].length).toBe(CONFIRMATION_MESSAGE_MAX);
      expect(text.endsWith('…')).toBe(true);
    });

    it('idioma: inglés por la base; el resto, español', () => {
      expect(confirmationMessageLanguage(null)).toBe('es');
      expect(confirmationMessageLanguage('en-US')).toBe('en');
      expect(confirmationMessageLanguage('es-419')).toBe('es');
      expect(confirmationMessageLanguage('ca')).toBe('es');
    });
  });

  describe('oferta de hueco con enlace (antes `linkOfferMessage` de la web)', () => {
    it('sin plantilla: el texto de siempre, sin doblar el punto de «a. m.»', () => {
      expect(linkOfferWhatsAppText(offer(), null)).toBe(
        'Hola Ana, te escribimos de Sede Norte. Se liberó un hueco el martes, 20 de octubre a las 10:00 a. m. Si te viene bien, acéptalo aquí (se lo queda el primero que lo acepte): https://demo.dentalix.app/hueco/abc',
      );
      expect(
        linkOfferWhatsAppText(offer({ providerName: 'Dra. Gómez' }), null),
      ).toContain('a las 10:00 a. m. con Dra. Gómez. Si te viene bien');
    });

    it('el texto por defecto del catálogo da lo mismo', () => {
      const text = defaultMessageText('slot-offer', 'WHATSAPP', 'es');
      for (const c of [
        offer(),
        offer({ providerName: 'Dra. Gómez' }),
        offer({ firstName: '' }),
        offer(sedeDayAndTime(START, ZONE, FMT_24)),
      ]) {
        expect(linkOfferWhatsAppText(c, text)).toBe(
          linkOfferWhatsAppText(c, null),
        );
      }
    });

    it('con plantilla: el texto de la clínica', () => {
      expect(
        linkOfferWhatsAppText(offer(), {
          subject: null,
          body: '{paciente}, hueco el {fecha} hasta {caduca}: {enlace}',
        }),
      ).toBe(
        'Ana, hueco el martes, 20 de octubre hasta martes 20 de octubre de 2026 a las 9:00 a. m.: https://demo.dentalix.app/hueco/abc',
      );
    });
  });

  describe('DX-565-bis: oferta con enlace en inglés', () => {
    it('sin plantilla: el texto inglés de siempre', () => {
      expect(
        linkOfferWhatsAppText(
          offer({ patientLanguage: 'en-US', providerName: 'Dra. Gómez' }),
          null,
        ),
      ).toBe(
        'Hello Ana, this is Sede Norte. A slot opened up on martes, 20 de octubre at 10:00 a. m. with Dra. Gómez. If it suits you, accept it here (the first person to accept it gets it): https://demo.dentalix.app/hueco/abc',
      );
    });

    it('el texto por defecto inglés del catálogo da lo mismo', () => {
      const text = defaultMessageText('slot-offer', 'WHATSAPP', 'en');
      for (const c of [
        offer({ patientLanguage: 'en' }),
        offer({ patientLanguage: 'en', providerName: 'Dra. Gómez' }),
        offer({ patientLanguage: 'en', firstName: '' }),
        offer({
          patientLanguage: 'en',
          ...sedeDayAndTime(START, ZONE, FMT_24),
        }),
      ]) {
        expect(linkOfferWhatsAppText(c, text)).toBe(
          linkOfferWhatsAppText(c, null),
        );
      }
    });
  });

  describe('DX-565-bis: oferta sin enlace (antes `offerMessage` de la web)', () => {
    const reply = (
      over: Partial<ReplyOfferWhatsAppInput> = {},
    ): ReplyOfferWhatsAppInput => ({
      firstName: 'Ana María',
      ...sedeDayAndTime(START, ZONE, FMT),
      locationName: 'Sede Norte',
      providerName: null,
      clinicName: 'Clínica Dental Altamira',
      patientLanguage: null,
      ...over,
    });

    it('sin plantilla: el texto de la web, sin doblar el punto de «a. m.»', () => {
      expect(replyOfferWhatsAppText(reply(), {})).toBe(
        'Hola Ana, te escribimos de Sede Norte. Se liberó un hueco el martes, 20 de octubre a las 10:00 a. m. ¿Te gustaría tomarlo? Respóndenos por aquí y te lo reservamos.',
      );
      expect(
        replyOfferWhatsAppText(
          reply({
            providerName: 'Dra. Gómez',
            ...sedeDayAndTime(START, ZONE, FMT_24),
          }),
          {},
        ),
      ).toBe(
        'Hola Ana, te escribimos de Sede Norte. Se liberó un hueco el martes, 20 de octubre a las 10:00 con Dra. Gómez. ¿Te gustaría tomarlo? Respóndenos por aquí y te lo reservamos.',
      );
      expect(replyOfferWhatsAppText(reply({ firstName: ' ' }), {})).toMatch(
        /^Hola, te escribimos/,
      );
    });

    it('en inglés si el paciente lo prefiere', () => {
      expect(
        replyOfferWhatsAppText(reply({ patientLanguage: 'en-GB' }), {}),
      ).toBe(
        'Hello Ana, this is Sede Norte. A slot opened up on martes, 20 de octubre at 10:00 a. m. Would you like to take it? Reply here and we will book it for you.',
      );
    });

    it('el texto por defecto del catálogo da lo mismo (es y en)', () => {
      for (const language of ['es', 'en'] as const) {
        const text = defaultMessageText(
          'slot-offer-reply',
          'WHATSAPP',
          language,
        );
        for (const c of [
          reply({ patientLanguage: language }),
          reply({ patientLanguage: language, providerName: 'Dra. Gómez' }),
          reply({ patientLanguage: language, providerName: 'Dr. J. P.' }),
          reply({ patientLanguage: language, firstName: '' }),
          reply({
            patientLanguage: language,
            ...sedeDayAndTime(START, ZONE, FMT_24),
          }),
        ]) {
          expect(replyOfferWhatsAppText(c, { [language]: text })).toBe(
            replyOfferWhatsAppText(c, {}),
          );
        }
      }
    });

    it('con plantilla: la del idioma del paciente; la de otro idioma no se usa', () => {
      const overrides = {
        es: { subject: null, body: '{paciente}: hueco el {fecha} en {sede}.' },
      };
      expect(replyOfferWhatsAppText(reply(), overrides)).toBe(
        'Ana: hueco el martes, 20 de octubre en Sede Norte.',
      );
      expect(
        replyOfferWhatsAppText(reply({ patientLanguage: 'en' }), overrides),
      ).toMatch(/^Hello Ana, this is Sede Norte/);
    });

    it('un texto guardado que ya no es válido cae al de siempre', () => {
      expect(
        replyOfferWhatsAppText(reply(), {
          es: { subject: null, body: 'Hola {enlace}' },
        }),
      ).toBe(replyOfferWhatsAppText(reply(), {}));
    });
  });
});
