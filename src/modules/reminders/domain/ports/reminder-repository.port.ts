import type {
  AppointmentReminderSkipReason,
  AppointmentReminderStatus,
  AppointmentStatus,
  Prisma,
} from '@prisma/client';
import type { RegionalFormat } from '../../../../shared/format/regional-format';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import type { ReminderSettingsInput } from '../reminder-lead-hours';
import type { ReminderRecord } from '../reminder-timeline';
import type { ReminderContact } from '../reminder-eligibility';
import type {
  NoticePatientFields,
  NoticeResponsible,
} from '../../../patients/domain/communication/notice-recipient';
import type { MajorityReviewRecord } from '../../../patients/domain/responsible-parties/majority-review';
import type { LinkCancellationPolicy } from '../../../appointment-confirmations/domain/link-cancellation-policy';

// Sin `tenantId` en ningún input salvo el barrido, que corre como trabajo de
// PLATAFORMA y recorre las clínicas: el tenant sale SIEMPRE del contexto
// (petición o trabajo de la cola) y todo se lee bajo RLS.

export interface LocationReminderSettingsView {
  locationId: string;
  locationName: string;
  enabled: boolean;
  leadHours: number[];
  /** DX-469: horas antes de la alarma de «Añadir a mi calendario» (0 = sin alarma). */
  calendarAlarmHours: number;
  /** DX-290: el recordatorio lleva la anamnesis a nuevos o caducados. */
  sendAnamnesis: boolean;
  /** null = la sede nunca se configuró (desactivada por defecto). */
  updatedAt: Date | null;
}

export interface ReminderCandidate {
  appointmentId: string;
  leadHours: number;
  start: Date;
}

/** Lo que el handler relee de la cita al ejecutarse, bajo el tenant del trabajo. */
export interface ReminderSendContext {
  appointment: {
    id: string;
    start: Date;
    status: AppointmentStatus;
    deleted: boolean;
  };
  /** Mayoría de edad de la clínica (DX-328), para la regla de menores (DX-203). */
  majorityAge: number;
  locationTimeZone: string;
  /** G1-B: formato y reloj de la sede de la cita, con los que se pinta el email. */
  locationFormat: RegionalFormat;
  patientId: string;
  /** DX-497: idioma preferido del paciente (null = el de la clínica). */
  preferredLanguage: string | null;
  /** Canal, baja y email VIGENTES del paciente (DX-128). */
  contact: ReminderContact;
  /** Para decidir a quién va y a quién se saluda (DX-128, DX-203). */
  recipient: NoticePatientFields;
  /** DX-203: responsables vivos del paciente (un menor o sin email: a ellos). */
  responsibles: NoticeResponsible[];
  /** DX-342: última revisión del paso a la mayoría de edad. */
  majorityReview: MajorityReviewRecord | null;
  /** DX-290: `sendAnamnesis` = el email lleva el enlace de anamnesis si toca. */
  settings: {
    enabled: boolean;
    leadHours: number[];
    sendAnamnesis: boolean;
  } | null;
  /** DX-290: sede de la cita (el ajuste y la sede del enlace de anamnesis). */
  locationId: string;
  /** DX-291: política VIGENTE de la sede de la cita (`null` = sin política). */
  cancellationPolicy: LinkCancellationPolicy | null;
  /**
   * DX-564: indicaciones previas del tipo de la cita, `{ idioma → texto }`
   * (`{}` = sin tipo o sin indicaciones). Las vigentes al enviarse.
   */
  preVisitInstructions: Readonly<Record<string, string>>;
  /** DX-563: bloque familiar de la cita (null o ausente = ninguno). */
  familyBlockId?: string | null;
}

export interface ReminderClaim {
  id: string;
  status: AppointmentReminderStatus;
  outboundMessageId: string | null;
}

export interface AppointmentRemindersSnapshot {
  appointment: { start: Date; status: AppointmentStatus; deleted: boolean };
  /** Sede de la cita: la restricción por sedes (DX-089) se comprueba con ella. */
  locationId: string;
  settings: { enabled: boolean; leadHours: number[] } | null;
  /** Preferencia vigente del paciente de la cita (DX-128). */
  contact: ReminderContact;
  records: ReminderRecord[];
}

