import type { RecallNoticeEmailVars } from '../../domain/email-message';
import { renderEmail } from './templates';

const vars = (
  over: Partial<RecallNoticeEmailVars> = {},
): RecallNoticeEmailVars => ({
  recipientFirstName: 'Ana',
  patientFirstName: null,
  clinicName: 'Clínica Ávila',
  whatsappUrl: 'https://wa.me/584121234567',
  locationPhone: '0412 123 45 67',
  unsubscribeUrl: 'https://avila.example.com/baja/abc',
  ...over,
});

describe('recall-notice (DX-391)', () => {
  it('lleva el WhatsApp de la sede y la baja, en el idioma pedido', () => {
    const es = renderEmail('recall-notice', vars(), null, 'es');
    expect(es.subject).toBe(
      'Es momento de programar tu próxima visita a Clínica Ávila',
    );
    expect(es.html).toContain('https://wa.me/584121234567');
    expect(es.text).toContain('https://avila.example.com/baja/abc');

    const en = renderEmail('recall-notice', vars(), null, 'en');
    expect(en.subject).toBe(
      'It’s time to schedule your next visit to Clínica Ávila',
    );
    expect(en.text).toContain('Book on WhatsApp');
  });

  it('sin móvil da el teléfono; sin teléfono pide contactar', () => {
    const phone = renderEmail(
      'recall-notice',
      vars({ whatsappUrl: null }),
      null,
    );
    expect(phone.text).toContain('llámanos al 0412 123 45 67');
    expect(phone.html).not.toContain('wa.me');
    const none = renderEmail(
      'recall-notice',
      vars({ whatsappUrl: null, locationPhone: null }),
      null,
    );
    expect(none.text).toContain('ponte en contacto con la clínica');
  });

  it('al responsable le nombra al paciente', () => {
    const mail = renderEmail(
      'recall-notice',
      vars({ recipientFirstName: 'Luis', patientFirstName: 'Sofía' }),
      null,
    );
    expect(mail.subject).toContain('la próxima visita de Sofía');
    expect(mail.text).toContain('Hola, Luis');
  });
});
