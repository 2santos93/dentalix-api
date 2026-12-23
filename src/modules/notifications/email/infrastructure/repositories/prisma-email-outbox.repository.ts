import { withClinicLogoUrl } from '../../../../../shared/storage/clinic-logo-url';
import { Injectable } from '@nestjs/common';
import { EmailOutboxStatus, EmailTemplate, Prisma } from '@prisma/client';
import { PrismaService } from '../../../../../shared/prisma/prisma.service';
import { offeredMessageLanguages } from '../../../../message-templates/domain/message-catalog';
import {
  EmailTemplateName,
  TENANT_DAILY_EXEMPT_TEMPLATES,
} from '../../domain/email-message';
import {
  ClaimedOutboxEmail,
  EmailOutboxRepository,
  NewOutboxEmail,
  NewPlatformOutboxEmail,
  OutboxQuotaGuard,
  OutboxSettlement,
  PlatformRecipientQuota,
  QuotaLockScope,
  RecentSends,
} from '../../domain/ports/email-outbox-repository.port';
import { lockEmailQuota } from '../email-quota-lock';

const TEMPLATE_TO_DB: Record<EmailTemplateName, EmailTemplate> = {
  invitation: EmailTemplate.INVITATION,
  'password-reset': EmailTemplate.PASSWORD_RESET,
  'email-verify': EmailTemplate.EMAIL_VERIFY,
  'appointment-reminder': EmailTemplate.APPOINTMENT_REMINDER,
  'registration-notice': EmailTemplate.REGISTRATION_NOTICE,
  'payment-receipt': EmailTemplate.PAYMENT_RECEIPT,
  'payment-receipt-summary': EmailTemplate.PAYMENT_RECEIPT_SUMMARY,
  'post-op-instructions': EmailTemplate.POST_OP_INSTRUCTIONS,
  'signature-request': EmailTemplate.SIGNATURE_REQUEST,
  'signature-code': EmailTemplate.SIGNATURE_CODE,
  'signature-budget-accepted': EmailTemplate.SIGNATURE_BUDGET_ACCEPTED,
  'slot-offer': EmailTemplate.SLOT_OFFER,
  'signed-consent-copy': EmailTemplate.SIGNED_CONSENT_COPY,
  'prescription-copy': EmailTemplate.PRESCRIPTION_COPY,
  'payment-link': EmailTemplate.PAYMENT_LINK,
  'payment-report-rejected': EmailTemplate.PAYMENT_REPORT_REJECTED,
  'external-order-copy': EmailTemplate.EXTERNAL_ORDER_COPY,
  'weekly-digest': EmailTemplate.WEEKLY_DIGEST,
  'quote-follow-up': EmailTemplate.QUOTE_FOLLOW_UP,
  'satisfaction-survey': EmailTemplate.SATISFACTION_SURVEY,
  'recall-notice': EmailTemplate.RECALL_NOTICE,
  'new-login': EmailTemplate.NEW_LOGIN,
  'online-booking-code': EmailTemplate.ONLINE_BOOKING_CODE,
  'online-booking-received': EmailTemplate.ONLINE_BOOKING_RECEIVED,
  'appointment-series': EmailTemplate.APPOINTMENT_SERIES,
  'clinic-export-ready': EmailTemplate.CLINIC_EXPORT_READY,
  'mfa-notice': EmailTemplate.MFA_NOTICE,
  'mfa-enrollment-code': EmailTemplate.MFA_ENROLLMENT_CODE,
};

/**
 * Hora UTC de la BD (como en PrismaJobRepository). DX-355: "nextAttemptAt" lo
 * compara email_outbox_claim con este reloj, así que solo él lo escribe. Ni
 * `new Date()` ni el `@default(now())` de Prisma, que también lo rellena el
 * cliente con el reloj del host: un host unos ms por delante dejaba la fila
 * «en el futuro» y el kick tras encolar no la encontraba.
 */
const NOW = Prisma.sql`timezone('utc', now())`;

/**
 * Como email_outbox_platform_allowed: ventana y enfriamiento contra NOW, el
 * reloj que puso "createdAt". Índices (tenantId, createdAt DESC) y
 * (tenantId, toHash, createdAt DESC). Una sentencia propia: tras esperar un
 * candado, su foto (READ COMMITTED) ya ve lo que confirmó quien lo tenía.
 *
 * DX-149-quater: `tenant` (el tope diario de la clínica) no cuenta las
 * plantillas que no lo gastan (`TENANT_DAILY_BUDGET`: el restablecimiento de
 * contraseña). `recipient` y el enfriamiento siguen contándolas todas.
 */
