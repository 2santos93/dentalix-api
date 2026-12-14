import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import type {
  AffectedWindow,
  SterilizationBiCode,
  SterilizationBiReading,
  SterilizationCheckCode,
  SterilizationLoadStatusCode,
} from './sterilization-rules';

export const STERILIZATION_REPOSITORY = Symbol('STERILIZATION_REPOSITORY');

export interface SterilizerRow {
  id: string;
  locationId: string;
  locationName: string;
  /** Nº de la sede en los códigos (S<n>). */
  sedeNumber: number;
  number: number;
  name: string;
  brand: string | null;
  model: string | null;
  serialNumber: string | null;
  active: boolean;
  lastLoadNumber: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface LoadRow {
  id: string;
  locationId: string;
  locationName: string;
  timeZone: string;
  sedeNumber: number;
  sterilizerId: string;
  sterilizerName: string;
  sterilizerNumber: number;
  loadNumber: number;
  startedAt: Date;
  program: string;
  durationMinutes: number;
  temperatureC: number;
  pressureBar: number | null;
  physicalResult: SterilizationCheckCode;
  chemicalResult: SterilizationCheckCode;
  biologicalResult: SterilizationBiCode;
  biologicalResultAt: Date | null;
  biologicalResultByName: string | null;
  containsImplants: boolean;
  packageCount: number;
  contents: string;
  expiresOn: string;
  status: SterilizationLoadStatusCode;
  decidedAt: Date | null;
  decidedByName: string | null;
  rejectionReason: string | null;
  createdById: string;
  createdByName: string | null;
  createdAt: Date;
  usesCount: number;
  /** Hoy en la zona de la sede (para el vencimiento). */
  today: string;
}

export interface PackageUseRow {
  id: string;
  loadId: string;
  locationId: string;
  sedeNumber: number;
  sterilizerNumber: number;
  sterilizerName: string;
  loadNumber: number;
  loadStartedAt: Date;
  loadStatus: SterilizationLoadStatusCode;
  loadBiologicalResult: SterilizationBiCode;
  timeZone: string;
  packageDescription: string | null;
  appointmentId: string;
  appointmentStart: Date;
  patientId: string;
  createdById: string;
  createdByName: string | null;
  createdAt: Date;
}

export interface AffectedRow extends PackageUseRow {
  patientName: string;
  /** Archivado o fusionado: hay que buscarlo igual. */
  patientArchived: boolean;
  patientPhone: string | null;
}

export interface LoadListFilter {
  /** `undefined` = todas las sedes (sin restricción). */
  locationIds: string[] | undefined;
  from?: string;
  to?: string;
  sterilizerId?: string;
  status?: SterilizationLoadStatusCode;
}

export interface BiFrequencyRow {
  locationId: string;
  locationName: string;
  lastNegativeAt: Date | null;
  firstLoadAt: Date | null;
}

/** La sede de una exportación: nombre, zona y formato (para el PDF). */
export interface LocationInfo {
  id: string;
  name: string;
  timeZone: string;
  locale: string | null;
  hourCycle: string | null;
  clinicName: string;
}

export interface AppointmentRef {
  id: string;
  patientId: string;
  locationId: string;
  status: string;
}

export interface CreateSterilizerRepoInput {
  locationId: string;
  name: string;
  brand: string | null;
  model: string | null;
  serialNumber: string | null;
  /** Contador inicial (la próxima carga es este + 1). */
  lastLoadNumber: number;
}

export interface UpdateSterilizerPatch {
  name?: string;
  brand?: string | null;
  model?: string | null;
  serialNumber?: string | null;
  active?: boolean;
  /** Nuevo contador (solo sube; lo decide el caso de uso). */
  lastLoadNumber?: number;
}

export interface CreateLoadRepoInput {
  sterilizerId: string;
  startedAt: Date;
  program: string;
  durationMinutes: number;
  temperatureC: number;
  pressureBar: number | null;
  physicalResult: SterilizationCheckCode;
  chemicalResult: SterilizationCheckCode;
  biologicalResult: 'NOT_RUN' | 'PENDING';
  containsImplants: boolean;
  packageCount: number;
  contents: string;
  /** Motivo del rechazo automático (fallo físico o químico), o null. */
  autoRejectionReason: string | null;
}

/** La carga bloqueada (FOR UPDATE) para decidir. */
export interface LockedLoad {
  id: string;
  locationId: string;
  sterilizerId: string;
  loadNumber: number;
  status: SterilizationLoadStatusCode;
  physicalResult: SterilizationCheckCode;
  chemicalResult: SterilizationCheckCode;
  biologicalResult: SterilizationBiCode;
  containsImplants: boolean;
}

export type LoadTransition =
  | { kind: 'release' }
  | { kind: 'reject'; reason: string }
  | {
      kind: 'biological';
      result: SterilizationBiReading;
      status: SterilizationLoadStatusCode;
      rejectionReason: string | null;
      correction: boolean;
      /** Motivo de una corrección (va al después del evento, ≤250). */
      correctionReason: string | null;
    };

export interface SterilizationRepository {
  biMaxDays(): Promise<number>;
  setBiMaxDays(days: number, audit: AuditRequestContext): Promise<number>;

