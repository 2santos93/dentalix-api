import type { Prisma } from '@prisma/client';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import type { NoticeResponsible } from '../../../patients/domain/communication/notice-recipient';
import type { MajorityReviewRecord } from '../../../patients/domain/responsible-parties/majority-review';
import type {
  RecallNoticeContact,
  RecallNoticeFacts,
  RecallNoticeSkipReason,
} from '../recall-notice-schedule';
import type { RecallNoticeSettingsValues } from '../recall-notice-settings';

export const RECALL_NOTICE_REPOSITORY = Symbol('RECALL_NOTICE_REPOSITORY');
export const RECALL_NOTICE_CLOCK = Symbol('RECALL_NOTICE_CLOCK');

/** La hora de la BD: la misma para todos los workers. */
export type RecallNoticeClock = () => Promise<Date>;

export interface LocationRecallNoticeSettingsView extends RecallNoticeSettingsValues {
  locationId: string;
  locationName: string;
  /** null = la sede nunca se configuró. */
  updatedAt: Date | null;
}

/** Una sede con los avisos activos y zona horaria válida. */
export interface NoticeSweepLocation {
  locationId: string;
  timeZone: string;
  settings: RecallNoticeSettingsValues;
}

/** Un recall con todo lo que la decisión necesita, leído bajo RLS. */
export interface RecallNoticeSnapshot {
  recallId: string;
  patientId: string;
  clinicName: string;
  /** La sede del paciente: sus ajustes, su zona y su teléfono. */
  location: {
    id: string;
    timeZone: string;
    phone: string | null;
    defaultPhoneRegion: string | null;
  };
  settings: RecallNoticeSettingsValues | null;
  facts: RecallNoticeFacts;
  contact: RecallNoticeContact;
  patient: {
    firstName: string;
    birthDate: Date | null;
    email: string | null;
    emergencyContactName: string | null;
    phone: string | null;
    preferredLanguage: string | null;
  };
  responsibles: NoticeResponsible[];
  majorityReview: MajorityReviewRecord | null;
  majorityAge: number;
}

export type RecallNoticeRecord =
  | { status: 'SKIPPED'; reason: RecallNoticeSkipReason }
  | { status: 'MANUAL' }
  | {
      status: 'SENT';
      recipientMasked: string;
      language: 'es' | 'en';
      insertEmail: (tx: Prisma.TransactionClient) => Promise<{ id: string }>;
      optOut: { tokenHash: string; expiresAt: Date };
      /** Tope diario de avisos de recall de la clínica. */
      dailyCap: number;
    };

export interface RecordRecallNoticeInput {
  id: string;
  recallId: string;
  stage: number;
  now: Date;
  /** Se vuelve a decidir con el paciente y el recall bloqueados. */
  stillHolds: (snapshot: RecallNoticeSnapshot) => boolean;
  notice: RecallNoticeRecord;
}

/**
 * CHANGED: al bloquear, lo leído ya no valía (agendó, se dio de baja…).
 * ALREADY_DONE: otra pasada registró la misma etapa.
 */
export type RecordRecallNoticeResult = 'DONE' | 'CHANGED' | 'ALREADY_DONE';

/** El cupo diario de los avisos de recall está gastado: no queda nada escrito. */
export class RecallNoticeQuotaExceededError extends Error {
  readonly name = 'RecallNoticeQuotaExceededError';
}

export interface RecallNoticeRepository {
  listSettings(): Promise<LocationRecallNoticeSettingsView[]>;
  /** `null`: la sede no existe en la clínica. */
  saveSettings(
    locationId: string,
    input: RecallNoticeSettingsValues,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<LocationRecallNoticeSettingsView | null>;

  dbNow(): Promise<Date>;
  tenantIds(): Promise<string[]>;
  sweepLocations(tenantId: string): Promise<NoticeSweepLocation[]>;
  /** Recalls de la sede con una etapa por decidir hoy, la más antigua antes. */
  candidates(
    tenantId: string,
    location: NoticeSweepLocation,
    now: Date,
  ): Promise<string[]>;
  snapshot(
    tenantId: string,
    recallId: string,
    now: Date,
  ): Promise<RecallNoticeSnapshot | null>;
  record(
    tenantId: string,
    input: RecordRecallNoticeInput,
  ): Promise<RecordRecallNoticeResult>;
}
