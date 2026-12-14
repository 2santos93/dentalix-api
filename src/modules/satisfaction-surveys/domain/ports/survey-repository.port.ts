import type { ContactChannel, Prisma } from '@prisma/client';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import type { MessageText } from '../../../message-templates/domain/message-catalog';
import type { NoticeResponsible } from '../../../patients/domain/communication/notice-recipient';
import type { MajorityReviewRecord } from '../../../patients/domain/responsible-parties/majority-review';
import type {
  SurveySettingsInput,
  SurveySettingsSnapshot,
} from '../survey-settings';
import type {
  SurveyChannel,
  SurveyScheduleSettings,
  SurveySkipReason,
} from '../survey-rules';

export const SURVEY_REPOSITORY = Symbol('SURVEY_REPOSITORY');
/** La hora de las decisiones: la de la BD (un reloj fijo en las pruebas). */
export const SURVEY_CLOCK = Symbol('SURVEY_CLOCK');
export type SurveyClock = () => Promise<Date>;
/** Clave del HMAC del token (derivada de un secreto del servidor). */
export const SURVEY_TOKEN_KEY = Symbol('SURVEY_TOKEN_KEY');

export interface LocationSurveySettingsView extends SurveySettingsSnapshot {
  locationId: string;
  locationName: string;
  updatedAt: Date | null;
}

export interface SweepLocation {
  locationId: string;
  settings: SurveyScheduleSettings;
  /** Desde cuándo está activa: solo cuentan las citas completadas después. */
  enabledAt: Date;
}

export interface SweepCandidate {
  appointmentId: string;
  completedAt: Date;
}

/** Lo que la decisión de una cita necesita, leído bajo RLS. */
export interface SurveyCandidateFacts {
  appointmentId: string;
  patientId: string;
  providerId: string;
  locationId: string;
  completedAt: Date;
  start: Date;
  clinicName: string;
  location: {
    timeZone: string;
    locale: string | null;
    hourCycle: string | null;
    defaultPhoneRegion: string | null;
  };
  patient: {
    firstName: string;
    birthDate: Date | null;
    email: string | null;
    emergencyContactName: string | null;
    phone: string | null;
    contactChannel: ContactChannel;
    reminderOptOutAt: Date | null;
    consentRevoked: boolean;
    preferredLanguage: string | null;
  };
  responsibles: NoticeResponsible[];
  majorityReview: MajorityReviewRecord | null;
  majorityAge: number;
  /** El texto de la clínica del wa.me (DX-565), por idioma. */
  whatsappTexts: Partial<Record<'es' | 'en', MessageText | null>>;
  /** La última encuesta no omitida del paciente. */
  lastSurveyAt: Date | null;
  /** Ya hay un envío registrado para esta cita. */
  alreadyDecided: boolean;
}

export type DispatchOutcome =
  | { status: 'SKIPPED'; reason: SurveySkipReason }
  | {
      status: 'SENT';
      channel: 'EMAIL';
      tokenHash: string;
      recipientMasked: string;
      language: 'es' | 'en';
      toGuardian: boolean;
      expiresAt: Date;
      insertEmail: (tx: Prisma.TransactionClient) => Promise<{ id: string }>;
      optOut: { tokenHash: string; expiresAt: Date } | null;
    }
  | {
      status: 'PENDING_WHATSAPP';
      channel: 'WHATSAPP';
      tokenHash: string;
      recipientMasked: string;
      language: 'es' | 'en';
    };

export interface RecordDispatchInput {
  id: string;
  appointmentId: string;
  patientId: string;
  locationId: string;
  providerId: string;
  now: Date;
  minIntervalDays: number;
  outcome: DispatchOutcome;
}

/**
 * DONE: registrado como se pidió. RECENT: otro envío del paciente entró en el
 * intervalo entre la lectura y el candado (se registra omitido). ALREADY_DONE:
 * la cita ya tenía su envío (otra pasada).
 */
export type RecordDispatchResult = 'DONE' | 'RECENT' | 'ALREADY_DONE';

