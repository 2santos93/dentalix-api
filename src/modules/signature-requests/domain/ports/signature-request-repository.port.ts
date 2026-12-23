import type { PlanOptionSummary } from '../plan-option-summary';
import { PLAN_STATUS_LABELS } from '../../../treatment-plans/domain/plan-status-machine';
import type { QuoteValidity } from '../../../treatment-plans/domain/quote-validity';
import type {
  ClinicRole,
  ConsentSignerType,
  ContactChannel,
  DocumentType,
  Prisma,
  ResponsibleRelationship,
  SignatureRequestChannel,
  SignatureRequestType,
  TreatmentPlanStatus,
} from '@prisma/client';
import type { NoticeResponsible } from '../../../patients/domain/communication/notice-recipient';
import type { MajorityReviewRecord } from '../../../patients/domain/responsible-parties/majority-review';
import type { PlanQuoteSource } from '../../../treatment-plans/domain/ports/plan-quote-repository.port';
import type {
  PublicSignatureContext,
  SignatureRequestListRow,
  SignatureRequestRecord,
} from '../entities/signature-request.entity';

/** A quién puede ir el enlace: el paciente o, si es menor, su responsable. */
export interface SignatureRecipientContext {
  patient: {
    firstName: string;
    lastName: string;
    birthDate: Date | null;
    email: string | null;
    emergencyContactName: string | null;
    reminderOptOutAt: Date | null;
    contactChannel: ContactChannel;
    /** DX-565: idioma preferido (BCP 47) para el email del enlace; null = el de la clínica. */
    preferredLanguage?: string | null;
  };
  /** Responsables VIVOS (DX-203) con su documento, para firmar como tutor. */
  responsibles: (NoticeResponsible & {
    document: {
      docType: DocumentType | null;
      docTypeLabel: string | null;
      docNumber: string | null;
    };
    /**
     * DX-060-bis: relación con el paciente (precarga la del tutor que firma a
     * distancia). `null` en un responsable sin ella.
     */
    relationship?: ResponsibleRelationship | null;
  })[];
  /** DX-342: última revisión del paso a la mayoría de edad. */
  majorityReview: MajorityReviewRecord | null;
  /** Mayoría de edad de la clínica (DX-328). */
  majorityAge: number;
  /** Zona de la sede activa o, sin ella, de la principal: da «hoy». */
  timeZone: string;
}

/** Quien puede firmar como profesional, con su rol (el modal lo muestra). */
export interface SignatureProfessional {
  id: string;
  fullName: string;
  role: ClinicRole;
}

/**
 * Un plan del paciente para rellenar {{tratamiento}}. DX-421: con su etiqueta
 * (los primeros procedimientos, cuántos son y el total en la moneda del plan,
 * que es la de la sede donde se creó), para elegir el plan que encaja.
 */
export interface SignaturePlanOption extends PlanOptionSummary {
  id: string;
  status: TreatmentPlanStatus;
  optionLabel: string | null;
  createdAt: Date;
  /** ISO 4217 del plan (la de `total`). */
  currency: string;
  /** Los procedimientos de sus ítems vivos (DX-421-bis). */
  catalogItemIds: string[];
}

/** Lo que se hace además en la transacción de `create`. */
export interface CreateSignatureRequestOptions {
  /**
   * DX-379 (M-3): enviar a firmar un presupuesto (BUDGET) es emitirlo. Si el
   * plan aún no tiene validez guardada, se guarda esta (la de la foto) en la
   * MISMA transacción, solo si sigue «Presentado» y sin aceptar (si no, 409
   * `budgetNotPresentedMessage`); si otro la guardó entre medias y es otra,
   * 409 `SIGNATURE_BUDGET_VALIDITY_CHANGED_MESSAGE`. En los dos casos no se
   * crea nada.
   */
  planQuoteValidity?: QuoteValidity;
}

/** 409: solo un presupuesto «Presentado» (y sin aceptar) se envía a aceptar. */
export function budgetNotPresentedMessage(status: TreatmentPlanStatus): string {
  return `Solo se envía a aceptar un presupuesto «Presentado»: este está «${PLAN_STATUS_LABELS[status]}».`;
}

export const SIGNATURE_BUDGET_VALIDITY_CHANGED_MESSAGE =
  'La validez del presupuesto cambió mientras se enviaba: vuelve a enviarlo.';

