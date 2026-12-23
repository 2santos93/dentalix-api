import type {
  AppointmentStatus,
  OutboundMessageStatus,
  OutboundRecipientKind,
} from '@prisma/client';
import type { HourCycle } from '../../../../shared/format/regional-format';
import type {
  AuditRequestContext,
  AuditRequestMeta,
} from '../../../audit/domain/audit-request-context';
import type { WhatsappContact } from '../whatsapp-reminder-decision';
import type {
  NoticePatientFields,
  NoticeResponsible,
} from '../../../patients/domain/communication/notice-recipient';
import type { MajorityReviewRecord } from '../../../patients/domain/responsible-parties/majority-review';
import type { ProviderStatus } from '../whatsapp-webhook-payload';
import type { ResponsibleDependent } from '../whatsapp-responsible';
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
  /**
   * Canal, consentimiento y baja del PACIENTE (como el email de DX-203) y su
   * propio móvil; quién lo recibe lo decide `whatsappNoticeRecipient`.
   */
  contact: WhatsappContact;
  /** DX-126-bis: lo que la regla de destinatario de DX-203 necesita. */
  notice: {
    patient: Omit<NoticePatientFields, 'email'>;
    /** Responsables vivos, con su móvil y su baja para WhatsApp. */
    responsibles: NoticeResponsible[];
    majorityAge: number;
    majorityReview: MajorityReviewRecord | null;
  };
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
  /** DX-126-bis: plazo del envío en curso (solo en SENDING). */
  sendingUntil: Date | null;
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
  /** DX-203: al paciente o a su responsable. */
  recipientKind: OutboundRecipientKind;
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
  /** DX-126-bis/ter: no salieron por la revisión antes de enviar (sin consentimiento, sin móvil, cita cancelada...). */
  skipped: number;
  /** Pendientes o en curso (SENDING). */
  pending: number;
  estimatedCostUsd: number;
  monthlyCap: number | null;
}

/** DX-126-bis: un mensaje del panel «Mensajes» (sin hash ni payload). */
export interface WhatsappMessageView {
  id: string;
  createdAt: Date;
  appointmentId: string | null;
  /** Inicio de la cita con el que se planificó el recordatorio. */
  appointmentStart: Date | null;
  patientName: string | null;
  leadHours: number | null;
  recipientMasked: string;
  recipientKind: OutboundRecipientKind;
  status: OutboundMessageStatus;
  /** Motivo en español (fallo o no enviado); null si salió bien. */
  reason: string | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
}

export interface WhatsappMessagePage {
  locationId: string;
  locationName: string;
  /** «2026-12», en la zona de la sede. */
  month: string;
  total: number;
  items: WhatsappMessageView[];
}

/** DX-126-bis: el canal mal configurado según los fallos recientes. */
export interface WhatsappChannelProblem {
  reason: string;
  count: number;
  lastAt: Date;
}

/** El mensaje nuestro al que responde un entrante. */
export interface ReplyTarget {
  outboundMessageId: string;
  appointmentId: string;
  confirmationId: string | null;
  /** DX-126-bis: el paciente de la cita y a quién se le escribió. */
  patientId: string | null;
  recipientKind: OutboundRecipientKind;
  /** DX-575: la sede de la cita y si el paciente citó el recordatorio. */
  locationId: string | null;
  byContext: boolean;
}

/**
 * DX-126-bis: el recordatorio que NO salió y deja su motivo en el registro
 * (CANCELLED, sin teléfono): hoy, el responsable del menor sin móvil válido.
 */
export interface WhatsappSkipRecordInput {
  id: string;
  appointmentId: string;
  locationId: string;
  leadHours: number;
  start: Date;
  recipientKind: OutboundRecipientKind;
  reason: string;
}

/** Un estado del webhook del proveedor, ya bajo su clínica. */
export interface StatusApplyInput {
  providerMessageId: string;
  status: ProviderStatus;
  at: Date;
  failureReason: string | null;
  /**
   * DX-126-bis: id de nuestra fila (`biz_opaque_callback_data`). Con él se
   * reconoce un envío cuyo resultado no supimos (SENDING o «sin confirmar»).
   */
  callbackId: string | null;
  /** HMAC del teléfono del destinatario, si el estado lo trae. */
  recipientHash: string | null;
}

