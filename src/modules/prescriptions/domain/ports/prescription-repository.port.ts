import type { ClinicFiscalData } from '../../../../shared/clinic/clinic-fiscal';
import type { AuditRequestMeta } from '../../../audit/domain/audit-request-context';
import type { AllergyMatch } from '../allergy-match';
import type { PrescriptionItemContent } from '../prescription-hash';
import type { SafetyAlert } from '../prescription-safety';
import type {
  Prescription,
  PrescriptionIssuer,
  PrescriptionLocationFormat,
  PrescriptionPatient,
} from '../entities/prescription.entity';
import type {
  IdempotencyRequest,
  IdempotentRecord,
} from '../../../../shared/validation/idempotent-create';

/**
 * Lo que el caso de uso sella y lo que se inserta: el mismo objeto. Sin
 * `tenantId` (sale del contexto del request, nunca del cliente) y sin el país
 * de la sede, que en fase 1 escribe el propio repositorio (spec D1).
 */
export interface CreatePrescriptionRepoInput {
  locationId: string;
  patientId: string;
  professionalId: string;
  singleFormat: true;
  printQuantityInWords: boolean;
  issuedAt: Date;
  dispensationDate: string;
  validUntil: string;
  patientName: string;
  patientDocument: string | null;
  patientBirthYear: number | null;
  patientAgeYears: number | null;
  patientWeightKg: number | null;
  clinicalRecordNumber: string | null;
  professionalName: string;
  professionalLicense: string;
  professionalSpecialty: string | null;
  professionalEmail: string | null;
  clinicName: string;
  /** DX-019: la foto fiscal (o null). */
  clinicFiscal: ClinicFiscalData | null;
  locationName: string;
  locationAddress: string | null;
  notes: string | null;
  allergyOverride: boolean;
  allergyMatches: AllergyMatch[];
  safetyRulesVersion: string;
  safetyAlerts: SafetyAlert[];
  safetyOverrideReason: string | null;
  contentHash: string;
  items: PrescriptionItemContent[];
}

export interface VoidPrescriptionRepoInput {
  voidedById: string;
  voidedAt: Date;
  reason: string;
}

export type VoidPrescriptionOutcome =
  | { kind: 'VOIDED'; prescription: Prescription }
  | { kind: 'NOT_FOUND' }
  | { kind: 'ALREADY_VOIDED' };

/** La receta guardada con lo que la vista imprimible lee de la clínica y la sede. */
export type StoredPrescription = Prescription & {
  /** DX-019-bis (B): el logo congelado al emitir; `null` = emitida sin logo. */
  clinicLogoUrl: string | null;
  locationFormat: PrescriptionLocationFormat;
};

/** DX-467: el motivo con el que se audita una consulta pública. */
export type PublicVerificationAuditReason =
  'PRESCRIPTION_VERIFIED' | 'PRESCRIPTION_INTEGRITY_MISMATCH';

export interface RecordPublicVerificationInput {
  prescriptionId: string;
  locationId: string;
  reason: PublicVerificationAuditReason;
  meta: AuditRequestMeta;
}

/**
 * DX-112 (BE-021): registro profesional que trae el cuerpo de la emisión para
 * un perfil sin registro, con cómo re-sellar la receta (contenido y hash) si
 * en la fila de la membresía queda otro.
 */
export interface ProfessionalLicenseClaim {
  userId: string;
  license: string;
  reseal(license: string): CreatePrescriptionRepoInput;
}

export const PRESCRIPTION_REPOSITORY = Symbol('PRESCRIPTION_REPOSITORY');

export interface PrescriptionRepository {
  /** Sede activa del request (o la principal) y el profesional del token. */
  loadIssuer(professionalUserId: string): Promise<PrescriptionIssuer>;

  /**
   * `null` si el paciente no es de la clínica en contexto (RLS). Con su
   * anamnesis vigente (DX-300), leída en la misma transacción y bajo RLS.
   */
  loadPatient(patientId: string): Promise<PrescriptionPatient | null>;

  /**
   * Inserta receta y medicamentos en UNA transacción, con un código de
   * verificación nuevo (DX-467; si choca con otro, repite con uno nuevo). No hay `update` de
   * contenido en este puerto (la base también lo impide). En fase 1 copia en
   * la fila, en esa misma transacción, el país actual de la sede como dato.
   */
  create(
    input: CreatePrescriptionRepoInput,
    /** DX-574: clave y huella de la emisión (fuera del sello: no es contenido). */
    idempotency?: IdempotencyRequest,
    /**
     * DX-112 (BE-021): el registro del cuerpo para un perfil que aún no lo
     * tiene. Se guarda en la membresía en la MISMA transacción de la receta,
     * solo si sigue vacío (`WHERE professionalLicense IS NULL`), y la receta
     * se sella con el registro que queda en la fila: si otra receta a la vez
     * guardó antes el suyo, este se re-sella con ese.
     */
    licenseClaim?: ProfessionalLicenseClaim,
  ): Promise<Prescription>;

  /**
   * DX-574: la receta que emitió esta Idempotency-Key en la clínica, con la
   * huella de su petición, o null.
   */
  findByIdempotencyKey(
    key: string,
  ): Promise<IdempotentRecord<Prescription> | null>;

  /** Del paciente, más reciente primero, con medicamentos. */
  listByPatient(patientId: string): Promise<Prescription[]>;

  /**
   * `null` si no existe o es de otra clínica. Con el formato actual de su
   * sede, también si está retirada.
   */
  findById(id: string): Promise<StoredPrescription | null>;

  /**
   * DX-467: la receta de un código de verificación, bajo la RLS de la clínica
   * del contexto (la del host de la página pública): `null` si no existe o es
   * de otra clínica. Con el formato actual de su sede, como `findById`.
   */
  findByVerificationCode(code: string): Promise<StoredPrescription | null>;

  /**
   * DX-467: audita una consulta pública de la receta (sin usuario, origen
   * PUBLIC_LINK). Solo ids y el motivo: el código no va en el evento.
   */
  recordPublicVerification(input: RecordPublicVerificationInput): Promise<void>;

  /** ISSUED → VOIDED, atómico: dos anulaciones a la vez, solo gana una. */
  void(
    id: string,
    input: VoidPrescriptionRepoInput,
  ): Promise<VoidPrescriptionOutcome>;
}
