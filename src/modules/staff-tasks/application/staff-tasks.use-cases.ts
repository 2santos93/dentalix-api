import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { ClinicRole } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { locationNotAllowed } from '../../../shared/tenancy/location-access';
import { parseCivilDate } from '../../../shared/time/civil-day';
import {
  STAFF_TASK_MESSAGES,
  assertTransition,
  cleanNote,
  cleanTitle,
  decideAssignee,
  dueState,
  type StaffTaskDueFilter,
  type StaffTaskPriorityCode,
  type StaffTaskStatusCode,
} from '../domain/staff-task-rules';
import {
  STAFF_TASK_REPOSITORY,
  type LockedStaffTask,
  type StaffTaskAssigneeOption,
  type StaffTaskCount,
  type StaffTaskNoteRow,
  type StaffTaskRepository,
  type StaffTaskRow,
  type StaffTaskScope,
  type UpdateStaffTaskPatch,
} from '../domain/staff-task-repository.port';

export const STAFF_TASK_DEFAULT_PAGE_SIZE = 25;
export const STAFF_TASK_MAX_PAGE_SIZE = 100;
/** Tope del rango de la agenda para los iconos de las citas (una semana larga). */
export const STAFF_TASK_FLAGS_MAX_DAYS = 45;

/** Reloj inyectable (los tests fijan «ahora»). */
export const STAFF_TASKS_CLOCK = Symbol('STAFF_TASKS_CLOCK');
export type StaffTasksClock = () => Date;

export interface StaffTaskActor {
  userId: string;
  role: ClinicRole;
}

/** Una tarea en la respuesta: la fila más su estado de vencimiento. */
export interface StaffTaskView {
  id: string;
  locationId: string;
  locationName: string;
  title: string;
  assigneeUserId: string | null;
  assigneeName: string | null;
  assigneeRole: ClinicRole | null;
  dueOn: string | null;
  dueState: 'none' | 'overdue' | 'today' | 'upcoming';
  priority: StaffTaskPriorityCode;
  patientId: string | null;
  patientName: string | null;
  appointmentId: string | null;
  appointmentStart: Date | null;
  status: StaffTaskStatusCode;
  /** DX-171: null en la tarea que abre la encuesta de satisfacción. */
  createdById: string | null;
  createdByName: string | null;
  /** STAFF = la creó alguien de la clínica; SATISFACTION_SURVEY = un detractor (DX-171); WHATSAPP_ASSISTANT = la pasó el asistente (DX-575). */
  origin: 'STAFF' | 'SATISFACTION_SURVEY' | 'WHATSAPP_ASSISTANT';
  contactPhone: string | null;
  contactMessage: string | null;
  createdAt: Date;
  doneAt: Date | null;
  doneById: string | null;
  doneByName: string | null;
  suppressed: boolean;
  notesCount: number;
}

export interface StaffTaskDetail extends StaffTaskView {
  notes: StaffTaskNoteRow[];
}

export interface StaffTaskList {
  items: StaffTaskView[];
  total: number;
  page: number;
  pageSize: number;
}

export interface StaffTaskListQuery {
  mine?: boolean;
  status?: StaffTaskStatusCode;
  due?: StaffTaskDueFilter;
  assigneeUserId?: string;
  assigneeRole?: ClinicRole;
  locationId?: string;
  patientId?: string;
  appointmentId?: string;
  page?: number;
  pageSize?: number;
}

export interface CreateStaffTaskInput {
  title: string;
  assigneeUserId?: string | null;
  assigneeRole?: ClinicRole | null;
  dueOn?: string | null;
  priority?: StaffTaskPriorityCode;
  locationId?: string;
  patientId?: string | null;
  appointmentId?: string | null;
}

export interface UpdateStaffTaskInput {
  title?: string;
  assigneeUserId?: string | null;
  assigneeRole?: ClinicRole | null;
  dueOn?: string | null;
  priority?: StaffTaskPriorityCode;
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

function dueOrNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value === '') return null;
  const day = parseCivilDate(value);
  if (!day) throw new BadRequestException(STAFF_TASK_MESSAGES.invalidDue);
  return day;
}

export function toView(row: StaffTaskRow): StaffTaskView {
  return {
    id: row.id,
    locationId: row.locationId,
    locationName: row.locationName,
    title: row.title,
    assigneeUserId: row.assigneeUserId,
    assigneeName: row.assigneeName,
    assigneeRole: row.assigneeRole,
    dueOn: row.dueOn,
    dueState: dueState(row.dueOn, row.today),
    priority: row.priority,
    patientId: row.patientId,
    patientName: row.patientName,
    appointmentId: row.appointmentId,
    appointmentStart: row.appointmentStart,
    status: row.status,
    createdById: row.createdById,
    createdByName: row.createdByName,
    origin: row.fromSurvey
      ? 'SATISFACTION_SURVEY'
      : row.fromAssistant
        ? 'WHATSAPP_ASSISTANT'
        : 'STAFF',
    contactPhone: row.contactPhone,
    contactMessage: row.contactMessage,
    createdAt: row.createdAt,
    doneAt: row.doneAt,
    doneById: row.doneById,
    doneByName: row.doneByName,
    suppressed: row.suppressedAt !== null,
    notesCount: row.notesCount,
  };
}

