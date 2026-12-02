import { storedPhoneE164 } from '../../patients/domain/caller-lookup/caller-phone';
import {
  defaultPhoneRegionIn,
  reconcilePatientPhoneE164,
} from '../../patients/infrastructure/phone-e164';
import { Injectable } from '@nestjs/common';
import {
  Prisma,
  type ContactChannel,
  type DocumentType,
  type PatientImportBatch,
  type PatientImportDuplicateMode,
  type PatientImportFileFormat,
  type PatientImportStatus,
  type Sex,
} from '@prisma/client';
import {
  staffDisplayName,
  staffNameSelect,
} from '../../../shared/staff/staff-display-name';
import {
  phoneRegionOrNull,
  type PhoneRegion,
} from '../../../shared/phone/phone-number';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  requireLocationTimeZone,
  resolveLocationTimeZones,
} from '../../../shared/locations/location-time-zone';
import { lockPatientDocs } from '../../patients/infrastructure/patient-doc-lock';
import { docTypeFromStored } from '../../patients/domain/legacy-document-codes';
import type { DocTypeColumn } from '../../patients/infrastructure/repositories/prisma-patient.repository';
import type { ExistingPatientDoc } from '../domain/dedupe';
import {
  balancePatientsByDocSql,
  existingBalancesByDocSql,
  existingDocsSql,
  knownDocsInFileSql,
  knownDocsPatientsSql,
  patientsToFillByDocSql,
} from './patient-doc-queries';
import {
  fieldsToRevert,
  fillEmpty,
  type FilledValues,
  type FillablePatient,
} from '../domain/fill-empty';
import type { FillableField, ImportPatientData } from '../domain/import-fields';
import {
  DEFAULT_BALANCE_CONCEPT,
  totalsByCurrency,
  type CurrencyTotal,
  type DocLookup,
  type ExistingBalance,
  type ExistingBalanceLookup,
  type PreparedBalance,
} from '../domain/opening-balance-sheet';
import { docKey, type RowIssue } from '../domain/row-validation';
import {
  NO_CURRENCY_TEXTS,
  readCurrencyTexts,
  type CurrencyTexts,
} from '../../../shared/format/currency-text';

type Tx = Prisma.TransactionClient;

/** Interactiva larga: el dry-run inserta hasta 10.000 filas preparadas. */
const LONG_TX = { timeout: 120_000, maxWait: 10_000 } as const;
/** Un bloque de la importación: 250 filas con sus candados. */
const CHUNK_TX = { timeout: 60_000, maxWait: 10_000 } as const;
/** Filas por INSERT (Postgres admite 65.535 parámetros por sentencia). */
const INSERT_CHUNK = 2_000;
/** Pacientes por UPDATE al deshacer (cada sentencia refresca su cartera). */
const UNDO_CHUNK = 1_000;
/** Clave de idempotencia del trabajo de un lote (la usa también el barrido). */
export const importJobKey = (batchId: string) => `patient-import:${batchId}`;

/**
 * Tablas con FK a `patients` que NO cuentan como «actividad» del paciente al
 * deshacer un lote: las filas del propio lote (pacientes y saldos), el
 * resumen de cartera (lo mantiene la BD) y los saldos migrados, que se miran
 * aparte (DX-262): los del propio lote se retiran con él y uno de OTRO lote
 * bloquea. DX-266: tampoco «No es duplicado» (una decisión sobre la lista de
 * duplicados, no actividad del paciente). Cualquier otra tabla que apunte a
 * un paciente lo bloquea (también `patients.mergedIntoId`: un paciente del
 * lote que absorbió a otro guarda la historia de ese otro).
 */
export const UNDO_IGNORED_TABLES: ReadonlySet<string> = new Set([
  'opening_balances',
  'patient_duplicate_dismissals',
  'patient_import_balance_rows',
  'patient_import_rows',
  'patient_ledgers',
]);

/** Saldos migrados por sentencia al importar (cada una refresca su cartera). */
const BALANCE_INSERT_CHUNK = 500;

/**
 * JSON de una fila preparada: `documentType` lleva el tipo genérico. Sin
 * etiqueta: la importación no tiene esa columna.
 */
export type StoredImportRowData = Omit<ImportPatientData, 'docType'> & {
  documentType: DocumentType;
};

export function storedImportRowData(
  data: ImportPatientData,
): StoredImportRowData {
  const { docType, ...rest } = data;
  return { ...rest, documentType: docType };
}

/**
 * Lee el JSON de una fila preparada. Una fila preparada antes de la migración
 * 20261110130000 puede traer, además o en su lugar, el código anterior en
 * `docType` (`docTypeFromStored`). Un código desconocido lanza: la fila queda
 * FAILED.
 */
export function importRowDataFromJson(
  json: Prisma.JsonValue,
): ImportPatientData {
  const stored = json as unknown as Partial<StoredImportRowData> & {
    docType?: string;
    documentType?: string;
  };
  const { documentType, docType, ...rest } = stored;
  return {
    ...(rest as Omit<ImportPatientData, 'docType'>),
    docType: docTypeFromStored(String(documentType ?? docType)),
  };
}

/** Datos del paciente que crea una fila nueva: el tipo y ninguna etiqueta. */
export function importedPatientData(
  data: ImportPatientData,
  base: {
    tenantId: string;
    importBatchId: string;
    contactChannel: ContactChannel;
    createdById: string | null;
    now: Date;
  },
) {
  return {
    tenantId: base.tenantId,
    importBatchId: base.importBatchId,
    contactChannel: base.contactChannel,
    createdById: base.createdById,
    firstName: data.firstName,
    lastName: data.lastName,
    documentType: data.docType,
    docNumber: data.docNumber,
    birthDate: data.birthDate
      ? new Date(`${data.birthDate}T00:00:00.000Z`)
      : null,
    sex: data.sex ?? 'UNSPECIFIED',
    phone: data.phone ?? null,
    email: data.email ?? null,
    address: data.address ?? null,
    occupation: data.occupation ?? null,
    emergencyContactName: data.emergencyContactName ?? null,
    emergencyContactPhone: data.emergencyContactPhone ?? null,
    notes: data.notes ?? null,
    preferredLanguage: data.preferredLanguage ?? null,
    createdAt: base.now,
    updatedAt: base.now,
  } satisfies Prisma.PatientCreateManyInput & DocTypeColumn;
}

/** Lo que el dry-run deja preparado: una fila por paciente a crear o a rellenar. */
export interface PreparedRow {
  rowNumber: number;
  data: ImportPatientData;
}

export interface NewBatch {
  createdById: string;
  locationId: string;
  fileName: string;
  fileSha256: string;
  fileFormat: PatientImportFileFormat;
  fileSizeBytes: number;
  columnMapping: Prisma.InputJsonObject;
  totalRows: number;
  validRows: number;
  duplicateRows: number;
  errorRows: number;
  issues: RowIssue[];
  rows: PreparedRow[];
}