async function countRecentSends(
  tx: Prisma.TransactionClient,
  tenantId: Prisma.Sql,
  toHash: string,
): Promise<RecentSends> {
  const [sends] = await tx.$queryRaw<RecentSends[]>`
    SELECT
      (SELECT count(*)::int FROM "email_outbox"
        WHERE "tenantId" = ${tenantId}
          AND "createdAt" >= ${NOW} - interval '24 hours'
          AND "template" <> ALL (${TENANT_DAILY_EXEMPT_TEMPLATES}::"EmailTemplate"[])) AS "tenant",
      (SELECT count(*)::int FROM "email_outbox"
        WHERE "tenantId" = ${tenantId} AND "toHash" = ${toHash}
          AND "createdAt" >= ${NOW} - interval '24 hours') AS "recipient",
      (SELECT extract(epoch FROM ${NOW} - max("createdAt"))::float8
         FROM "email_outbox"
        WHERE "tenantId" = ${tenantId} AND "toHash" = ${toHash})
        AS "secondsSinceLastToRecipient"`;
  return sends;
}

/** La clínica de la transacción (la que fijó `runWithTenant`). */
const CONTEXT_TENANT = Prisma.sql`current_setting('app.current_tenant')::uuid`;

/**
 * Persistencia del registro de envíos. Desde una petición (encolar, cancelar
 * pendientes) se escribe con `runWithTenant`, bajo la RLS de la clínica. El
 * despachador, que trabaja para todas las clínicas a la vez, pasa por las
 * funciones SECURITY DEFINER de la migración 20261017120000_email_outbox
 * (reclamar, cerrar). Los emails de plataforma (sin clínica) se insertan por
 * la de DX-144 (20261017231200_dx144_platform_email_quota), que comprueba el
 * tope por destinatario y escribe en la misma operación.
 */
@Injectable()
export class PrismaEmailOutboxRepository implements EmailOutboxRepository {
  constructor(private readonly prisma: PrismaService) {}

  async insertPlatform(
    row: NewPlatformOutboxEmail,
    quota: PlatformRecipientQuota,
  ): Promise<{ id: string } | null> {
    const [created] = await this.prisma.$queryRaw<{ id: string | null }[]>`
      SELECT email_outbox_enqueue_platform_capped(
        ${row.template}::"EmailTemplate", ${row.toHash},
        ${row.toMasked}, ${row.payload}, ${row.referenceId}::uuid,
        ${quota.recipientCooldownSeconds}::int, ${quota.recipientDaily}::int
      ) AS id`;
    return created.id ? { id: created.id } : null;
  }

  async insertPlatformSecurity(
    row: NewPlatformOutboxEmail,
    minIntervalSeconds: number,
  ): Promise<{ id: string } | null> {
    const [created] = await this.prisma.$queryRaw<{ id: string | null }[]>`
      SELECT email_outbox_enqueue_platform_security(
        ${row.template}::"EmailTemplate", ${row.toHash},
        ${row.toMasked}, ${row.payload}, ${row.referenceId}::uuid,
        ${minIntervalSeconds}::int
      ) AS id`;
    return created.id ? { id: created.id } : null;
  }

  async platformRecipientAllowed(
    toHash: string,
    quota: PlatformRecipientQuota,
  ): Promise<boolean> {
    const [result] = await this.prisma.$queryRaw<{ allowed: boolean }[]>`
      SELECT email_outbox_platform_allowed(
        ${toHash}, ${quota.recipientCooldownSeconds}::int,
        ${quota.recipientDaily}::int
      ) AS allowed`;
    return result.allowed;
  }

  async insert(
    row: NewOutboxEmail,
    guard?: OutboxQuotaGuard,
    scope?: QuotaLockScope,
  ): Promise<{ id: string }> {
    return this.prisma.runWithTenant(row.tenantId, (tx) =>
      this.insertInTx(tx, row, guard, scope),
    );
  }

