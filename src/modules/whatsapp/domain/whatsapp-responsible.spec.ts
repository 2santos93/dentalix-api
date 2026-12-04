import type { NoticeResponsible } from '../../patients/domain/communication/notice-recipient';
import {
  dependentsNoticedAt,
  whatsappReplyContact,
  type ResponsibleDependent,
} from './whatsapp-responsible';

const MOM = '+584249876543';
const DAD = '+584121112233';
const OWN = '+584141234567';

const base = {
  majorityAge: 18,
  today: '2026-12-15',
  timeZone: 'America/Caracas',
  majorityReview: null,
};

const resp = (over: Partial<NoticeResponsible> = {}): NoticeResponsible => ({
  id: 'r-mom',
  name: 'María González',
  email: null,
  mobileE164: MOM,
  isPayer: true,
  receivesNotices: true,
  optedOut: false,
  createdAt: new Date('2020-01-01T00:00:00Z'),
  ...over,
});

const patient = (birthDate: string, mobileE164: string | null) => ({
  firstName: 'Sofía Valentina',
  birthDate: new Date(birthDate),
  emergencyContactName: null,
  mobileE164,
});

describe('DX-126-ter · a quién se contesta «Respondió por WhatsApp»', () => {
  it('un adulto con móvil propio: el suyo', () => {
    expect(
      whatsappReplyContact({
        ...base,
        patient: patient('1980-01-01', OWN),
        responsibles: [resp()],
      }),
    ).toEqual({
      recipientKind: 'PATIENT',
      name: 'Sofía',
      mobileE164: OWN,
      missing: null,
    });
  });

  it('un menor con responsable de avisos: el móvil del responsable, no el del menor', () => {
    expect(
      whatsappReplyContact({
        ...base,
        patient: patient('2016-03-01', OWN),
        responsibles: [resp()],
      }),
    ).toEqual({
      recipientKind: 'RESPONSIBLE',
      name: 'María',
      mobileE164: MOM,
      missing: null,
    });
  });

  it('el mismo responsable que el envío: primero el pagador', () => {
    const contact = whatsappReplyContact({
      ...base,
      patient: patient('2016-03-01', null),
      responsibles: [
        resp({
          id: 'r-dad',
          name: 'José Pérez',
          mobileE164: DAD,
          isPayer: false,
        }),
        resp(),
      ],
    });
    expect(contact.mobileE164).toBe(MOM);
  });

  it('el responsable sin móvil válido: sin enlace y el motivo (nunca el móvil del menor)', () => {
    expect(
      whatsappReplyContact({
        ...base,
        patient: patient('2016-03-01', OWN),
        responsibles: [resp({ mobileE164: null })],
      }),
    ).toEqual({
      recipientKind: 'RESPONSIBLE',
      name: 'María',
      mobileE164: null,
      missing: 'RESPONSIBLE_NO_MOBILE',
    });
  });

  it('un adulto sin móvil válido y sin responsable: sin enlace, NO_MOBILE', () => {
    expect(
      whatsappReplyContact({
        ...base,
        patient: patient('1980-01-01', null),
        responsibles: [],
      }),
    ).toEqual({
      recipientKind: 'PATIENT',
      name: 'Sofía',
      mobileE164: null,
      missing: 'NO_MOBILE',
    });
  });

  it('la baja del responsable que es paciente cuenta como en el envío', () => {
    expect(
      whatsappReplyContact({
        ...base,
        patient: patient('1980-01-01', null),
        responsibles: [resp({ optedOut: true })],
      }),
    ).toMatchObject({ mobileE164: null, missing: 'NO_MOBILE' });
  });
});

describe('DX-126-ter · a quiénes llega lo que el responsable pide parar', () => {
  const dependent = (
    patientId: string,
    birthDate: string,
    own: string | null,
    responsibles: NoticeResponsible[],
  ): ResponsibleDependent => ({
    patientId,
    notice: { ...base, patient: patient(birthDate, own), responsibles },
  });

  it('los dos menores de la madre, sí; el adulto con su móvil, no', () => {
    expect(
      dependentsNoticedAt(
        [
          dependent('sofia', '2016-03-01', null, [resp()]),
          dependent('luis', '2018-07-09', OWN, [resp()]),
          dependent('adulto', '1990-01-01', OWN, [resp()]),
        ],
        MOM,
      ),
    ).toEqual(['sofia', 'luis']);
  });

  it('un menor cuyos avisos van a otro responsable (el pagador) no', () => {
    expect(
      dependentsNoticedAt(
        [
          dependent('ana', '2016-03-01', null, [
            resp({ isPayer: false }),
            resp({ id: 'r-dad', name: 'José Pérez', mobileE164: DAD }),
          ]),
        ],
        MOM,
      ),
    ).toEqual([]);
  });

  it('un responsable que no recibe avisos no cuenta', () => {
    expect(
      dependentsNoticedAt(
        [
          dependent('ana', '2016-03-01', null, [
            resp({ receivesNotices: false }),
          ]),
        ],
        MOM,
      ),
    ).toEqual([]);
  });

  it('sin repetir pacientes', () => {
    const d = dependent('sofia', '2016-03-01', null, [resp()]);
    expect(dependentsNoticedAt([d, d], MOM)).toEqual(['sofia']);
  });
});
