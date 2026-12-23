import { Injectable } from '@nestjs/common';
import { ClinicRole, Prisma } from '@prisma/client';
import {
  membershipDisplayName,
  membershipNameSelect,
  staffDisplayNameSql,
} from '../../../shared/staff/staff-display-name';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import type { AuditEventDraft } from '../../audit/domain/audit-event';
import { writeAuditEvent } from '../../audit/infrastructure/prisma-audit-event.repository';
import type { StaffTaskStatusCode } from '../domain/staff-task-rules';
import type {
  CreateStaffTaskRepoInput,
  LockedStaffTask,
  StaffTaskAssigneeOption,
  StaffTaskCount,
  StaffTaskListFilter,
  StaffTaskNoteRow,
  StaffTaskPage,
  StaffTaskRepository,
  StaffTaskRow,
  StaffTaskScope,
  UpdateStaffTaskPatch,
} from '../domain/staff-task-repository.port';

type Tx = Prisma.TransactionClient;

/** «Ahora» de la BD en UTC (las columnas son TIMESTAMP sin zona, en UTC). */
const NOW = Prisma.sql`pg_catalog.timezone('UTC', pg_catalog.now())`;

/** Día civil AAAA-MM-DD → DATE de Prisma (medianoche UTC). */
const asDate = (day: string | null): Date | null =>
  day ? new Date(`${day}T00:00:00.000Z`) : null;

function rowColumns(tenantId: string, now: Date): Prisma.Sql {
  return Prisma.sql`
    t."id", t."locationId", loc."name" AS "locationName", t."title",
    t."assigneeUserId",
    CASE WHEN t."assigneeUserId" IS NULL THEN NULL
         ELSE ${staffDisplayNameSql(Prisma.sql`au."id"`, Prisma.sql`au."fullName"`, tenantId)} END AS "assigneeName",
    t."assigneeRole"::text AS "assigneeRole",
    to_char(t."dueOn", 'YYYY-MM-DD') AS "dueOn",
    to_char(pg_catalog.timezone(coalesce(loc."timeZone", 'UTC'), ${now}::timestamptz)::date, 'YYYY-MM-DD') AS "today",
    t."priority"::text AS "priority", t."patientId",
    CASE WHEN p."id" IS NULL THEN NULL
         ELSE btrim(p."firstName" || ' ' || coalesce(p."lastName", '')) END AS "patientName",
    t."appointmentId", a."start" AS "appointmentStart",
    t."status"::text AS "status", t."createdById",
    (t."surveyResponseId" IS NOT NULL) AS "fromSurvey",
    (t."whatsappSessionId" IS NOT NULL) AS "fromAssistant",
    t."contactPhone", t."contactMessage",
    ${staffDisplayNameSql(Prisma.sql`cu."id"`, Prisma.sql`cu."fullName"`, tenantId)} AS "createdByName",
    t."createdAt", t."doneAt", t."doneById",
    CASE WHEN t."doneById" IS NULL THEN NULL
         ELSE ${staffDisplayNameSql(Prisma.sql`du."id"`, Prisma.sql`du."fullName"`, tenantId)} END AS "doneByName",
    t."suppressedAt",
    (SELECT count(*)::int FROM "staff_task_notes" n
      WHERE n."tenantId" = t."tenantId" AND n."taskId" = t."id") AS "notesCount"`;
}

/**
 * La tarea visible: de esta clínica y, si es de un paciente, con el paciente
 * vivo (la misma regla que la ficha: archivado o fusionado no se ve).
 */
function visibleFrom(tenantId: string): Prisma.Sql {
  return Prisma.sql`
    FROM "staff_tasks" t
    JOIN "locations" loc ON loc."tenantId" = t."tenantId" AND loc."id" = t."locationId"
    LEFT JOIN "patients" p ON p."tenantId" = t."tenantId" AND p."id" = t."patientId"
    LEFT JOIN "appointments" a ON a."tenantId" = t."tenantId" AND a."id" = t."appointmentId"
    LEFT JOIN "users" au ON au."id" = t."assigneeUserId"
    LEFT JOIN "users" cu ON cu."id" = t."createdById"
    LEFT JOIN "users" du ON du."id" = t."doneById"
    WHERE t."tenantId" = ${tenantId}::uuid
      AND (t."patientId" IS NULL OR p."deletedAt" IS NULL)`;
}

