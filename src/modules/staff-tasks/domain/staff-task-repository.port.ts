import type { ClinicRole } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import type {
  StaffTaskAssignee,
  StaffTaskDueFilter,
  StaffTaskPriorityCode,
  StaffTaskStatusCode,
} from './staff-task-rules';

export const STAFF_TASK_REPOSITORY = Symbol('STAFF_TASK_REPOSITORY');

/** Una tarea tal como la leen la bandeja, la ficha y el detalle. */
export interface StaffTaskRow {
  id: string;
  locationId: string;
  locationName: string;
  title: string;
  assigneeUserId: string | null;
  assigneeName: string | null;
  assigneeRole: ClinicRole | null;
  /** AAAA-MM-DD en la zona de la sede, o null. */
  dueOn: string | null;
  /** Hoy en la zona de la sede (para «vencida» y «vence hoy»). */
  today: string;
  priority: StaffTaskPriorityCode;
  patientId: string | null;
  patientName: string | null;
  appointmentId: string | null;
  appointmentStart: Date | null;
  status: StaffTaskStatusCode;
  /** DX-171: null en la tarea «Detractor» que abre la encuesta (sin autor). */
  createdById: string | null;
  createdByName: string | null;
  fromSurvey: boolean;
  /** DX-575: la abrió el asistente de WhatsApp. */
  fromAssistant: boolean;
  /** A qué número contestar y qué escribió (solo del asistente). */
  contactPhone: string | null;
  contactMessage: string | null;
  createdAt: Date;
  doneAt: Date | null;
  doneById: string | null;
  doneByName: string | null;
  suppressedAt: Date | null;
  notesCount: number;
}

export interface StaffTaskNoteRow {
  id: string;
  body: string;
  authorId: string;
  authorName: string | null;
  createdAt: Date;
}

/** Lo que el caso de uso mira bajo el bloqueo (FOR UPDATE) antes de escribir. */
export interface LockedStaffTask {
  id: string;
  locationId: string;
  status: StaffTaskStatusCode;
  patientId: string | null;
  suppressedAt: Date | null;
}

/**
 * Alcance de una lectura: las sedes (`undefined` = sin restricción) y «ahora»
 * (el «hoy» de cada sede sale de su zona).
 */
export interface StaffTaskScope {
  locationIds: string[] | undefined;
  now: Date;
}

export interface StaffTaskListFilter {
  status: StaffTaskStatusCode;
  /** «Mías»: asignadas a esta persona o a su rol (sin persona). */
  mine?: { userId: string; role: ClinicRole };
  due?: StaffTaskDueFilter;
  assigneeUserId?: string;
  assigneeRole?: ClinicRole;
  patientId?: string;
  appointmentId?: string;
}

export interface StaffTaskPage {
  rows: StaffTaskRow[];
  total: number;
}

export interface CreateStaffTaskRepoInput {
  locationId: string;
  title: string;
  assignee: StaffTaskAssignee;
  dueOn: string | null;
  priority: StaffTaskPriorityCode;
  patientId: string | null;
  appointmentId: string | null;
  createdById: string;
}

export interface UpdateStaffTaskPatch {
  title?: string;
  assignee?: StaffTaskAssignee;
  dueOn?: string | null;
  priority?: StaffTaskPriorityCode;
}

export interface StaffTaskAssigneeOption {
  userId: string;
  fullName: string;
  role: ClinicRole;
}

export interface StaffTaskCount {
  open: number;
  overdue: number;
}

export interface StaffTaskRepository {
  locationExists(locationId: string): Promise<boolean>;
  /** Cita viva de la clínica con su paciente (vivo) y su sede, o null. */
  appointmentRef(
    appointmentId: string,
  ): Promise<{ patientId: string; locationId: string } | null>;
  /** Paciente vivo (no archivado ni fusionado) de la clínica. */
  patientVisible(patientId: string): Promise<boolean>;
  /** Miembro activo de la clínica que puede trabajar en la sede (DX-089). */
  isEligibleAssignee(userId: string, locationId: string): Promise<boolean>;
  /** Miembros activos que pueden trabajar en la sede (o en alguna, sin sede). */
  assignees(locationId: string | null): Promise<StaffTaskAssigneeOption[]>;
  /** Sede en la que se escribe sin una pedida (la de la cabecera o la primera). */
  defaultLocationId(): Promise<string>;
  create(
    input: CreateStaffTaskRepoInput,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<StaffTaskRow>;
  /** La tarea si es visible (sin paciente, o con el paciente vivo), o null. */
  findVisible(id: string, now: Date): Promise<StaffTaskRow | null>;
  notes(id: string): Promise<StaffTaskNoteRow[]>;
  list(
    scope: StaffTaskScope,
    filter: StaffTaskListFilter,
    page: { page: number; pageSize: number },
  ): Promise<StaffTaskPage>;
  countMine(
    scope: StaffTaskScope,
    actor: { userId: string; role: ClinicRole },
  ): Promise<StaffTaskCount>;
  /** Citas con tareas abiertas cuyo inicio cae en [from, to). */
  appointmentFlags(
    scope: StaffTaskScope,
    range: { from: Date; to: Date },
  ): Promise<{ appointmentId: string; open: number }[]>;
  update(
    id: string,
    patch: UpdateStaffTaskPatch,
    decide: (locked: LockedStaffTask) => void,
    changedFields: string[],
    audit: AuditRequestContext,
    now: Date,
  ): Promise<StaffTaskRow | null>;
  addNote(
    id: string,
    body: string,
    decide: (locked: LockedStaffTask) => void,
    audit: AuditRequestContext,
  ): Promise<StaffTaskNoteRow | null>;
  setStatus(
    id: string,
    to: StaffTaskStatusCode,
    decide: (locked: LockedStaffTask) => void,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<StaffTaskRow | null>;
}
