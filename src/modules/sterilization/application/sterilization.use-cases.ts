import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { locationNotAllowed } from '../../../shared/tenancy/location-access';
import {
  checkPeriodDays,
  civilDateIn,
  parseCivilDate,
} from '../../../shared/time/civil-day';
import {
  CORRECTION_REASON_MAX,
  LOAD_CONTENTS_MAX,
  LOAD_PROGRAM_MAX,
  PACKAGE_DESCRIPTION_MAX,
  REJECTION_REASON_MAX,
  START_FUTURE_TOLERANCE_MS,
  STERILIZATION_CODES,
  STERILIZATION_MESSAGES,
  STERILIZER_NAME_MAX,
  STERILIZER_NUMBER_MAX,
  STERILIZER_TEXT_MAX,
  affectedWindow,
  autoRejectionReason,
  biFrequency,
  biMaxDaysValid,
  biResultDecision,
  cleanLine,
  cleanOptionalLine,
  cleanText,
  counterForNextLoad,
  defaultExpiresOn,
  expiresOnValid,
  isExpired,
  parseSterilizationCode,
  rejectDecision,
  releaseDecision,
  sterilizationCode,
  type AffectedWindow,
  type Clean,
  type Decision,
  type SterilizationBiCode,
  type SterilizationBiReading,
  type SterilizationCheckCode,
  type SterilizationLoadStatusCode,
} from '../domain/sterilization-rules';
import {
  STERILIZATION_REPOSITORY,
  type AffectedRow,
  type LoadRow,
  type LocationInfo,
  type PackageUseRow,
  type SterilizationRepository,
  type SterilizerRow,
  type UpdateSterilizerPatch,
} from '../domain/sterilization-repository.port';

export const STERILIZATION_DEFAULT_PAGE_SIZE = 25;
export const STERILIZATION_MAX_PAGE_SIZE = 100;
/** Tope del rango de la exportación (una inspección pide meses, no años). */
export const STERILIZATION_EXPORT_MAX_DAYS = 400;
/** Tope de filas de la exportación. */
export const STERILIZATION_EXPORT_MAX_ROWS = 5000;

/** Reloj inyectable (los tests fijan «ahora»). */
export const STERILIZATION_CLOCK = Symbol('STERILIZATION_CLOCK');
export type SterilizationClock = () => Date;