  locationExists(locationId: string): Promise<boolean>;
  defaultLocationId(): Promise<string>;
  /** Sede viva de la clínica, o null. */
  locationInfo(locationId: string): Promise<LocationInfo | null>;
  /** Id de la sede con ese nº (S<n>) en la clínica, o null. */
  locationIdBySedeNumber(sedeNumber: number): Promise<string | null>;

  listSterilizers(
    locationIds: string[] | undefined,
    includeInactive: boolean,
  ): Promise<SterilizerRow[]>;
  findSterilizer(id: string): Promise<SterilizerRow | null>;
  createSterilizer(
    input: CreateSterilizerRepoInput,
    audit: AuditRequestContext,
  ): Promise<SterilizerRow>;
  /**
   * `decide` recibe la fila bloqueada (FOR UPDATE) y lanza si no se puede;
   * devuelve el contador a guardar si cambia.
   */
  updateSterilizer(
    id: string,
    patch: UpdateSterilizerPatch,
    decide: (locked: SterilizerRow) => void,
    audit: AuditRequestContext,
  ): Promise<SterilizerRow | null>;

  listLoads(
    filter: LoadListFilter,
    page: { page: number; pageSize: number } | null,
    now: Date,
  ): Promise<{ rows: LoadRow[]; total: number }>;
  findLoad(id: string, now: Date): Promise<LoadRow | null>;
  findLoadByCode(
    locationId: string,
    sterilizerNumber: number,
    loadNumber: number,
    now: Date,
  ): Promise<LoadRow | null>;
  /**
   * Numera (bloquea el autoclave, contador + 1) e inserta en UNA transacción;
   * `decide` recibe el autoclave bloqueado, lanza si no se puede y devuelve
   * el vencimiento (día civil) a guardar.
   */
  createLoad(
    input: CreateLoadRepoInput,
    decide: (sterilizer: {
      locationId: string;
      active: boolean;
      timeZone: string;
    }) => { expiresOn: string },
    audit: AuditRequestContext,
    now: Date,
  ): Promise<LoadRow | null>;
  /** `decide` recibe la carga bloqueada (FOR UPDATE) y devuelve qué hacer. */
  transitionLoad(
    id: string,
    decide: (locked: LockedLoad) => LoadTransition,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<LoadRow | null>;

  biFrequency(locationIds: string[] | undefined): Promise<BiFrequencyRow[]>;

  /** Nº de carga de las cargas con biológico NEGATIVO del equipo. */
  negativeLoadNumbers(sterilizerId: string): Promise<number[]>;
  affected(
    sterilizerId: string,
    window: AffectedWindow,
  ): Promise<AffectedRow[]>;
  auditAffectedRead(
    loadId: string,
    patientIds: string[],
    audit: AuditRequestContext,
  ): Promise<void>;

  appointmentRef(appointmentId: string): Promise<AppointmentRef | null>;
  patientVisible(patientId: string): Promise<boolean>;
  /**
   * Inserta el uso en la transacción que bloquea la carga (FOR SHARE) y deja
   * su `audit_event`; `decide` lanza si la carga ya no es usable.
   */
  createUse(
    input: {
      loadId: string;
      locationId: string;
      appointmentId: string;
      patientId: string;
      packageDescription: string | null;
    },
    decide: (load: {
      status: SterilizationLoadStatusCode;
      expiresOn: string;
      today: string;
    }) => void,
    audit: AuditRequestContext,
  ): Promise<PackageUseRow>;
  /** VIEW de los paquetes de una cita o de un paciente (con el paciente). */
  auditUsesRead(
    patientId: string,
    params: Record<string, string>,
    audit: AuditRequestContext,
  ): Promise<void>;
  listUses(filter: {
    appointmentId?: string;
    patientId?: string;
    locationIds: string[] | undefined;
  }): Promise<PackageUseRow[]>;
}
