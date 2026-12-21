import { regionalFormat } from '../../../../../shared/format/regional-format';
import {
  defaultMessageText,
  MESSAGE_KEYS,
  MESSAGE_LANGUAGES,
  type MessageKey,
  type MessageLanguage,
} from '../../../../message-templates/domain/message-catalog';
import type {
  AppointmentReminderEmailVars,
  AppointmentSeriesEmailVars,
  EmailBrand,
  EmailVarsByTemplate,
  ExternalOrderCopyEmailVars,
  OnlineBookingReceivedEmailVars,
  PaymentLinkEmailVars,
  PostOpInstructionsEmailVars,
  QuoteFollowUpEmailVars,
  SatisfactionSurveyEmailVars,
  SignatureRequestEmailVars,
  SignedConsentCopyEmailVars,
  SlotOfferEmailVars,
} from '../../domain/email-message';
import {
  emailMessageKey,
  emailTemplateOf,
  splitDateTimeLabel,
  type EditableEmailTemplate,
} from './editable-text';
import { renderEmail } from './templates';

const BRAND: EmailBrand = {
  clinicName: 'Clínica Dental Altamira',
  logoUrl: null,
  primaryColor: '#0F5E9C',
};

const reminder = (
  over: Partial<AppointmentReminderEmailVars> = {},
): AppointmentReminderEmailVars => ({
  patientName: 'Ana',
  guardianName: null,
  startsAtLabel: 'martes 20 de octubre de 2026 a las 9:30 a. m.',
  locationName: 'Sede Altamira',
  locationAddress: 'Av. Francisco de Miranda 93',
  providerName: 'Dra. Laura Gómez',
  confirmUrl: 'https://demo.dentalix.app/confirmar/tok',
  unsubscribeUrl: 'https://demo.dentalix.app/baja/tok',
  calendar: null,
  cancellationPolicy: { noticeHours: 24, text: '', feeLabel: '20,00 USD' },
  ...over,
});

const slot = (over: Partial<SlotOfferEmailVars> = {}): SlotOfferEmailVars => ({
  patientFirstName: 'Ana',
  clinicName: 'Clínica Dental Altamira',
  slotLabel: 'martes 20 de octubre de 2026 a las 9:30 a. m.',
  locationName: 'Sede Altamira',
  providerName: 'Dra. Laura Gómez',
  url: 'https://demo.dentalix.app/hueco/tok',
  expiresAtLabel: 'martes 20 de octubre de 2026 a las 8:30 a. m.',
  ...over,
});

const FAMILY = [
  { firstName: 'Ana', hora: '9:30 a. m.', providerName: 'Dr. J. P.' },
  { firstName: 'Luis', hora: '10:00 a. m.', providerName: null },
].map(({ hora, ...member }) => ({
  ...member,
  startsAtLabel: `martes 20 de octubre de 2026 a las ${hora}`,
  confirmUrl: `https://demo.dentalix.app/confirmar/${member.firstName}`,
  unsubscribeUrl: null,
}));

const quote = (
  over: Partial<QuoteFollowUpEmailVars> = {},
): QuoteFollowUpEmailVars => ({
  recipientFirstName: 'Ana',
  patientFirstName: null,
  clinicName: 'Clínica Dental Altamira',
  urls: ['https://demo.dentalix.app/firmar/a'],
  expiresInHours: 72,
  unsubscribeUrl: 'https://demo.dentalix.app/baja/tok',
  ...over,
});

/** DX-171: la encuesta de satisfacción. */
const survey = (
  over: Partial<SatisfactionSurveyEmailVars> = {},
): SatisfactionSurveyEmailVars => ({
  recipientFirstName: 'Ana',
  patientFirstName: null,
  clinicName: 'Clínica Dental Altamira',
  visitDateLabel: 'martes 20 de octubre de 2026',
  url: 'https://demo.dentalix.app/s/tok',
  expiresInDays: 7,
  unsubscribeUrl: 'https://demo.dentalix.app/baja/tok',
  ...over,
});

const series = (
  over: Partial<AppointmentSeriesEmailVars> = {},
): AppointmentSeriesEmailVars => ({
  recipientFirstName: 'Ana',
  patientFirstName: null,
  clinicName: 'Clínica Dental Altamira',
  locationName: 'Sede Altamira',
  providerName: 'Dra. Laura Gómez',
  dateLabels: [
    'martes 20 de octubre a las 9:30',
    'martes 27 de octubre a las 9:30',
  ],
  unsubscribeUrl: null,
  ...over,
});