  async insertInTx(
    tx: Prisma.TransactionClient,
    row: NewOutboxEmail,
    guard?: OutboxQuotaGuard,
    scope?: QuotaLockScope,
  ): Promise<{ id: string }> {
    const tenantId = row.tenantId;
    if (guard) {
      // DX-149-bis: contar e insertar en ESTA transacción, con el candado de
      // la clínica del contexto y del destinatario: N peticiones a la vez ya
      // no cuentan todas lo mismo. La RLS (WITH CHECK) obliga a que
      // `row.tenantId` sea esa misma clínica. DX-149-ter: `scope` puede
      // dejarlo en el del destinatario (endpoint público).
      await lockEmailQuota(tx, row.toHash, scope);
      guard(await countRecentSends(tx, CONTEXT_TENANT, row.toHash));
    }
    // SQL crudo para que las horas las ponga la BD (ver NOW); sigue bajo la
    // RLS de la clínica, como el `create` de Prisma.
    // DX-272: `ON CONFLICT DO NOTHING` sin objetivo: si el índice único de
    // recordatorios (email_outbox_reminder_reference_key) ya tiene ese
    // `referenceId`, el email YA está encolado y se devuelve el existente.
    const [created] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "email_outbox"
        ("id", "tenantId", "template", "toHash", "toMasked", "referenceId",
         "payload", "status", "nextAttemptAt", "createdAt", "updatedAt")
      VALUES
        (gen_random_uuid(), ${tenantId}::uuid, ${row.template}::"EmailTemplate",
         ${row.toHash}, ${row.toMasked}, ${row.referenceId}::uuid,
         ${row.payload}, 'PENDING', ${NOW}, ${NOW}, ${NOW})
      ON CONFLICT DO NOTHING
      RETURNING "id"`;
    if (created) return { id: created.id };
    const [existing] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "email_outbox"
       WHERE "tenantId" = ${tenantId}::uuid
         AND "template" = ${row.template}::"EmailTemplate"
         AND "referenceId" = ${row.referenceId}::uuid
       ORDER BY "createdAt", "id"
       LIMIT 1`;
    return { id: existing.id };
  }

