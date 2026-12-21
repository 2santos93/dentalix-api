import { firstNameOnly } from '../../../appointment-confirmations/application/confirmation-token';
import { isMinor } from '../responsible-parties/majority-age';
import {
  majorityReviewState,
  noticesStayWithPatient,
  type MajorityReviewRecord,
} from '../responsible-parties/majority-review';

/**
 * Un responsable del paciente (DX-203) tal como lo ve la regla de destinatario.
 * El email es el del contacto o, si el responsable es otro paciente, el de su
 * ficha.
 */
export interface NoticeResponsible {
  id: string;
  /** Nombre completo (del contacto o de la ficha del paciente responsable). */
  name: string;
  email: string | null;
  /**
   * DX-126-bis: su móvil E.164 válido (del contacto o, si el responsable es
   * otro paciente, de su ficha), para el recordatorio por WhatsApp; null sin
   * móvil válido. Solo lo cargan los envíos por WhatsApp.
   */
  mobileE164?: string | null;
  isPayer: boolean;
  receivesNotices: boolean;
  /**
   * El responsable es un paciente dado de baja de los envíos automáticos
   * (DX-128): no se le mandan recordatorios automáticos.
   */
  optedOut: boolean;
  /**
   * DX-342: alta del responsable. Uno dado de alta antes de la mayoría de
   * edad del paciente hace que, al cumplirla, sus envíos se revisen.
   */
  createdAt: Date;
  /** DX-563: la ficha del responsable cuando es otro paciente (null = contacto). */
  patientId?: string | null;
}

/**
 * Con qué se cuenta la edad del paciente (DX-203, DX-328): la zona de la sede
 * da el día civil y la clínica, su mayoría de edad.
 */
export interface NoticeSettings {
  timeZone: string;
  majorityAge: number;
}

export interface NoticePatientFields {
  firstName: string;
  birthDate: Date | null;
  email: string | null;
  emergencyContactName: string | null;
}

export interface NoticeRecipientInput {
  patient: NoticePatientFields;
  /** Responsables VIVOS del paciente. */
  responsibles: readonly NoticeResponsible[];
  /** Mayoría de edad de la clínica (ver majority-age.ts). */
  majorityAge: number;
  /** Día civil (YYYY-MM-DD) de la sede. */
  today: string;
  /** Zona de la sede (la de `today`): el día civil del alta de cada responsable. */
  timeZone: string;
  /**
   * DX-342: última revisión del paso a la mayoría de edad del paciente
   * (`patient_majority_reviews`), o null si nunca se revisó.
   */
  majorityReview: MajorityReviewRecord | null;
  /** Envío automático (recordatorio): respeta la baja del responsable. */
  automatic?: boolean;
}

/**
 * - RESPONSIBLE: va al email del responsable (DX-203).
 * - GUARDIAN / CONTACT: un menor sin responsable con email: va al email de
 *   la ficha, saludando al responsable o, sin él, al contacto principal
 *   (DX-128, como Dentrix Ascend).
 * - PATIENT: al propio paciente.
 */
export type NoticeRecipientKind =
  'PATIENT' | 'RESPONSIBLE' | 'GUARDIAN' | 'CONTACT';

export interface NoticeRecipient {
  kind: NoticeRecipientKind;
  /** Nombre de pila de a quien se escribe (nunca el apellido). */
  name: string | null;
  /** Adónde va; null = no hay a quién mandarlo por email. */
  email: string | null;
  minor: boolean;
  /** El responsable que lo recibe (RESPONSIBLE y GUARDIAN). */
  responsiblePartyId: string | null;
}

const clean = (email: string | null): string | null => email?.trim() || null;

/**
 * Regla de destinatario de los avisos (DX-203): el recordatorio de cita
 * (DX-026), el recibo de caja (DX-136) y el estado de cuenta (DX-011) de un
 * paciente MENOR (por debajo de la mayoría de edad de la clínica, en el día
 * civil de la sede) o SIN email van al responsable que recibe avisos y tiene
 * email; primero el pagador principal y luego por orden de alta. Si no hay
 * ninguno, al email de la ficha (si lo hay). Un adulto con email recibe los
 * suyos.
 *
 * DX-342: un paciente que CUMPLIÓ la mayoría de edad con un responsable dado
 * de alta cuando era menor no los manda al responsable hasta que una revisión
 * confirme KEEP_RESPONSIBLE: van a su propio email o, sin él, a nadie
 * (`email: null`, el 422 «sin email» de quien envía). Con PATIENT_SELF,
 * igual. Un adulto con responsable dado de alta ya adulto sigue con DX-203.
 *
 * El canal y la baja del PACIENTE (DX-128) los aplica antes quien envía
 * (reminder-eligibility.ts): esto solo decide a quién.
 */