const signature = (
  over: Partial<SignatureRequestEmailVars> = {},
): SignatureRequestEmailVars => ({
  recipientFirstName: 'Ana',
  patientFirstName: null,
  clinicName: 'Clínica Dental Altamira',
  url: 'https://demo.dentalix.app/firmar/tok',
  expiresAtLabel: 'jueves 22 de octubre de 2026 a las 6:00 p. m.',
  ...over,
});

// DX-565-ter
const payment = (
  over: Partial<PaymentLinkEmailVars> = {},
): PaymentLinkEmailVars => ({
  patientFirstName: 'Ana',
  clinicName: 'Clínica Dental Altamira',
  url: 'https://demo.dentalix.app/pago/tok',
  expiresAtLabel: 'jueves 22 de octubre de 2026 a las 6:00 p. m.',
  ...over,
});

const postOp = (
  over: Partial<PostOpInstructionsEmailVars> = {},
): PostOpInstructionsEmailVars => ({
  patientFirstName: 'Ana',
  clinicName: 'Clínica Dental Altamira',
  locationPhone: '+58 212 555 0134',
  url: 'https://demo.dentalix.app/indicaciones/tok',
  responsibleName: null,
  ...over,
});

const signedCopy = (
  over: Partial<SignedConsentCopyEmailVars> = {},
): SignedConsentCopyEmailVars => ({
  recipientFirstName: 'Ana',
  patientFirstName: null,
  clinicName: 'Clínica Dental Altamira',
  url: 'https://demo.dentalix.app/copia/tok',
  expiresAtLabel: 'jueves 22 de octubre de 2026 a las 6:00 p. m.',
  ...over,
});

const order = (
  over: Partial<ExternalOrderCopyEmailVars> = {},
): ExternalOrderCopyEmailVars => ({
  recipientFirstName: 'Ana',
  patientFirstName: null,
  clinicName: 'Clínica Dental Altamira',
  documentLabel: 'la orden de laboratorio clínico',
  url: 'https://demo.dentalix.app/orden/copia/tok',
  expiresAtLabel: '22/10/2026 6:00 p. m.',
  ...over,
});

const booking = (
  over: Partial<OnlineBookingReceivedEmailVars> = {},
): OnlineBookingReceivedEmailVars => ({
  recipientFirstName: 'Ana',
  clinicName: 'Clínica Dental Altamira',
  state: 'BOOKED',
  slotLabel: 'martes 20 de octubre de 2026 a las 9:30 a. m.',
  locationName: 'Sede Altamira',
  providerName: 'Dra. Laura Gómez',
  manageUrl: 'https://demo.dentalix.app/confirmar/tok',
  ...over,
});

/** DX-565-ter: los tres estados de la reserva online, con sus variantes de datos. */
const bookings = (
  state: OnlineBookingReceivedEmailVars['state'],
): OnlineBookingReceivedEmailVars[] => [
  booking({ state }),
  booking({ state, providerName: null }),
  booking({ state, providerName: 'Dr. J. P.' }),
  booking({ state, slotLabel: 'mañana' }),
  booking({ state, locationName: 'Sede C.A.', providerName: null }),
  booking({ state, manageUrl: null }),
];

