import type { NoticeRecipient } from '../../patients/domain/communication/notice-recipient';
import { familyNoticeGroup, type FamilyNotice } from './family-notice-group';

const MOTHER = 'madre';

const to = (over: Partial<NoticeRecipient> = {}): NoticeRecipient => ({
  kind: 'RESPONSIBLE',
  name: 'Ana',
  email: 'ana@ejemplo.com',
  minor: true,
  responsiblePartyId: 'resp-1',
  ...over,
});

const notice = (
  patientId: string,
  over: Partial<FamilyNotice> = {},
): FamilyNotice => ({
  patientId,
  recipient: to(),
  responsiblePatientId: MOTHER,
  ...over,
});

const own = (patientId: string, email: string): FamilyNotice => ({
  patientId,
  recipient: to({
    kind: 'PATIENT',
    email,
    minor: false,
    responsiblePartyId: null,
  }),
  responsiblePatientId: null,
});

const ids = (group: FamilyNotice[]) => group.map((n) => n.patientId);

describe('familyNoticeGroup (DX-563)', () => {
  it('agrupa a la responsable con sus hijos cuando el aviso va al mismo email', () => {
    const mother = own(MOTHER, 'Ana@Ejemplo.com');
    const child = notice('hijo');
    expect(ids(familyNoticeGroup(child, [mother]))).toEqual(['hijo', MOTHER]);
    expect(ids(familyNoticeGroup(mother, [child]))).toEqual([MOTHER, 'hijo']);
  });

  it('un adulto del grupo recibe el suyo aunque comparta el email (DX-342)', () => {
    const adult = own('adulto', 'ana@ejemplo.com');
    expect(
      ids(familyNoticeGroup(notice('hijo'), [adult, notice('hija')])),
    ).toEqual(['hijo', 'hija']);
    expect(familyNoticeGroup(adult, [notice('hijo'), notice('hija')])).toEqual(
      [],
    );
  });

  it('otro responsable, otro email o un contacto sin responsable no se agrupan', () => {
    const child = notice('hijo');
    expect(
      familyNoticeGroup(child, [
        notice('otro', { recipient: to({ email: 'luis@ejemplo.com' }) }),
        notice('sin', { recipient: to({ email: null }) }),
        notice('contacto', { recipient: to({ kind: 'CONTACT' }) }),
      ]),
    ).toEqual([]);
  });

  it('una responsable sola con otro adulto no forma grupo', () => {
    expect(
      familyNoticeGroup(own(MOTHER, 'ana@ejemplo.com'), [
        own('padre', 'ana@ejemplo.com'),
      ]),
    ).toEqual([]);
  });
});
