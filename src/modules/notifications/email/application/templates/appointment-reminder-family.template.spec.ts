import { defaultMessageText } from '../../../../message-templates/domain/message-catalog';
import type {
  AppointmentReminderEmailVars,
  EmailBrand,
} from '../../domain/email-message';
import { emailMessageKey } from './editable-text';
import { renderEmail } from './templates';

const BRAND: EmailBrand = {
  clinicName: 'Clínica Dental Altamira',
  logoUrl: null,
  primaryColor: '#0F5E9C',
};
const BASE = 'https://demo.dentalix.app';

const vars = (
  over: Partial<AppointmentReminderEmailVars> = {},
): AppointmentReminderEmailVars => ({
  patientName: 'Luis',
  guardianName: 'Ana',
  startsAtLabel: 'martes 20 de octubre de 2026 a las 9:00 a. m.',
  locationName: 'Sede Altamira',
  locationAddress: 'Av. Francisco de Miranda 93',
  providerName: 'Dra. Laura Gómez',
  confirmUrl: null,
  unsubscribeUrl: null,
  calendar: null,
  cancellationPolicy: { noticeHours: 24, text: '', feeLabel: null },
  family: [
    {
      firstName: 'Luis',
      startsAtLabel: 'martes 20 de octubre de 2026 a las 9:00 a. m.',
      providerName: 'Dra. Laura Gómez',
      confirmUrl: `${BASE}/confirmar/a`,
      unsubscribeUrl: `${BASE}/baja/a`,
      anamnesisUrl: `${BASE}/anamnesis/a`,
    },
    {
      firstName: 'Ana',
      startsAtLabel: 'martes 20 de octubre de 2026 a las 9:30 a. m.',
      providerName: null,
      confirmUrl: `${BASE}/confirmar/b`,
      unsubscribeUrl: `${BASE}/baja/b`,
      anamnesisUrl: null,
    },
  ],
  ...over,
});

describe('recordatorio del grupo familiar (DX-563)', () => {
  it('un solo email con el nombre, la hora y el profesional de cada uno, y sus enlaces por separado', () => {
    const email = renderEmail('appointment-reminder', vars(), BRAND, 'es');
    expect(email.subject).toBe(
      'Recordatorio de las citas de tu grupo familiar en Clínica Dental Altamira',
    );
    expect(email.text).toContain('Hola, Ana');
    expect(email.text).toContain('Fecha: martes 20 de octubre de 2026');
    expect(email.text).toContain(
      'Sede: Sede Altamira (Av. Francisco de Miranda 93)',
    );
    expect(email.text).toContain(
      [
        'Citas (hora de la sede):',
        'Luis: 9:00 a. m. con Dra. Laura Gómez',
        'Ana: 9:30 a. m.',
      ].join('\n'),
    );
    expect(email.text).toContain(`Cita de Luis: ${BASE}/confirmar/a`);
    expect(email.text).toContain(`Cita de Ana: ${BASE}/confirmar/b`);
    expect(email.text).toContain(`Cuestionario de Luis: ${BASE}/anamnesis/a`);
    expect(email.text).not.toContain('Cuestionario de Ana');
    expect(email.text).toContain(`${BASE}/baja/a`);
    expect(email.text).toContain(`${BASE}/baja/b`);
    expect(email.text).toContain('Política de cancelación');
    expect(email.html).toContain('<strong>Citas (hora de la sede):</strong>');
  });

  it('sin enlaces (sin host seguro) sale la lista igual', () => {
    const family = vars().family!.map((m) => ({
      ...m,
      confirmUrl: null,
      unsubscribeUrl: null,
      anamnesisUrl: null,
    }));
    const email = renderEmail(
      'appointment-reminder',
      vars({ family }),
      BRAND,
      'es',
    );
    expect(email.text).toContain('Ana: 9:30 a. m.');
    expect(email.text).not.toContain('https://');
  });

  it('nunca lleva las indicaciones del tipo de cita, aunque lleguen', () => {
    const email = renderEmail(
      'appointment-reminder',
      vars({ preVisitInstructions: 'Ven en ayunas para la extracción.' }),
      BRAND,
      'es',
    );
    expect(email.text).not.toContain('extracción');
  });

  it('usa su propia clave de Mensajes y {citas} sale donde la pone la clínica', () => {
    expect(emailMessageKey('appointment-reminder', vars())).toBe(
      'appointment-reminder-family',
    );
    const email = renderEmail('appointment-reminder', vars(), BRAND, 'es', {
      subject: '{cantidad} citas el {fecha}',
      body: 'Los esperamos en {sede}.\n\nHorarios:\n{citas}',
    });
    expect(email.subject).toBe('2 citas el martes 20 de octubre de 2026');
    expect(email.html).toContain(
      '<strong>Horarios:</strong><br />Luis: 9:00 a. m. con Dra. Laura Gómez<br />Ana: 9:30 a. m.',
    );
  });

  it('en inglés, con el texto por defecto del catálogo igual al de siempre', () => {
    const email = renderEmail('appointment-reminder', vars(), BRAND, 'en');
    expect(email.text).toContain('Luis: 9:00 a. m. with Dra. Laura Gómez');
    for (const language of ['es', 'en'] as const) {
      const text = defaultMessageText(
        'appointment-reminder-family',
        'EMAIL',
        language,
      )!;
      expect(
        renderEmail('appointment-reminder', vars(), BRAND, language, text),
      ).toEqual(renderEmail('appointment-reminder', vars(), BRAND, language));
    }
  });
});