export interface SterilizerView {
  id: string;
  locationId: string;
  locationName: string;
  /** `A<n>`: el código del autoclave en la sede. */
  code: string;
  /** `S<n>-A<n>`: el comienzo de los códigos de sus cargas. */
  codePrefix: string;
  number: number;
  name: string;
  brand: string | null;
  model: string | null;
  serialNumber: string | null;
  active: boolean;
  /** Número que llevará la próxima carga. */
  nextLoadNumber: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface LoadReleaseBlocker {
  code: string;
  message: string;
}

export interface LoadView {
  id: string;
  /** `S<sede>-A<equipo>-<nº>`: el de la etiqueta y el que se escanea. */
  code: string;
  locationId: string;
  locationName: string;
  /** Zona IANA de la sede (para pintar las horas). */
  timeZone: string;
  sterilizerId: string;
  sterilizerName: string;
  sterilizerCode: string;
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
  /** Hoy (en la sede) es posterior al vencimiento. */
  expired: boolean;
  status: SterilizationLoadStatusCode;
  decidedAt: Date | null;
  decidedByName: string | null;
  rejectionReason: string | null;
  /** Responsable: quien la registró. */
  createdById: string;
  createdByName: string | null;
  createdAt: Date;
  /** Paquetes de la carga anotados en citas. */
  usesCount: number;
  /** En cuarentena: si ya se puede liberar y, si no, por qué. */
  releasable: boolean;
  releaseBlocker: LoadReleaseBlocker | null;
}

export interface BiWarningView {
  locationId: string;
  locationName: string;
  /** La sede supera la frecuencia mínima sin un biológico negativo. */
  overdue: boolean;
  lastNegativeAt: Date | null;
  daysWithoutNegative: number | null;
  maxDays: number;
}

export interface LoadList {
  items: LoadView[];
  total: number;
  page: number;
  pageSize: number;
  /** Una por sede consultada con autoclaves activos. */
  biWarnings: BiWarningView[];
}

export interface PackageUseView {
  id: string;
  loadId: string;
  code: string;
  loadNumber: number;
  loadStartedAt: Date;
  loadStatus: SterilizationLoadStatusCode;
  loadBiologicalResult: SterilizationBiCode;
  sterilizerName: string;
  timeZone: string;
  packageDescription: string | null;
  appointmentId: string;
  appointmentStart: Date;
  patientId: string;
  createdById: string;
  createdByName: string | null;
  createdAt: Date;
}

export interface AffectedUseView extends PackageUseView {
  patientName: string;
  patientArchived: boolean;
  patientPhone: string | null;
}

export interface AffectedView {
  load: LoadView;
  window: AffectedWindow;
  patientsCount: number;
  appointmentsCount: number;
  items: AffectedUseView[];
}

export interface CreateSterilizerInput {
  locationId?: string;
  name: string;
  brand?: string | null;
  model?: string | null;
  serialNumber?: string | null;
  nextLoadNumber?: number;
}

export interface UpdateSterilizerInput {
  name?: string;
  brand?: string | null;
  model?: string | null;
  serialNumber?: string | null;
  active?: boolean;
  nextLoadNumber?: number;
}

export interface CreateLoadInput {
  sterilizerId: string;
  startedAt: string;
  program: string;
  durationMinutes: number;
  temperatureC: number;
  pressureBar?: number | null;
  physicalResult: SterilizationCheckCode;
  chemicalResult: SterilizationCheckCode;
  biologicalResult?: 'NOT_RUN' | 'PENDING';
  containsImplants?: boolean;
  packageCount: number;
  contents: string;
  expiresOn?: string | null;
}

export interface LoadListQuery {
  locationId?: string;
  sterilizerId?: string;
  status?: SterilizationLoadStatusCode;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export interface SterilizationExport {
  location: LocationInfo;
  from: string;
  to: string;
  items: LoadView[];
  biWarning: BiWarningView | null;
  generatedAt: Date;
}

export interface ExportQuery {
  locationId?: string;
  from: string;
  to: string;
  sterilizerId?: string;
}

function whole(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isInteger(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

function unwrap<T>(clean: Clean<T>): T {
  if (!clean.ok) throw new BadRequestException(clean.message);
  return clean.value;
}

function coded(
  kind: 'conflict' | 'bad-request' | 'not-found',
  code: string,
  message: string,
): Error {
  const body = { code, message };
  if (kind === 'conflict') {
    return new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      ...body,
    });
  }
  if (kind === 'not-found') {
    return new NotFoundException({
      statusCode: 404,
      error: 'Not Found',
      ...body,
    });
  }
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    ...body,
  });
}

function failDecision(decision: Decision): void {
  if (!decision.ok) throw coded('conflict', decision.code, decision.message);
}