/** El envío tal como lo ve el panel de la cita. */
export interface AppointmentSurveyView {
  appointment: {
    id: string;
    patientId: string;
    locationId: string;
    status: string;
    start: Date;
  };
  dispatch: {
    id: string;
    status: 'SENT' | 'PENDING_WHATSAPP' | 'SKIPPED';
    channel: SurveyChannel | null;
    reason: SurveySkipReason | null;
    recipientMasked: string | null;
    language: 'es' | 'en' | null;
    sentAt: Date | null;
    expiresAt: Date | null;
    decidedAt: Date;
  } | null;
  response: { score: number; respondedAt: Date } | null;
  /** Para componer el wa.me: solo con un envío por WhatsApp. */
  whatsapp: {
    firstName: string;
    digits: string | null;
    clinicName: string;
    timeZone: string;
    locale: string | null;
    hourCycle: string | null;
    texts: Partial<Record<'es' | 'en', MessageText | null>>;
    optedOut: boolean;
  };
}

/** El envío de un token, para la página pública. */
export interface PublicSurveyView {
  dispatchId: string;
  locationId: string;
  status: 'SENT' | 'PENDING_WHATSAPP' | 'SKIPPED';
  expiresAt: Date | null;
  clinicName: string;
  appointmentStart: Date;
  timeZone: string;
  locale: string | null;
  hourCycle: string | null;
  language: 'es' | 'en' | null;
  reviewUrl: string | null;
  answered: boolean;
  patientArchived: boolean;
}

export type RespondResult =
  | { ok: true; detractorTaskId: string | null }
  | { ok: false; reason: 'ALREADY_ANSWERED' | 'NOT_FOUND' };

export interface ReportLocation {
  id: string;
  name: string;
  timeZone: string | null;
}

/** Recuentos de un grupo (mes, sede o profesional). */
export interface SurveyCounts {
  sent: number;
  answered: number;
  promoters: number;
  passives: number;
  detractors: number;
}

export interface SurveyReportQuery {
  periods: { locationId: string; from: Date; to: Date }[];
  providerId?: string;
}

export interface SurveyReportRows {
  byMonth: (SurveyCounts & { month: string })[];
  byLocation: (SurveyCounts & { locationId: string })[];
  byProvider: (SurveyCounts & { providerId: string; providerName: string })[];
  comments: {
    respondedAt: Date;
    sentAt: Date;
    score: number;
    comment: string;
    locationId: string;
    providerName: string;
    timeZone: string;
  }[];
  commentsTotal: number;
}

export interface SurveyRepository {
  // Ajustes
  listSettings(): Promise<LocationSurveySettingsView[]>;
  saveSettings(
    locationId: string,
    input: SurveySettingsInput,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<LocationSurveySettingsView | null>;

  // Barrido
  dbNow(): Promise<Date>;
  tenantIds(): Promise<string[]>;
  sweepLocations(tenantId: string): Promise<SweepLocation[]>;
  sweepCandidates(
    tenantId: string,
    locationId: string,
    since: Date,
    until: Date,
  ): Promise<SweepCandidate[]>;
  candidateFacts(
    tenantId: string,
    appointmentId: string,
  ): Promise<SurveyCandidateFacts | null>;
  recordDispatch(
    tenantId: string,
    input: RecordDispatchInput,
  ): Promise<RecordDispatchResult>;

  // Panel de la cita
  appointmentSurvey(
    appointmentId: string,
  ): Promise<AppointmentSurveyView | null>;
  markWhatsAppSent(
    dispatchId: string,
    userId: string,
    sentAt: Date,
    expiresAt: Date,
  ): Promise<boolean>;

  // Página pública
  findByTokenHash(tokenHash: string): Promise<PublicSurveyView | null>;
  respond(input: {
    dispatchId: string;
    responseId: string;
    taskId: string;
    score: number;
    comment: string | null;
    detractorTitle: string | null;
  }): Promise<RespondResult>;

  // Informe
  reportLocations(
    allowed: 'ALL' | readonly string[],
  ): Promise<ReportLocation[]>;
  reportProviders(): Promise<{ id: string; name: string }[]>;
  reportRows(query: SurveyReportQuery): Promise<SurveyReportRows>;
}
