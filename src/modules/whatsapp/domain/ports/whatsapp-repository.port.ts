import type { AppointmentStatus, OutboundMessageStatus } from '@prisma/client';
import type { HourCycle } from '../../../../shared/format/regional-format';
import type {
  AuditRequestContext,
  AuditRequestMeta,
} from '../../../audit/domain/audit-request-context';
import type { WhatsappContact } from '../whatsapp-reminder-decision';
import type { ProviderStatus } from '../whatsapp-webhook-payload';
import type { WhatsappLocationSettingsInput } from '../whatsapp-settings';

export const WHATSAPP_REPOSITORY = Symbol('WHATSAPP_REPOSITORY');

export interface WhatsappCandidate {
  appointmentId: string;
  leadHours: number;
  start: Date;
}

/** El canal guardado, con los secretos aún cifrados. */
export interface StoredWhatsappChannel {
  phoneNumberId: string;
  businessAccountId: string | null;
  displayPhone: string | null;
  accessTokenEnc: string;
  appSecretEnc: string;
  verifyTokenEnc: string;
  accessTokenLast4: string;
  templateName: string;
  templateLanguage: string | null;
  utilityRateUsd: number | null;
  updatedAt: Date;
}

/** Lo que el envío relee bajo la clínica, justo antes de enviar. */
export interface WhatsappSendContext {
  appointment: {
    id: string;
    status: AppointmentStatus;
    start: Date;
    deleted: boolean;
    locationId: string;
  };
  patientFirstName: string;
  contact: WhatsappContact;
  location: {
    name: string;
    timeZone: string;
    locale: string | null;
    hourCycle: HourCycle | null;
  };
  settings: {
    whatsappEnabled: boolean;
    whatsappLeadHours: number[];
    whatsappMonthlyCap: number | null;
  } | null;
  channel: StoredWhatsappChannel | null;
}

/** El registro de este recordatorio en outbound_messages, si ya existe. */
export interface WhatsappOutboundRow {
  id: string;
  status: OutboundMessageStatus;
  providerMessageId: string | null;
  confirmationId: string | null;
  attempts: number;
  hasPayload: boolean;
}

export interface WhatsappClaimInput {
  /** Id elegido antes (va en el AAD del payload cifrado). */
  id: string;
  appointmentId: string;
  locationId: string;
  leadHours: number;
  start: Date;
  recipientMasked: string;
  recipientHash: string;
  payload: Buffer;
  language: string;
  costEstimateUsd: number | null;
  monthlyCap: number | null;
  /** Mes civil de la sede: [from, to). */
  monthFrom: Date;
  monthTo: Date;
}

/**
 * - CLAIMED: fila PENDING nueva con el payload cifrado.
 * - EXISTING: ya había una (otro intento u otro worker): se sigue con ella.
 * - CAPPED: la sede llegó a su tope; queda CANCELLED con el motivo.
 */
export type WhatsappClaimResult =
  | { kind: 'CLAIMED'; row: WhatsappOutboundRow }
  | { kind: 'EXISTING'; row: WhatsappOutboundRow }
  | { kind: 'CAPPED'; used: number };

export interface LocationWhatsappSettingsView {
  locationId: string;
  locationName: string;
  enabled: boolean;
  leadHours: number[];
  monthlyCap: number | null;
  updatedAt: Date | null;
}

export interface LocationMonthStats {
  locationId: string;
  locationName: string;
  /** «2026-12», en la zona de la sede. */
  month: string;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  /** Los que el tope dejó sin enviar. */
  capped: number;
  pending: number;
  estimatedCostUsd: number;
  monthlyCap: number | null;
}

/** El mensaje nuestro al que responde un entrante. */
export interface ReplyTarget {
  outboundMessageId: string;
  appointmentId: string;
  confirmationId: string | null;
}

export type StatusApplyResult = 'UPDATED' | 'UNCHANGED' | 'UNKNOWN';

export interface WhatsappRepository {
  /** Clínicas vivas con número de WhatsApp (`tenants`, sin RLS). */
  tenantIdsWithChannel(): Promise<string[]>;
  /** Citas en la ventana del barrido de las sedes con WhatsApp activo. */
  dueCandidates(tenantId: string, now: Date): Promise<WhatsappCandidate[]>;

  loadSendContext(appointmentId: string): Promise<WhatsappSendContext | null>;
  findReminderOutbound(
    appointmentId: string,
    leadHours: number,
    start: Date,
  ): Promise<WhatsappOutboundRow | null>;
  claim(input: WhatsappClaimInput): Promise<WhatsappClaimResult>;
  loadPayload(outboundId: string): Promise<Buffer | null>;
  attachConfirmation(outboundId: string, confirmationId: string): Promise<void>;
  markSent(
    outboundId: string,
    providerMessageId: string,
    now: Date,
  ): Promise<void>;
  /** Pendiente que ya no debe salir (la cita cambió entre intentos). */
  cancelPending(outboundId: string, reason: string): Promise<void>;
  /** Suma el intento; con `final`, FAILED y sin payload. */
  markAttemptFailed(
    outboundId: string,
    reason: string,
    final: boolean,
    now: Date,
  ): Promise<void>;

  findChannel(): Promise<StoredWhatsappChannel | null>;
  saveChannel(
    data: Omit<StoredWhatsappChannel, 'updatedAt'> & {
      verifyTokenHash: string;
    },
    audit: AuditRequestContext,
    changedFields: string[],
  ): Promise<StoredWhatsappChannel>;
  deleteChannel(audit: AuditRequestContext): Promise<boolean>;
  listLocationSettings(): Promise<LocationWhatsappSettingsView[]>;
  saveLocationSettings(
    locationId: string,
    input: WhatsappLocationSettingsInput,
    audit: AuditRequestContext,
  ): Promise<LocationWhatsappSettingsView | null>;
  monthStats(now: Date): Promise<LocationMonthStats[]>;

  tenantByPhoneNumberId(phoneNumberId: string): Promise<string | null>;
  tenantByVerifyTokenHash(hash: string): Promise<string | null>;
  /** El app secret cifrado de la clínica (lee bajo su RLS). */
  appSecretEnc(tenantId: string): Promise<string | null>;
  applyStatus(
    providerMessageId: string,
    status: ProviderStatus,
    at: Date,
    failureReason: string | null,
  ): Promise<StatusApplyResult>;
  /** false = ese wamid entrante ya se procesó (Meta reintenta). */
  claimInbound(
    providerMessageId: string,
    kind: string,
    outboundMessageId: string | null,
  ): Promise<boolean>;
  releaseInbound(providerMessageId: string): Promise<void>;
  findReplyTarget(
    contextId: string | null,
    recipientHash: string,
    now: Date,
  ): Promise<ReplyTarget | null>;
  /** «Respondió por WhatsApp» + su auditoría, en una transacción. */
  recordTextReply(
    appointmentId: string,
    text: string,
    now: Date,
    request: AuditRequestMeta | null,
  ): Promise<boolean>;
}