export interface CreateSignatureRequestRepoInput {
  /**
   * DX-149-ter: id elegido por quien llama, para que el email del enlace
   * (preparado antes de abrir la transacción) lleve ya su referencia.
   */
  id?: string;
  locationId: string;
  patientId: string;
  type: SignatureRequestType;
  channel: SignatureRequestChannel;
  /** CONSENT: plantilla y versión; BUDGET: null. */
  templateId: string | null;
  templateVersion: number | null;
  treatmentPlanId: string | null;
  title: string;
  body: string;
  /** BUDGET (DX-415): la foto del presupuesto y su hash; CONSENT: sin ellos. */
  budgetContent?: object;
  budgetContentHash?: string;
  /**
   * DX-560 (BUDGET): la presentación al paciente congelada, fuera de lo
   * sellado (`BudgetPresentation`); CONSENT: sin ella.
   */
  budgetPresentation?: object;
  professionalUserId: string;
  professionalName: string;
  signerType: ConsentSignerType;
  signerName: string;
  signerDocument: string | null;
  destination: string;
  destinationMasked: string;
  tokenHash: string;
  expiresAt: Date;
  createdById: string;
  createdAt: Date;
}

/** Campos que cambian a lo largo del enlace (el resto es inmutable). */
export type SignatureRequestPatch = Partial<
  Pick<
    SignatureRequestRecord,
    | 'codeHash'
    | 'codeExpiresAt'
    | 'codeSentAt'
    | 'codeSendCount'
    | 'failedAttempts'
    | 'lockedAt'
    | 'sessionHash'
    | 'sessionExpiresAt'
    | 'openedAt'
    | 'verifiedAt'
    | 'signedAt'
  >
>;

/** Eventos del paciente por el enlace (actor: el paciente, origen LINK). */
export type PublicSignatureAuditEvent =
  | { action: 'VIEW'; reason: 'SIGNATURE_LINK_OPENED' }
  | { action: 'SEND'; reason: 'SIGNATURE_CODE_SENT' }
  | {
      action: 'UPDATE';
      reason: 'SIGNATURE_CODE_VERIFIED' | 'SIGNATURE_LINK_LOCKED';
    }
  | { action: 'SIGN'; reason: 'SIGNATURE_PATIENT_SIGNED' };

/** La firma del paciente que se guarda en patient_consents (inmutable). */
export interface RemoteConsentInsert {
  templateId: string;
  templateVersion: number;
  treatmentPlanId: string | null;
  title: string;
  body: string;
  signerType: ConsentSignerType;
  signerName: string;
  signerDocument: string | null;
  professionalName: string;
  patientSignature: string;
  contentHash: string;
  signedAt: Date;
  /** Quien envió el enlace (el paciente no es un usuario). */
  recordedById: string;
  ipAddress: string | null;
  userAgent: string | null;
  remoteChannel: SignatureRequestChannel;
  remoteDestinationMasked: string;
  remoteSentAt: Date;
  remoteOpenedAt: Date;
  remoteVerifiedAt: Date;
}

/**
 * DX-415: la aceptación del presupuesto a distancia. Se escribe en la MISMA
 * transacción que la firma, con el plan y su grupo bloqueados: si el plan ya
 * no es el que se envió (`stillMatches` falso), nada se escribe y el
 * repositorio lanza `RemoteBudgetChangedError`.
 */
export interface RemoteBudgetAcceptanceInsert {
  planId: string;
  /** Sede de la solicitud: la del presupuesto enviado. */
  locationId: string;
  /** ¿El plan vivo (bloqueado) sigue siendo el presupuesto enviado? */
  stillMatches: (source: PlanQuoteSource) => boolean;
  signerName: string;
  signature: string;
  content: object;
  contentHash: string;
  acceptanceHash: string;
  acceptedAt: Date;
  /** Quien envió el enlace (el paciente no es un usuario). */
  acceptedById: string;
  ipAddress: string | null;
  userAgent: string | null;
  remoteChannel: SignatureRequestChannel;
  remoteDestinationMasked: string;
  remoteSentAt: Date;
  remoteOpenedAt: Date;
  remoteVerifiedAt: Date;
}

/** El plan dejó de ser el presupuesto enviado: «Enlace no válido». */
export class RemoteBudgetChangedError extends Error {
  constructor() {
    super('El presupuesto cambió desde el envío');
  }
}

/** Lo que el caso de uso decide con la fila bloqueada. */
export interface LockedWrite {
  patch: SignatureRequestPatch;
  audit: PublicSignatureAuditEvent[];
  consent?: RemoteConsentInsert;
  budget?: RemoteBudgetAcceptanceInsert;
}

/** El presupuesto de un plan con el formato de su sede (DX-415). */
export interface BudgetSource {
  quote: PlanQuoteSource;
  location: { id: string; locale: string | null; hourCycle: string | null };
}

export interface PublicRequestEvidence {
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string | null;
}

