import type { NoticeRecipient } from '../../patients/domain/communication/notice-recipient';

/** DX-563: una cita del bloque familiar y a quién va su recordatorio. */
export interface FamilyNotice {
  patientId: string;
  /** El de `noticeRecipient` (DX-203, DX-342): la regla no cambia aquí. */
  recipient: NoticeRecipient;
  /** La ficha del responsable que lo recibe, si es otro paciente. */
  responsiblePatientId: string | null;
}

/**
 * DX-563: qué recordatorios del bloque salen en un solo email junto al de
 * `own` (que va primero): los que YA iban a un responsable en el mismo email
 * y, si el responsable tiene cita en el bloque, también el suyo. Vacío = el
 * recordatorio sale como siempre.
 *
 * Un adulto recibe el suyo aunque comparta el email del responsable (DX-342),
 * y un menor sin responsable (contacto principal) tampoco se agrupa.
 */
export function familyNoticeGroup<T extends FamilyNotice>(
  own: T,
  others: readonly T[],
): T[] {
  const email = emailKey(own);
  if (!email) return [];
  const same = [own, ...others].filter((n) => emailKey(n) === email);
  const delegated = same.filter(
    ({ recipient: { kind } }) => kind === 'RESPONSIBLE' || kind === 'GUARDIAN',
  );
  const responsibles = new Set(delegated.map((n) => n.responsiblePatientId));
  const group = same.filter(
    (n) =>
      delegated.includes(n) ||
      (n.recipient.kind === 'PATIENT' && responsibles.has(n.patientId)),
  );
  return group.length > 1 && group.includes(own) ? group : [];
}

function emailKey(notice: FamilyNotice): string | null {
  return notice.recipient.email?.trim().toLowerCase() || null;
}
