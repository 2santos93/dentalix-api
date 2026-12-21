import type { AppointmentStatus, ClinicRole } from '@prisma/client';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import type { Appointment } from '../entities/appointment.entity';

export const FAMILY_BLOCK_REPOSITORY = Symbol('FAMILY_BLOCK_REPOSITORY');

/** DX-563: un miembro del grupo familiar, con lo que ayuda a decidir. */
export interface FamilyMember {
  patientId: string;
  firstName: string;
  lastName: string;
  /**
   * Su próxima cita, si la sede está permitida al usuario (DX-089). `null`:
   * no tiene, o es de una sede que no puede ver.
   */
  nextAppointment: {
    appointmentId: string;
    start: Date;
    locationId: string;
    locationName: string;
    timeZone: string;
    familyBlockId: string | null;
  } | null;
  /** El control vencido más antiguo, solo si no tiene NINGUNA cita futura. */
  overdueRecall: {
    recallId: string;
    recallTypeName: string;
    /** Día civil AAAA-MM-DD. */
    dueAt: string;
    /** Tipo de cita con el que se agenda, si sigue activo. */
    appointmentTypeId: string | null;
  } | null;
}

/** La cita que se escribe para cada miembro del bloque. */
export interface FamilyBlockSlotInput {
  patientId: string;
  providerId: string;
  chairId: string | null;
  appointmentTypeId: string;
  reason: string | null;
  start: Date;
  end: Date;
}

export interface CreateFamilyBlockInput {
  locationId: string;
  slots: FamilyBlockSlotInput[];
  /** La cita que ya existía y a la que se suman, como se leyó. */
  anchor: { id: string; start: Date; status: AppointmentStatus } | null;
  createdById: string;
  actorRole: ClinicRole | null;
  audit: AuditRequestContext;
}

/** La cita de partida cambió entre leerla y escribir: no se escribió nada. */
export class FamilyBlockStaleError extends Error {
  constructor() {
    super('La cita de partida cambió mientras tanto');
    this.name = 'FamilyBlockStaleError';
  }
}

/** Con las que ya tiene, el bloque pasaría del máximo de citas vivas. */
export class FamilyBlockFullError extends Error {
  constructor() {
    super('El bloque familiar pasaría del máximo de citas');
    this.name = 'FamilyBlockFullError';
  }
}

export interface FamilyBlockRepository {
  /**
   * Los demás miembros vivos del grupo familiar de `patientId`: sus
   * responsables con ficha, y los pacientes a cargo de ellos o de él. Por
   * nombre, hasta `FAMILY_MEMBERS_MAX`.
   */
  members(patientId: string, now: Date): Promise<FamilyMember[]>;
  /** Cuáles de `candidateIds` son del grupo familiar de `patientId`. */
  relativesAmong(
    patientId: string,
    candidateIds: readonly string[],
  ): Promise<Set<string>>;
  /**
   * Todas las citas o ninguna, en UNA transacción, con los candados de agendar.
   * Lanza `SeriesSlotWriteError({ position })` si una no se puede escribir.
   */
  create(
    input: CreateFamilyBlockInput,
  ): Promise<{ familyBlockId: string; appointments: Appointment[] }>;
}

export const FAMILY_MEMBERS_MAX = 20;