/** Las combinaciones de datos que el texto por defecto debe cubrir. */
const CASES: {
  [T in EditableEmailTemplate]: EmailVarsByTemplate[T][];
} = {
  'appointment-reminder': [
    reminder(),
    reminder({ locationAddress: null }),
    reminder({ providerName: null }),
    reminder({ providerName: null, locationAddress: null, confirmUrl: null }),
    reminder({ startsAtLabel: 'martes 20 de octubre de 2026 a las 15:05' }),
    // Revisión: sin «a las» en la etiqueta, y un profesional que acaba en «.».
    reminder({ startsAtLabel: 'mañana' }),
    reminder({ providerName: 'Dr. J. P.' }),
    // DX-563: el del grupo familiar.
    reminder({ guardianName: 'Ana', family: FAMILY }),
    reminder({
      guardianName: 'Ana',
      family: FAMILY,
      locationAddress: null,
      cancellationPolicy: null,
    }),
  ],
  'slot-offer': [
    slot(),
    slot({ providerName: null }),
    slot({ providerName: 'Dr. J. P.' }),
    slot({ slotLabel: 'mañana' }),
  ],
  'quote-follow-up': [
    quote(),
    quote({ recipientFirstName: null }),
    quote({
      urls: [
        'https://demo.dentalix.app/firmar/a',
        'https://demo.dentalix.app/firmar/b',
      ],
    }),
  ],
  'appointment-series': [
    series(),
    series({ providerName: null }),
    series({
      dateLabels: Array.from(
        { length: 26 },
        (_, i) => `martes ${i + 1} de octubre a las 9:30`,
      ),
    }),
  ],
  'signature-request': [signature()],
  'payment-link': [payment(), payment({ patientFirstName: null })],
  'payment-report-rejected': [
    { patientFirstName: 'Ana', clinicName: 'Clínica Dental Altamira' },
    { patientFirstName: null, clinicName: 'Clínica Dental Altamira' },
  ],
  'post-op-instructions': [postOp(), postOp({ locationPhone: null })],
  'signed-consent-copy': [signedCopy()],
  'external-order-copy': [
    order(),
    order({ recipientFirstName: null }),
    order({ documentLabel: 'la referencia al especialista' }),
  ],
  // El estado decide la clave: cada clave filtra los suyos (abajo).
  'online-booking-received': [
    ...bookings('BOOKED'),
    ...bookings('ACCEPTED'),
    ...bookings('REQUESTED'),
  ],
  // DX-171
  'satisfaction-survey': [
    survey(),
    survey({ recipientFirstName: null }),
    survey({ unsubscribeUrl: null, visitDateLabel: 'mañana' }),
  ],
};

/** DX-565-bis: las variantes del responsable, con sus casos (al menor). */
const GUARDIAN_CASES: {
  [T in EditableEmailTemplate]?: EmailVarsByTemplate[T][];
} = {
  'appointment-reminder': [
    reminder({ guardianName: 'Carlos' }),
    reminder({ guardianName: 'Carlos', providerName: null }),
    reminder({ guardianName: 'Carlos', locationAddress: null }),
    reminder({ guardianName: 'Carlos', providerName: 'Dr. J. P.' }),
  ],
  'quote-follow-up': [
    quote({ recipientFirstName: 'Carlos', patientFirstName: 'Luis' }),
    quote({ recipientFirstName: null, patientFirstName: 'Luis' }),
  ],
  'appointment-series': [
    series({ recipientFirstName: 'Carlos', patientFirstName: 'Luis' }),
    series({
      recipientFirstName: 'Carlos',
      patientFirstName: 'Luis',
      providerName: null,
    }),
  ],
  'signature-request': [
    signature({ recipientFirstName: 'Carlos', patientFirstName: 'Luis' }),
  ],
  // DX-565-ter
  'post-op-instructions': [
    postOp({ responsibleName: 'Carlos' }),
    postOp({ responsibleName: 'Carlos', locationPhone: null }),
  ],
  'signed-consent-copy': [
    signedCopy({ recipientFirstName: 'Carlos', patientFirstName: 'Luis' }),
  ],
  'external-order-copy': [
    order({ recipientFirstName: 'Carlos', patientFirstName: 'Luis' }),
    order({ recipientFirstName: null, patientFirstName: 'Luis' }),
  ],
  // DX-171
  'satisfaction-survey': [
    survey({ recipientFirstName: 'Carlos', patientFirstName: 'Luis' }),
    survey({ recipientFirstName: null, patientFirstName: 'Luis' }),
  ],
};

/** Cada clave de email del catálogo con su plantilla y sus casos. */
const EMAIL_KEYS: {
  key: MessageKey;
  template: EditableEmailTemplate;
  cases: object[];
}[] = MESSAGE_KEYS.flatMap((key) => {
  const email = emailTemplateOf(key);
  if (!email) return [];
  const cases = (
    (email.guardian ? GUARDIAN_CASES[email.template] : CASES[email.template]) ??
    []
  ).filter(
    // DX-565-ter: la reserva online tiene una clave por estado.
    (vars) => emailMessageKey(email.template, vars as never) === key,
  );
  return [{ key, template: email.template, cases }];
});

function languagesOf(key: MessageKey): MessageLanguage[] {
  return MESSAGE_LANGUAGES.filter(
    (l) => defaultMessageText(key, 'EMAIL', l) !== null,
  );
}