/**
 * DX-201 · Tareas internas: alta (desde la bandeja, la ficha o la cita),
 * bandeja con filtros, contador de la cabecera, hilo de notas, cierre y
 * reapertura. Cada escritura deja su `audit_event` en su transacción (sin el
 * título ni el texto de las notas).
 *
 * Visibilidad: la de la sede (DX-089, la cabecera o las permitidas) y, si la
 * tarea es de un paciente, la de la ficha (paciente vivo de la clínica).
 */
@Injectable()
export class StaffTasksUseCases {
  constructor(
    @Inject(STAFF_TASK_REPOSITORY)
    private readonly repo: StaffTaskRepository,
    private readonly tenantContext: TenantContextService,
    @Inject(STAFF_TASKS_CLOCK) private readonly clock: StaffTasksClock,
  ) {}

  /**
   * Sedes de una lectura: la pedida (403 si no es de las permitidas o no es
   * de esta clínica, la misma respuesta); sin ella, la de la cabecera o las
   * permitidas (todas sin restricción).
   */
  private async scope(locationId: string | undefined): Promise<StaffTaskScope> {
    if (locationId) await this.assertLocation(locationId);
    return {
      locationIds: locationId
        ? [locationId]
        : this.tenantContext.scopeLocationIds(),
      now: this.clock(),
    };
  }

  private async assertLocation(locationId: string): Promise<void> {
    this.tenantContext.assertLocationAllowed(locationId);
    if (!(await this.repo.locationExists(locationId))) {
      throw locationNotAllowed();
    }
  }

  private decideWritable(locked: LockedStaffTask): void {
    this.tenantContext.assertRecordLocationAllowed(locked.locationId);
    if (locked.suppressedAt) {
      throw new ConflictException(STAFF_TASK_MESSAGES.suppressed);
    }
  }

