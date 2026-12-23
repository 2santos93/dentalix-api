import { Prisma } from '@prisma/client';
import type {
  RecallDueQuery,
  RecallDueRow,
} from '../../src/modules/recall/domain/recall.entity';

/**
 * DX-547 · ORÁCULO de la lista de recall: la consulta de DX-015 en su forma
 * más directa (cuenta y página en dos sentencias, cada una con la CTE completa
 * de todos los recall de la clínica, sin cotas ni índices). Solo la usan los
 * tests de equivalencia: la consulta de la app tiene que devolver exactamente
 * lo mismo. No la cambies para que un test pase: es la definición de la regla.
 *
 * DX-015-bis la reescribe con la regla nueva (`rule: 'DX-015-bis'`, la de
 * siempre): la base es "lastDoneAt" (lo fijado o el último DONE de un
 * disparador, que mantiene la BD) y el vencimiento se calcula AQUÍ
 * ("lastDoneAt" + intervalo), sin leer la columna generada: así también
 * comprueba esa columna. La última cita atendida solo da la sede del paciente.
 * `rule: 'DX-015'` conserva la regla anterior (la base es el MAX con la última
 * cita atendida, de cualquier tipo): es la definición de «lo que se veía
 * antes del despliegue» para el test del relleno.
 *
 * DX-465 añade el ciclo de intentos, también en su forma más directa: el
 * estado guardado vale si "cycleDueAt" es el vencimiento calculado AQUÍ; el
 * día del último intento en la zona de la sede + los días de la sede (sin
 * fila, 7), o «Llamar luego», o el vencimiento siguiente de un «Rechaza», lo
 * que llegue más tarde, es el día en que vuelve; agotado = intentos ≥ el tope
 * de la sede (sin fila, 3) sin un «Llamar luego» pendiente; todo el estado
 * caduca en el vencimiento de la serie siguiente al último intento
 * (dx_recall_next_due_after, probada contra nextDueAfter). Por defecto, ni
 * ocultos ni agotados;
 * `includeContacted` deja los ocultos; `exhausted`, solo los agotados.
 */

export type RecallDueRule = 'DX-015' | 'DX-015-bis';

interface ReferenceSqlRow {
  recallId: string;
  patientId: string;
  patientFirstName: string;
  patientLastName: string;
  patientPhone: string | null;
  phoneRegion: string | null;
  reminderOptedOut: boolean;
  kind: RecallDueRow['kind'];
  recallTypeId: string;
  recallTypeName: string;
  intervalMonths: number;
  baseDate: Date;
  dueAt: Date;
  daysOverdue: number;
  locationId: string;
  lastContactChannel:
    NonNullable<RecallDueRow['lastContact']>['channel'] | null;
  lastContactOutcome:
    NonNullable<RecallDueRow['lastContact']>['outcome'] | null;
  lastContactAt: Date | null;
  attempts: number;
  maxAttempts: number;
  exhausted: boolean;
  hiddenUntil: Date | null;
  callbackOn: Date | null;
  phoneReview: boolean;
  noticeStage: number | null;
  noticeSince: Date | null;
}

const civilOf = (date: Date): string => date.toISOString().slice(0, 10);