export function noticeRecipient(input: NoticeRecipientInput): NoticeRecipient {
  const { patient } = input;
  const minor = isMinor(patient.birthDate, input.majorityAge, input.today);
  const own = clean(patient.email);
  const review = majorityReviewState({
    birthDate: patient.birthDate,
    majorityAge: input.majorityAge,
    today: input.today,
    timeZone: input.timeZone,
    responsibles: input.responsibles,
    review: input.majorityReview,
  });
  if (noticesStayWithPatient(review)) {
    return {
      kind: 'PATIENT',
      name: firstNameOnly(patient.firstName),
      email: own,
      minor,
      responsiblePartyId: null,
    };
  }
  const candidates = input.responsibles
    .filter((r) => r.receivesNotices && !(input.automatic && r.optedOut))
    .sort((a, b) => Number(b.isPayer) - Number(a.isPayer));

  if (minor || !own) {
    const reachable = candidates.find((r) => clean(r.email));
    if (reachable) {
      return {
        kind: 'RESPONSIBLE',
        name: firstNameOnly(reachable.name),
        email: clean(reachable.email),
        minor,
        responsiblePartyId: reachable.id,
      };
    }
  }
  if (minor) {
    const named = candidates[0];
    if (named) {
      return {
        kind: 'GUARDIAN',
        name: firstNameOnly(named.name),
        email: own,
        minor,
        responsiblePartyId: named.id,
      };
    }
    const contact = firstNameOnly(patient.emergencyContactName);
    if (contact) {
      return {
        kind: 'CONTACT',
        name: contact,
        email: own,
        minor,
        responsiblePartyId: null,
      };
    }
  }
  return {
    kind: 'PATIENT',
    name: firstNameOnly(patient.firstName),
    email: own,
    minor,
    responsiblePartyId: null,
  };
}

/** DX-126-bis: el destinatario de un aviso por WhatsApp (por móvil). */
export interface MobileNoticeRecipient {
  kind: NoticeRecipientKind;
  /** DX-126-ter: nombre de pila de a quien se escribe (nunca el apellido). */
  name: string | null;
  /** E.164 del móvil al que va; null = no hay a quién mandarlo. */
  mobileE164: string | null;
  minor: boolean;
  responsiblePartyId: string | null;
}

export type MobileNoticeRecipientInput = Omit<
  NoticeRecipientInput,
  'patient'
> & {
  patient: Omit<NoticePatientFields, 'email'> & { mobileE164: string | null };
};

/**
 * DX-126-bis: la MISMA regla de `noticeRecipient` (DX-203 y DX-342), con el
 * móvil en el papel del email: un menor o un paciente sin móvil válido lo
 * recibe en el móvil del responsable que recibe avisos (primero el pagador,
 * luego por alta); un adulto con móvil, en el suyo. No es una regla aparte:
 * se llama a la del email con los móviles, para que no se separen.
 *
 * `GUARDIAN` (menor con responsable de avisos pero ninguno con móvil) deja
 * `mobileE164` = el del propio menor, como el email; quien envía decide si
 * eso vale (WhatsApp no lo manda: «responsable sin móvil válido»).
 */
export function mobileNoticeRecipient(
  input: MobileNoticeRecipientInput,
): MobileNoticeRecipient {
  const { mobileE164, ...patient } = input.patient;
  const r = noticeRecipient({
    ...input,
    patient: { ...patient, email: mobileE164 },
    responsibles: input.responsibles.map((x) => ({
      ...x,
      email: x.mobileE164 ?? null,
    })),
  });
  return {
    kind: r.kind,
    name: r.name,
    mobileE164: r.email,
    minor: r.minor,
    responsiblePartyId: r.responsiblePartyId,
  };
}
