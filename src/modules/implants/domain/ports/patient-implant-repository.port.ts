import type { DocumentRegionalDto } from '../../../../shared/locations/document-regional.dto';
import type { DocumentTypeNamesBook } from '../../../patients/domain/ports/document-type-names-repository.port';
import type { NormalizedImplantInput } from '../implant-rules';
import type { NormalizedMilestone } from '../implant-milestone';
import type { ImplantCardLocation } from '../implant-card';
import type {
  ImplantCardPatient,
  ImplantCatalogEntry,
  ImplantLotMatch,
  PatientImplant,
} from '../entities/patient-implant.entity';

export const PATIENT_IMPLANT_REPOSITORY = Symbol('PATIENT_IMPLANT_REPOSITORY');

export interface CreatePatientImplantRepoInput extends NormalizedImplantInput {
  patientId: string;
  locationId: string;
  professionalId: string;
  placedOn: string;
  treatmentPlanItemId: string | null;
}

export type VoidImplantOutcome =
  | { kind: 'VOIDED'; implant: PatientImplant }
  | { kind: 'NOT_FOUND' }
  | { kind: 'ALREADY_VOIDED' };

export type VoidMilestoneOutcome = VoidImplantOutcome;

export interface ImplantLotQuery {
  lot?: string;
  reference?: string;
}

/**
 * Todo corre bajo la RLS del tenant del contexto: un paciente, un implante o
 * un ítem de plan de otra clínica no existen para esta.
 */
export interface PatientImplantRepository {
  loadPatient(patientId: string): Promise<ImplantCardPatient | null>;
  /** Sede del request o la principal, con su zona IANA. */
  resolveLocation(): Promise<{ id: string; timeZone: string }>;
  /** ¿El ítem es de un plan (vivo) de ESTE paciente? */
  planItemBelongsToPatient(
    planItemId: string,
    patientId: string,
  ): Promise<boolean>;
  create(input: CreatePatientImplantRepoInput): Promise<PatientImplant>;
  listByPatient(patientId: string): Promise<PatientImplant[]>;
  listByPatientOn(
    patientId: string,
    placedOn: string,
  ): Promise<PatientImplant[]>;
  findById(id: string): Promise<PatientImplant | null>;
  void(
    id: string,
    input: { voidedById: string; voidedAt: Date; reason: string },
  ): Promise<VoidImplantOutcome>;
  /**
   * Añade un hito con la fila del implante bloqueada. `assertFits` recibe el
   * implante leído bajo ese bloqueo y lanza si el hito no cabe. `null` si el
   * implante no existe en la clínica.
   */
  addMilestone(
    implantId: string,
    input: NormalizedMilestone & { locationId: string; professionalId: string },
    assertFits: (implant: PatientImplant) => void,
  ): Promise<PatientImplant | null>;
  voidMilestone(
    implantId: string,
    milestoneId: string,
    input: { voidedById: string; voidedAt: Date; reason: string },
  ): Promise<VoidMilestoneOutcome>;
  /** Marca entregada la tarjeta de los implantes del día que aún no lo estén. */
  markCardDelivered(
    patientId: string,
    placedOn: string,
    input: { deliveredById: string; deliveredAt: Date },
  ): Promise<void>;
  clinicName(): Promise<string>;
  /**
   * DX-354: región de la sede de la tarjeta (`locationId`), o la de la sede en
   * contexto / principal si la tarjeta junta varias sedes (`undefined`).
   * `null` si a la sede le falta algo: la tarjeta se lee igual.
   */
  regional(locationId: string | undefined): Promise<DocumentRegionalDto | null>;
  locations(ids: string[]): Promise<ImplantCardLocation[]>;
  catalog(): Promise<ImplantCatalogEntry[]>;
  /**
   * `names`: los de la clínica y los de cada sede (R16, DX-524); cada
   * coincidencia usa los de la sede donde se colocó el implante.
   */
  searchByLot(
    query: ImplantLotQuery,
    names: DocumentTypeNamesBook,
  ): Promise<ImplantLotMatch[]>;
}