export const REMINDER_REPOSITORY = Symbol('REMINDER_REPOSITORY');

export interface ReminderRepository {
  /** Sedes vivas de la clínica en contexto con sus ajustes (o los por defecto). */
  listSettings(): Promise<LocationReminderSettingsView[]>;
  /**
   * null si la sede no existe en esta clínica (o está retirada). DX-360: si
   * algo cambia, deja su evento (REMINDER_SETTINGS) en la misma transacción;
   * quien guarda es el actor de `audit`.
   */
  saveSettings(
    locationId: string,
    input: ReminderSettingsInput,
    audit: AuditRequestContext,
  ): Promise<LocationReminderSettingsView | null>;

  /** Clínicas vivas (para el barrido; `tenants` no tiene RLS). */
  tenantIds(): Promise<string[]>;
  /**
   * Citas de las sedes con recordatorios activos cuya hora toca en la ventana
   * del barrido. Sin las de pacientes con baja o con canal distinto de EMAIL
   * (DX-128): esos no entran en la cola.
   */
  dueCandidates(tenantId: string, now: Date): Promise<ReminderCandidate[]>;

  /** null si la cita no existe en la clínica del contexto. */
  loadSendContext(appointmentId: string): Promise<ReminderSendContext | null>;
  /**
   * Registra la omisión. false si ya había un registro terminado para esa
   * (cita, antelación, hora de inicio).
   */
  recordSkipped(
    appointmentId: string,
    leadHours: number,
    start: Date,
    reason: AppointmentReminderSkipReason,
  ): Promise<boolean>;
  /** Reclama el envío (fila SENDING) o devuelve la que ya existía. */
  claim(
    appointmentId: string,
    leadHours: number,
    start: Date,
  ): Promise<ReminderClaim>;
  /**
   * DX-563: las OTRAS citas del bloque familiar de `appointmentId` (misma
   * sede) cuyo recordatorio de esa antelación está por salir: sin registro o
   * reclamado sin mensaje. Con `outboundMessageId` (un intento caído a
   * mitad), solo las ya asociadas a ese mensaje y sin terminar.
   */
  loadFamilySiblings(
    appointmentId: string,
    familyBlockId: string,
    leadHours: number,
    outboundMessageId: string | null,
  ): Promise<ReminderSendContext[]>;
  /**
   * DX-563: reclama los recordatorios de `appointments` y los asocia al mismo
   * mensaje. Si alguno ya terminó o tiene otro mensaje, falla y no asocia
   * ninguno.
   */
  attachFamilyOutbound(
    appointments: readonly { id: string; start: Date }[],
    leadHours: number,
    outboundMessageId: string,
    tx: Prisma.TransactionClient,
  ): Promise<void>;
  /**
   * DX-563: suelta de un mensaje sin encolar los recordatorios sin terminar
   * de las citas que no están en `keep`.
   */
  releaseFamilyOutbound(
    outboundMessageId: string,
    keepAppointmentIds: readonly string[],
  ): Promise<void>;
  /** tx explícita permite crear y asociar el outbound en un único commit. */
  attachOutbound(
    reminderId: string,
    outboundMessageId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void>;
  /**
   * DX-291: deja constancia de la versión de la política que lleva el email:
   * en el recordatorio y como la comunicada en la cita (una transacción).
   */
  recordPolicyVersion(
    reminderId: string,
    appointmentId: string,
    policyVersionId: string,
  ): Promise<void>;
  /** ¿Ya hay un email en email_outbox para ese mensaje? */
  emailQueuedFor(outboundMessageId: string): Promise<boolean>;
  markSent(reminderId: string, sentAt: Date): Promise<void>;
  /** Último fallo: cierra SENDING y su outbound juntos; recupera SENT si ya hay outbox. */
  markFailed(
    appointmentId: string,
    leadHours: number,
    start: Date,
    errorCode: string,
    now: Date,
  ): Promise<void>;

  /** null si la cita no existe (o está retirada) en la clínica del contexto. */
  findAppointmentReminders(
    appointmentId: string,
  ): Promise<AppointmentRemindersSnapshot | null>;
}