export interface ChunkResult {
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

const EMPTY_RESULT: ChunkResult = {
  processed: 0,
  created: 0,
  updated: 0,
  skipped: 0,
  failed: 0,
};

/**
 * Planes a medida en esta transacción (DX-294-ter). Prisma prepara cada
 * sentencia: tras 5 ejecuciones en una conexión, PostgreSQL puede pasar al plan
 * genérico, donde `"id" = ANY($n)` no se resuelve con tabla hash ni por índice
 * si las estadísticas (de antes de importar) dan pocas filas a la clínica:
 * cada fila de la clínica compara contra los 1.000 ids, 2 s por sentencia.
 * Con el array conocido al planificar el coste es lineal en cualquier plan.
 */
async function customPlansForLargeArrays(tx: Tx): Promise<void> {
  await tx.$executeRaw`SET LOCAL plan_cache_mode = force_custom_plan`;
}

/**
 * Pacientes del lote con algo registrado después, o saldos migrados del lote
 * con un abono imputado (DX-262): el deshacer se niega.
 */
export class UndoBlockedError extends Error {
  constructor(
    readonly patients: number,
    readonly balances = 0,
  ) {
    super('undo blocked');
  }
}

/**
 * El lote dejó de estar RUNNING mientras su trabajo seguía vivo (lo pasó a
 * FAILED `reapStuck` y quizá ya se deshizo): el bloque no escribe nada y el
 * trabajo termina sin reintentar.
 */
export class BatchNotRunningError extends Error {
  constructor(readonly status: PatientImportStatus | null) {
    super(`batch not running (${status ?? 'missing'})`);
    this.name = 'BatchNotRunningError';
  }
}

export class BatchStateError extends Error {
  constructor(readonly status: PatientImportStatus) {
    super(`batch in ${status}`);
  }
}

/**
 * La sede de un lote nuevo: la región por defecto de sus teléfonos, su zona y
 * su moneda (null: sin configurar).
 */
export interface BatchLocation {
  id: string;
  /** Región con la que se leen los teléfonos sin «+» (DX-329); null: ninguna. */
  defaultPhoneRegion: PhoneRegion | null;
  timeZone: string;
  currency: string | null;
  /** Formato y reloj en crudo: los pide quien pinta un mensaje (G1-B, I4). */
  locale: string | null;
  hourCycle: string | null;
}

/** Formato y reloj de una sede, en crudo (G1-B): para `requireLocationFormat`. */
export interface LocationFormatSettings {
  id: string;
  locale: string | null;
  hourCycle: string | null;
}

/** La sede del lote no existe o está inactiva. */
export class BatchLocationError extends Error {
  constructor() {
    super('batch location unavailable');
  }
}

export interface UndoResult {
  undoneCreated: number;
  undoneFilled: number;
  /** Saldos migrados del lote retirados (DX-262). */
  undoneBalances: number;
  /** Citas del lote retiradas: las que seguían programadas (DX-263). */
  undoneAppointments: number;
}

/** La hoja de saldos validada (dry-run) que se guarda en el lote (DX-262). */
export interface NewBalanceSheet {
  fileName: string;
  fileSha256: string;
  fileFormat: PatientImportFileFormat;
  fileSizeBytes: number;
  totalRows: number;
  errorRows: number;
  mergedRows: number;
  fileTotals: CurrencyTotal[];
  validTotals: CurrencyTotal[];
  issues: RowIssue[];
  prepared: PreparedBalance[];
  /** «Añadir aunque ya tenga saldo migrado» (QA D1); por defecto, no. */
  addToExisting?: boolean;
}

export interface BalanceChunkResult {
  processed: number;
  created: number;
  /** Su paciente no existía al importar. */
  skipped: number;
  /** Su documento era de varios pacientes vivos (no se adivina). */
  ambiguous: number;
  /** El paciente ya tenía un saldo migrado vivo en esa moneda (QA D1). */
  existing: number;
}

/** La hoja de citas validada (dry-run) que se guarda en el lote (DX-263). */
export interface NewAppointmentSheet {
  fileName: string;
  fileSha256: string;
  fileFormat: PatientImportFileFormat;
  fileSizeBytes: number;
  totalRows: number;
  errorRows: number;
  issues: RowIssue[];
  prepared: Omit<PendingAppointmentRow, 'id'>[];
}

/** Una cita preparada (DX-263): lo que el trabajo creará. */
export interface PendingAppointmentRow {
  id: string;
  rowNumber: number;
  docKey: string;
  providerId: string;
  locationId: string;
  appointmentTypeId: string | null;
  start: Date;
  end: Date;
  reason: string | null;
}

/** Lo que el dry-run de la hoja de citas necesita saber de la clínica. */
export interface AppointmentCatalog {
  /** Sedes vivas y activas de la clínica. */
  locations: { id: string; name: string; timeZone: string | null }[];
  /** Tipos de cita activos. */
  types: { id: string; name: string; durationMinutes: number }[];
}

/** Hoja del lote cuyos errores por fila se leen. */
export type ImportSheet = 'patients' | 'balances' | 'appointments';
const ISSUE_COLUMNS: Record<ImportSheet, string> = {
  patients: '"issues"',
  balances: '"balanceIssues"',
  appointments: '"appointmentIssues"',
};

/** Saldos migrados vivos de un lote, por moneda (lo importado de verdad). */
export interface ImportedBalanceTotal {
  currency: string;
  count: number;
  cents: number;
}

/** Una columna que apunta a `opening_balances.id` (abonos, DX-262). */
export interface OpeningBalanceReference extends PatientReference {
  /** Columnas de retirada de esa tabla: la fila solo bloquea si están NULL. */
  live: string[];
}

/** Una columna que apunta a `patients.id` (de `pg_constraint`). */
export interface PatientReference {
  table: string;
  column: string;
}

export type ConfirmResult =
  { kind: 'confirmed'; batch: BatchRow } | { kind: 'expired' };

/**
 * Un lote SIN sus errores por fila (`issues`, hasta 10.000 y ~2 MB): lo que
 * leen el sondeo del avance y el historial. Los errores, con `batchIssues`
 * (los primeros) o `allIssues` (el informe).
 */
export type BatchRow = Omit<
  PatientImportBatch,
  'issues' | 'balanceIssues' | 'appointmentIssues'
>;
const WITHOUT_ISSUES = {
  issues: true,
  balanceIssues: true,
  appointmentIssues: true,
} as const;

/**
 * ¿Es un fallo pasajero (BD caída, conexión cortada, interbloqueo, tiempo de
 * la transacción)? Entonces el bloque entero se reintenta más tarde (la
 * cola); si no, es un fallo de la fila y la fila queda FAILED.
 */
export function isTransientError(err: unknown): boolean {
  if (
    err instanceof Prisma.PrismaClientInitializationError ||
    err instanceof Prisma.PrismaClientRustPanicError
  ) {
    return true;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return [
      'P1001',
      'P1002',
      'P1008',
      'P1017',
      'P2024',
      'P2028',
      'P2034',
    ].includes(err.code);
  }
  const code = (err as { code?: unknown } | null)?.code;
  return (
    typeof code === 'string' &&
    [
      'ECONNRESET',
      'ECONNREFUSED',
      'ETIMEDOUT',
      'EPIPE',
      '57P01',
      '40001',
      '40P01',
    ].includes(code)
  );
}

/** Columnas que se rellenan, en el formato de Prisma. */
function patchOf(filled: FilledValues): Prisma.PatientUncheckedUpdateInput {
  const patch: Prisma.PatientUncheckedUpdateInput = {};
  for (const [field, value] of Object.entries(filled) as [
    FillableField,
    string,
  ][]) {
    if (field === 'birthDate')
      patch.birthDate = new Date(`${value}T00:00:00.000Z`);
    else if (field === 'sex') patch.sex = value as Sex;
    else patch[field] = value;
  }
  return patch;
}

/** Vuelve a dejar vacíos los campos que rellenó el lote. */
function revertPatch(
  fields: FillableField[],
): Prisma.PatientUncheckedUpdateInput {
  const patch: Prisma.PatientUncheckedUpdateInput = {};
  for (const field of fields) {
    if (field === 'sex') patch.sex = 'UNSPECIFIED';
    else patch[field] = null;
  }
  return patch;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Persistencia de la importación de pacientes (DX-107). Todo bajo
 * `runWithTenant` (RLS FORCE): el tenant sale del contexto, nunca del cliente.
 */
@Injectable()
export class PrismaPatientImportRepository {
  private references: Promise<PatientReference[]> | null = null;
  private balanceReferences: Promise<OpeningBalanceReference[]> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  private tenantId(): string {
    const id = this.tenantContext.getTenantId();
    if (!id) throw new Error('No tenant in context');
    return id;
  }

  /**
   * Sede del lote (la de escritura del request), activa, con su país (reglas
   * del documento), su zona («hoy» de la validación) y su formato y reloj en
   * crudo (mensajes con cifras, G1-B). Sin zona válida, 409
   * `LOCATION_TIMEZONE_REQUIRED`.
   */
  /** DX-497: idiomas de los pacientes de la clínica (`tenants` no tiene RLS). */
  async patientLanguages(): Promise<string[]> {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({
      where: { id: this.tenantId() },
      select: { patientLanguages: true },
    });
    return tenant.patientLanguages;
  }

  async batchLocation(): Promise<BatchLocation> {
    return this.prisma.runWithTenant(async (tx) => {
      const id = await this.tenantContext.writeLocationId(tx);
      const location = await tx.location.findFirst({
        where: {
          id,
          tenantId: this.tenantId(),
          deletedAt: null,
          isActive: true,
        },
        select: {
          id: true,
          defaultPhoneRegion: true,
          timeZone: true,
          currency: true,
          locale: true,
          hourCycle: true,
        },
      });
      if (!location) throw new BatchLocationError();
      return {
        id: location.id,
        defaultPhoneRegion: phoneRegionOrNull(location.defaultPhoneRegion),
        timeZone: requireLocationTimeZone(location),
        currency: location.currency,
        locale: location.locale,
        hourCycle: location.hourCycle,
      };
    });
  }

  /** Formato y reloj en crudo de la sede de un lote ya creado (G1-B). */
  async locationFormatSettings(
    locationId: string,
  ): Promise<LocationFormatSettings> {
    const location = await this.prisma.runWithTenant((tx) =>
      tx.location.findFirst({
        where: { id: locationId, tenantId: this.tenantId() },
        select: { locale: true, hourCycle: true },
      }),
    );
    return {
      id: locationId,
      locale: location?.locale ?? null,
      hourCycle: location?.hourCycle ?? null,
    };
  }

  /** Pacientes vivos de la clínica cuyo documento tiene alguna de esas claves. */
  async existingDocs(keys: string[]): Promise<ExistingPatientDoc[]> {
    if (keys.length === 0) return [];
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant((tx) =>
      tx.$queryRaw<ExistingPatientDoc[]>(existingDocsSql(tenantId, keys)),
    );
  }

  /**
   * Guarda el dry-run: el lote VALIDATED y sus filas preparadas. Los lotes
   * VALIDATED anteriores del mismo usuario caducan (se subió otro fichero).
   */
  async createBatch(input: NewBatch): Promise<PatientImportBatch> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      await this.expireValidated(tx, { createdById: input.createdById });
      const batch = await tx.patientImportBatch.create({
        data: {
          tenantId,
          createdById: input.createdById,
          locationId: input.locationId,
          fileName: input.fileName,
          fileSha256: input.fileSha256,
          fileFormat: input.fileFormat,
          fileSizeBytes: input.fileSizeBytes,
          columnMapping: input.columnMapping,
          totalRows: input.totalRows,
          validRows: input.validRows,
          duplicateRows: input.duplicateRows,
          errorRows: input.errorRows,
          preparedRows: input.rows.length,
          issues: input.issues as unknown as Prisma.InputJsonArray,
        },
      });
      for (let i = 0; i < input.rows.length; i += INSERT_CHUNK) {
        await tx.patientImportRow.createMany({
          data: input.rows.slice(i, i + INSERT_CHUNK).map((r) => ({
            tenantId,
            batchId: batch.id,
            rowNumber: r.rowNumber,
            data: storedImportRowData(r.data),
          })),
        });
      }
      return batch;
    }, LONG_TX);
  }

  /**
   * VALIDATED → EXPIRED: se BORRAN sus filas preparadas (nunca crearon nada:
   * son datos del fichero que ya no hacen falta) y se vacían sus errores.
   * Los de un usuario al subir otro fichero, uno concreto o los anteriores a
   * `before` en el barrido diario.
   */
  private async expireValidated(
    tx: Tx,
    where: { createdById?: string; before?: Date; id?: string },
  ): Promise<number> {
    // PRIMERO se caducan (UPDATE … WHERE status = 'VALIDATED' RETURNING):
    // un lote que otra pestaña confirmó a la vez (QUEUED) no sale aquí y sus
    // filas preparadas no se borran (revisión 2026-10-23, menor 1).
    const expired = await tx.patientImportBatch.updateManyAndReturn({
      where: {
        status: 'VALIDATED',
        ...(where.id ? { id: where.id } : {}),
        ...(where.createdById ? { createdById: where.createdById } : {}),
        ...(where.before ? { createdAt: { lt: where.before } } : {}),
      },
      data: {
        status: 'EXPIRED',
        issues: [],
        balanceIssues: [],
        appointmentIssues: [],
        issuesPurgedAt: new Date(),
      },
      select: { id: true },
    });
    if (expired.length === 0) return 0;
    const ids = expired.map((b) => b.id);
    // Housekeeping de filas de un dry-run caducado (allowlist en
    // no-hard-delete.ts): no las referencia nada y no son datos de negocio.
    // eslint-disable-next-line no-restricted-syntax -- filas preparadas de un dry-run caducado
    await tx.patientImportRow.deleteMany({
      where: { batchId: { in: ids }, outcome: 'PENDING', patientId: null },
    });
    // DX-262: lo mismo con los saldos preparados de su hoja de saldos.
    // eslint-disable-next-line no-restricted-syntax -- saldos preparados de un dry-run caducado
    await tx.patientImportBalanceRow.deleteMany({
      where: { batchId: { in: ids }, outcome: 'PENDING' },
    });
    // DX-263: y las citas preparadas de su hoja de citas.
    // eslint-disable-next-line no-restricted-syntax -- citas preparadas de un dry-run caducado
    await tx.patientImportAppointmentRow.deleteMany({
      where: { batchId: { in: ids }, outcome: 'PENDING' },
    });
    return ids.length;
  }

  /** Caduca UN lote (fuera de cualquier otra transacción). */
  async expireBatch(id: string): Promise<void> {
    await this.prisma.runWithTenant((tx) => this.expireValidated(tx, { id }));
  }

  /** Barrido diario: lotes sin confirmar de más de `before`, clínica a clínica. */
  async expireStale(tenantId: string, before: Date): Promise<number> {
    return this.prisma.runWithTenant(tenantId, (tx) =>
      this.expireValidated(tx, { before }),
    );
  }

  /**
   * Retención del informe (DX-107): los errores por fila (llevan valores del
   * fichero) de los lotes terminados o deshechos antes de `before` se vacían.
   */
  async purgeIssues(tenantId: string, before: Date): Promise<number> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      const purged = await tx.patientImportBatch.updateManyAndReturn({
        where: {
          issuesPurgedAt: null,
          OR: [
            {
              status: { in: ['COMPLETED', 'FAILED'] },
              finishedAt: { lt: before },
            },
            { status: 'UNDONE', undoneAt: { lt: before } },
          ],
        },
        data: {
          issues: [],
          balanceIssues: [],
          appointmentIssues: [],
          issuesPurgedAt: new Date(),
        },
        select: { id: true },
      });
      // DX-262 (revisión M3): los saldos preparados llevan el documento del
      // paciente y el importe del fichero; lo importado ya está en
      // opening_balances y el lote guarda hash y totales. Misma caducidad.
      if (purged.length > 0) {
        // eslint-disable-next-line no-restricted-syntax -- datos del fichero caducados (allowlist en no-hard-delete.ts)
        await tx.patientImportBalanceRow.deleteMany({
          where: { batchId: { in: purged.map((b) => b.id) } },
        });
        // DX-263: las citas preparadas llevan el documento y el motivo del
        // fichero; lo importado ya está en appointments (con su lote).
        // eslint-disable-next-line no-restricted-syntax -- datos del fichero caducados (allowlist en no-hard-delete.ts)
        await tx.patientImportAppointmentRow.deleteMany({
          where: { batchId: { in: purged.map((b) => b.id) } },
        });
      }
      return purged.length;
    });
  }

  /**
   * Lotes QUEUED/RUNNING cuyo trabajo ya no está vivo (agotó los intentos,
   * la reserva venció sin reintentos o se purgó): pasan a FAILED con lo
   * hecho, para no dejar bloqueada la clínica (una importación en marcha) ni
   * el deshacer. `tenantId` explícito en el barrido; si no, el del contexto.
   */
  async reapStuck(tenantId?: string): Promise<number> {
    const run = async (tx: Tx) => {
      const reaped = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "patient_import_batches" b
           SET "status" = 'FAILED', "finishedAt" = now(), "updatedAt" = now()
         WHERE b."status" IN ('QUEUED', 'RUNNING')
           AND NOT EXISTS (
             SELECT 1 FROM "jobs" j
              WHERE j."tenantId" = b."tenantId"
                AND j."idempotencyKey" = 'patient-import:' || b."id"::text
                AND j."state" IN ('PENDING', 'RUNNING'))
        RETURNING b."id"`;
      if (reaped.length > 0) {
        await tx.patientImportRow.updateMany({
          where: {
            batchId: { in: reaped.map((r) => r.id) },
            outcome: 'PENDING',
          },
          data: { data: Prisma.DbNull },
        });
      }
      return reaped.length;
    };
    return tenantId
      ? this.prisma.runWithTenant(tenantId, run)
      : this.prisma.runWithTenant(run);
  }

  async tenantIds(): Promise<string[]> {
    const rows = await this.prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async findBatch(id: string): Promise<BatchRow | null> {
    return this.prisma.runWithTenant((tx) =>
      tx.patientImportBatch.findFirst({ where: { id }, omit: WITHOUT_ISSUES }),
    );
  }

  /**
   * Los primeros `limit` errores del lote (o de su hoja de saldos, DX-262) y
   * cuántos hay, recortados en SQL.
   */
  async batchIssues(
    id: string,
    limit: number,
    sheet: ImportSheet = 'patients',
  ): Promise<{ issues: Prisma.JsonValue[]; total: number }> {
    const column = Prisma.raw(ISSUE_COLUMNS[sheet]);
    const rows = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<{ issues: Prisma.JsonValue[]; total: number }[]>`
        SELECT jsonb_path_query_array(
                 ${column}, '$[0 to $last]',
                 jsonb_build_object('last', ${Math.max(0, limit - 1)}::int)) AS "issues",
               jsonb_array_length(${column})::int AS "total"
          FROM "patient_import_batches"
         WHERE "id" = ${id}::uuid`,
    );
    return rows[0] ?? { issues: [], total: 0 };
  }

  /** Todos los errores del lote o de su hoja de saldos (el informe). */
  async allIssues(
    id: string,
    sheet: ImportSheet = 'patients',
  ): Promise<Prisma.JsonValue[] | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.patientImportBatch.findFirst({
        where: { id },
        select: { issues: true, balanceIssues: true, appointmentIssues: true },
      }),
    );
    if (!row) return null;
    return (
      sheet === 'balances'
        ? row.balanceIssues
        : sheet === 'appointments'
          ? row.appointmentIssues
          : row.issues
    ) as Prisma.JsonValue[];
  }

  // -------------------------------------------------------------------------
  // Hoja de saldos (DX-262)
  // -------------------------------------------------------------------------

  /**
   * Cómo está cada clave de documento: un paciente vivo de la clínica (o
   * una fila preparada del archivo de pacientes de ESTE lote, que creará o
   * encontrará al paciente) = FOUND; varios pacientes vivos con esa clave
   * (anteriores a DX-107: «1.111» y «1111») = AMBIGUOUS; ninguno, fuera.
   */
  async knownDocs(batchId: string, keys: string[]): Promise<DocLookup> {
    const out = new Map<string, 'FOUND' | 'AMBIGUOUS'>();
    if (keys.length === 0) return out;
    const tenantId = this.tenantId();
    // Por conjuntos (revisión I1): una pasada por patients y otra por las
    // filas del lote con `= ANY(keys)`, agrupadas por clave, como
    // `existingDocs`. Nunca una subconsulta por clave. Transacción larga:
    // una clínica grande y una hoja de 10.000 filas.
    const [patients, inFile] = await this.prisma.runWithTenant(
      (tx) =>
        Promise.all([
          tx.$queryRaw<{ docKey: string; n: number }[]>(
            knownDocsPatientsSql(tenantId, keys),
          ),
          tx.$queryRaw<{ docKey: string }[]>(
            knownDocsInFileSql(tenantId, batchId, keys),
          ),
        ]),
      LONG_TX,
    );
    for (const r of inFile) out.set(r.docKey, 'FOUND');
    for (const r of patients) {
      out.set(r.docKey, r.n > 1 ? 'AMBIGUOUS' : 'FOUND');
    }
    return out;
  }

  /**
   * Saldos migrados VIVOS de los pacientes con esas claves de documento, de
   * OTROS lotes, por documento y moneda (QA D1): cuántos, su suma y el más
   * reciente (importe, corte, archivo del lote y día civil de la
   * importación en `timeZone`). Por conjuntos, como `knownDocs`.
   */
  async existingBalances(
    batchId: string,
    keys: string[],
    timeZone: string,
  ): Promise<ExistingBalanceLookup> {
    const out = new Map<string, ExistingBalance>();
    if (keys.length === 0) return out;
    const tenantId = this.tenantId();
    const rows = await this.prisma.runWithTenant(
      (tx) =>
        tx.$queryRaw<
          {
            docKey: string;
            currency: string;
            cents: number;
            asOfDate: Date;
            fileName: string;
            importedOn: string;
          }[]
        >(existingBalancesByDocSql(tenantId, batchId, keys, timeZone)),
      LONG_TX,
    );
    for (const r of rows) {
      const k = `${r.docKey}\u0000${r.currency}`;
      const prev = out.get(k);
      out.set(k, {
        count: (prev?.count ?? 0) + 1,
        cents: (prev?.cents ?? 0) + r.cents,
        latest: {
          cents: r.cents,
          asOfDate: r.asOfDate.toISOString().slice(0, 10),
          fileName: r.fileName,
          importedOn: r.importedOn,
        },
      });
    }
    return out;
  }

  /**
   * Guarda (o reemplaza) la hoja de saldos de un lote VALIDATED: sus totales,
   * errores y los saldos preparados. `null` si el lote no es de la clínica;
   * `BatchStateError` si ya no está VALIDATED.
   */
  async saveBalances(
    batchId: string,
    input: NewBalanceSheet,
  ): Promise<BatchRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const status = await this.lockStatus(tx, batchId);
      if (status === null) return null;
      if (status !== 'VALIDATED') throw new BatchStateError(status);
      await this.deletePreparedBalances(tx, batchId);
      for (let i = 0; i < input.prepared.length; i += INSERT_CHUNK) {
        await tx.patientImportBalanceRow.createMany({
          data: input.prepared.slice(i, i + INSERT_CHUNK).map((b) => ({
            tenantId,
            batchId,
            rowNumber: b.rowNumber,
            docKey: b.docKey,
            currency: b.currency,
            amount: new Prisma.Decimal(b.cents).dividedBy(100),
            asOfDate: b.asOfDate
              ? new Date(`${b.asOfDate}T00:00:00.000Z`)
              : null,
            concept: b.concept,
            sourceRows: b.sourceRows,
          })),
        });
      }
      return tx.patientImportBatch.update({
        where: { id: batchId },
        omit: WITHOUT_ISSUES,
        data: {
          balanceFileName: input.fileName,
          balanceFileSha256: input.fileSha256,
          balanceFileFormat: input.fileFormat,
          balanceFileSizeBytes: input.fileSizeBytes,
          balanceTotalRows: input.totalRows,
          balanceErrorRows: input.errorRows,
          balanceMergedRows: input.mergedRows,
          balancePreparedRows: input.prepared.length,
          balanceFileTotals:
            input.fileTotals as unknown as Prisma.InputJsonArray,
          balanceValidTotals:
            input.validTotals as unknown as Prisma.InputJsonArray,
          balanceIssues: input.issues as unknown as Prisma.InputJsonArray,
          balanceAddToExisting: input.addToExisting ?? false,
        },
      });
    }, LONG_TX);
  }

  /** Quita la hoja de saldos de un lote VALIDATED (`null` si no es de la clínica). */
  async clearBalances(batchId: string): Promise<BatchRow | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const status = await this.lockStatus(tx, batchId);
      if (status === null) return null;
      if (status !== 'VALIDATED') throw new BatchStateError(status);
      await this.deletePreparedBalances(tx, batchId);
      return tx.patientImportBatch.update({
        where: { id: batchId },
        omit: WITHOUT_ISSUES,
        data: {
          balanceFileName: null,
          balanceFileSha256: null,
          balanceFileFormat: null,
          balanceFileSizeBytes: null,
          balanceTotalRows: 0,
          balanceErrorRows: 0,
          balanceMergedRows: 0,
          balancePreparedRows: 0,
          balanceFileTotals: [],
          balanceValidTotals: [],
          balanceIssues: [],
          balanceAddToExisting: false,
        },
      });
    });
  }

  private async lockStatus(
    tx: Tx,
    batchId: string,
  ): Promise<PatientImportStatus | null> {
    const rows = await tx.$queryRaw<{ status: PatientImportStatus }[]>`
      SELECT "status" FROM "patient_import_batches"
       WHERE "id" = ${batchId}::uuid FOR UPDATE`;
    return rows[0]?.status ?? null;
  }

  /** Saldos preparados de un dry-run que se reemplaza o se quita. */
  private async deletePreparedBalances(tx: Tx, batchId: string): Promise<void> {
    // Housekeeping (allowlist en no-hard-delete.ts): datos del fichero de un
    // dry-run sin confirmar; nada los referencia.
    // eslint-disable-next-line no-restricted-syntax -- saldos preparados de un dry-run reemplazado
    await tx.patientImportBalanceRow.deleteMany({
      where: { batchId, outcome: 'PENDING' },
    });
  }

  /**
   * Importa el siguiente bloque de saldos preparados del lote en SU
   * transacción corta (como los pacientes): busca al paciente vivo por la
   * clave del documento, crea su «Saldo migrado» (sin fecha en el archivo:
   * `today`, aproximada) y marca la fila. Idempotente: un saldo ya creado
   * no se repite (índice único por lote, paciente y moneda) y una fila ya
   * procesada no vuelve a salir. Un INSERT por bloque: el trigger del
   * resumen de cartera refresca solo a esos pacientes.
   *
   * Sin «Añadir aunque ya tenga saldo migrado» (QA D1), un paciente que ya
   * tiene un saldo migrado vivo de otro lote en esa moneda no recibe otro:
   * la fila queda SKIPPED y se cuenta en `existing`. El dry-run ya lo avisa;
   * esto cubre dos lotes validados a la vez con la misma hoja (solo corre un
   * lote cada vez, así que la comprobación no compite con otra importación).
   */
  async processBalanceChunk(
    batch: Pick<
      PatientImportBatch,
      'id' | 'confirmedById' | 'locationId' | 'balanceAddToExisting'
    >,
    size: number,
    today: string,
  ): Promise<BalanceChunkResult> {
    const tenantId = this.tenantId();
    const chunk = Math.min(size, BALANCE_INSERT_CHUNK);
    return this.prisma.runWithTenant(async (tx) => {
      await this.assertRunning(tx, batch.id);
      const pending = await tx.$queryRaw<
        {
          id: string;
          docKey: string;
          currency: string;
          amount: Prisma.Decimal;
          asOfDate: Date | null;
          concept: string | null;
          sourceRows: number;
        }[]
      >`
        SELECT "id", "docKey", "currency", "amount", "asOfDate", "concept", "sourceRows"
          FROM "patient_import_balance_rows"
         WHERE "tenantId" = ${tenantId}::uuid AND "batchId" = ${batch.id}::uuid
           AND "outcome" = 'PENDING'
         ORDER BY "rowNumber", "currency"
         LIMIT ${chunk}
         FOR UPDATE SKIP LOCKED`;
      if (pending.length === 0) {
        return {
          processed: 0,
          created: 0,
          skipped: 0,
          ambiguous: 0,
          existing: 0,
        };
      }
      const keys = [...new Set(pending.map((r) => r.docKey))];
      // Solo una clave con UN paciente vivo: si hay varios, no se adivina
      // (ambiguo, se cuenta aparte: revisión M7).
      const patients = await tx.$queryRaw<
        { id: string; docKey: string; n: number }[]
      >(balancePatientsByDocSql(tenantId, keys));
      const patientOf = new Map(
        patients.filter((p) => p.n === 1).map((p) => [p.docKey, p.id]),
      );
      const ambiguousKeys = new Set(
        patients.filter((p) => p.n > 1).map((p) => p.docKey),
      );
      // Pacientes con un saldo migrado vivo de otro lote en esa moneda.
      const taken = new Set<string>();
      const candidates = [...new Set(patientOf.values())];
      if (!batch.balanceAddToExisting && candidates.length > 0) {
        const live = await tx.$queryRaw<
          { patientId: string; currency: string }[]
        >`
          SELECT DISTINCT "patientId", "currency"
            FROM "opening_balances"
           WHERE "tenantId" = ${tenantId}::uuid
             AND "patientId" = ANY(${candidates}::uuid[])
             AND "importBatchId" <> ${batch.id}::uuid
             AND "voidedAt" IS NULL`;
        for (const l of live) taken.add(`${l.patientId}\u0000${l.currency}`);
      }
      const hasExisting = (r: { docKey: string; currency: string }) =>
        taken.has(`${patientOf.get(r.docKey)}\u0000${r.currency}`);
      const createdById = batch.confirmedById as string;
      const toCreate = pending.filter(
        (r) => patientOf.has(r.docKey) && !hasExisting(r),
      );
      if (toCreate.length > 0) {
        await tx.openingBalance.createMany({
          skipDuplicates: true,
          data: toCreate.map((r) => ({
            tenantId,
            locationId: batch.locationId,
            patientId: patientOf.get(r.docKey) as string,
            importBatchId: batch.id,
            currency: r.currency,
            amount: r.amount,
            asOfDate: r.asOfDate ?? new Date(`${today}T00:00:00.000Z`),
            asOfDateApproximate: r.asOfDate === null,
            concept: r.concept ?? DEFAULT_BALANCE_CONCEPT,
            sourceRows: r.sourceRows,
            createdById,
          })),
        });
      }
      const ids = pending.map((r) => r.id);
      const outcomes = pending.map((r) =>
        patientOf.has(r.docKey)
          ? hasExisting(r)
            ? 'SKIPPED'
            : 'CREATED'
          : ambiguousKeys.has(r.docKey)
            ? 'FAILED'
            : 'SKIPPED',
      );
      const patientIds = pending.map((r) => patientOf.get(r.docKey) ?? null);
      await tx.$executeRaw`
        UPDATE "patient_import_balance_rows" r
           SET "outcome" = v.outcome::"PatientImportRowOutcome",
               "patientId" = v.patient_id,
               "processedAt" = timezone('UTC', now())
          FROM (SELECT unnest(${ids}::uuid[]) AS id,
                       unnest(${outcomes}::text[]) AS outcome,
                       unnest(${patientIds}::uuid[]) AS patient_id) v
         WHERE r."id" = v.id`;
      const ambiguous = outcomes.filter((o) => o === 'FAILED').length;
      const existing = pending.filter(
        (r) => patientOf.has(r.docKey) && hasExisting(r),
      ).length;
      const result = {
        processed: pending.length,
        created: toCreate.length,
        skipped: pending.length - toCreate.length - ambiguous - existing,
        ambiguous,
        existing,
      };
      await tx.patientImportBatch.update({
        where: { id: batch.id },
        data: {
          balanceProcessedRows: { increment: result.processed },
          balanceCreatedCount: { increment: result.created },
          balanceSkippedCount: { increment: result.skipped },
          balanceAmbiguousCount: { increment: result.ambiguous },
          balanceExistingCount: { increment: result.existing },
        },
      });
      return result;
    }, CHUNK_TX);
  }

  /** Saldos migrados VIVOS del lote por moneda: lo que de verdad se importó. */
  async importedBalanceTotals(
    batchId: string,
  ): Promise<ImportedBalanceTotal[]> {
    return (
      (await this.importedBalanceTotalsByBatch([batchId])).get(batchId) ?? []
    );
  }

  /** Lo mismo para varios lotes (el historial), en UNA consulta. */
  async importedBalanceTotalsByBatch(
    batchIds: string[],
  ): Promise<Map<string, ImportedBalanceTotal[]>> {
    const out = new Map<string, ImportedBalanceTotal[]>();
    if (batchIds.length === 0) return out;
    const tenantId = this.tenantId();
    const rows = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<(ImportedBalanceTotal & { batchId: string })[]>`
        SELECT "importBatchId" AS "batchId", "currency", count(*)::int AS "count",
               (sum("amount") * 100)::bigint::float8 AS "cents"
          FROM "opening_balances"
         WHERE "tenantId" = ${tenantId}::uuid
           AND "importBatchId" = ANY(${batchIds}::uuid[])
           AND "voidedAt" IS NULL
         GROUP BY "importBatchId", "currency"
         ORDER BY "importBatchId", "currency"`,
    );
    for (const { batchId, ...total } of rows) {
      const list = out.get(batchId) ?? [];
      list.push(total);
      out.set(batchId, list);
    }
    return out;
  }

  /** DX-517-bis: el texto propio de cada moneda de la clínica (vacío = el código). */
  async currencyTexts(): Promise<CurrencyTexts> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: this.tenantId() },
      select: { currencyTexts: true },
    });
    return tenant ? readCurrencyTexts(tenant.currencyTexts) : NO_CURRENCY_TEXTS;
  }

  /**
   * Monedas admitidas: el catálogo `currencies` (global, sin RLS), el mismo
   * que valida planes y abonos (DX-042).
   */
  async currencyCodes(): Promise<string[]> {
    const rows = await this.prisma.currency.findMany({
      select: { code: true },
      orderBy: { code: 'asc' },
    });
    return rows.map((r) => r.code);
  }

  /** Zona de la sede del lote: decide el «hoy» de los saldos sin fecha. */
  async locationTimeZone(locationId: string): Promise<string> {
    const tenantId = this.tenantId();
    const zoneOf = await this.prisma.runWithTenant((tx) =>
      resolveLocationTimeZones(tx, tenantId, [locationId]),
    );
    return zoneOf(locationId);
  }

  async listBatches(
    take: number,
    skip: number,
  ): Promise<{ items: BatchRow[]; total: number }> {
    return this.prisma.runWithTenant(async (tx) => {
      const where = {
        status: { notIn: ['VALIDATED', 'EXPIRED'] as PatientImportStatus[] },
      };
      const [items, total] = await Promise.all([
        tx.patientImportBatch.findMany({
          where,
          omit: WITHOUT_ISSUES,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take,
          skip,
        }),
        tx.patientImportBatch.count({ where }),
      ]);
      return { items, total };
    });
  }

  /**
   * Nombres de los usuarios (tabla global `users`) con su nombre visible en
   * esta clínica (SEC-015-bis): la membresía va con RLS, dentro del tenant.
   */
  async userNames(ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const tenantId = this.tenantId();
    const users = await this.prisma.runWithTenant((tx) =>
      tx.user.findMany({
        where: { id: { in: unique } },
        select: { id: true, ...staffNameSelect(tenantId) },
      }),
    );
    return new Map(users.map((u) => [u.id, staffDisplayName(u)]));
  }

  /**
   * Confirma un lote VALIDATED: pasa a QUEUED con el modo elegido y encola
   * el trabajo en la MISMA transacción (outbox). Un lote caducado NO se toca
   * aquí (la transacción se desharía con el error): se devuelve `expired` y
   * quien llama lo caduca en la suya.
   */
  async confirm(
    id: string,
    input: {
      mode: PatientImportDuplicateMode;
      confirmedById: string;
      validatedAfter: Date;
      enqueue: (tx: Tx) => Promise<void>;
    },
  ): Promise<ConfirmResult | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const locked = await tx.$queryRaw<
        { status: PatientImportStatus; createdAt: Date }[]
      >`
        SELECT "status", "createdAt" FROM "patient_import_batches"
         WHERE "id" = ${id}::uuid FOR UPDATE`;
      if (locked.length === 0) return null;
      const { status, createdAt } = locked[0];
      if (status === 'VALIDATED' && createdAt < input.validatedAfter) {
        return { kind: 'expired' as const };
      }
      if (status !== 'VALIDATED') throw new BatchStateError(status);
      const batch = await tx.patientImportBatch.update({
        where: { id },
        omit: WITHOUT_ISSUES,
        data: {
          status: 'QUEUED',
          duplicateMode: input.mode,
          confirmedById: input.confirmedById,
          confirmedAt: new Date(),
        },
      });
      await input.enqueue(tx);
      return { kind: 'confirmed' as const, batch };
    });
  }

  /** ¿Hay otro lote de la clínica en cola o en curso? */
  async activeBatchId(): Promise<string | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const active = await tx.patientImportBatch.findFirst({
        where: { status: { in: ['QUEUED', 'RUNNING'] } },
        select: { id: true },
      });
      return active?.id ?? null;
    });
  }

  /** QUEUED → RUNNING. Devuelve el lote si hay trabajo que hacer. */
  async start(id: string): Promise<BatchRow | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.$queryRaw<{ status: PatientImportStatus }[]>`
        SELECT "status" FROM "patient_import_batches" WHERE "id" = ${id}::uuid FOR UPDATE`;
      const status = rows[0]?.status;
      if (status !== 'QUEUED' && status !== 'RUNNING') return null;
      return tx.patientImportBatch.update({
        where: { id },
        omit: WITHOUT_ISSUES,
        data:
          status === 'QUEUED'
            ? { status: 'RUNNING', startedAt: new Date() }
            : {},
      });
    });
  }

  async clinicDefaultChannel(): Promise<ContactChannel> {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({
      where: { id: this.tenantId() },
      select: { defaultContactChannel: true },
    });
    return tenant.defaultContactChannel;
  }

  /**
   * Procesa el siguiente bloque de filas PENDING del lote en SU transacción
   * (nunca una transacción por todo el fichero: cada bloque bloquea solo sus
   * filas y libera al confirmar). Idempotente: una fila ya procesada no
   * vuelve a salir. Un fallo PASAJERO (BD, conexión, interbloqueo) sube y lo
   * reintenta la cola; cualquier otro se reintenta fila a fila y la fila que
   * siga fallando queda FAILED: el resto del lote sigue.
   */
  async processChunk(
    batch: Pick<
      PatientImportBatch,
      'id' | 'duplicateMode' | 'confirmedById' | 'locationId'
    >,
    size: number,
    channel: ContactChannel,
  ): Promise<ChunkResult> {
    const pending = await this.prisma.runWithTenant((tx) =>
      tx.patientImportRow.findMany({
        where: { batchId: batch.id, outcome: 'PENDING' },
        orderBy: { rowNumber: 'asc' },
        take: size,
        select: { id: true, rowNumber: true, data: true },
      }),
    );
    if (pending.length === 0) return { ...EMPTY_RESULT };
    try {
      return await this.prisma.runWithTenant(
        (tx) => this.applyRows(tx, batch, pending, channel),
        CHUNK_TX,
      );
    } catch (chunkError) {
      if (
        isTransientError(chunkError) ||
        chunkError instanceof BatchNotRunningError
      ) {
        throw chunkError;
      }
      const total: ChunkResult = { ...EMPTY_RESULT };
      for (const row of pending) {
        let one: ChunkResult;
        try {
          one = await this.prisma.runWithTenant(
            (tx) => this.applyRows(tx, batch, [row], channel),
            CHUNK_TX,
          );
        } catch (rowError) {
          if (
            isTransientError(rowError) ||
            rowError instanceof BatchNotRunningError
          ) {
            throw rowError;
          }
          one = await this.failRow(batch.id, row.id);
        }
        total.processed += one.processed;
        total.created += one.created;
        total.updated += one.updated;
        total.skipped += one.skipped;
        total.failed += one.failed;
      }
      return total;
    }
  }

  /**
   * Al empezar CADA transacción que escribe del bloque: el lote sigue
   * RUNNING, bajo `FOR SHARE` hasta el COMMIT. El deshacer toma el lote
   * `FOR UPDATE`, así que los dos se serializan: un bloque en vuelo espera a
   * que el deshacer confirme y entonces ve UNDONE, o el deshacer espera al
   * bloque y ve sus pacientes (revisión 2026-10-23, I4).
   */
  private async assertRunning(tx: Tx, batchId: string): Promise<void> {
    const rows = await tx.$queryRaw<{ status: PatientImportStatus }[]>`
      SELECT "status" FROM "patient_import_batches"
       WHERE "id" = ${batchId}::uuid FOR SHARE`;
    const status = rows[0]?.status ?? null;
    if (status !== 'RUNNING') throw new BatchNotRunningError(status);
  }

  /** La fila no se pudo importar por un error suyo: FAILED y se sigue. */
  private async failRow(batchId: string, rowId: string): Promise<ChunkResult> {
    return this.prisma.runWithTenant(async (tx) => {
      await this.assertRunning(tx, batchId);
      const n = await tx.patientImportRow.updateMany({
        where: { id: rowId, outcome: 'PENDING' },
        data: {
          outcome: 'FAILED',
          data: Prisma.DbNull,
          processedAt: new Date(),
        },
      });
      const result = { ...EMPTY_RESULT, processed: n.count, failed: n.count };
      await this.bumpCounters(tx, batchId, result);
      return result;
    });
  }

  private async applyRows(
    tx: Tx,
    batch: Pick<
      PatientImportBatch,
      'id' | 'duplicateMode' | 'confirmedById' | 'locationId'
    >,
    rows: { id: string; rowNumber: number; data: Prisma.JsonValue }[],
    channel: ContactChannel,
  ): Promise<ChunkResult> {
    const tenantId = this.tenantId();
    await this.assertRunning(tx, batch.id);
    const items = rows
      .filter((r) => r.data !== null)
      .map((r) => ({ ...r, data: importRowDataFromJson(r.data) }));
    // Candado por documento normalizado (el mismo del alta manual): un alta
    // a la vez con «1.111.111» y la importación con «1111111» se serializan.
    await lockPatientDocs(
      tx,
      tenantId,
      items.map((i) => i.data.docNumber),
    );
    const keys = [...new Set(items.map((r) => docKey(r.data.docNumber)))];
    // Los pacientes que YA existen, bloqueados: rellenar sus vacíos no
    // compite con una edición a la vez.
    const existing = keys.length
      ? await tx.$queryRaw<
          (FillablePatient & {
            id: string;
            documentType: DocumentType;
            docKey: string;
          })[]
        >(patientsToFillByDocSql(tenantId, keys))
      : [];
    const byKey = new Map(existing.map((p) => [p.docKey, p]));
    const outcomes: {
      id: string;
      outcome: string;
      patientId: string | null;
      filled: string | null;
    }[] = [];
    const fresh: typeof items = [];

    for (const item of items) {
      const match = byKey.get(docKey(item.data.docNumber));
      if (!match) {
        fresh.push(item);
        continue;
      }
      // Otro tipo con el mismo número (creado tras el dry-run): no se toca.
      const sameType = match.documentType === item.data.docType;
      if (!sameType || batch.duplicateMode !== 'FILL_EMPTY') {
        outcomes.push({
          id: item.id,
          outcome: 'SKIPPED',
          patientId: sameType ? match.id : null,
          filled: null,
        });
        continue;
      }
      const filled = fillEmpty(match, item.data);
      if (Object.keys(filled).length === 0) {
        outcomes.push({
          id: item.id,
          outcome: 'SKIPPED',
          patientId: match.id,
          filled: null,
        });
        continue;
      }
      await tx.patient.update({
        where: { id: match.id },
        data: patchOf(filled),
      });
      outcomes.push({
        id: item.id,
        outcome: 'FILLED',
        patientId: match.id,
        filled: JSON.stringify(filled),
      });
    }

    if (fresh.length > 0) {
      const now = new Date();
      // ON CONFLICT DO NOTHING (patients_tenant_doc_key): dos filas del mismo
      // documento en el bloque (no debería: el dry-run las quita) crean uno.
      // DX-224: el E.164 en el mismo INSERT, con el prefijo de la sede del lote.
      const batchRegion = await defaultPhoneRegionIn(tx, batch.locationId);
      const created = await tx.patient.createManyAndReturn({
        skipDuplicates: true,
        select: { id: true, docNumber: true },
        data: fresh.map((r) => ({
          ...importedPatientData(r.data, {
            tenantId,
            importBatchId: batch.id,
            contactChannel: channel,
            createdById: batch.confirmedById,
            now,
          }),
          phoneE164: storedPhoneE164(r.data.phone, batchRegion),
        })),
      });
      const idByDoc = new Map(created.map((p) => [p.docNumber, p.id]));
      const used = new Set<string>();
      for (const r of fresh) {
        const patientId = idByDoc.get(r.data.docNumber);
        if (patientId && !used.has(patientId)) {
          used.add(patientId);
          outcomes.push({
            id: r.id,
            outcome: 'CREATED',
            patientId,
            filled: null,
          });
        } else {
          outcomes.push({
            id: r.id,
            outcome: 'SKIPPED',
            patientId: null,
            filled: null,
          });
        }
      }
    }
    // Filas sin datos (no debería haber: se vacían al procesarlas).
    for (const r of rows.filter((x) => x.data === null)) {
      outcomes.push({
        id: r.id,
        outcome: 'SKIPPED',
        patientId: null,
        filled: null,
      });
    }

    // DX-224: el E.164 de los teléfonos que acaban de entrar o se rellenaron,
    // con el prefijo de la sede del lote.
    const touched = outcomes.flatMap((o) =>
      (o.outcome === 'CREATED' || o.outcome === 'FILLED') && o.patientId
        ? [o.patientId]
        : [],
    );
    if (touched.length > 0) {
      await reconcilePatientPhoneE164(
        tx,
        touched,
        await defaultPhoneRegionIn(tx, batch.locationId),
      );
    }

    // Solo cuenta lo que de verdad pasó de PENDING a su resultado.
    const done = await tx.$queryRaw<{ outcome: string }[]>`
      UPDATE "patient_import_rows" r
         SET "outcome" = v.outcome::"PatientImportRowOutcome",
             "patientId" = v.patient_id,
             "filledValues" = v.filled::jsonb,
             "data" = NULL,
             "processedAt" = now()
        FROM (SELECT unnest(${outcomes.map((o) => o.id)}::uuid[]) AS id,
                     unnest(${outcomes.map((o) => o.outcome)}::text[]) AS outcome,
                     unnest(${outcomes.map((o) => o.patientId)}::uuid[]) AS patient_id,
                     unnest(${outcomes.map((o) => o.filled)}::text[]) AS filled) v
       WHERE r."id" = v.id AND r."outcome" = 'PENDING'
      RETURNING v.outcome`;
    const count = (o: string) => done.filter((d) => d.outcome === o).length;
    const result: ChunkResult = {
      processed: done.length,
      created: count('CREATED'),
      updated: count('FILLED'),
      skipped: count('SKIPPED'),
      failed: 0,
    };
    await this.bumpCounters(tx, batch.id, result);
    return result;
  }

  private async bumpCounters(
    tx: Tx,
    batchId: string,
    r: ChunkResult,
  ): Promise<void> {
    if (r.processed === 0) return;
    await tx.patientImportBatch.update({
      where: { id: batchId },
      data: {
        processedRows: { increment: r.processed },
        createdCount: { increment: r.created },
        updatedCount: { increment: r.updated },
        skippedCount: { increment: r.skipped },
        failedCount: { increment: r.failed },
      },
    });
  }

  async finish(id: string, status: 'COMPLETED' | 'FAILED'): Promise<void> {
    await this.prisma.runWithTenant(async (tx) => {
      if (status === 'FAILED') {
        // Lo que quedó sin procesar ya no se importará: fuera sus datos.
        await tx.patientImportRow.updateMany({
          where: { batchId: id, outcome: 'PENDING' },
          data: { data: Prisma.DbNull },
        });
      }
      await tx.patientImportBatch.updateMany({
        where: { id, status: { in: ['QUEUED', 'RUNNING'] } },
        data: { status, finishedAt: new Date() },
      });
    });
  }

  /**
   * Columnas que apuntan a `patients.id`, leídas del catálogo (`pg_constraint`)
   * una vez por proceso: una tabla nueva con FK a pacientes bloquea el
   * deshacer sin tocar este código. Excluye `UNDO_IGNORED_TABLES`.
   */
  patientReferences(): Promise<PatientReference[]> {
    this.references ??= this.prisma.$queryRaw<PatientReference[]>`
      SELECT cl.relname AS "table", a.attname AS "column"
        FROM pg_constraint c
        JOIN pg_class cl ON cl.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = 'public'
        CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS k(con, conf)
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.con
        JOIN pg_attribute fa ON fa.attrelid = c.confrelid AND fa.attnum = k.conf
       WHERE c.contype = 'f'
         AND c.confrelid = 'public.patients'::regclass
         AND fa.attname = 'id'
       ORDER BY 1, 2`.then((rows) =>
      rows.filter((r) => !UNDO_IGNORED_TABLES.has(r.table)),
    );
    return this.references;
  }

  /**
   * Columnas que apuntan a `opening_balances.id` (DX-262), del catálogo, una
   * vez por proceso: hoy `payments.openingBalanceId` (abonos contra el saldo
   * migrado). Una tabla nueva que se le cuelgue bloqueará el deshacer sin
   * tocar este código. `live`: las columnas de retirada que tiene esa tabla
   * (`deletedAt`, `voidedAt`): una fila anulada no bloquea (revisión M4).
   */
  openingBalanceReferences(): Promise<OpeningBalanceReference[]> {
    this.balanceReferences ??= this.prisma.$queryRaw<OpeningBalanceReference[]>`
      SELECT cl.relname AS "table", a.attname AS "column",
             ARRAY(SELECT la.attname::text FROM pg_attribute la
                    WHERE la.attrelid = cl.oid AND NOT la.attisdropped
                      AND la.attname IN ('deletedAt', 'voidedAt')
                    ORDER BY 1) AS "live"
        FROM pg_constraint c
        JOIN pg_class cl ON cl.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = 'public'
        CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS k(con, conf)
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.con
        JOIN pg_attribute fa ON fa.attrelid = c.confrelid AND fa.attnum = k.conf
       WHERE c.contype = 'f'
         AND c.confrelid = 'public.opening_balances'::regclass
         AND fa.attname = 'id'
       ORDER BY 1, 2`;
    return this.balanceReferences;
  }

  /**
   * Los saldos migrados vivos del lote, bloqueados FOR UPDATE (un abono que
   * llega a la vez espera y después ve el saldo retirado: 404). Se niega
   * (`UndoBlockedError` con `balances`) si alguno tiene abonos VIVOS.
   */
  private async lockUndoableBalances(
    tx: Tx,
    batchId: string,
    references: OpeningBalanceReference[],
  ): Promise<{ id: string; currency: string; cents: number }[]> {
    const tenantId = this.tenantId();
    const balances = await tx.$queryRaw<
      { id: string; currency: string; cents: number }[]
    >`
      SELECT "id", "currency", ("amount" * 100)::bigint::float8 AS "cents"
        FROM "opening_balances"
       WHERE "tenantId" = ${tenantId}::uuid AND "importBatchId" = ${batchId}::uuid
         AND "voidedAt" IS NULL
       ORDER BY "id"
       FOR UPDATE`;
    const ids = balances.map((b) => b.id);
    if (ids.length > 0 && references.length > 0) {
      const checks = references.map((ref) => {
        const live = ref.live.map(
          (col) => Prisma.sql`AND ${Prisma.raw(quoteIdent(col))} IS NULL`,
        );
        return Prisma.sql`SELECT ${Prisma.raw(quoteIdent(ref.column))}::uuid AS id
                            FROM ${Prisma.raw(quoteIdent(ref.table))}
                           WHERE ${Prisma.raw(quoteIdent(ref.column))} = ANY(${ids}::uuid[])
                           ${
                             // DX-569: una tabla sin columna de retirada
                             // (payment_links) bloquea con cualquier fila;
                             // `join([])` lanza.
                             live.length > 0
                               ? Prisma.join(live, ' ', '', '')
                               : Prisma.empty
                           }`;
      });
      const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(DISTINCT id)::int AS n FROM (${Prisma.join(checks, ' UNION ALL ')}) a`;
      if (n > 0) throw new UndoBlockedError(0, n);
    }
    return balances;
  }

  /**
   * Retira (en blando, hora UTC de la BD) esos saldos del lote, antes que
   * los pacientes (el refresco de cartera de cada sentencia ya los ve fuera),
   * por sentencias de 1.000, y suma lo retirado al lote (cuántos y cuánto por
   * moneda: la auditoría dice lo que se hizo, revisión M5).
   */
  private async retireBalances(
    tx: Tx,
    batchId: string,
    undoneById: string,
    balances: { id: string; currency: string; cents: number }[],
  ): Promise<void> {
    if (balances.length === 0) return;
    const tenantId = this.tenantId();
    const ids = balances.map((b) => b.id);
    for (let i = 0; i < ids.length; i += UNDO_CHUNK) {
      await tx.$executeRaw`
        UPDATE "opening_balances"
           SET "voidedAt" = timezone('UTC', now()), "voidedById" = ${undoneById}::uuid
         WHERE "tenantId" = ${tenantId}::uuid
           AND "id" = ANY(${ids.slice(i, i + UNDO_CHUNK)}::uuid[])`;
    }
    const before = await tx.patientImportBatch.findUniqueOrThrow({
      where: { id: batchId },
      select: { balanceUndoneCount: true, balanceUndoneTotals: true },
    });
    await tx.patientImportBatch.update({
      where: { id: batchId },
      data: {
        balanceUndoneCount: (before.balanceUndoneCount ?? 0) + balances.length,
        balanceUndoneTotals: totalsByCurrency([
          ...((before.balanceUndoneTotals ?? []) as unknown as CurrencyTotal[]),
          ...balances.map((b) => ({ currency: b.currency, cents: b.cents })),
        ]) as unknown as Prisma.InputJsonArray,
      },
    });
  }

  /**
   * Deshacer SOLO los saldos migrados del lote (DX-262, revisión C1), aunque
   * sus pacientes ya tengan citas o historia: el lote sigue importado. Se
   * niega si algún saldo tiene abonos vivos.
   */
  async undoBalances(
    id: string,
    undoneById: string,
  ): Promise<{ undoneBalances: number }> {
    const references = await this.openingBalanceReferences();
    return this.prisma.runWithTenant(async (tx) => {
      await customPlansForLargeArrays(tx);
      const status = await this.lockStatus(tx, id);
      if (status === null) throw new BatchStateError('EXPIRED');
      if (status !== 'COMPLETED' && status !== 'FAILED')
        throw new BatchStateError(status);
      const balances = await this.lockUndoableBalances(tx, id, references);
      await this.retireBalances(tx, id, undoneById, balances);
      return { undoneBalances: balances.length };
    }, LONG_TX);
  }

  /**
   * «Deshacer lote»: retira en blando los pacientes que CREÓ el lote y
   * revierte lo que rellenó en los existentes (solo los campos que siguen con
   * el valor del lote). Se niega si alguno de los creados aparece en
   * CUALQUIER tabla que apunte a pacientes (citas, historia, planes, pagos,
   * documentos, consentimientos…). Una transacción que bloquea solo las
   * filas del lote.
   */
  async undo(id: string, undoneById: string): Promise<UndoResult> {
    const tenantId = this.tenantId();
    const references = await this.patientReferences();
    const balanceReferences = await this.openingBalanceReferences();
    return this.prisma.runWithTenant(async (tx) => {
      await customPlansForLargeArrays(tx);
      const locked = await tx.$queryRaw<{ status: PatientImportStatus }[]>`
        SELECT "status" FROM "patient_import_batches" WHERE "id" = ${id}::uuid FOR UPDATE`;
      if (locked.length === 0) throw new BatchStateError('EXPIRED');
      const { status } = locked[0];
      if (status !== 'COMPLETED' && status !== 'FAILED')
        throw new BatchStateError(status);

      // DX-262: primero los saldos (un abono vivo lo niega con su motivo).
      const balances = await this.lockUndoableBalances(
        tx,
        id,
        balanceReferences,
      );
      // DX-263: las citas del lote que siguen programadas, bloqueadas antes
      // de mirar la actividad de los pacientes (ninguna cambia a la vez).
      const appointments = await this.lockUntouchedAppointments(tx, id);

      const created = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "patients"
         WHERE "tenantId" = ${tenantId}::uuid AND "import_batch_id" = ${id}::uuid
           AND "deletedAt" IS NULL
         ORDER BY "id"
         FOR UPDATE`;
      const ids = created.map((p) => p.id);
      if (ids.length > 0) {
        // DX-294: los ids van UNA vez (CTE), no un array por tabla: con
        // 10.000 pacientes y ~32 tablas eran 320.000 uuids en el bind y
        // ~160 ms de planificación (la selectividad de cada elemento por
        // tabla), segundos con la máquina cargada; así, ~15 ms.
        const checks = references.map((ref) =>
          ref.table === 'appointments' && ref.column === 'patientId'
            ? // DX-263: las citas que importó ESTE lote y siguen programadas
              // se retiran con él: no son actividad. Una que cambió de
              // estado (confirmada, atendida…) sí lo es.
              Prisma.sql`SELECT "patientId" AS id FROM "appointments"
                          WHERE "patientId" IN (SELECT id FROM batch_patients)
                            AND NOT ("import_batch_id" IS NOT DISTINCT FROM ${id}::uuid
                                     AND "status" = 'SCHEDULED' AND "deletedAt" IS NULL)`
            : Prisma.sql`SELECT ${Prisma.raw(quoteIdent(ref.column))}::uuid AS id
                           FROM ${Prisma.raw(quoteIdent(ref.table))}
                          WHERE ${Prisma.raw(quoteIdent(ref.column))} IN (SELECT id FROM batch_patients)`,
        );
        // DX-262: un saldo migrado de OTRO lote también es actividad (los
        // del propio lote se retiran con él).
        checks.push(Prisma.sql`SELECT "patientId" AS id FROM "opening_balances"
                                WHERE "tenantId" = ${tenantId}::uuid
                                  AND "patientId" IN (SELECT id FROM batch_patients)
                                  AND "importBatchId" <> ${id}::uuid
                                  AND "voidedAt" IS NULL`);
        const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
          WITH batch_patients AS MATERIALIZED (SELECT unnest(${ids}::uuid[]) AS id)
          SELECT count(DISTINCT id)::int AS n FROM (${Prisma.join(checks, ' UNION ALL ')}) a`;
        if (n > 0) throw new UndoBlockedError(n);
      }

      await this.retireBalances(tx, id, undoneById, balances);
      await this.retireAppointments(tx, id, appointments);
      for (let i = 0; i < ids.length; i += UNDO_CHUNK) {
        await tx.$executeRaw`
          UPDATE "patients"
             SET "deletedAt" = timezone('UTC', now()), "updatedAt" = timezone('UTC', now())
           WHERE "tenantId" = ${tenantId}::uuid AND "id" = ANY(${ids.slice(i, i + UNDO_CHUNK)}::uuid[])`;
      }

      const filledRows = await tx.patientImportRow.findMany({
        where: { batchId: id, outcome: 'FILLED' },
        select: { patientId: true, filledValues: true },
      });
      let undoneFilled = 0;
      for (let i = 0; i < filledRows.length; i += UNDO_CHUNK) {
        const slice = filledRows.slice(i, i + UNDO_CHUNK);
        const patientIds = slice.map((r) => r.patientId as string);
        const patients = await tx.$queryRaw<
          (FillablePatient & { id: string })[]
        >`
          SELECT "id", "birthDate", "sex", "phone", "email", "address", "occupation",
                 "emergencyContactName", "emergencyContactPhone", "notes"
            FROM "patients"
           WHERE "tenantId" = ${tenantId}::uuid AND "id" = ANY(${patientIds}::uuid[])
             AND "deletedAt" IS NULL
           ORDER BY "id"
           FOR UPDATE`;
        const byId = new Map(patients.map((p) => [p.id, p]));
        for (const row of slice) {
          const patient = byId.get(row.patientId as string);
          if (!patient) continue;
          const fields = fieldsToRevert(
            patient,
            row.filledValues as FilledValues,
          );
          if (fields.length === 0) continue;
          await tx.patient.update({
            where: { id: patient.id },
            data: revertPatch(fields),
          });
          undoneFilled += 1;
        }
      }

      await tx.patientImportBatch.update({
        where: { id },
        data: {
          status: 'UNDONE',
          undoneAt: new Date(),
          undoneById,
          undoneCreated: ids.length,
          undoneFilled,
        },
      });
      return {
        undoneCreated: ids.length,
        undoneFilled,
        undoneBalances: balances.length,
        undoneAppointments: appointments.length,
      };
    }, LONG_TX);
  }

  // -------------------------------------------------------------------------
  // Hoja de citas (DX-263)
  // -------------------------------------------------------------------------

  /** Sedes activas y tipos de cita activos de la clínica (resolver por nombre). */
  async appointmentCatalog(): Promise<AppointmentCatalog> {
    return this.prisma.runWithTenant(async (tx) => {
      const [locations, types] = await Promise.all([
        tx.location.findMany({
          where: { deletedAt: null, isActive: true },
          select: { id: true, name: true, timeZone: true },
          orderBy: { name: 'asc' },
        }),
        tx.appointmentType.findMany({
          where: { deletedAt: null, active: true },
          select: { id: true, name: true, durationMinutes: true },
          orderBy: { name: 'asc' },
        }),
      ]);
      return { locations, types };
    });
  }

  /**
   * Profesionales del equipo VIVOS de la clínica por su email (en minúsculas):
   * email → id de usuario. Un email que no es de nadie del equipo no sale
   * (nunca se asigna la cita a otro profesional). Rol y sedes los comprueba
   * la regla de agendar.
   */
  async staffByEmail(emails: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(emails)];
    if (unique.length === 0) return new Map();
    const tenantId = this.tenantId();
    const rows = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<{ userId: string; email: string }[]>`
        SELECT m."userId", lower(u."email") AS "email"
          FROM "clinic_memberships" m
          JOIN "users" u ON u."id" = m."userId"
         WHERE m."tenantId" = ${tenantId}::uuid
           AND m."deletedAt" IS NULL
           AND u."deletedAt" IS NULL
           AND lower(u."email") = ANY(${unique}::text[])`,
    );
    return new Map(rows.map((r) => [r.email, r.userId]));
  }

  /**
   * Pacientes de las citas por su clave de documento: los vivos de la clínica
   * (uno = su id; varios = AMBIGUOUS) y, si no está en la clínica, los que
   * creará el archivo de pacientes del lote (IN_FILE, sin id todavía).
   */
  async appointmentPatients(
    batchId: string,
    keys: string[],
  ): Promise<Map<string, { id: string } | 'AMBIGUOUS' | 'IN_FILE'>> {
    const out = new Map<string, { id: string } | 'AMBIGUOUS' | 'IN_FILE'>();
    if (keys.length === 0) return out;
    const tenantId = this.tenantId();
    const [patients, inFile] = await this.prisma.runWithTenant(
      (tx) =>
        Promise.all([
          tx.$queryRaw<{ id: string; docKey: string; n: number }[]>(
            balancePatientsByDocSql(tenantId, keys),
          ),
          tx.$queryRaw<{ docKey: string }[]>(
            knownDocsInFileSql(tenantId, batchId, keys),
          ),
        ]),
      LONG_TX,
    );
    for (const r of inFile) out.set(r.docKey, 'IN_FILE');
    for (const p of patients) {
      out.set(p.docKey, p.n > 1 ? 'AMBIGUOUS' : { id: p.id });
    }
    return out;
  }

  /** Festivos vivos de esas sedes (DX-316), por sede. */
  async locationHolidays(
    locationIds: string[],
  ): Promise<Map<string, { date: string; recurring: boolean }[]>> {
    const out = new Map<string, { date: string; recurring: boolean }[]>();
    const ids = [...new Set(locationIds)];
    if (ids.length === 0) return out;
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.locationHoliday.findMany({
        where: { locationId: { in: ids }, deletedAt: null },
        select: { locationId: true, date: true, recurring: true },
      }),
    );
    for (const r of rows) {
      const list = out.get(r.locationId) ?? [];
      list.push({
        date: r.date.toISOString().slice(0, 10),
        recurring: r.recurring,
      });
      out.set(r.locationId, list);
    }
    return out;
  }

  /**
   * Guarda (o reemplaza) la hoja de citas de un lote VALIDATED. `null` si el
   * lote no es de la clínica; `BatchStateError` si ya no está VALIDATED.
   */
  async saveAppointments(
    batchId: string,
    input: NewAppointmentSheet,
  ): Promise<BatchRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const status = await this.lockStatus(tx, batchId);
      if (status === null) return null;
      if (status !== 'VALIDATED') throw new BatchStateError(status);
      await this.deletePreparedAppointments(tx, batchId);
      for (let i = 0; i < input.prepared.length; i += INSERT_CHUNK) {
        await tx.patientImportAppointmentRow.createMany({
          data: input.prepared.slice(i, i + INSERT_CHUNK).map((a) => ({
            tenantId,
            batchId,
            rowNumber: a.rowNumber,
            docKey: a.docKey,
            providerId: a.providerId,
            locationId: a.locationId,
            appointmentTypeId: a.appointmentTypeId,
            start: a.start,
            end: a.end,
            reason: a.reason,
          })),
        });
      }
      return tx.patientImportBatch.update({
        where: { id: batchId },
        omit: WITHOUT_ISSUES,
        data: {
          appointmentFileName: input.fileName,
          appointmentFileSha256: input.fileSha256,
          appointmentFileFormat: input.fileFormat,
          appointmentFileSizeBytes: input.fileSizeBytes,
          appointmentTotalRows: input.totalRows,
          appointmentErrorRows: input.errorRows,
          appointmentPreparedRows: input.prepared.length,
          appointmentIssues: input.issues as unknown as Prisma.InputJsonArray,
        },
      });
    }, LONG_TX);
  }

  /** Quita la hoja de citas de un lote VALIDATED (`null` si no es de la clínica). */
  async clearAppointments(batchId: string): Promise<BatchRow | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const status = await this.lockStatus(tx, batchId);
      if (status === null) return null;
      if (status !== 'VALIDATED') throw new BatchStateError(status);
      await this.deletePreparedAppointments(tx, batchId);
      return tx.patientImportBatch.update({
        where: { id: batchId },
        omit: WITHOUT_ISSUES,
        data: {
          appointmentFileName: null,
          appointmentFileSha256: null,
          appointmentFileFormat: null,
          appointmentFileSizeBytes: null,
          appointmentTotalRows: 0,
          appointmentErrorRows: 0,
          appointmentPreparedRows: 0,
          appointmentIssues: [],
        },
      });
    });
  }

  /** Citas preparadas de un dry-run que se reemplaza o se quita. */
  private async deletePreparedAppointments(
    tx: Tx,
    batchId: string,
  ): Promise<void> {
    // Housekeeping (allowlist en no-hard-delete.ts): datos del fichero de un
    // dry-run sin confirmar; nunca crearon una cita.
    // eslint-disable-next-line no-restricted-syntax -- citas preparadas de un dry-run reemplazado
    await tx.patientImportAppointmentRow.deleteMany({
      where: { batchId, outcome: 'PENDING' },
    });
  }

  /** Las siguientes citas preparadas PENDING del lote, en orden de fila. */
  async pendingAppointmentRows(
    batchId: string,
    size: number,
  ): Promise<PendingAppointmentRow[]> {
    return this.prisma.runWithTenant((tx) =>
      tx.patientImportAppointmentRow.findMany({
        where: { batchId, outcome: 'PENDING' },
        orderBy: { rowNumber: 'asc' },
        take: size,
        select: {
          id: true,
          rowNumber: true,
          docKey: true,
          providerId: true,
          locationId: true,
          appointmentTypeId: true,
          start: true,
          end: true,
          reason: true,
        },
      }),
    );
  }

  /**
   * El paciente de una cita al importarla: el vivo de la clínica con esa
   * clave (ya creado por el lote o anterior). Ninguno o varios: null.
   */
  async patientForAppointment(key: string): Promise<string | null> {
    const tenantId = this.tenantId();
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.$queryRaw<{ id: string; docKey: string; n: number }[]>(
        balancePatientsByDocSql(tenantId, [key]),
      ),
    );
    return rows.length === 1 && rows[0].n === 1 ? rows[0].id : null;
  }

  /**
   * La cita que ESTE lote ya creó para esa fila (un intento anterior del
   * trabajo la creó y murió antes de marcar la fila): idempotencia.
   */
  async importedAppointmentFor(
    batchId: string,
    row: { patientId: string; providerId: string; start: Date },
  ): Promise<string | null> {
    const found = await this.prisma.runWithTenant((tx) =>
      tx.appointment.findFirst({
        where: {
          importBatchId: batchId,
          patientId: row.patientId,
          providerId: row.providerId,
          start: row.start,
          deletedAt: null,
        },
        select: { id: true },
      }),
    );
    return found?.id ?? null;
  }

  /**
   * Marca el resultado de una cita preparada (con el lote RUNNING, como los
   * bloques de pacientes) y suma sus contadores; un rechazo añade su motivo
   * a los errores de la hoja de citas.
   */
  async markAppointmentRow(
    batchId: string,
    rowId: string,
    result:
      | { outcome: 'CREATED'; appointmentId: string }
      | { outcome: 'FAILED'; issue: RowIssue },
  ): Promise<void> {
    await this.prisma.runWithTenant(async (tx) => {
      await this.assertRunning(tx, batchId);
      const n = await tx.patientImportAppointmentRow.updateMany({
        where: { id: rowId, outcome: 'PENDING' },
        data: {
          outcome: result.outcome,
          appointmentId:
            result.outcome === 'CREATED' ? result.appointmentId : null,
          processedAt: new Date(),
        },
      });
      if (n.count === 0) return;
      if (result.outcome === 'FAILED') {
        await tx.$executeRaw`
          UPDATE "patient_import_batches"
             SET "appointmentIssues" = "appointmentIssues" || ${JSON.stringify([result.issue])}::jsonb
           WHERE "id" = ${batchId}::uuid`;
      }
      await tx.patientImportBatch.update({
        where: { id: batchId },
        data: {
          appointmentProcessedRows: { increment: 1 },
          ...(result.outcome === 'CREATED'
            ? { appointmentCreatedCount: { increment: 1 } }
            : { appointmentFailedCount: { increment: 1 } }),
        },
      });
    });
  }

  /**
   * Citas del lote que siguen como se importaron (SCHEDULED y vivas),
   * bloqueadas FOR UPDATE: recepción no puede confirmarlas ni moverlas a la
   * vez. Las que cambiaron de estado (confirmadas, atendidas, canceladas…)
   * no salen: se quedan.
   */
  private async lockUntouchedAppointments(
    tx: Tx,
    batchId: string,
  ): Promise<string[]> {
    const tenantId = this.tenantId();
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "appointments"
       WHERE "tenantId" = ${tenantId}::uuid AND "import_batch_id" = ${batchId}::uuid
         AND "deletedAt" IS NULL AND "status" = 'SCHEDULED'
       ORDER BY "id"
       FOR UPDATE`;
    return rows.map((r) => r.id);
  }

  /** Retira en blando esas citas del lote y suma cuántas al lote. */
  private async retireAppointments(
    tx: Tx,
    batchId: string,
    ids: string[],
  ): Promise<void> {
    if (ids.length === 0) return;
    const tenantId = this.tenantId();
    for (let i = 0; i < ids.length; i += UNDO_CHUNK) {
      await tx.$executeRaw`
        UPDATE "appointments"
           SET "deletedAt" = timezone('UTC', now()), "updatedAt" = timezone('UTC', now())
         WHERE "tenantId" = ${tenantId}::uuid
           AND "id" = ANY(${ids.slice(i, i + UNDO_CHUNK)}::uuid[])
           AND "status" = 'SCHEDULED' AND "deletedAt" IS NULL`;
    }
    const before = await tx.patientImportBatch.findUniqueOrThrow({
      where: { id: batchId },
      select: { appointmentUndoneCount: true },
    });
    await tx.patientImportBatch.update({
      where: { id: batchId },
      data: {
        appointmentUndoneCount:
          (before.appointmentUndoneCount ?? 0) + ids.length,
      },
    });
  }

  /**
   * Retira SOLO las citas del lote que siguen programadas, aunque sus
   * pacientes ya tengan actividad: el lote sigue importado (como «Retirar
   * saldos migrados»).
   */
  async undoAppointments(id: string): Promise<{ undoneAppointments: number }> {
    return this.prisma.runWithTenant(async (tx) => {
      await customPlansForLargeArrays(tx);
      const status = await this.lockStatus(tx, id);
      if (status === null) throw new BatchStateError('EXPIRED');
      if (status !== 'COMPLETED' && status !== 'FAILED')
        throw new BatchStateError(status);
      const ids = await this.lockUntouchedAppointments(tx, id);
      await this.retireAppointments(tx, id, ids);
      return { undoneAppointments: ids.length };
    }, LONG_TX);
  }

  /** Citas vivas del lote (lo importado de verdad). */
  async liveImportedAppointments(
    batchIds: string[],
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (batchIds.length === 0) return out;
    const tenantId = this.tenantId();
    const rows = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<{ batchId: string; n: number }[]>`
        SELECT "import_batch_id" AS "batchId", count(*)::int AS "n"
          FROM "appointments"
         WHERE "tenantId" = ${tenantId}::uuid
           AND "import_batch_id" = ANY(${batchIds}::uuid[])
           AND "deletedAt" IS NULL AND "status" = 'SCHEDULED'
         GROUP BY "import_batch_id"`,
    );
    for (const r of rows) out.set(r.batchId, r.n);
    return out;
  }

  /**
   * Activa los recordatorios automáticos de las citas del lote (DX-128):
   * desde ahora el barrido las mira como a las demás. Idempotente (la
   * primera activación se conserva). `null` si el lote no es de la clínica.
   */
  async enableAppointmentReminders(
    id: string,
    actorId: string,
  ): Promise<BatchRow | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const status = await this.lockStatus(tx, id);
      if (status === null) return null;
      if (status !== 'COMPLETED' && status !== 'FAILED')
        throw new BatchStateError(status);
      await tx.patientImportBatch.updateMany({
        where: { id, appointmentRemindersEnabledAt: null },
        data: {
          appointmentRemindersEnabledAt: new Date(),
          appointmentRemindersEnabledById: actorId,
        },
      });
      return tx.patientImportBatch.findFirst({
        where: { id },
        omit: WITHOUT_ISSUES,
      });
    });
  }
}