function referenceFacts(now: Date, extra: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
      SELECT pr."id", pr."tenantId", pr."patientId", pr."kind", pr."recallTypeId",
             rt."name" AS "recallTypeName", pr."intervalMonths",
             pr."lastDoneAt", pr."active", pr."disabledUntil",
             pr."disabledReason", pr."updatedAt", pr."updatedById",
             pa."firstName", pa."lastName", pa."phone",
             (pa."reminderOptOutAt" IS NOT NULL) AS "reminderOptedOut",
             (pa."phoneReviewFlaggedAt" IS NOT NULL) AS "phoneReview",
             pr."attemptCount", pr."lastAttemptAt", pr."callbackOn",
             pr."skipUntil", pr."cycleDueAt",
             ((pr."lastAttemptAt" AT TIME ZONE 'UTC') AT TIME ZONE coalesce(lo."timeZone", 'UTC'))::date AS "lastAttemptDay",
             coalesce((SELECT s."hideDays" FROM "location_recall_settings" s
                        WHERE s."tenantId" = lo."tenantId" AND s."locationId" = lo."id"), 7) AS "hideDays",
             coalesce((SELECT s."maxAttempts" FROM "location_recall_settings" s
                        WHERE s."tenantId" = lo."tenantId" AND s."locationId" = lo."id"), 3) AS "maxAttempts",
             lo."id" AS "homeLocationId",
             lo."defaultPhoneRegion" AS "phoneRegion",
             ((${now}::timestamptz) AT TIME ZONE coalesce(lo."timeZone", 'UTC'))::date AS "today",
             ((lc."start" AT TIME ZONE 'UTC') AT TIME ZONE coalesce(lo."timeZone", 'UTC'))::date AS "lastCompletedVisit",
             EXISTS (
               SELECT 1 FROM "appointments" a
                WHERE a."tenantId" = pr."tenantId"
                  AND a."patientId" = pr."patientId"
                  AND a."deletedAt" IS NULL
                  AND (
                    (a."status" IN ('SCHEDULED', 'CONFIRMED') AND a."start" > ${now})
                    OR a."status" IN ('ARRIVED', 'IN_CHAIR', 'READY_FOR_CHECKOUT')
                  )
             ) AS "hasUpcomingAppointment"
        FROM "patient_recalls" pr
        JOIN "patients" pa
          ON pa."tenantId" = pr."tenantId" AND pa."id" = pr."patientId"
        JOIN "recall_types" rt
          ON rt."tenantId" = pr."tenantId" AND rt."id" = pr."recallTypeId"
        LEFT JOIN LATERAL (
          SELECT a."start", a."locationId"
            FROM "appointments" a
           WHERE a."tenantId" = pr."tenantId"
             AND a."patientId" = pr."patientId"
             AND a."status" = 'COMPLETED'
             AND a."deletedAt" IS NULL
           ORDER BY a."start" DESC, a."id" DESC
           LIMIT 1
        ) lc ON true
        JOIN "locations" lo
          ON lo."tenantId" = pr."tenantId"
         AND lo."id" = coalesce(lc."locationId", pr."locationId")
       WHERE TRUE ${extra}`;
}

/** Cuenta y página según `rule`, dentro de `tx` (RLS del tenant). */
export async function referenceListDue(
  tx: Prisma.TransactionClient,
  query: RecallDueQuery,
  scopeIds: string[] | undefined,
  rule: RecallDueRule = 'DX-015-bis',
): Promise<{ rows: RecallDueRow[]; total: number }> {
  const locationFilter = scopeIds
    ? Prisma.sql`AND d."homeLocationId" = ANY(${scopeIds}::uuid[])`
    : Prisma.empty;
  const kindFilter = query.kind
    ? Prisma.sql`AND pr."kind" = ${query.kind}::"RecallKind"`
    : Prisma.empty;
  const typeFilter = query.recallTypeId
    ? Prisma.sql`AND pr."recallTypeId" = ${query.recallTypeId}::uuid`
    : Prisma.empty;
  const facts = referenceFacts(
    query.now,
    Prisma.sql`AND pr."active" AND pa."deletedAt" IS NULL ${kindFilter} ${typeFilter}`,
  );
  const base =
    rule === 'DX-015'
      ? Prisma.sql`greatest(f."lastDoneAt", f."lastCompletedVisit")`
      : Prisma.sql`f."lastDoneAt"`;
  const due = Prisma.sql`
      WITH f AS (${facts}),
      v AS (
        SELECT f.*,
               ${base} AS "baseDate",
               (${base} + make_interval(months => f."intervalMonths"))::date AS "dueAt"
          FROM f
      ),
      w AS (
        SELECT v.*,
               (v."cycleDueAt" = v."dueAt"
                 AND (v."lastAttemptDay" IS NULL
                   OR v."today" < public.dx_recall_next_due_after(v."dueAt", v."intervalMonths", v."lastAttemptDay"))
               ) IS TRUE AS "valid"
          FROM v
      ),
      d AS (
        SELECT w.*,
               CASE WHEN w."valid" THEN w."attemptCount" ELSE 0 END AS "attempts",
               CASE WHEN w."valid" THEN w."callbackOn" END AS "cycleCallbackOn",
               CASE WHEN w."valid" THEN
                 greatest(coalesce(w."callbackOn", w."lastAttemptDay" + w."hideDays"), w."skipUntil")
               END AS "until"
          FROM w
      )`;
  // DX-391: el aviso MANUAL más avanzado del vencimiento sin un contacto de
  // recepción posterior; ninguno si el paciente ya no quiere WhatsApp, se dio
  // de baja o su último consentimiento GENERAL está retirado.
  const notice = Prisma.sql`
              SELECT n."stage", n."decidedAt"
                FROM "recall_notices" n
               WHERE n."tenantId" = d."tenantId"
                 AND n."recallId" = d."id"
                 AND n."dueAt" = d."dueAt"
                 AND n."status" = 'MANUAL'
                 AND NOT d."reminderOptedOut"
                 AND d."patientId" IN (
                   SELECT p."id" FROM "patients" p
                    WHERE p."contactChannel" = 'WHATSAPP')
                 AND d."patientId" NOT IN (
                   SELECT last."patientId" FROM (
                     SELECT DISTINCT ON (g."patientId") g."patientId", g."granted"
                       FROM "data_processing_consents" g
                      WHERE g."scope" = 'GENERAL'
                      ORDER BY g."patientId", g."recordedAt" DESC, g."id" DESC
                   ) last WHERE NOT last."granted")
                 AND n."decidedAt" > coalesce((
                   SELECT max(h."createdAt") FROM "recall_contacts" h
                    WHERE h."tenantId" = d."tenantId" AND h."recallId" = d."id"
                      AND h."outcome" <> 'NOTICE_SENT'), '-infinity')
               ORDER BY n."stage" DESC
               LIMIT 1`;
  const exhausted = Prisma.sql`(d."attempts" >= d."maxAttempts" AND d."cycleCallbackOn" IS NULL)`;
  const cycleFilter = query.pendingNotice
    ? Prisma.sql`AND EXISTS (${notice})`
    : query.exhausted
      ? Prisma.sql`AND ${exhausted}`
      : query.includeContacted
        ? Prisma.sql`AND NOT ${exhausted}`
        : Prisma.sql`AND NOT ${exhausted}
                   AND NOT coalesce(d."until" > d."today", false)`;
  const where = Prisma.sql`
      NOT d."hasUpcomingAppointment"
      AND d."dueAt" <= d."today" + ${query.withinDays}::int
      AND (d."disabledUntil" IS NULL OR d."disabledUntil" <= d."today")
      ${locationFilter}
      ${cycleFilter}`;
  const order =
    query.sort === 'MOST_OVERDUE'
      ? Prisma.sql`d."dueAt" - d."today" ASC`
      : Prisma.sql`d."dueAt" - d."today" DESC`;
  const offset = (query.page - 1) * query.pageSize;

  const [{ total }] = await tx.$queryRaw<{ total: number }[]>`
          ${due}
          SELECT count(*)::int AS "total" FROM d WHERE ${where}`;
  const rows = await tx.$queryRaw<ReferenceSqlRow[]>`
          ${due}
          SELECT d."id" AS "recallId",
                 d."patientId",
                 d."firstName" AS "patientFirstName",
                 d."lastName" AS "patientLastName",
                 d."phone" AS "patientPhone",
                 d."phoneRegion",
                 d."reminderOptedOut",
                 d."kind",
                 d."recallTypeId",
                 d."recallTypeName",
                 d."intervalMonths",
                 d."baseDate",
                 d."dueAt",
                 (d."today" - d."dueAt")::int AS "daysOverdue",
                 d."homeLocationId" AS "locationId",
                 c."channel" AS "lastContactChannel",
                 c."outcome" AS "lastContactOutcome",
                 c."createdAt" AS "lastContactAt",
                 d."attempts",
                 d."maxAttempts",
                 ${exhausted} AS "exhausted",
                 CASE WHEN d."until" > d."today" THEN d."until" END AS "hiddenUntil",
                 d."cycleCallbackOn" AS "callbackOn",
                 d."phoneReview",
                 wn."stage" AS "noticeStage",
                 wn."decidedAt" AS "noticeSince"
            FROM d
            LEFT JOIN LATERAL (
              SELECT rc."channel", rc."outcome", rc."createdAt"
                FROM "recall_contacts" rc
               WHERE rc."tenantId" = d."tenantId"
                 AND rc."recallId" = d."id"
                 AND rc."outcome" <> 'NOTICE_SENT'
               ORDER BY rc."createdAt" DESC, rc."id" DESC
               LIMIT 1
            ) c ON true
            LEFT JOIN LATERAL (${notice}) wn ON true
           WHERE ${where}
           ORDER BY ${order}, d."lastName" ASC, d."firstName" ASC, d."id" ASC
           LIMIT ${query.pageSize} OFFSET ${offset}`;
  return {
    total,
    rows: rows.map((r) => ({
      recallId: r.recallId,
      patientId: r.patientId,
      patientFirstName: r.patientFirstName,
      patientLastName: r.patientLastName,
      patientPhone: r.patientPhone,
      phoneRegion: r.phoneRegion,
      reminderOptedOut: r.reminderOptedOut,
      kind: r.kind,
      recallTypeId: r.recallTypeId,
      recallTypeName: r.recallTypeName,
      intervalMonths: r.intervalMonths,
      baseDate: civilOf(r.baseDate),
      dueAt: civilOf(r.dueAt),
      daysOverdue: r.daysOverdue,
      locationId: r.locationId,
      lastContact:
        r.lastContactChannel && r.lastContactOutcome && r.lastContactAt
          ? {
              channel: r.lastContactChannel,
              outcome: r.lastContactOutcome,
              createdAt: r.lastContactAt,
            }
          : null,
      cycle: {
        attempts: r.attempts,
        maxAttempts: r.maxAttempts,
        exhausted: r.exhausted,
        hiddenUntil: r.hiddenUntil ? civilOf(r.hiddenUntil) : null,
        callbackOn: r.callbackOn ? civilOf(r.callbackOn) : null,
      },
      phoneReview: r.phoneReview,
      whatsappNotice:
        r.noticeStage !== null && r.noticeSince
          ? { stage: r.noticeStage, since: r.noticeSince }
          : null,
    })),
  };
}