export function toSterilizerView(row: SterilizerRow): SterilizerView {
  return {
    id: row.id,
    locationId: row.locationId,
    locationName: row.locationName,
    code: `A${row.number}`,
    codePrefix: `S${row.sedeNumber}-A${row.number}`,
    number: row.number,
    name: row.name,
    brand: row.brand,
    model: row.model,
    serialNumber: row.serialNumber,
    active: row.active,
    nextLoadNumber: row.lastLoadNumber + 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toLoadView(row: LoadRow): LoadView {
  const blocker =
    row.status === 'QUARANTINE' ? releaseDecision(row) : { ok: true as const };
  return {
    id: row.id,
    code: sterilizationCode({
      sede: row.sedeNumber,
      sterilizer: row.sterilizerNumber,
      loadNumber: row.loadNumber,
    }),
    locationId: row.locationId,
    locationName: row.locationName,
    timeZone: row.timeZone,
    sterilizerId: row.sterilizerId,
    sterilizerName: row.sterilizerName,
    sterilizerCode: `A${row.sterilizerNumber}`,
    loadNumber: row.loadNumber,
    startedAt: row.startedAt,
    program: row.program,
    durationMinutes: Number(row.durationMinutes),
    temperatureC: Number(row.temperatureC),
    pressureBar: row.pressureBar === null ? null : Number(row.pressureBar),
    physicalResult: row.physicalResult,
    chemicalResult: row.chemicalResult,
    biologicalResult: row.biologicalResult,
    biologicalResultAt: row.biologicalResultAt,
    biologicalResultByName: row.biologicalResultByName,
    containsImplants: row.containsImplants,
    packageCount: row.packageCount,
    contents: row.contents,
    expiresOn: row.expiresOn,
    expired: isExpired(row.expiresOn, row.today),
    status: row.status,
    decidedAt: row.decidedAt,
    decidedByName: row.decidedByName,
    rejectionReason: row.rejectionReason,
    createdById: row.createdById,
    createdByName: row.createdByName,
    createdAt: row.createdAt,
    usesCount: row.usesCount,
    releasable: row.status === 'QUARANTINE' && blocker.ok,
    releaseBlocker:
      row.status === 'QUARANTINE' && !blocker.ok
        ? { code: blocker.code, message: blocker.message }
        : null,
  };
}

export function toUseView(row: PackageUseRow): PackageUseView {
  return {
    id: row.id,
    loadId: row.loadId,
    code: sterilizationCode({
      sede: row.sedeNumber,
      sterilizer: row.sterilizerNumber,
      loadNumber: row.loadNumber,
    }),
    loadNumber: row.loadNumber,
    loadStartedAt: row.loadStartedAt,
    loadStatus: row.loadStatus,
    loadBiologicalResult: row.loadBiologicalResult,
    sterilizerName: row.sterilizerName,
    timeZone: row.timeZone,
    packageDescription: row.packageDescription,
    appointmentId: row.appointmentId,
    appointmentStart: row.appointmentStart,
    patientId: row.patientId,
    createdById: row.createdById,
    createdByName: row.createdByName,
    createdAt: row.createdAt,
  };
}

function toAffectedView(row: AffectedRow): AffectedUseView {
  return {
    ...toUseView(row),
    patientName: row.patientName,
    patientArchived: row.patientArchived,
    patientPhone: row.patientPhone,
  };
}

/**
 * DX-192 · Libro de esterilización: autoclaves por sede, cargas (registro,
 * liberación, rechazo e indicador biológico), paquetes usados en citas, la
 * lista de afectados por un biológico positivo y la exportación del libro.
 *
 * Sedes (DX-089): las lecturas van a la sede pedida (403 si no es del
 * usuario), a la de la cabecera o a las permitidas; las escrituras por id,
 * a la sede de la fila (403). Un código de etiqueta de otra sede o de otra
 * clínica es 404 (no se dice que exista).
 */
@Injectable()
export class SterilizationUseCases {
  constructor(
    @Inject(STERILIZATION_REPOSITORY)
    private readonly repo: SterilizationRepository,
    private readonly tenantContext: TenantContextService,
    @Inject(STERILIZATION_CLOCK) private readonly clock: SterilizationClock,
  ) {}

  // --- Sedes -----------------------------------------------------------------

  private async assertLocation(locationId: string): Promise<void> {
    this.tenantContext.assertLocationAllowed(locationId);
    if (!(await this.repo.locationExists(locationId))) {
      throw locationNotAllowed();
    }
  }

  private async scope(
    locationId: string | undefined,
  ): Promise<string[] | undefined> {
    if (locationId) {
      await this.assertLocation(locationId);
      return [locationId];
    }
    return this.tenantContext.scopeLocationIds();
  }

  /** ¿Puede el usuario ver esta sede en esta petición? (sin lanzar). */
  private sedeVisible(locationId: string): boolean {
    const header = this.tenantContext.getLocationId();
    if (header && header !== locationId) return false;
    const allowed = this.tenantContext.getAllowedLocationIds();
    return allowed === 'ALL' || allowed.includes(locationId);
  }

  // --- Ajuste ------------------------------------------------------------------

  async getSettings(): Promise<{ biologicalIndicatorMaxDays: number }> {
    return { biologicalIndicatorMaxDays: await this.repo.biMaxDays() };
  }

  async updateSettings(
    days: number,
    audit: AuditRequestContext,
  ): Promise<{ biologicalIndicatorMaxDays: number }> {
    if (!biMaxDaysValid(days)) {
      throw new BadRequestException(STERILIZATION_MESSAGES.biMaxDays);
    }
    return {
      biologicalIndicatorMaxDays: await this.repo.setBiMaxDays(days, audit),
    };
  }

  // --- Autoclaves ------------------------------------------------------------

  async listSterilizers(query: {
    locationId?: string;
    includeInactive?: boolean;
  }): Promise<SterilizerView[]> {
    const rows = await this.repo.listSterilizers(
      await this.scope(query.locationId),
      query.includeInactive ?? false,
    );
    return rows.map(toSterilizerView);
  }

  async createSterilizer(
    input: CreateSterilizerInput,
    audit: AuditRequestContext,
  ): Promise<SterilizerView> {
    const name = unwrap(
      cleanLine(input.name, STERILIZER_NAME_MAX, STERILIZATION_MESSAGES.name),
    );
    const text = (v: string | null | undefined) =>
      unwrap(
        cleanOptionalLine(v, STERILIZER_TEXT_MAX, STERILIZATION_MESSAGES.text),
      );
    const brand = text(input.brand);
    const model = text(input.model);
    const serialNumber = text(input.serialNumber);
    const lastLoadNumber = counterForNextLoad(input.nextLoadNumber ?? 1, 0);
    if (lastLoadNumber === null) {
      throw new BadRequestException(STERILIZATION_MESSAGES.nextLoadNumber);
    }
    let locationId = input.locationId;
    if (locationId) {
      await this.assertLocation(locationId);
    } else {
      locationId = await this.repo.defaultLocationId();
    }
    const existing = await this.repo.listSterilizers([locationId], true);
    if (existing.length >= STERILIZER_NUMBER_MAX) {
      throw coded(
        'conflict',
        STERILIZATION_CODES.sterilizerLimit,
        STERILIZATION_MESSAGES.sterilizerLimit,
      );
    }
    const row = await this.repo.createSterilizer(
      { locationId, name, brand, model, serialNumber, lastLoadNumber },
      audit,
    );
    return toSterilizerView(row);
  }

  async updateSterilizer(
    id: string,
    input: UpdateSterilizerInput,
    audit: AuditRequestContext,
  ): Promise<SterilizerView> {
    const patch: UpdateSterilizerPatch = {};
    if (input.name !== undefined) {
      patch.name = unwrap(
        cleanLine(input.name, STERILIZER_NAME_MAX, STERILIZATION_MESSAGES.name),
      );
    }
    for (const key of ['brand', 'model', 'serialNumber'] as const) {
      if (input[key] !== undefined) {
        patch[key] = unwrap(
          cleanOptionalLine(
            input[key],
            STERILIZER_TEXT_MAX,
            STERILIZATION_MESSAGES.text,
          ),
        );
      }
    }
    if (input.active !== undefined) patch.active = input.active;
    if (Object.keys(patch).length === 0 && input.nextLoadNumber === undefined) {
      throw new BadRequestException(STERILIZATION_MESSAGES.nothingToChange);
    }
    const row = await this.repo.updateSterilizer(
      id,
      patch,
      (locked) => {
        this.tenantContext.assertRecordLocationAllowed(locked.locationId);
        if (input.nextLoadNumber !== undefined) {
          const counter = counterForNextLoad(
            input.nextLoadNumber,
            locked.lastLoadNumber,
          );
          if (counter === null) {
            throw new BadRequestException(
              STERILIZATION_MESSAGES.nextLoadNumber,
            );
          }
          patch.lastLoadNumber = counter;
        }
      },
      audit,
    );
    if (!row) {
      throw coded(
        'not-found',
        STERILIZATION_CODES.sterilizerNotFound,
        STERILIZATION_MESSAGES.sterilizerNotFound,
      );
    }
    return toSterilizerView(row);
  }

  // --- Cargas ----------------------------------------------------------------

  private loadNotFound(): Error {
    return coded(
      'not-found',
      STERILIZATION_CODES.loadNotFound,
      STERILIZATION_MESSAGES.loadNotFound,
    );
  }

  private async biWarnings(
    locationIds: string[] | undefined,
  ): Promise<BiWarningView[]> {
    const [maxDays, rows] = await Promise.all([
      this.repo.biMaxDays(),
      this.repo.biFrequency(locationIds),
    ]);
    const now = this.clock();
    return rows.map((r) => ({
      locationId: r.locationId,
      locationName: r.locationName,
      ...biFrequency({
        maxDays,
        now,
        lastNegativeAt: r.lastNegativeAt,
        firstLoadAt: r.firstLoadAt,
      }),
    }));
  }

  async listLoads(query: LoadListQuery): Promise<LoadList> {
    const page = whole(query.page, 1, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = whole(
      query.pageSize,
      STERILIZATION_DEFAULT_PAGE_SIZE,
      1,
      STERILIZATION_MAX_PAGE_SIZE,
    );
    const range = this.range(query.from, query.to, false);
    const locationIds = await this.scope(query.locationId);
    const { rows, total } = await this.repo.listLoads(
      {
        locationIds,
        ...range,
        ...(query.sterilizerId ? { sterilizerId: query.sterilizerId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      { page, pageSize },
      this.clock(),
    );
    return {
      items: rows.map(toLoadView),
      total,
      page,
      pageSize,
      biWarnings: await this.biWarnings(locationIds),
    };
  }

  private range(
    from: string | undefined,
    to: string | undefined,
    required: boolean,
  ): { from?: string; to?: string } {
    if (!from && !to && !required) return {};
    const f = from ? parseCivilDate(from) : null;
    const t = to ? parseCivilDate(to) : null;
    if ((from && !f) || (to && !t) || (required && (!f || !t))) {
      throw new BadRequestException(STERILIZATION_MESSAGES.range);
    }
    if (f && t) {
      const check = checkPeriodDays(f, t);
      if (!check.ok || check.days > STERILIZATION_EXPORT_MAX_DAYS) {
        throw new BadRequestException(STERILIZATION_MESSAGES.range);
      }
    }
    return { ...(f ? { from: f } : {}), ...(t ? { to: t } : {}) };
  }

  async getLoad(id: string): Promise<LoadView> {
    const row = await this.repo.findLoad(id, this.clock());
    if (!row) throw this.loadNotFound();
    this.tenantContext.assertRecordLocationAllowed(row.locationId);
    return toLoadView(row);
  }

  /**
   * Resuelve un código escrito o escaneado (`S1-A1-125`) en la sede que la
   * petición puede ver (la de la cabecera o las permitidas) o en `onlyIn`.
   * Otra sede u otra clínica: 404, igual que un código que no existe.
   */
  private async loadByCode(
    raw: string,
    onlyIn: string | null,
  ): Promise<LoadRow> {
    const parts = parseSterilizationCode(raw);
    if (!parts) {
      throw coded(
        'bad-request',
        STERILIZATION_CODES.codeInvalid,
        STERILIZATION_MESSAGES.codeInvalid,
      );
    }
    const notFound = coded(
      'not-found',
      STERILIZATION_CODES.loadNotFound,
      STERILIZATION_MESSAGES.codeNotFound,
    );
    const locationId = await this.repo.locationIdBySedeNumber(parts.sede);
    if (
      !locationId ||
      (onlyIn !== null && locationId !== onlyIn) ||
      (onlyIn === null && !this.sedeVisible(locationId))
    ) {
      throw notFound;
    }
    const row = await this.repo.findLoadByCode(
      locationId,
      parts.sterilizer,
      parts.loadNumber,
      this.clock(),
    );
    if (!row) throw notFound;
    return row;
  }

  async getLoadByCode(code: string): Promise<LoadView> {
    return toLoadView(await this.loadByCode(code, null));
  }

  async createLoad(
    input: CreateLoadInput,
    audit: AuditRequestContext,
  ): Promise<LoadView> {
    const program = unwrap(
      cleanLine(
        input.program,
        LOAD_PROGRAM_MAX,
        STERILIZATION_MESSAGES.program,
      ),
    );
    const contents = unwrap(
      cleanText(
        input.contents,
        LOAD_CONTENTS_MAX,
        STERILIZATION_MESSAGES.contents,
      ),
    );
    const now = this.clock();
    const startedAt = new Date(input.startedAt);
    if (
      Number.isNaN(startedAt.getTime()) ||
      startedAt.getTime() > now.getTime() + START_FUTURE_TOLERANCE_MS
    ) {
      throw new BadRequestException(STERILIZATION_MESSAGES.startedAtFuture);
    }
    const askedExpiry = input.expiresOn
      ? parseCivilDate(input.expiresOn)
      : null;
    if (input.expiresOn && !askedExpiry) {
      throw new BadRequestException(STERILIZATION_MESSAGES.expiresBeforeStart);
    }
    const checks = {
      physicalResult: input.physicalResult,
      chemicalResult: input.chemicalResult,
    };
    const row = await this.repo.createLoad(
      {
        sterilizerId: input.sterilizerId,
        startedAt,
        program,
        durationMinutes: input.durationMinutes,
        temperatureC: input.temperatureC,
        pressureBar: input.pressureBar ?? null,
        ...checks,
        biologicalResult: input.biologicalResult ?? 'NOT_RUN',
        containsImplants: input.containsImplants ?? false,
        packageCount: input.packageCount,
        contents,
        autoRejectionReason: autoRejectionReason(checks),
      },
      (sterilizer) => {
        this.tenantContext.assertRecordLocationAllowed(sterilizer.locationId);
        if (!sterilizer.active) {
          throw coded(
            'conflict',
            STERILIZATION_CODES.sterilizerInactive,
            STERILIZATION_MESSAGES.sterilizerInactive,
          );
        }
        const startDay = civilDateIn(startedAt, sterilizer.timeZone);
        if (askedExpiry === null) {
          return { expiresOn: defaultExpiresOn(startDay) };
        }
        if (!expiresOnValid(askedExpiry, startDay)) {
          throw new BadRequestException(
            STERILIZATION_MESSAGES.expiresBeforeStart,
          );
        }
        return { expiresOn: askedExpiry };
      },
      audit,
      now,
    );
    if (!row) {
      throw coded(
        'not-found',
        STERILIZATION_CODES.sterilizerNotFound,
        STERILIZATION_MESSAGES.sterilizerNotFound,
      );
    }
    return toLoadView(row);
  }

  async release(id: string, audit: AuditRequestContext): Promise<LoadView> {
    const row = await this.repo.transitionLoad(
      id,
      (locked) => {
        this.tenantContext.assertRecordLocationAllowed(locked.locationId);
        failDecision(releaseDecision(locked));
        return { kind: 'release' };
      },
      audit,
      this.clock(),
    );
    if (!row) throw this.loadNotFound();
    return toLoadView(row);
  }

  async reject(
    id: string,
    reason: string,
    audit: AuditRequestContext,
  ): Promise<LoadView> {
    const text = unwrap(
      cleanText(
        reason,
        REJECTION_REASON_MAX,
        STERILIZATION_MESSAGES.rejectionReason,
      ),
    );
    const row = await this.repo.transitionLoad(
      id,
      (locked) => {
        this.tenantContext.assertRecordLocationAllowed(locked.locationId);
        failDecision(rejectDecision(locked));
        return { kind: 'reject', reason: text };
      },
      audit,
      this.clock(),
    );
    if (!row) throw this.loadNotFound();
    return toLoadView(row);
  }

  async recordBiologicalResult(
    id: string,
    input: { result: SterilizationBiReading; correctionReason?: string | null },
    audit: AuditRequestContext,
  ): Promise<LoadView> {
    const reason =
      input.correctionReason === undefined ||
      input.correctionReason === null ||
      input.correctionReason.trim() === ''
        ? null
        : unwrap(
            cleanLine(
              input.correctionReason,
              CORRECTION_REASON_MAX,
              STERILIZATION_MESSAGES.correctionReason,
            ),
          );
    const row = await this.repo.transitionLoad(
      id,
      (locked) => {
        this.tenantContext.assertRecordLocationAllowed(locked.locationId);
        const decision = biResultDecision(locked, input.result, reason);
        if (!decision.ok) {
          throw coded(decision.kind, decision.code, decision.message);
        }
        return {
          kind: 'biological',
          result: input.result,
          status: decision.status,
          rejectionReason: decision.rejectionReason,
          correction: decision.correction,
          correctionReason: decision.correction ? reason : null,
        };
      },
      audit,
      this.clock(),
    );
    if (!row) throw this.loadNotFound();
    return toLoadView(row);
  }

  /**
   * Afectados por el biológico positivo de una carga: los paquetes usados de
   * esa carga y de las del mismo equipo desde el último negativo hasta el
   * siguiente. Solo ADMIN; cada lectura deja un evento por paciente.
   */
  async affected(
    id: string,
    audit: AuditRequestContext,
  ): Promise<AffectedView> {
    const row = await this.repo.findLoad(id, this.clock());
    if (!row) throw this.loadNotFound();
    this.tenantContext.assertRecordLocationAllowed(row.locationId);
    if (row.biologicalResult !== 'POSITIVE') {
      throw coded(
        'conflict',
        STERILIZATION_CODES.notPositive,
        STERILIZATION_MESSAGES.notPositive,
      );
    }
    const window = affectedWindow(
      row.loadNumber,
      await this.repo.negativeLoadNumbers(row.sterilizerId),
    );
    const rows = await this.repo.affected(row.sterilizerId, window);
    const patientIds = rows.map((r) => r.patientId);
    await this.repo.auditAffectedRead(id, patientIds, audit);
    return {
      load: toLoadView(row),
      window,
      patientsCount: new Set(patientIds).size,
      appointmentsCount: new Set(rows.map((r) => r.appointmentId)).size,
      items: rows.map(toAffectedView),
    };
  }

  // --- Paquetes usados ---------------------------------------------------------

  async registerUse(
    input: {
      appointmentId: string;
      code: string;
      packageDescription?: string | null;
    },
    audit: AuditRequestContext,
  ): Promise<PackageUseView> {
    const packageDescription = unwrap(
      cleanOptionalLine(
        input.packageDescription,
        PACKAGE_DESCRIPTION_MAX,
        STERILIZATION_MESSAGES.packageDescription,
      ),
    );
    if (!parseSterilizationCode(input.code)) {
      throw coded(
        'bad-request',
        STERILIZATION_CODES.codeInvalid,
        STERILIZATION_MESSAGES.codeInvalid,
      );
    }
    const appointment = await this.repo.appointmentRef(input.appointmentId);
    if (!appointment) {
      throw coded(
        'not-found',
        STERILIZATION_CODES.appointmentNotFound,
        STERILIZATION_MESSAGES.appointmentNotFound,
      );
    }
    this.tenantContext.assertRecordLocationAllowed(appointment.locationId);
    if (
      appointment.status === 'CANCELLED' ||
      appointment.status === 'NO_SHOW'
    ) {
      throw coded(
        'conflict',
        STERILIZATION_CODES.appointmentClosed,
        STERILIZATION_MESSAGES.appointmentClosed,
      );
    }
    // El código tiene que ser de una carga de la sede de la cita.
    const load = await this.loadByCode(input.code, appointment.locationId);
    const row = await this.repo.createUse(
      {
        loadId: load.id,
        locationId: load.locationId,
        appointmentId: appointment.id,
        patientId: appointment.patientId,
        packageDescription,
      },
      (locked) => {
        if (locked.status === 'QUARANTINE') {
          throw coded(
            'conflict',
            STERILIZATION_CODES.inQuarantine,
            STERILIZATION_MESSAGES.inQuarantine,
          );
        }
        if (locked.status === 'REJECTED') {
          throw coded(
            'conflict',
            STERILIZATION_CODES.rejected,
            STERILIZATION_MESSAGES.rejected,
          );
        }
        if (isExpired(locked.expiresOn, locked.today)) {
          throw coded(
            'conflict',
            STERILIZATION_CODES.expired,
            STERILIZATION_MESSAGES.expired,
          );
        }
      },
      audit,
    );
    return toUseView(row);
  }

  /**
   * Paquetes usados en una cita o en un paciente (historia clínica de la
   * visita): la regla de la ficha (paciente vivo de la clínica). Queda un
   * VIEW con el paciente.
   */
  async listUses(
    query: { appointmentId?: string; patientId?: string },
    audit: AuditRequestContext,
  ): Promise<{ items: PackageUseView[] }> {
    let patientId: string;
    const params: Record<string, string> = {};
    if (query.appointmentId) {
      const appointment = await this.repo.appointmentRef(query.appointmentId);
      if (
        !appointment ||
        (query.patientId && query.patientId !== appointment.patientId)
      ) {
        throw coded(
          'not-found',
          STERILIZATION_CODES.appointmentNotFound,
          STERILIZATION_MESSAGES.appointmentNotFound,
        );
      }
      patientId = appointment.patientId;
      params.appointmentId = appointment.id;
    } else if (query.patientId) {
      if (!(await this.repo.patientVisible(query.patientId))) {
        throw coded(
          'not-found',
          STERILIZATION_CODES.patientNotFound,
          STERILIZATION_MESSAGES.patientNotFound,
        );
      }
      patientId = query.patientId;
    } else {
      throw new BadRequestException(
        'Indica la cita (appointmentId) o el paciente (patientId).',
      );
    }
    const rows = await this.repo.listUses({
      appointmentId: query.appointmentId,
      patientId,
      locationIds: undefined,
    });
    await this.repo.auditUsesRead(patientId, params, audit);
    return { items: rows.map(toUseView) };
  }

  // --- Exportación -------------------------------------------------------------

  /**
   * Las cargas del libro de UNA sede en un rango de días (para una
   * inspección), en orden cronológico, con el aviso de frecuencia.
   */
  async exportRows(query: ExportQuery): Promise<SterilizationExport> {
    const range = this.range(query.from, query.to, true) as {
      from: string;
      to: string;
    };
    const locationId = query.locationId ?? this.tenantContext.getLocationId();
    if (!locationId) {
      throw coded(
        'bad-request',
        STERILIZATION_CODES.locationRequired,
        STERILIZATION_MESSAGES.locationRequired,
      );
    }
    this.tenantContext.assertLocationAllowed(locationId);
    const location = await this.repo.locationInfo(locationId);
    if (!location) throw locationNotAllowed();
    const { rows, total } = await this.repo.listLoads(
      {
        locationIds: [locationId],
        ...range,
        ...(query.sterilizerId ? { sterilizerId: query.sterilizerId } : {}),
      },
      { page: 1, pageSize: STERILIZATION_EXPORT_MAX_ROWS },
      this.clock(),
    );
    if (total > STERILIZATION_EXPORT_MAX_ROWS) {
      throw new BadRequestException(
        `El rango tiene ${total} cargas: exporta como mucho ${STERILIZATION_EXPORT_MAX_ROWS} (acorta las fechas).`,
      );
    }
    const [warning] = await this.biWarnings([locationId]);
    return {
      location,
      ...range,
      // En la exportación, en orden cronológico (como la planilla).
      items: rows.map(toLoadView).reverse(),
      biWarning: warning ?? null,
      generatedAt: this.clock(),
    };
  }
}