  async claimDue(
    limit: number,
    leaseSeconds: number,
  ): Promise<ClaimedOutboxEmail[]> {
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        tenantId: string | null;
        payload: Uint8Array | null;
        attempts: number;
      }[]
    >`SELECT * FROM email_outbox_claim(${limit}::int, ${leaseSeconds}::int)`;
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      payload: row.payload ? Buffer.from(row.payload) : null,
      attempts: row.attempts,
    }));
  }

  async settle(
    id: string,
    attempts: number,
    outcome: OutboxSettlement,
  ): Promise<boolean> {
    const next =
      outcome.status === 'PENDING'
        ? Prisma.sql`${NOW} + make_interval(secs => ${outcome.retryDelayMs / 1000}::double precision)`
        : Prisma.sql`NULL`;
    const lastError = outcome.status === 'SENT' ? null : outcome.lastError;
    const [result] = await this.prisma.$queryRaw<{ settled: boolean }[]>`
      SELECT email_outbox_settle(
        ${id}::uuid,
        ${attempts}::int,
        ${outcome.status}::"EmailOutboxStatus",
        (${next})::timestamp(3),
        ${lastError}
      ) AS settled`;
    return result.settled;
  }

  async patientArchivedFor(
    tenantId: string,
    outboxId: string,
  ): Promise<boolean> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      const rows = await tx.$queryRaw<{ archived: boolean }[]>`
        SELECT true AS archived
          FROM "email_outbox" o
          LEFT JOIN "signature_requests" sr
            ON o."template" = 'signature-request' AND sr."id" = o."referenceId"
          LEFT JOIN "waitlist_offers" wo
            ON o."template" = 'slot-offer' AND wo."id" = o."referenceId"
          LEFT JOIN "signed_consent_pdf_links" cl
            ON o."template" = 'signed-consent-copy' AND cl."id" = o."referenceId"
          -- DX-468: la copia de la receta, igual.
          LEFT JOIN "prescription_copy_links" pl
            ON o."template" = 'prescription-copy' AND pl."id" = o."referenceId"
          -- DX-569: el enlace de pago, igual.
          LEFT JOIN "payment_links" pyl
            ON o."template" = 'payment-link' AND pyl."id" = o."referenceId"
          -- DX-572: la copia de la orden externa, igual.
          LEFT JOIN "external_order_copy_links" eol
            ON o."template" = 'external-order-copy' AND eol."id" = o."referenceId"
          JOIN "patients" p
            ON p."id" = COALESCE(sr."patientId", wo."patientId", cl."patientId", pl."patientId", pyl."patientId", eol."patientId")
         WHERE o."id" = ${outboxId}::uuid AND p."deletedAt" IS NOT NULL`;
      return rows.length > 0;
    });
  }

  async supersedePending(
    tenantId: string,
    referenceId: string,
    template: EmailTemplateName,
  ): Promise<number> {
    return this.prisma.runWithTenant(tenantId, (tx) =>
      this.supersedePendingInTx(tx, referenceId, template),
    );
  }

  async supersedePendingInTx(
    tx: Prisma.TransactionClient,
    referenceId: string,
    template: EmailTemplateName,
  ): Promise<number> {
    const result = await tx.emailOutbox.updateMany({
      where: {
        referenceId,
        template: TEMPLATE_TO_DB[template],
        status: EmailOutboxStatus.PENDING,
      },
      data: {
        status: EmailOutboxStatus.FAILED,
        payload: null,
        lastError: 'Superseded',
      },
    });
    return result.count;
  }

  /** Lectura previa, sin candado: el tope de verdad lo decide `insert` con `guard`. */
  async recentSends(tenantId: string, toHash: string): Promise<RecentSends> {
    return this.prisma.runWithTenant(tenantId, (tx) =>
      countRecentSends(tx, Prisma.sql`${tenantId}::uuid`, toHash),
    );
  }

  /**
   * El owner de cada función ve todas las filas de email_outbox si salta la
   * RLS (superusuario o BYPASSRLS) o si tiene la política permisiva
   * `USING (true) WITH CHECK (true)` y la función no fija `row_security = off`
   * (que con RLS aplicable falla): es el rol dentalix_email_dispatcher de
   * 20261017175000_dx113_email_outbox_dispatcher_role (DX-113).
   */
  async dispatcherAccess(): Promise<{
    executable: boolean;
    ownerSeesAllRows: boolean;
  }> {
    const rows = await this.prisma.$queryRaw<
      { executable: boolean; seesAll: boolean }[]
    >`
      SELECT bool_and(has_function_privilege(p.oid, 'EXECUTE')) AS executable,
             bool_and(
               r.rolsuper OR r.rolbypassrls OR (
                 NOT ('row_security=off' = ANY (coalesce(p.proconfig, '{}')))
                 AND EXISTS (
                   SELECT 1 FROM pg_policies pol
                    WHERE pol.schemaname = 'public'
                      AND pol.tablename = 'email_outbox'
                      AND pol.permissive = 'PERMISSIVE'
                      AND pol.cmd = 'ALL'
                      AND pol.qual = 'true' AND pol.with_check = 'true'
                      AND r.rolname = ANY (pol.roles)))
             ) AS "seesAll"
        FROM pg_proc p
        JOIN pg_roles r ON r.oid = p.proowner
       WHERE p.proname IN ('email_outbox_claim', 'email_outbox_settle',
                           'email_outbox_enqueue_platform_capped',
                           'email_outbox_platform_allowed',
                           'email_outbox_purge_platform')
      HAVING count(*) = 5`;
    const row = rows[0];
    return {
      executable: row?.executable ?? false,
      ownerSeesAllRows: row?.seesAll ?? false,
    };
  }

  async findMessageTemplate(
    tenantId: string,
    key: string,
    language: string,
  ): Promise<{ subject: string | null; body: string } | null> {
    // H8: solo un idioma que la clínica ofrece hoy; el de un idioma retirado
    // se conserva (para restablecerlo) pero no sale. `tenants` no tiene RLS.
    const tenant = await this.prisma.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      select: { patientLanguages: true },
    });
    if (
      !tenant ||
      !offeredMessageLanguages(tenant.patientLanguages).some(
        (l) => l === language,
      )
    ) {
      return null;
    }
    // RLS FORCE: con la clínica del envío en el GUC.
    return this.prisma.runWithTenant(tenantId, (tx) =>
      tx.messageTemplate.findUnique({
        where: {
          tenantId_key_channel_language: {
            tenantId,
            key,
            channel: 'EMAIL',
            language,
          },
        },
        select: { subject: true, body: true },
      }),
    );
  }

  async findBrand(tenantId: string): Promise<{
    name: string;
    logoUrl: string | null;
    primaryColor: string | null;
  } | null> {
    // `tenants` es global (sin RLS), igual que PrismaTenantBrandingRepository.
    return this.prisma.tenant
      .findFirst({
        where: { id: tenantId, deletedAt: null },
        select: { name: true, logoKey: true, primaryColor: true },
      })
      .then((row) => withClinicLogoUrl(row));
  }
}