function locationsSql(scope: StaffTaskScope): Prisma.Sql {
  return scope.locationIds
    ? Prisma.sql`AND t."locationId" = ANY(${scope.locationIds}::uuid[])`
    : Prisma.empty;
}

function mineSql(actor: { userId: string; role: ClinicRole }): Prisma.Sql {
  return Prisma.sql`AND (t."assigneeUserId" = ${actor.userId}::uuid
    OR (t."assigneeUserId" IS NULL AND t."assigneeRole" = ${actor.role}::"ClinicRole"))`;
}

/** «Hoy» de la sede de la fila (cada sede tiene su zona). */
const TODAY = (now: Date) =>
  Prisma.sql`pg_catalog.timezone(coalesce(loc."timeZone", 'UTC'), ${now}::timestamptz)::date`;

function userDraft(
  audit: AuditRequestContext,
  event: Pick<
    AuditEventDraft,
    'action' | 'resourceType' | 'resourceId' | 'metadata' | 'patient'
  >,
): AuditEventDraft {
  return {
    tenantId: audit.tenantId,
    locationId: audit.locationId,
    actor: {
      kind: 'user',
      userId: audit.actor.userId,
      role: audit.actor.role,
    },
    requestId: audit.requestId,
    ip: audit.ip,
    userAgent: audit.userAgent,
    ...event,
  };
}

const patientRef = (patientId: string | null) =>
  patientId ? { kind: 'patient' as const, id: patientId } : null;

/**
 * DX-201 · Supresión parcial del paciente (DX-039): sus tareas pierden el
 * título (queda el aviso), el contacto de WhatsApp (DX-575) y su hilo de
 * notas. Lo demás (sede, responsable, fechas, estado) no es dato del paciente
 * y se conserva. En la transacción de la supresión y ANTES de tocar su ficha
 * (se lee su teléfono); la hora la pone la BD (dx_staff_tasks_guard).
 *
 * DX-575: también las que abrió el asistente sin saber de qué paciente eran
 * (teléfono compartido o aún sin ficha) y llevan su número o el de un
 * responsable suyo: lo escrito puede ser sobre él, así que se retira aunque
 * otra ficha comparta el teléfono.
 */