describe('DX-565: texto de la clínica en los emails editables', () => {
  it('DX-565-bis: cada clave de email del catálogo tiene casos (también las del responsable)', () => {
    expect(EMAIL_KEYS.map((k) => [k.key, k.cases.length > 0])).toEqual(
      EMAIL_KEYS.map((k) => [k.key, true]),
    );
    // DX-565-ter: 9 + 6 mensajes nuevos (la reserva online, tres claves) y
    // las variantes de las indicaciones, la copia firmada y la orden.
    // DX-171: la encuesta de satisfacción y su variante del responsable.
    // DX-563: el recordatorio del grupo familiar.
    expect(EMAIL_KEYS).toHaveLength(23);
  });

  describe('el texto por defecto del catálogo sale IGUAL que el de siempre', () => {
    for (const { key, template, cases } of EMAIL_KEYS) {
      for (const language of languagesOf(key)) {
        it(`${key} (${language})`, () => {
          const text = defaultMessageText(key, 'EMAIL', language)!;
          // Revisión: también con un nombre de clínica que acaba en «.».
          for (const brand of [
            BRAND,
            { ...BRAND, clinicName: 'Odontología C.A.' },
          ]) {
            for (const base of cases) {
              const vars = (
                'clinicName' in base
                  ? { ...base, clinicName: brand.clinicName }
                  : base
              ) as never;
              // El envío elige la clave por los datos: la de este caso.
              expect(emailMessageKey(template, vars)).toBe(key);
              expect(
                renderEmail(template, vars, brand, language, text),
              ).toEqual(renderEmail(template, vars, brand, language));
            }
          }
        });
      }
    }
  });

  it('con texto propio cambia el asunto y los párrafos; el resto del email es fijo', () => {
    const email = renderEmail('appointment-reminder', reminder(), BRAND, 'es', {
      subject: 'Tu cita del {fecha}',
      body: 'Hola {paciente}, te esperamos el {fecha} a las {hora}[ con {profesional}].\n\nTrae tu documento de identidad.',
    });
    expect(email.subject).toBe('Tu cita del martes 20 de octubre de 2026');
    expect(email.text).toContain(
      'Hola Ana, te esperamos el martes 20 de octubre de 2026 a las 9:30 a. m. con Dra. Laura Gómez.',
    );
    expect(email.text).not.toContain('Te recordamos tu cita');
    // Fijos: saludo, botón, política y baja.
    expect(email.text).toContain('Hola, Ana');
    expect(email.text).toContain('Confirmar o cancelar');
    expect(email.text).toContain('Política de cancelación');
    expect(email.text).toContain('Dejar de recibir recordatorios');
  });

  it('escapa el HTML del texto de la clínica y de los valores', () => {
    const email = renderEmail(
      'slot-offer',
      slot({ patientFirstName: 'Ana <b>' }),
      BRAND,
      'es',
      {
        subject: 'Hueco para {paciente}',
        body: 'Hola {paciente}, 2 < 3 & más',
      },
    );
    expect(email.html).toContain('Hola Ana &lt;b&gt;, 2 &lt; 3 &amp; más');
    expect(email.html).not.toContain('<b>,');
    expect(email.subject).toBe('Hueco para Ana <b>');
  });

  it('cada línea en blanco es un párrafo y los saltos simples se conservan', () => {
    const email = renderEmail('quote-follow-up', quote(), BRAND, 'es', {
      subject: 'Presupuesto en {clinica}',
      body: 'Línea uno\nlínea dos\n\nOtro párrafo',
    });
    expect(email.html).toContain('Línea uno<br />línea dos');
    // Dos párrafos (dos <p>); en el texto plano, un bloque por línea.
    expect(email.html).toMatch(/línea dos<\/p>\s*<p[^>]*>Otro párrafo<\/p>/);
    expect(email.text).toContain('Línea uno\nlínea dos\nOtro párrafo');
  });

  it('DX-565-bis: al responsable de un menor, su variante: {responsable} es quien recibe y {paciente}, el menor', () => {
    const custom = {
      subject: 'Cita de {paciente} en {clinica}',
      body: 'Hola {responsable}: {paciente} tiene cita el {fecha}[ a las {hora}].',
    };
    const email = renderEmail(
      'appointment-reminder',
      reminder({ guardianName: 'Carlos', patientName: 'Luis' }),
      BRAND,
      'es',
      custom,
    );
    expect(email.subject).toBe('Cita de Luis en Clínica Dental Altamira');
    expect(email.text).toContain(
      'Hola Carlos: Luis tiene cita el martes 20 de octubre de 2026 a las 9:30 a. m.',
    );
    // Fijos: el saludo al responsable, el botón y la baja.
    expect(email.text).toContain('Hola, Carlos');
    expect(email.text).toContain('Confirmar o cancelar');

    for (const [template, vars] of [
      [
        'quote-follow-up',
        quote({ recipientFirstName: 'Carlos', patientFirstName: 'Luis' }),
      ],
      [
        'appointment-series',
        series({ recipientFirstName: 'Carlos', patientFirstName: 'Luis' }),
      ],
      [
        'signature-request',
        signature({ recipientFirstName: 'Carlos', patientFirstName: 'Luis' }),
      ],
    ] as const) {
      const out = renderEmail(template, vars as never, BRAND, 'en', {
        subject: 'For {paciente}',
        // DX-565-ter: la serie lleva su lista de fechas (obligatoria).
        body:
          template === 'appointment-series'
            ? 'Hi {responsable}, about {paciente}.\n\n{fechas}'
            : 'Hi {responsable}, about {paciente}.',
      });
      expect([template, out.subject]).toEqual([template, 'For Luis']);
      expect(out.text).toContain('Hi Carlos, about Luis.');
    }
  });

  it('DX-565-bis: emailMessageKey elige la variante solo si escribe al responsable', () => {
    expect(emailMessageKey('appointment-reminder', reminder())).toBe(
      'appointment-reminder',
    );
    expect(
      emailMessageKey('appointment-reminder', reminder({ guardianName: ' ' })),
    ).toBe('appointment-reminder');
    expect(
      emailMessageKey(
        'appointment-reminder',
        reminder({ guardianName: 'Carlos' }),
      ),
    ).toBe('appointment-reminder-guardian');
    expect(
      emailMessageKey('quote-follow-up', quote({ patientFirstName: 'Luis' })),
    ).toBe('quote-follow-up-guardian');
    expect(
      emailMessageKey(
        'appointment-series',
        series({ patientFirstName: 'Luis' }),
      ),
    ).toBe('appointment-series-guardian');
    expect(
      emailMessageKey(
        'signature-request',
        signature({ patientFirstName: 'Luis' }),
      ),
    ).toBe('signature-request-guardian');
    expect(emailMessageKey('slot-offer', slot())).toBe('slot-offer');
  });

  it('DX-565-bis: la variable de la otra versión no existe en esta: el texto cae al de siempre', () => {
    // Un texto con {responsable} guardado para el paciente no es válido.
    expect(
      renderEmail('appointment-reminder', reminder(), BRAND, 'es', {
        subject: 'Hola',
        body: 'Hola {responsable}',
      }),
    ).toEqual(renderEmail('appointment-reminder', reminder(), BRAND, 'es'));
  });

  it('DX-565-bis: la oferta de hueco sale en inglés con su catálogo', () => {
    const email = renderEmail('slot-offer', slot(), BRAND, 'en');
    expect(email.subject).toBe(
      'Clínica Dental Altamira has an open slot for you',
    );
    expect(email.html).toContain('<html lang="en">');
    expect(email.text).toContain('Hello Ana,');
    expect(email.text).toContain(
      'A slot opened up on martes 20 de octubre de 2026 a las 9:30 a. m. at Sede Altamira with Dra. Laura Gómez.',
    );
    expect(email.text).toContain('View the slot');
  });

  it('un texto guardado que ya no es válido cae al de siempre (nunca sale una {variable} cruda)', () => {
    expect(
      renderEmail('appointment-reminder', reminder(), BRAND, 'es', {
        subject: 'Hola',
        body: 'Pagas {importe}',
      }),
    ).toEqual(renderEmail('appointment-reminder', reminder(), BRAND, 'es'));
  });

  describe('DX-565-ter: {fechas} en la serie', () => {
    const dates = (n: number) =>
      Array.from(
        { length: n },
        (_, i) => `martes ${i + 1} de octubre a las 9:30`,
      );

    it('un texto sin {fechas} no sale: sale el de siempre, con su lista', () => {
      const email = renderEmail('appointment-series', series(), BRAND, 'es', {
        subject: 'Tus citas',
        body: 'Te esperamos {cantidad} veces.',
      });
      expect(email).toEqual(
        renderEmail('appointment-series', series(), BRAND, 'es'),
      );
      expect(email.text).toContain('1. martes 20 de octubre a las 9:30');
    });

    it.each([2, 26])(
      'con %i fechas: la lista va donde la pone la clínica, con su rótulo en negrita y una por línea',
      (n) => {
        const vars = series({ dateLabels: dates(n) });
        const email = renderEmail('appointment-series', vars, BRAND, 'es', {
          subject: 'Tus {cantidad} citas',
          body: 'Te esperamos {cantidad} veces.\nTrae tu carnet.\nTus citas:\n{fechas}\nGracias.\n\nHasta pronto.',
        });
        const list = vars.dateLabels.map((d, i) => `${i + 1}. ${d}`);
        expect(email.subject).toBe(`Tus ${n} citas`);
        // Lo de encima del rótulo, su propio párrafo; el rótulo, en negrita;
        // la lista y lo de debajo, línea a línea.
        expect(email.html).toContain(
          'Te esperamos ' + n + ' veces.<br />Trae tu carnet.</p>',
        );
        expect(email.html).toContain(
          `<strong>Tus citas:</strong><br />${list.join('<br />')}<br />Gracias.`,
        );
        expect(email.text).toContain(
          ['Tus citas:', ...list, 'Gracias.'].join('\n'),
        );
        expect(email.text).toContain('Hasta pronto.');
        expect(email.text.match(/^\d+\. martes/gm)).toHaveLength(n);
      },
    );

    it('sin línea encima, la lista va sin rótulo; la de 26 fechas cabe en los topes', () => {
      const vars = series({ dateLabels: dates(26) });
      const email = renderEmail('appointment-series', vars, BRAND, 'en', {
        subject: 'Your dates',
        body: '{fechas}',
      });
      expect(email.html).not.toContain('<strong>');
      expect(email.text).toContain('26. martes 26 de octubre a las 9:30');
      expect(email.subject).toBe('Your dates');
    });

    it('el texto por defecto reproduce el rótulo «Fechas y horas:» byte a byte (2 y 26 fechas, es y en)', () => {
      for (const language of ['es', 'en'] as const) {
        for (const n of [2, 26]) {
          for (const key of [
            'appointment-series',
            'appointment-series-guardian',
          ] as const) {
            const vars = series({
              dateLabels: dates(n),
              ...(key === 'appointment-series-guardian'
                ? { recipientFirstName: 'Carlos', patientFirstName: 'Luis' }
                : {}),
            });
            const text = defaultMessageText(key, 'EMAIL', language)!;
            expect(text.body).toContain(
              language === 'es'
                ? 'Fechas y horas:\n{fechas}'
                : 'Dates and times:\n{fechas}',
            );
            expect(
              renderEmail('appointment-series', vars, BRAND, language, text),
            ).toEqual(renderEmail('appointment-series', vars, BRAND, language));
          }
        }
      }
    });
  });

  it('la solicitud de firma conserva el aviso del código y sale en inglés', () => {
    const email = renderEmail('signature-request', signature(), BRAND, 'en');
    expect(email.subject).toBe(
      'Clínica Dental Altamira sent you a document to sign',
    );
    expect(email.html).toContain('<html lang="en">');
    expect(email.text).toContain('6-digit code');
    expect(email.text).toContain('Hello Ana,');
  });

  describe('splitDateTimeLabel sigue a RegionalFormat.longDateTime', () => {
    const instant = new Date('2026-10-20T13:30:00Z');
    it.each(['h12', 'h23'] as const)('reloj %s', (hourCycle) => {
      const fmt = regionalFormat({ locale: 'es-VE', hourCycle });
      const label = fmt.longDateTime(instant, 'America/Caracas');
      expect(splitDateTimeLabel(label)).toEqual({
        fecha: fmt.longDate(instant, 'America/Caracas'),
        hora: fmt.time(instant, 'America/Caracas'),
      });
    });
    it('sin «a las», todo es la fecha', () => {
      expect(splitDateTimeLabel('mañana')).toEqual({
        fecha: 'mañana',
        hora: '',
      });
    });
  });
});
