import type { ClinicRole } from '@prisma/client';

/**
 * DX-201 · Tareas internas: las reglas puras (sin BD). Una tarea es un encargo
 * entre el personal con UN responsable (una persona o un rol de la sede),
 * vencimiento opcional (día civil de la sede), prioridad y paciente o cita
 * opcionales. No es historia clínica.
 */

export const STAFF_TASK_STATUSES = ['OPEN', 'DONE'] as const;
export type StaffTaskStatusCode = (typeof STAFF_TASK_STATUSES)[number];

export const STAFF_TASK_PRIORITIES = ['NORMAL', 'HIGH'] as const;
export type StaffTaskPriorityCode = (typeof STAFF_TASK_PRIORITIES)[number];

/** Filtro de vencimiento en el día de la sede de cada tarea. */
export const STAFF_TASK_DUE_FILTERS = [
  'overdue',
  'today',
  'upcoming',
  'none',
] as const;
export type StaffTaskDueFilter = (typeof STAFF_TASK_DUE_FILTERS)[number];

/** Los mismos topes que los CHECK de la migración. */
export const STAFF_TASK_TITLE_MAX = 200;
export const STAFF_TASK_NOTE_MAX = 1000;

/** Lo que muestra una tarea de un paciente con supresión parcial (DX-039). */
export const STAFF_TASK_SUPPRESSED_TITLE =
  'Tarea retirada por la supresión de datos del paciente';

export const STAFF_TASK_MESSAGES = {
  notFound: 'Tarea no encontrada',
  titleRequired: 'Escribe qué hay que hacer.',
  titleTooLong: `El título admite hasta ${STAFF_TASK_TITLE_MAX} caracteres.`,
  assigneeRequired: 'Elige a quién se asigna: una persona o un rol.',
  assigneeBoth: 'Asigna la tarea a una persona o a un rol, no a los dos.',
  assigneeInvalid:
    'El responsable no es un miembro activo de la clínica con acceso a esta sede.',
  invalidDue: 'El vencimiento debe ser una fecha (AAAA-MM-DD).',
  noteRequired: 'Escribe la nota.',
  noteTooLong: `La nota admite hasta ${STAFF_TASK_NOTE_MAX} caracteres.`,
  closed: 'La tarea está cerrada: reábrela para cambiarla.',
  alreadyDone: 'La tarea ya está cerrada.',
  alreadyOpen: 'La tarea ya está abierta.',
  suppressed:
    'La tarea se retiró con la supresión de datos del paciente y ya no admite cambios.',
  appointmentNotFound: 'Cita no encontrada',
  patientNotFound: 'Paciente no encontrado',
  locationMismatch: 'La cita es de otra sede que la indicada.',
  nothingToChange: 'No hay cambios que guardar.',
} as const;

/** El responsable: una persona o un rol (exactamente uno). */
export type StaffTaskAssignee =
  { kind: 'user'; userId: string } | { kind: 'role'; role: ClinicRole };

export type AssigneeDecision =
  { ok: true; assignee: StaffTaskAssignee } | { ok: false; message: string };

/**
 * Del cuerpo de la petición al responsable. `undefined` en los dos = sin
 * responsable (error en el alta); los dos con valor, error.
 */
export function decideAssignee(input: {
  assigneeUserId?: string | null;
  assigneeRole?: ClinicRole | null;
}): AssigneeDecision {
  const user = input.assigneeUserId ?? null;
  const role = input.assigneeRole ?? null;
  if (user && role) {
    return { ok: false, message: STAFF_TASK_MESSAGES.assigneeBoth };
  }
  if (user) return { ok: true, assignee: { kind: 'user', userId: user } };
  if (role) return { ok: true, assignee: { kind: 'role', role } };
  return { ok: false, message: STAFF_TASK_MESSAGES.assigneeRequired };
}

/** Título limpio, o el mensaje del error. */
export function cleanTitle(
  value: string,
): { ok: true; title: string } | { ok: false; message: string } {
  const title = value.trim().replace(/\s+/g, ' ');
  if (title.length === 0) {
    return { ok: false, message: STAFF_TASK_MESSAGES.titleRequired };
  }
  if (title.length > STAFF_TASK_TITLE_MAX) {
    return { ok: false, message: STAFF_TASK_MESSAGES.titleTooLong };
  }
  return { ok: true, title };
}

/** Nota limpia (se conservan los saltos de línea), o el mensaje del error. */
export function cleanNote(
  value: string,
): { ok: true; body: string } | { ok: false; message: string } {
  const body = value.trim();
  if (body.length === 0) {
    return { ok: false, message: STAFF_TASK_MESSAGES.noteRequired };
  }
  if (body.length > STAFF_TASK_NOTE_MAX) {
    return { ok: false, message: STAFF_TASK_MESSAGES.noteTooLong };
  }
  return { ok: true, body };
}

/**
 * ¿Es «mía»? Asignada a mí, o a mi rol (sin persona). El filtro `mine` de la
 * lista y el contador de la cabecera usan la misma regla en SQL.
 */
export function isMine(
  task: { assigneeUserId: string | null; assigneeRole: ClinicRole | null },
  actor: { userId: string; role: ClinicRole },
): boolean {
  if (task.assigneeUserId) return task.assigneeUserId === actor.userId;
  return task.assigneeRole === actor.role;
}

/** Estado del vencimiento respecto al día de la sede (`today`, AAAA-MM-DD). */
export function dueState(
  dueOn: string | null,
  today: string,
): 'none' | 'overdue' | 'today' | 'upcoming' {
  if (!dueOn) return 'none';
  if (dueOn < today) return 'overdue';
  if (dueOn === today) return 'today';
  return 'upcoming';
}

/** Transiciones de estado: cerrar una abierta, reabrir una cerrada. */
export function assertTransition(
  from: StaffTaskStatusCode,
  to: StaffTaskStatusCode,
): { ok: true } | { ok: false; message: string } {
  if (from === to) {
    return {
      ok: false,
      message:
        to === 'DONE'
          ? STAFF_TASK_MESSAGES.alreadyDone
          : STAFF_TASK_MESSAGES.alreadyOpen,
    };
  }
  return { ok: true };
}