export async function suppressPatientStaffTasksInTx(
  tx: Tx,
  tenantId: string,
  patientId: string,
  title: string,
): Promise<number> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE "staff_tasks" SET
      "title" = ${title},
      "contactPhone" = NULL,
      "contactMessage" = NULL,
      "suppressedAt" = ${NOW},
      "updatedAt" = ${NOW}
     WHERE "tenantId" = ${tenantId}::uuid
       AND "suppressedAt" IS NULL
       AND ("patientId" = ${patientId}::uuid
            OR ("patientId" IS NULL
                AND "whatsappSessionId" IS NOT NULL
                AND "contactPhone" IN (
                  SELECT p."phoneE164" FROM "patients" p
                   WHERE p."tenantId" = ${tenantId}::uuid
                     AND p."id" = ${patientId}::uuid
                  UNION ALL
                  SELECT COALESCE(rp."phoneE164", r."phoneE164")
                    FROM "patient_responsible_parties" r
                    LEFT JOIN "patients" rp
                      ON rp."tenantId" = r."tenantId"
                     AND rp."id" = r."responsiblePatientId"
                   WHERE r."tenantId" = ${tenantId}::uuid
                     AND r."patientId" = ${patientId}::uuid)))
    RETURNING "id"`;
  if (rows.length === 0) return 0;
  // El guardián deja borrar las notas de una tarea ya suprimida.
  await tx.$executeRaw`
    DELETE FROM "staff_task_notes"
     WHERE "tenantId" = ${tenantId}::uuid
       AND "taskId" = ANY(${rows.map((r) => r.id)}::uuid[])`;
  return rows.length;
}

@Injectable()
export class PrismaStaffTaskRepository implements StaffTaskRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  private tenantId(): string {
    return this.tenantContext.requireTenantId();
  }

  async locationExists(locationId: string): Promise<boolean> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.location.findFirst({
        where: { id: locationId, deletedAt: null },
        select: { id: true },
      }),
    );
    return row !== null;
  }

  async appointmentRef(
    appointmentId: string,
  ): Promise<{ patientId: string; locationId: string } | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.appointment.findFirst({
        where: {
          id: appointmentId,
          deletedAt: null,
          patient: { deletedAt: null },
        },
        select: { patientId: true, locationId: true },
      }),
    );
    return row ?? null;
  }

  async patientVisible(patientId: string): Promise<boolean> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.patient.findFirst({
        where: { id: patientId, deletedAt: null },
        select: { id: true },
      }),
    );
    return row !== null;
  }

  async isEligibleAssignee(
    userId: string,
    locationId: string,
  ): Promise<boolean> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.clinicMembership.findFirst({
        where: {
          userId,
          deletedAt: null,
          // DX-089: sin filas = todas las sedes; un ADMIN administra todas.
          OR: [
            { role: ClinicRole.ADMIN },
            { locations: { none: {} } },
            { locations: { some: { locationId } } },
          ],
        },
        select: { id: true },
      }),
    );
    return row !== null;
  }

  assignees(locationId: string | null): Promise<StaffTaskAssigneeOption[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.clinicMembership.findMany({
        where: {
          deletedAt: null,
          ...(locationId
            ? {
                OR: [
                  { role: ClinicRole.ADMIN },
                  { locations: { none: {} } },
                  { locations: { some: { locationId } } },
                ],
              }
            : {}),
        },
        select: { userId: true, role: true, ...membershipNameSelect },
      });
      return rows
        .map((r) => ({
          userId: r.userId,
          fullName: membershipDisplayName(r),
          role: r.role,
        }))
        .sort((a, b) => a.fullName.localeCompare(b.fullName, 'es'));
    });
  }

  defaultLocationId(): Promise<string> {
    return this.prisma.runWithTenant((tx) =>
      this.tenantContext.writeLocationId(tx),
    );
  }

  private async rowIn(
    tx: Tx,
    tenantId: string,
    id: string,
    now: Date,
  ): Promise<StaffTaskRow | null> {
    const [row] = await tx.$queryRaw<StaffTaskRow[]>`
      SELECT ${rowColumns(tenantId, now)} ${visibleFrom(tenantId)}
         AND t."id" = ${id}::uuid`;
    return row ?? null;
  }

  /** Bloquea la tarea visible (FOR UPDATE de la tarea solo). */
  private async lock(
    tx: Tx,
    tenantId: string,
    id: string,
  ): Promise<LockedStaffTask | null> {
    const [row] = await tx.$queryRaw<LockedStaffTask[]>`
      SELECT t."id", t."locationId", t."status"::text AS "status",
             t."patientId", t."suppressedAt"
        FROM "staff_tasks" t
        LEFT JOIN "patients" p ON p."tenantId" = t."tenantId" AND p."id" = t."patientId"
       WHERE t."tenantId" = ${tenantId}::uuid AND t."id" = ${id}::uuid
         AND (t."patientId" IS NULL OR p."deletedAt" IS NULL)
       FOR UPDATE OF t`;
    return row ?? null;
  }

  async create(
    input: CreateStaffTaskRepoInput,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<StaffTaskRow> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const created = await tx.staffTask.create({
        data: {
          tenantId,
          locationId: input.locationId,
          title: input.title,
          assigneeUserId:
            input.assignee.kind === 'user' ? input.assignee.userId : null,
          assigneeRole:
            input.assignee.kind === 'role' ? input.assignee.role : null,
          dueOn: asDate(input.dueOn),
          priority: input.priority,
          patientId: input.patientId,
          appointmentId: input.appointmentId,
          createdById: input.createdById,
        },
        select: { id: true },
      });
      // El título nunca va a la auditoría: solo el id, el paciente y el motivo.
      await writeAuditEvent(
        tx,
        userDraft(audit, {
          action: 'CREATE',
          resourceType: 'STAFF_TASK',
          resourceId: created.id,
          patient: patientRef(input.patientId),
          metadata: {
            reason: 'STAFF_TASK_CREATED',
            ...(input.appointmentId
              ? { params: { appointmentId: input.appointmentId } }
              : {}),
          },
        }),
      );
      const row = await this.rowIn(tx, tenantId, created.id, now);
      if (!row) throw new Error('La tarea recién creada no es visible');
      return row;
    });
  }

  async findVisible(id: string, now: Date): Promise<StaffTaskRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant((tx) => this.rowIn(tx, tenantId, id, now));
  }

  notes(id: string): Promise<StaffTaskNoteRow[]> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(
      (tx) =>
        tx.$queryRaw<StaffTaskNoteRow[]>`
        SELECT n."id", n."body", n."authorId",
               ${staffDisplayNameSql(Prisma.sql`u."id"`, Prisma.sql`u."fullName"`, tenantId)} AS "authorName",
               n."createdAt"
          FROM "staff_task_notes" n
          LEFT JOIN "users" u ON u."id" = n."authorId"
         WHERE n."tenantId" = ${tenantId}::uuid AND n."taskId" = ${id}::uuid
         ORDER BY n."createdAt", n."id"`,
    );
  }

  private filterSql(
    scope: StaffTaskScope,
    filter: StaffTaskListFilter,
  ): Prisma.Sql {
    const conds: Prisma.Sql[] = [
      locationsSql(scope),
      Prisma.sql`AND t."status" = ${filter.status}::"StaffTaskStatus"`,
    ];
    if (filter.mine) conds.push(mineSql(filter.mine));
    if (filter.assigneeUserId) {
      conds.push(
        Prisma.sql`AND t."assigneeUserId" = ${filter.assigneeUserId}::uuid`,
      );
    }
    if (filter.assigneeRole) {
      conds.push(
        Prisma.sql`AND t."assigneeRole" = ${filter.assigneeRole}::"ClinicRole"`,
      );
    }
    if (filter.patientId) {
      conds.push(Prisma.sql`AND t."patientId" = ${filter.patientId}::uuid`);
    }
    if (filter.appointmentId) {
      conds.push(
        Prisma.sql`AND t."appointmentId" = ${filter.appointmentId}::uuid`,
      );
    }
    const today = TODAY(scope.now);
    switch (filter.due) {
      case 'overdue':
        conds.push(Prisma.sql`AND t."dueOn" < ${today}`);
        break;
      case 'today':
        conds.push(Prisma.sql`AND t."dueOn" = ${today}`);
        break;
      case 'upcoming':
        conds.push(Prisma.sql`AND t."dueOn" > ${today}`);
        break;
      case 'none':
        conds.push(Prisma.sql`AND t."dueOn" IS NULL`);
        break;
      default:
        break;
    }
    return Prisma.join(conds, ' ');
  }

  list(
    scope: StaffTaskScope,
    filter: StaffTaskListFilter,
    page: { page: number; pageSize: number },
  ): Promise<StaffTaskPage> {
    const tenantId = this.tenantId();
    const where = this.filterSql(scope, filter);
    const offset = (page.page - 1) * page.pageSize;
    // Abiertas: lo vencido y lo que vence antes primero (sin fecha al final),
    // la prioridad alta antes; completadas: la última cerrada primero.
    const order =
      filter.status === 'OPEN'
        ? Prisma.sql`ORDER BY t."dueOn" ASC NULLS LAST, t."priority" DESC, t."createdAt", t."id"`
        : Prisma.sql`ORDER BY t."doneAt" DESC, t."id" DESC`;
    return this.prisma.runWithTenant(async (tx) => {
      const [{ total }] = await tx.$queryRaw<{ total: number }[]>`
        SELECT count(*)::int AS "total" ${visibleFrom(tenantId)} ${where}`;
      const rows = await tx.$queryRaw<StaffTaskRow[]>`
        SELECT ${rowColumns(tenantId, scope.now)} ${visibleFrom(tenantId)} ${where}
        ${order}
        LIMIT ${page.pageSize} OFFSET ${offset}`;
      return { rows, total };
    });
  }

  countMine(
    scope: StaffTaskScope,
    actor: { userId: string; role: ClinicRole },
  ): Promise<StaffTaskCount> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const [row] = await tx.$queryRaw<StaffTaskCount[]>`
        SELECT count(*)::int AS "open",
               count(*) FILTER (WHERE t."dueOn" < ${TODAY(scope.now)})::int AS "overdue"
          ${visibleFrom(tenantId)}
          ${locationsSql(scope)}
          AND t."status" = 'OPEN'
          ${mineSql(actor)}`;
      return { open: row?.open ?? 0, overdue: row?.overdue ?? 0 };
    });
  }

  appointmentFlags(
    scope: StaffTaskScope,
    range: { from: Date; to: Date },
  ): Promise<{ appointmentId: string; open: number }[]> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(
      (tx) =>
        tx.$queryRaw<{ appointmentId: string; open: number }[]>`
        SELECT t."appointmentId", count(*)::int AS "open"
          ${visibleFrom(tenantId)}
          ${locationsSql(scope)}
          AND t."status" = 'OPEN'
          AND t."appointmentId" IS NOT NULL
          AND a."start" >= ${range.from} AND a."start" < ${range.to}
         GROUP BY t."appointmentId"
         ORDER BY t."appointmentId"`,
    );
  }

  update(
    id: string,
    patch: UpdateStaffTaskPatch,
    decide: (locked: LockedStaffTask) => void,
    changedFields: string[],
    audit: AuditRequestContext,
    now: Date,
  ): Promise<StaffTaskRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const locked = await this.lock(tx, tenantId, id);
      if (!locked) return null;
      decide(locked);
      await tx.staffTask.update({
        where: { id },
        data: {
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.assignee
            ? {
                assigneeUserId:
                  patch.assignee.kind === 'user' ? patch.assignee.userId : null,
                assigneeRole:
                  patch.assignee.kind === 'role' ? patch.assignee.role : null,
              }
            : {}),
          ...(patch.dueOn !== undefined ? { dueOn: asDate(patch.dueOn) } : {}),
          ...(patch.priority ? { priority: patch.priority } : {}),
        },
      });
      // Solo los nombres de los campos, nunca el título.
      await writeAuditEvent(
        tx,
        userDraft(audit, {
          action: 'UPDATE',
          resourceType: 'STAFF_TASK',
          resourceId: id,
          patient: patientRef(locked.patientId),
          metadata: { reason: 'STAFF_TASK_UPDATED', changedFields },
        }),
      );
      return this.rowIn(tx, tenantId, id, now);
    });
  }

  addNote(
    id: string,
    body: string,
    decide: (locked: LockedStaffTask) => void,
    audit: AuditRequestContext,
  ): Promise<StaffTaskNoteRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const locked = await this.lock(tx, tenantId, id);
      if (!locked) return null;
      decide(locked);
      const note = await tx.staffTaskNote.create({
        data: { tenantId, taskId: id, body, authorId: audit.actor.userId },
        select: { id: true },
      });
      await tx.$executeRaw`
        UPDATE "staff_tasks" SET "updatedAt" = ${NOW} WHERE "id" = ${id}::uuid`;
      // El texto de la nota nunca va a la auditoría.
      await writeAuditEvent(
        tx,
        userDraft(audit, {
          action: 'UPDATE',
          resourceType: 'STAFF_TASK',
          resourceId: id,
          patient: patientRef(locked.patientId),
          metadata: {
            reason: 'STAFF_TASK_NOTE_ADDED',
            params: { noteId: note.id },
          },
        }),
      );
      const [row] = await tx.$queryRaw<StaffTaskNoteRow[]>`
        SELECT n."id", n."body", n."authorId",
               ${staffDisplayNameSql(Prisma.sql`u."id"`, Prisma.sql`u."fullName"`, tenantId)} AS "authorName",
               n."createdAt"
          FROM "staff_task_notes" n LEFT JOIN "users" u ON u."id" = n."authorId"
         WHERE n."id" = ${note.id}::uuid`;
      return row;
    });
  }

  setStatus(
    id: string,
    to: StaffTaskStatusCode,
    decide: (locked: LockedStaffTask) => void,
    audit: AuditRequestContext,
    now: Date,
  ): Promise<StaffTaskRow | null> {
    const tenantId = this.tenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const locked = await this.lock(tx, tenantId, id);
      if (!locked) return null;
      decide(locked);
      // Al cerrar, la hora la pone la BD (dx_staff_tasks_guard); quién, el
      // usuario de la sesión. Reabrir borra el cierre.
      if (to === 'DONE') {
        await tx.$executeRaw`
          UPDATE "staff_tasks" SET
            "status" = 'DONE', "doneAt" = ${NOW},
            "doneById" = ${audit.actor.userId}::uuid, "updatedAt" = ${NOW}
           WHERE "id" = ${id}::uuid`;
      } else {
        await tx.$executeRaw`
          UPDATE "staff_tasks" SET
            "status" = 'OPEN', "doneAt" = NULL, "doneById" = NULL,
            "updatedAt" = ${NOW}
           WHERE "id" = ${id}::uuid`;
      }
      await writeAuditEvent(
        tx,
        userDraft(audit, {
          action: 'UPDATE',
          resourceType: 'STAFF_TASK',
          resourceId: id,
          patient: patientRef(locked.patientId),
          metadata: {
            reason: to === 'DONE' ? 'STAFF_TASK_DONE' : 'STAFF_TASK_REOPENED',
            statusChange: { from: locked.status, to },
          },
        }),
      );
      return this.rowIn(tx, tenantId, id, now);
    });
  }
}