  async list(
    query: StaffTaskListQuery,
    actor: StaffTaskActor,
  ): Promise<StaffTaskList> {
    const page = whole(query.page, 1, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = whole(
      query.pageSize,
      STAFF_TASK_DEFAULT_PAGE_SIZE,
      1,
      STAFF_TASK_MAX_PAGE_SIZE,
    );
    const result = await this.repo.list(
      await this.scope(query.locationId),
      {
        status: query.status ?? 'OPEN',
        ...(query.mine ? { mine: actor } : {}),
        ...(query.due ? { due: query.due } : {}),
        ...(query.assigneeUserId
          ? { assigneeUserId: query.assigneeUserId }
          : {}),
        ...(query.assigneeRole ? { assigneeRole: query.assigneeRole } : {}),
        ...(query.patientId ? { patientId: query.patientId } : {}),
        ...(query.appointmentId ? { appointmentId: query.appointmentId } : {}),
      },
      { page, pageSize },
    );
    return {
      items: result.rows.map(toView),
      total: result.total,
      page,
      pageSize,
    };
  }

  /** Contador de la cabecera: las abiertas mías (a mí o a mi rol) y las vencidas. */
  async countMine(
    query: { locationId?: string },
    actor: StaffTaskActor,
  ): Promise<StaffTaskCount> {
    return this.repo.countMine(await this.scope(query.locationId), actor);
  }

  /** Iconos de la agenda: citas del rango con tareas abiertas. */
  async appointmentFlags(query: {
    from: Date;
    to: Date;
    locationId?: string;
  }): Promise<{ items: { appointmentId: string; open: number }[] }> {
    const span = query.to.getTime() - query.from.getTime();
    if (!(span > 0) || span > STAFF_TASK_FLAGS_MAX_DAYS * 86_400_000) {
      throw new BadRequestException(
        `El rango debe ser positivo y de ${STAFF_TASK_FLAGS_MAX_DAYS} días como máximo.`,
      );
    }
    const items = await this.repo.appointmentFlags(
      await this.scope(query.locationId),
      { from: query.from, to: query.to },
    );
    return { items };
  }

  /** Responsables posibles de una sede (o de la clínica, sin sede). */
  async assignees(query: {
    locationId?: string;
  }): Promise<StaffTaskAssigneeOption[]> {
    if (query.locationId) await this.assertLocation(query.locationId);
    return this.repo.assignees(
      query.locationId ?? this.tenantContext.getLocationId() ?? null,
    );
  }

  async create(
    input: CreateStaffTaskInput,
    actor: StaffTaskActor,
    audit: AuditRequestContext,
  ): Promise<StaffTaskView> {
    const title = cleanTitle(input.title);
    if (!title.ok) throw new BadRequestException(title.message);
    const assignee = decideAssignee(input);
    if (!assignee.ok) throw new BadRequestException(assignee.message);
    const dueOn = dueOrNull(input.dueOn);

    let patientId = input.patientId ?? null;
    const appointmentId = input.appointmentId ?? null;
    let locationId = input.locationId;
    if (appointmentId) {
      const ref = await this.repo.appointmentRef(appointmentId);
      if (!ref) {
        throw new NotFoundException(STAFF_TASK_MESSAGES.appointmentNotFound);
      }
      if (patientId && patientId !== ref.patientId) {
        throw new NotFoundException(STAFF_TASK_MESSAGES.appointmentNotFound);
      }
      if (locationId && locationId !== ref.locationId) {
        throw new BadRequestException(STAFF_TASK_MESSAGES.locationMismatch);
      }
      patientId = ref.patientId;
      // La tarea de una cita es de su sede; la del usuario la tiene que
      // permitir (SEC-014).
      this.tenantContext.assertRecordLocationAllowed(ref.locationId);
      locationId = ref.locationId;
    } else if (patientId && !(await this.repo.patientVisible(patientId))) {
      throw new NotFoundException(STAFF_TASK_MESSAGES.patientNotFound);
    }
    if (locationId) {
      await this.assertLocation(locationId);
    } else {
      locationId = await this.repo.defaultLocationId();
    }

    if (
      assignee.assignee.kind === 'user' &&
      !(await this.repo.isEligibleAssignee(
        assignee.assignee.userId,
        locationId,
      ))
    ) {
      throw new BadRequestException(STAFF_TASK_MESSAGES.assigneeInvalid);
    }

    const row = await this.repo.create(
      {
        locationId,
        title: title.title,
        assignee: assignee.assignee,
        dueOn,
        priority: input.priority ?? 'NORMAL',
        patientId,
        appointmentId,
        createdById: actor.userId,
      },
      audit,
      this.clock(),
    );
    return toView(row);
  }

  async get(id: string): Promise<StaffTaskDetail> {
    const row = await this.repo.findVisible(id, this.clock());
    if (!row) throw new NotFoundException(STAFF_TASK_MESSAGES.notFound);
    this.tenantContext.assertRecordLocationAllowed(row.locationId);
    const notes = await this.repo.notes(id);
    return { ...toView(row), notes };
  }

  async update(
    id: string,
    input: UpdateStaffTaskInput,
    audit: AuditRequestContext,
  ): Promise<StaffTaskView> {
    const patch: UpdateStaffTaskPatch = {};
    const changed: string[] = [];
    if (input.title !== undefined) {
      const title = cleanTitle(input.title);
      if (!title.ok) throw new BadRequestException(title.message);
      patch.title = title.title;
      changed.push('title');
    }
    if (
      input.assigneeUserId !== undefined ||
      input.assigneeRole !== undefined
    ) {
      const assignee = decideAssignee(input);
      if (!assignee.ok) throw new BadRequestException(assignee.message);
      patch.assignee = assignee.assignee;
      changed.push('assignee');
    }
    if (input.dueOn !== undefined) {
      patch.dueOn = dueOrNull(input.dueOn);
      changed.push('dueOn');
    }
    if (input.priority !== undefined) {
      patch.priority = input.priority;
      changed.push('priority');
    }
    if (changed.length === 0) {
      throw new BadRequestException(STAFF_TASK_MESSAGES.nothingToChange);
    }

    const now = this.clock();
    const current = await this.repo.findVisible(id, now);
    if (!current) throw new NotFoundException(STAFF_TASK_MESSAGES.notFound);
    this.tenantContext.assertRecordLocationAllowed(current.locationId);
    if (
      patch.assignee?.kind === 'user' &&
      !(await this.repo.isEligibleAssignee(
        patch.assignee.userId,
        current.locationId,
      ))
    ) {
      throw new BadRequestException(STAFF_TASK_MESSAGES.assigneeInvalid);
    }

    const row = await this.repo.update(
      id,
      patch,
      (locked) => {
        this.decideWritable(locked);
        if (locked.status === 'DONE') {
          throw new ConflictException(STAFF_TASK_MESSAGES.closed);
        }
      },
      changed,
      audit,
      now,
    );
    if (!row) throw new NotFoundException(STAFF_TASK_MESSAGES.notFound);
    return toView(row);
  }

  async addNote(
    id: string,
    body: string,
    audit: AuditRequestContext,
  ): Promise<StaffTaskNoteRow> {
    const note = cleanNote(body);
    if (!note.ok) throw new BadRequestException(note.message);
    const row = await this.repo.addNote(
      id,
      note.body,
      (locked) => this.decideWritable(locked),
      audit,
    );
    if (!row) throw new NotFoundException(STAFF_TASK_MESSAGES.notFound);
    return row;
  }

  /** Cerrar (OPEN → DONE: quién y cuándo) o reabrir (DONE → OPEN). */
  async setStatus(
    id: string,
    to: StaffTaskStatusCode,
    audit: AuditRequestContext,
  ): Promise<StaffTaskView> {
    const row = await this.repo.setStatus(
      id,
      to,
      (locked) => {
        this.decideWritable(locked);
        const transition = assertTransition(locked.status, to);
        if (!transition.ok) throw new ConflictException(transition.message);
      },
      audit,
      this.clock(),
    );
    if (!row) throw new NotFoundException(STAFF_TASK_MESSAGES.notFound);
    return toView(row);
  }
}