export type RevokeOutcome = 'REVOKED' | 'NOT_FOUND' | 'NOT_PENDING';

export const SIGNATURE_REQUEST_REPOSITORY = Symbol(
  'SIGNATURE_REQUEST_REPOSITORY',
);

export interface SignatureRequestRepository {
  /** `null` si el paciente no es de la clínica en contexto (RLS). */
  loadRecipientContext(
    patientId: string,
  ): Promise<SignatureRecipientContext | null>;

  /**
   * Un miembro VIVO de la clínica que puede firmar un consentimiento como
   * profesional (DX-421: la regla de la firma en la clínica,
   * CONSENT_PROFESSIONAL_ROLES: odontólogo y ADMIN); `null`
   * si no lo es.
   */
  findProfessional(userId: string): Promise<SignatureProfessional | null>;

  /** Los mismos miembros, por nombre (el selector del modal). */
  listProfessionals(): Promise<SignatureProfessional[]>;

  /** Planes vivos del paciente que no están cancelados, más recientes primero. */
  listPlans(patientId: string): Promise<SignaturePlanOption[]>;

  /**
   * Consentimientos COMPLETOS del paciente (en la clínica, o a distancia con
   * la firma del profesional): plantilla y hora de la firma del paciente.
   */
  listCompletedConsents(
    patientId: string,
  ): Promise<{ templateId: string; signedAt: Date }[]>;

  /**
   * Inserta la solicitud y anula, en la misma transacción, las del mismo
   * paciente y plantilla (o, BUDGET, del mismo plan) que aún esperaban al
   * paciente. Devuelve el id y los
   * ids anulados (para cancelar sus emails pendientes).
   *
   * DX-149-ter: `enqueue` corre AL FINAL de esa misma transacción con los
   * ids anulados (cancela sus emails pendientes y encola el del enlace). Si
   * lanza, nada queda: ni la solicitud nueva ni la anulación de la anterior.
   */
  create(
    input: CreateSignatureRequestRepoInput,
    enqueue?: (
      tx: Prisma.TransactionClient,
      supersededIds: string[],
    ) => Promise<void>,
    options?: CreateSignatureRequestOptions,
  ): Promise<{ id: string; supersededIds: string[] }>;

  /** Del paciente, las más recientes primero. */
  listByPatient(
    patientId: string,
    limit: number,
  ): Promise<SignatureRequestListRow[]>;

  findById(id: string): Promise<SignatureRequestListRow | null>;

  /**
   * DX-561: el aviso de seguimiento que envió esta solicitud (origin
   * FOLLOW_UP), para cancelar su email si sigue pendiente; null si no hay.
   */
  followUpMessageIdOf(signatureRequestId: string): Promise<string | null>;

  /** Anula una solicitud sin firmar ni anular. */
  revoke(input: {
    id: string;
    revokedById: string;
    now: Date;
  }): Promise<RevokeOutcome>;

  /**
   * DX-415: el presupuesto del plan del paciente, compuesto en la sede
   * `locationId` (la de la solicitud) o, sin ella, en la de escritura del
   * request. `null` si el plan o el paciente no son de esta clínica.
   */
  loadBudget(
    patientId: string,
    planId: string,
    locationId?: string,
  ): Promise<BudgetSource | null>;

  /** PÚBLICO: por hash del token, bajo la RLS de la clínica del host. */
  findByTokenHash(tokenHash: string): Promise<PublicSignatureContext | null>;

  /**
   * PÚBLICO: bloquea la fila (SELECT … FOR UPDATE), llama a `decide` con lo
   * que hay AHORA y aplica en la misma transacción lo que devuelva (cambios,
   * eventos de auditoría y, al firmar, el consentimiento). Serializa los
   * intentos sobre un mismo enlace: nunca se evalúan más de 5 códigos.
   * `null` si la fila no existe (o es de otra clínica) o, DX-461, si el
   * paciente está archivado.
   *
   * `dbNow` (DX-425) es la hora de la BD en esta transacción
   * (`transaction_timestamp()`, a milisegundos): la MISMA con la que el
   * trigger `signature_requests_evidence_clock` sellará apertura, envío del
   * código, verificación, bloqueo y firma. Las horas de evidencia que `decide`
   * escribe (y los hashes que las sellan) salen de aquí, no del reloj de la
   * app (que sigue mandando en la caducidad).
   */
  withLockedRequest<T>(
    id: string,
    evidence: PublicRequestEvidence,
    decide: (
      request: SignatureRequestRecord,
      dbNow: Date,
    ) => {
      write: LockedWrite | null;
      result: T;
    },
  ): Promise<T | null>;
}