export type StatusApplyResult =
  | 'UPDATED'
  | 'UNCHANGED'
  | 'UNKNOWN'
  /** DX-126-bis: un envío sin confirmar reconocido por su callback. */
  | 'ADOPTED';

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
  /** false = ya había fila para ese recordatorio (no se toca). */
  recordSkipped(input: WhatsappSkipRecordInput): Promise<boolean>;
  attachConfirmation(outboundId: string, confirmationId: string): Promise<void>;
  /**
   * DX-126-bis, el candado: PENDING → SENDING (con plazo `until`) en UN
   * UPDATE condicional. Solo quien lo gana recibe el payload cifrado y llama
   * al proveedor; los demás reciben null.
   */
  beginSend(outboundId: string, until: Date): Promise<Buffer | null>;
  /** SENDING → SENT con el wamid; sin payload. */
  markSent(
    outboundId: string,
    providerMessageId: string,
    now: Date,
  ): Promise<void>;
  /**
   * SENDING → PENDING: el proveedor RECHAZÓ el envío (no salió) y quedan
   * intentos. Suma el intento; la cola lo reintenta.
   */
  releaseSend(outboundId: string, reason: string): Promise<void>;
  /** SENDING → FAILED (fallo permanente o último intento), sin payload. */
  failSend(outboundId: string, reason: string, now: Date): Promise<void>;
  /**
   * SENDING vencidos (`sendingUntil` <= now) → FAILED «envío sin confirmar»,
   * sin payload. Nunca vuelven a PENDING. Devuelve cuántos. Sin
   * `tenantId`, la clínica del contexto.
   */
  expireSending(now: Date, tenantId?: string): Promise<number>;
  /** Pendiente que ya no debe salir (la cita cambió entre intentos). */
  cancelPending(outboundId: string, reason: string): Promise<void>;
  /**
   * Error propio (BD, descifrado) ANTES del candado: suma el intento; con
   * `final`, FAILED y sin payload. Solo toca filas PENDING.
   */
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
  /**
   * DX-126-bis: los mensajes del mes civil de la sede, más recientes
   * primero, paginados. null = la sede no existe (o está retirada).
   */
  listMessages(
    locationId: string,
    now: Date,
    offset: number,
    limit: number,
  ): Promise<WhatsappMessagePage | null>;
  /**
   * DX-126-bis: el fallo de configuración más reciente (desde `since`) entre
   * los motivos dados, con cuántos hubo; null si ninguno.
   */
  channelProblem(
    since: Date,
    reasons: readonly string[],
  ): Promise<WhatsappChannelProblem | null>;

  tenantByPhoneNumberId(phoneNumberId: string): Promise<string | null>;
  tenantByVerifyTokenHash(hash: string): Promise<string | null>;
  /** El app secret cifrado de la clínica (lee bajo su RLS). */
  appSecretEnc(tenantId: string): Promise<string | null>;
  applyStatus(input: StatusApplyInput): Promise<StatusApplyResult>;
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
  /**
   * DX-126-ter: los pacientes VIVOS de la clínica del contexto (RLS) con un
   * responsable de avisos vivo cuyo móvil (el suyo o, si es otro paciente,
   * el de su ficha) es `mobileE164`, con lo que la regla de destinatario
   * necesita para decidir si sus recordatorios van a ese móvil. La zona y
   * el «hoy» son los de la sede de referencia de la clínica; sin sede
   * activa, ninguno.
   */
  responsibleDependents(
    mobileE164: string,
    now: Date,
  ): Promise<ResponsibleDependent[]>;
  /**
   * DX-126-bis, botón «Atendida»: quita «Respondió por WhatsApp» (fecha y
   * texto) sin tocar el estado de la cita, auditado, en una transacción.
   * `assertLocation` corre con la sede de la cita antes de escribir (lanza
   * si el miembro no la tiene). NONE = no había aviso (idempotente).
   */
  resolveTextReply(
    appointmentId: string,
    audit: AuditRequestContext,
    assertLocation: (locationId: string) => void,
  ): Promise<'RESOLVED' | 'NONE' | 'NOT_FOUND'>;
  /** «Respondió por WhatsApp» + su auditoría, en una transacción. */
  recordTextReply(
    appointmentId: string,
    text: string,
    now: Date,
    request: AuditRequestMeta | null,
  ): Promise<boolean>;
}
