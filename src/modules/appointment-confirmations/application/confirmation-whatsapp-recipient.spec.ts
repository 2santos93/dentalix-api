import type { NoticeResponsible } from '../../patients/domain/communication/notice-recipient';
import type { ConfirmationWhatsappNotice } from '../domain/entities/appointment-confirmation.entity';
import { confirmationWhatsappRecipient } from './confirmation-whatsapp-recipient';

// 2026-12-14 a mediodía en Caracas.
const NOW = new Date('2026-12-14T16:00:00.000Z');
const MINOR_BIRTH = new Date('2015-03-01T00:00:00.000Z');
const ADULT_BIRTH = new Date('1990-03-01T00:00:00.000Z');

const responsible = (
  over: Partial<NoticeResponsible> = {},
): NoticeResponsible => ({
  id: 'r-1',
  name: 'Carlos Pérez',
  email: null,
  mobileE164: '+584241112233',
  isPayer: true,
  receivesNotices: true,
  optedOut: false,
  createdAt: new Date('2025-01-10T12:00:00.000Z'),
  ...over,
});

const notice = (
  over: {
    birthDate?: Date | null;
    responsibles?: NoticeResponsible[];
    patientPhone?: string | null;
    mobileE164?: string | null;
    locationTimeZone?: string | null;
  } = {},
): ConfirmationWhatsappNotice => ({
  locationId: 'loc-1',
  locationTimeZone:
    over.locationTimeZone === undefined
      ? 'America/Caracas'
      : over.locationTimeZone,
  patientPhone:
    over.patientPhone === undefined ? '+58 414 555 0101' : over.patientPhone,
  locationPhoneRegion: 'VE',
  notice: {
    patient: {
      firstName: 'Sofía Andrea',
      birthDate: over.birthDate === undefined ? MINOR_BIRTH : over.birthDate,
      emergencyContactName: null,
      mobileE164:
        over.mobileE164 === undefined ? '+584145550101' : over.mobileE164,
    },
    responsibles: over.responsibles ?? [],
    majorityAge: 18,
    majorityReview: null,
  },
});

describe('DX-565-quater: destinatario del wa.me de la confirmación', () => {
  it('1. paciente adulto: su teléfono de siempre (leído con la región de la sede)', () => {
    expect(
      confirmationWhatsappRecipient(
        notice({ birthDate: ADULT_BIRTH, patientPhone: '0414-5550101' }),
        NOW,
      ),
    ).toEqual({
      recipientKind: 'PATIENT',
      name: 'Sofía',
      phone: '584145550101',
      missing: null,
    });
  });

  it('1b. adulto con responsable pero con su propio móvil: sigue siendo el suyo', () => {
    expect(
      confirmationWhatsappRecipient(
        notice({ birthDate: ADULT_BIRTH, responsibles: [responsible()] }),
        NOW,
      ),
    ).toMatchObject({ recipientKind: 'PATIENT', phone: '584145550101' });
  });

  it('2. menor con responsable de avisos con móvil: el móvil del responsable', () => {
    expect(
      confirmationWhatsappRecipient(
        notice({ responsibles: [responsible()] }),
        NOW,
      ),
    ).toEqual({
      recipientKind: 'RESPONSIBLE',
      name: 'Carlos',
      phone: '584241112233',
      missing: null,
    });
  });

  it('3. menor con responsable sin móvil: no hay enlace y nunca el móvil del menor', () => {
    expect(
      confirmationWhatsappRecipient(
        notice({ responsibles: [responsible({ mobileE164: null })] }),
        NOW,
      ),
    ).toEqual({
      recipientKind: 'RESPONSIBLE',
      name: 'Carlos',
      phone: null,
      missing: 'RESPONSIBLE_NO_MOBILE',
    });
  });

  it('4. menor sin responsable: el móvil de su ficha, como el recordatorio', () => {
    expect(confirmationWhatsappRecipient(notice(), NOW)).toEqual({
      recipientKind: 'PATIENT',
      name: 'Sofía',
      phone: '584145550101',
      missing: null,
    });
    expect(
      confirmationWhatsappRecipient(
        notice({ patientPhone: null, mobileE164: null }),
        NOW,
      ),
    ).toEqual({
      recipientKind: 'PATIENT',
      name: 'Sofía',
      phone: null,
      missing: 'NO_MOBILE',
    });
  });

  it('la misma regla: el pagador primero, sin los que no reciben avisos ni los dados de baja', () => {
    const recipient = confirmationWhatsappRecipient(
      notice({
        responsibles: [
          responsible({
            id: 'r-0',
            name: 'Luisa',
            isPayer: false,
            mobileE164: '+584121110000',
          }),
          responsible({
            id: 'r-2',
            name: 'Pedro',
            receivesNotices: false,
            mobileE164: '+584129990000',
          }),
          responsible({
            id: 'r-3',
            name: 'Marta',
            optedOut: true,
            mobileE164: '+584128880000',
          }),
          responsible(),
        ],
      }),
      NOW,
    );
    expect(recipient).toMatchObject({ name: 'Carlos', phone: '584241112233' });
  });

  it('sin zona válida en la sede no se cuenta la edad: no hay destinatario', () => {
    expect(
      confirmationWhatsappRecipient(notice({ locationTimeZone: null }), NOW),
    ).toBeNull();
    expect(
      confirmationWhatsappRecipient(
        notice({ locationTimeZone: 'Marte/Olympus' }),
        NOW,
      ),
    ).toBeNull();
  });
});
