import {
  clinicLogoKeyToFreeze,
  withClinicLogoUrl,
} from '../../../shared/storage/clinic-logo-url';
import { ConflictException, Injectable } from '@nestjs/common';
import type { QuoteValidity } from '../../treatment-plans/domain/quote-validity';
import {
  ClinicRole,
  Prisma,
  SignatureRequestType,
  TreatmentPlanStatus,
} from '@prisma/client';
import {
  membershipDisplayName,
  staffDisplayName,
  staffNameSelect,
} from '../../../shared/staff/staff-display-name';
import { CONSENT_PROFESSIONAL_ROLES } from '../../../shared/auth/clinic-role-sets';
import { summarizePlanOption } from '../domain/plan-option-summary';
import { lockLivePatientOrConflict } from '../../../shared/patients/lock-live-patient';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { resolveReferenceLocation } from '../../../shared/locations/reference-location';
import { requireLocationTimeZone } from '../../../shared/locations/location-time-zone';
import { writeAuditEvent } from '../../audit';
import { acceptBudgetInTx } from '../../treatment-plans/infrastructure/repositories/budget-acceptance';
import { readPlanQuoteSource } from '../../treatment-plans/infrastructure/repositories/prisma-plan-quote.repository';
import {
  loadNoticeResponsibles,
  loadMajorityReview,
  loadTenantMajorityAge,
} from '../../patients/infrastructure/notices/notice-context';
import type {
  PublicSignatureContext,
  SignatureRequestListRow,
  SignatureRequestRecord,
} from '../domain/entities/signature-request.entity';
import {
  RemoteBudgetChangedError,
  type BudgetSource,
  type CreateSignatureRequestOptions,
  type CreateSignatureRequestRepoInput,
  SIGNATURE_BUDGET_VALIDITY_CHANGED_MESSAGE,
  budgetNotPresentedMessage,
  type LockedWrite,
  type PublicRequestEvidence,
  type RemoteBudgetAcceptanceInsert,
  type RevokeOutcome,
  type SignaturePlanOption,
  type SignatureProfessional,
  type SignatureRecipientContext,
  type SignatureRequestRepository,
} from '../domain/ports/signature-request-repository.port';

/**
 * Quien puede firmar un consentimiento como profesional: la MISMA regla que
 * la firma en la clínica (DX-421: CONSENT_PROFESSIONAL_ROLES, odontólogo y
 * ADMIN; `isConsentProfessional`), con la membresía y el usuario vivos.
 */
const PROFESSIONAL_ROLES: ClinicRole[] = CONSENT_PROFESSIONAL_ROLES;
const PROFESSIONAL_SELECT = {
  role: true,
  displayName: true,
  user: { select: { id: true, fullName: true } },
} as const satisfies Prisma.ClinicMembershipSelect;

/** SEC-015-bis: el profesional con su nombre visible en esta clínica. */
function professionalOf(m: {
  role: ClinicRole;
  displayName: string | null;
  user: { id: string; fullName: string };
}): SignatureProfessional {
  return { id: m.user.id, fullName: membershipDisplayName(m), role: m.role };
}

function listInclude(tenantId: string) {
  return {
    createdBy: { select: staffNameSelect(tenantId) },
    consent: {
      select: {
        id: true,
        ipAddress: true,
        countersignature: { select: { signedAt: true } },
        signedPdf: {
          select: {
            status: true,
            documentId: true,
            // DX-443: el último envío de la copia (signed_consent_pdf_links_sent_idx).
            links: {
              select: { createdAt: true },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        },
      },
    },
    budgetAcceptance: { select: { id: true, ipAddress: true } },
  } satisfies Prisma.SignatureRequestInclude;
}

/**
 * DX-560: los listados de la ficha no leen la presentación congelada (solo
 * la usa la página pública).
 */
const LIST_OMIT = {
  budgetPresentation: true,
} as const satisfies Prisma.SignatureRequestOmit;

type ListRow = Prisma.SignatureRequestGetPayload<{
  include: ReturnType<typeof listInclude>;
  omit: typeof LIST_OMIT;
}>;

function toRecord(
  row: Omit<Prisma.SignatureRequestGetPayload<object>, 'budgetPresentation'> & {
    budgetPresentation?: Prisma.JsonValue;
  },
): SignatureRequestRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    locationId: row.locationId,
    patientId: row.patientId,
    type: row.type,
    channel: row.channel,
    templateId: row.templateId,
    templateVersion: row.templateVersion,
    treatmentPlanId: row.treatmentPlanId,
    title: row.title,
    body: row.body,
    professionalUserId: row.professionalUserId,
    professionalName: row.professionalName,
    signerType: row.signerType,
    signerName: row.signerName,
    signerDocument: row.signerDocument,
    destination: row.destination,
    destinationMasked: row.destinationMasked,
    tokenHash: row.tokenHash,
    codeHash: row.codeHash,
    codeExpiresAt: row.codeExpiresAt,
    codeSentAt: row.codeSentAt,
    codeSendCount: row.codeSendCount,
    failedAttempts: row.failedAttempts,
    lockedAt: row.lockedAt,
    sessionHash: row.sessionHash,
    sessionExpiresAt: row.sessionExpiresAt,
    expiresAt: row.expiresAt,
    openedAt: row.openedAt,
    verifiedAt: row.verifiedAt,
    signedAt: row.signedAt,
    revokedAt: row.revokedAt,
    createdById: row.createdById,
    origin: row.origin,
    createdAt: row.createdAt,
    budgetContent: row.budgetContent,
    budgetContentHash: row.budgetContentHash,
    // DX-560: null en los listados (no la leen).
    budgetPresentation: row.budgetPresentation ?? null,
  };
}

function toListRow(row: ListRow): SignatureRequestListRow {
  const { createdBy, consent, budgetAcceptance, ...request } = row;
  return {
    request: toRecord(request),
    // DX-561: las del seguimiento automático no tienen usuario.
    sentByName: staffDisplayName(createdBy),
    consent: consent
      ? {
          id: consent.id,
          ipAddress: consent.ipAddress,
          countersignedAt: consent.countersignature?.signedAt ?? null,
          signedPdf: consent.signedPdf
            ? {
                status: consent.signedPdf.status,
                documentId: consent.signedPdf.documentId,
                copySentAt: consent.signedPdf.links[0]?.createdAt ?? null,
              }
            : null,
        }
      : null,
    budgetAcceptance,
  };
}

/** DX-561: una solicitud de aceptación del seguimiento automático. */
export interface FollowUpSignatureRequestInsert {
  id: string;
  input: Omit<CreateSignatureRequestRepoInput, 'createdById' | 'id'>;
  /** DX-379 (M-3): la validez de la primera emisión, si el plan no la tenía. */
  planQuoteValidity: QuoteValidity | null;
}

/**
 * DX-561: dentro de la transacción del aviso (con el paciente, los enlaces
 * vivos y el grupo ya bloqueados por quien llama), por cada opción: fija la
 * validez de la primera emisión si hace falta (409 si el plan dejó de estar
 * presentado), anula el enlace vivo del plan («un solo enlace vivo por
 * documento», DX-425) sin usuario (`revokedByFollowUp`) y crea el nuevo con
 * origen FOLLOW_UP y sin `createdById`. Devuelve las anuladas (para cancelar
 * sus emails pendientes en la misma transacción).
 */
export async function insertFollowUpSignatureRequestsInTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  rows: readonly FollowUpSignatureRequestInsert[],
  now: Date,
): Promise<{ supersededIds: string[] }> {
  const supersededIds: string[] = [];
  for (const row of rows) {
    const planId = row.input.treatmentPlanId;
    if (row.input.type !== SignatureRequestType.BUDGET || !planId) {
      throw new Error('El seguimiento solo envía presupuestos');
    }
    if (row.planQuoteValidity) {
      await fixPlanQuoteValidity(tx, planId, row.planQuoteValidity);
    }
    const live = await tx.signatureRequest.findMany({
      where: {
        patientId: row.input.patientId,
        type: SignatureRequestType.BUDGET,
        treatmentPlanId: planId,
        signedAt: null,
        revokedAt: null,
      },
      select: { id: true },
    });
    const ids = live.map((l) => l.id);
    if (ids.length > 0) {
      await tx.signatureRequest.updateMany({
        where: { id: { in: ids }, signedAt: null, revokedAt: null },
        data: {
          revokedAt: now,
          revokedByFollowUp: true,
          sessionHash: null,
          sessionExpiresAt: null,
          codeHash: null,
          codeExpiresAt: null,
        },
      });
      supersededIds.push(...ids);
    }
    await tx.signatureRequest.create({
      data: {
        tenantId,
        ...row.input,
        id: row.id,
        budgetContent: row.input.budgetContent as Prisma.InputJsonValue,
        budgetPresentation: row.input.budgetPresentation,
        origin: 'FOLLOW_UP',
        createdById: null,
      },
      select: { id: true },
    });
  }
  return { supersededIds };
}

/**
 * DX-379 (M-3): guarda en el plan la validez de la foto enviada si aún no
 * tiene ninguna (la primera emisión manda, como al imprimir), y solo si el
 * plan sigue «Presentado» y sin aceptar: si entre la lectura y esta
 * transacción se aceptó, se rechazó o se canceló, el 409 de «no presentado»
 * (la regla `validityOnFirstIssue`: nunca se emite un plan cerrado). Si otro
 * guardó entre medias otras fechas, la foto ya no sería la del plan: 409. En
 * los dos casos no se crea nada.
 */
async function fixPlanQuoteValidity(
  tx: Prisma.TransactionClient,
  planId: string,
  validity: QuoteValidity,
): Promise<void> {
  const issuedOn = new Date(`${validity.issuedOn}T00:00:00.000Z`);
  const validUntil = new Date(`${validity.validUntil}T00:00:00.000Z`);
  const { count } = await tx.treatmentPlan.updateMany({
    where: {
      id: planId,
      status: TreatmentPlanStatus.PRESENTED,
      acceptance: { is: null },
      quoteIssuedOn: null,
      quoteValidUntil: null,
    },
    data: { quoteIssuedOn: issuedOn, quoteValidUntil: validUntil },
  });
  if (count > 0) return;
  const plan = await tx.treatmentPlan.findFirst({
    where: { id: planId },
    select: {
      status: true,
      quoteIssuedOn: true,
      quoteValidUntil: true,
      acceptance: { select: { id: true } },
    },
  });
  if (
    !plan ||
    plan.acceptance ||
    plan.status !== TreatmentPlanStatus.PRESENTED
  ) {
    throw new ConflictException(
      budgetNotPresentedMessage(
        plan?.acceptance || !plan ? TreatmentPlanStatus.ACCEPTED : plan.status,
      ),
    );
  }
  if (
    plan.quoteIssuedOn?.getTime() !== issuedOn.getTime() ||
    plan.quoteValidUntil?.getTime() !== validUntil.getTime()
  ) {
    throw new ConflictException(SIGNATURE_BUDGET_VALIDITY_CHANGED_MESSAGE);
  }
}

/** DX-425: otro envío del mismo documento ganó la carrera. */
export const SIGNATURE_ALREADY_SENDING_MESSAGE =
  'Este documento ya se está enviando a firma. Actualiza la lista de envíos y, si hace falta, vuelve a enviarlo.';

const LIVE_LINK_INDEX = /signature_requests_live_(consent|budget)_key/;

/**
 * P2002 de los índices únicos parciales «un enlace vivo por documento»
 * (`signature_requests_live_consent_key` y `_live_budget_key`, DX-425). Se
 * reconoce por el nombre del índice si Prisma lo informa (`meta.target` o el
 * mensaje) y, como Prisma 6 no declara estos índices y deja `meta.target`
 * nulo, también con el target nulo. El único declarado que podría chocar al
 * crear, el de `tokenHash`, trae su campo y se deja pasar como el error que es.
 */
function isLiveLinkViolation(error: unknown): boolean {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2002'
  ) {
    return false;
  }
  const target = (error.meta as { target?: unknown } | undefined)?.target;
  if (!target) return true;
  return LIVE_LINK_INDEX.test(JSON.stringify(target) + error.message);
}

/**
 * Firma a distancia en Postgres (DX-243). Todo bajo `runWithTenant`: con la
 * RLS FORCE, una solicitud, un paciente o un token de otra clínica no
 * existen. `tenants` y `users` no tienen RLS: se acotan por el tenant del
 * contexto.
 */
@Injectable()
export class PrismaSignatureRequestRepository implements SignatureRequestRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  loadRecipientContext(
    patientId: string,
  ): Promise<SignatureRecipientContext | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const patient = await tx.patient.findFirst({
        where: { id: patientId, deletedAt: null },
        select: {
          firstName: true,
          lastName: true,
          birthDate: true,
          email: true,
          emergencyContactName: true,
          reminderOptOutAt: true,
          contactChannel: true,
          preferredLanguage: true,
        },
      });
      if (!patient) return null;
      const [responsibles, majorityReview, documents, majorityAge, location] =
        await Promise.all([
          loadNoticeResponsibles(tx, patientId),
          loadMajorityReview(tx, patientId),
          tx.patientResponsibleParty.findMany({
            where: { patientId, deletedAt: null },
            select: {
              id: true,
              relationship: true,
              documentType: true,
              docTypeLabel: true,
              docNumber: true,
              responsiblePatient: {
                select: {
                  documentType: true,
                  docTypeLabel: true,
                  docNumber: true,
                },
              },
            },
          }),
          loadTenantMajorityAge(tx, tenantId),
          resolveReferenceLocation(
            tx,
            tenantId,
            this.tenantContext.getLocationId() ?? null,
          ),
        ]);
      const docById = new Map(
        documents.map((d) => {
          const source = d.responsiblePatient ?? d;
          return [
            d.id,
            {
              docType: source.documentType,
              docTypeLabel: source.docTypeLabel,
              docNumber: source.docNumber,
            },
          ];
        }),
      );
      const relationshipById = new Map(
        documents.map((d) => [d.id, d.relationship]),
      );
      return {
        patient,
        responsibles: responsibles.map((r) => ({
          ...r,
          document: docById.get(r.id) ?? {
            docType: null,
            docTypeLabel: null,
            docNumber: null,
          },
          relationship: relationshipById.get(r.id) ?? null,
        })),
        majorityReview,
        majorityAge,
        timeZone: location.timeZone,
      };
    });
  }

  async findProfessional(
    userId: string,
  ): Promise<SignatureProfessional | null> {
    const tenantId = this.tenantContext.requireTenantId();
    const membership = await this.prisma.runWithTenant((tx) =>
      tx.clinicMembership.findFirst({
        where: {
          tenantId,
          userId,
          deletedAt: null,
          role: { in: PROFESSIONAL_ROLES },
          user: { deletedAt: null },
        },
        select: PROFESSIONAL_SELECT,
      }),
    );
    return membership ? professionalOf(membership) : null;
  }

  async listProfessionals(): Promise<SignatureProfessional[]> {
    const tenantId = this.tenantContext.requireTenantId();
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.clinicMembership.findMany({
        where: {
          tenantId,
          deletedAt: null,
          role: { in: PROFESSIONAL_ROLES },
          user: { deletedAt: null },
        },
        orderBy: [{ user: { fullName: 'asc' } }, { userId: 'asc' }],
        select: PROFESSIONAL_SELECT,
      }),
    );
    return rows
      .map(professionalOf)
      .sort((a, b) => a.fullName.localeCompare(b.fullName, 'es'));
  }

  listPlans(patientId: string): Promise<SignaturePlanOption[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const plans = await tx.treatmentPlan.findMany({
        where: {
          patientId,
          deletedAt: null,
          status: { not: TreatmentPlanStatus.CANCELLED },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: {
          id: true,
          status: true,
          optionLabel: true,
          createdAt: true,
          currency: true,
          // DX-421: la etiqueta del selector (procedimientos y total). Los
          // ítems vivos, en el orden del plan (como {{tratamiento}}).
          items: {
            where: { deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { catalogItemId: true, price: true, discount: true },
          },
        },
      });
      const catalogIds = [
        ...new Set(plans.flatMap((p) => p.items.map((i) => i.catalogItemId))),
      ];
      const catalog =
        catalogIds.length === 0
          ? []
          : await tx.dentalCatalogItem.findMany({
              where: { id: { in: catalogIds } },
              select: { id: true, labelEs: true },
            });
      const labels = new Map(catalog.map((c) => [c.id, c.labelEs]));
      return plans.map(({ items, ...plan }) => ({
        ...plan,
        catalogItemIds: items.map((item) => item.catalogItemId),
        ...summarizePlanOption(
          items.map((item) => ({
            label: labels.get(item.catalogItemId) ?? 'Procedimiento',
            price: Number(item.price),
            discount: Number(item.discount),
          })),
        ),
      }));
    });
  }

  listCompletedConsents(
    patientId: string,
  ): Promise<{ templateId: string; signedAt: Date }[]> {
    // Completo = firmado en la clínica (lleva la firma del profesional) o a
    // distancia con la firma del profesional después.
    return this.prisma.runWithTenant((tx) =>
      tx.patientConsent.findMany({
        where: {
          patientId,
          OR: [
            { professionalSignature: { not: null } },
            { countersignature: { isNot: null } },
          ],
        },
        select: { templateId: true, signedAt: true },
      }),
    );
  }

  async create(
    input: CreateSignatureRequestRepoInput,
    enqueue?: (
      tx: Prisma.TransactionClient,
      supersededIds: string[],
    ) => Promise<void>,
    options: CreateSignatureRequestOptions = {},
  ): Promise<{ id: string; supersededIds: string[] }> {
    try {
      return await this.createLive(input, enqueue, options);
    } catch (error) {
      // DX-425 (DB-061): dos envíos a la vez del mismo documento. Ambos
      // vieron «nada pendiente» e insertaron; el índice único parcial deja
      // pasar al primero en confirmar. El otro no deja enlace ni mensaje.
      if (isLiveLinkViolation(error)) {
        throw new ConflictException(SIGNATURE_ALREADY_SENDING_MESSAGE);
      }
      throw error;
    }
  }

  private createLive(
    input: CreateSignatureRequestRepoInput,
    enqueue:
      | ((
          tx: Prisma.TransactionClient,
          supersededIds: string[],
        ) => Promise<void>)
      | undefined,
    options: CreateSignatureRequestOptions,
  ): Promise<{ id: string; supersededIds: string[] }> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // DX-476: primero el paciente vivo (el orden de archivar), 409 si ya
      // está archivado: nunca un enlace vivo ni un mensaje a un archivado.
      await lockLivePatientOrConflict(tx, input.patientId);
      if (options.planQuoteValidity && input.treatmentPlanId) {
        await fixPlanQuoteValidity(
          tx,
          input.treatmentPlanId,
          options.planQuoteValidity,
        );
      }
      // La anterior del mismo paciente y plantilla (o, BUDGET, del mismo
      // plan) que aún esperaba deja de servir: un solo enlace vivo por
      // documento.
      const pending = await tx.signatureRequest.findMany({
        where: {
          patientId: input.patientId,
          type: input.type,
          ...(input.type === SignatureRequestType.BUDGET
            ? { treatmentPlanId: input.treatmentPlanId }
            : { templateId: input.templateId }),
          signedAt: null,
          revokedAt: null,
        },
        select: { id: true },
      });
      const supersededIds = pending.map((p) => p.id);
      if (supersededIds.length > 0) {
        await tx.signatureRequest.updateMany({
          where: { id: { in: supersededIds }, signedAt: null, revokedAt: null },
          data: { revokedAt: input.createdAt, revokedById: input.createdById },
        });
      }
      const created = await tx.signatureRequest.create({
        data: {
          tenantId,
          ...input,
          budgetPresentation: input.budgetPresentation,
        },
        select: { id: true },
      });
      // DX-149-ter: el email del enlace (y la cancelación de los de las
      // anuladas) AL FINAL de esta transacción: sus candados del tope son lo
      // último que se toma. Si el tope no deja, se deshace todo.
      await enqueue?.(tx, supersededIds);
      return { id: created.id, supersededIds };
    });
  }

  async listByPatient(
    patientId: string,
    limit: number,
  ): Promise<SignatureRequestListRow[]> {
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.signatureRequest.findMany({
        where: { patientId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        include: listInclude(this.tenantContext.requireTenantId()),
        omit: LIST_OMIT,
      }),
    );
    return rows.map(toListRow);
  }

  async findById(id: string): Promise<SignatureRequestListRow | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.signatureRequest.findFirst({
        where: { id },
        include: listInclude(this.tenantContext.requireTenantId()),
        omit: LIST_OMIT,
      }),
    );
    return row ? toListRow(row) : null;
  }

  async followUpMessageIdOf(
    signatureRequestId: string,
  ): Promise<string | null> {
    const rows = await this.prisma.runWithTenant(
      (tx) => tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "quote_follow_up_messages"
         WHERE "status" = 'SENT'
           AND ${signatureRequestId}::uuid = ANY("signatureRequestIds")
         LIMIT 1`,
    );
    return rows[0]?.id ?? null;
  }

  revoke(input: {
    id: string;
    revokedById: string;
    now: Date;
  }): Promise<RevokeOutcome> {
    return this.prisma.runWithTenant(async (tx) => {
      const { count } = await tx.signatureRequest.updateMany({
        where: { id: input.id, signedAt: null, revokedAt: null },
        data: {
          revokedAt: input.now,
          revokedById: input.revokedById,
          sessionHash: null,
          sessionExpiresAt: null,
          codeHash: null,
          codeExpiresAt: null,
        },
      });
      if (count > 0) return 'REVOKED';
      const exists = await tx.signatureRequest.findFirst({
        where: { id: input.id },
        select: { id: true },
      });
      return exists ? 'NOT_PENDING' : 'NOT_FOUND';
    });
  }

  async loadBudget(
    patientId: string,
    planId: string,
    locationId?: string,
  ): Promise<BudgetSource | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(
      async (tx) => {
        const at = locationId ?? (await this.tenantContext.writeLocationId(tx));
        const [quote, location] = await Promise.all([
          readPlanQuoteSource(tx, tenantId, patientId, planId, at),
          tx.location.findFirst({
            where: { id: at },
            select: { id: true, locale: true, hourCycle: true },
          }),
        ]);
        return quote && location ? { quote, location } : null;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async findByTokenHash(
    tokenHash: string,
  ): Promise<PublicSignatureContext | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.signatureRequest.findFirst({
        // DX-461: el enlace de un paciente archivado no existe para la ruta
        // pública («Enlace no válido», igual que caducado o anulado).
        where: { tokenHash, patient: { deletedAt: null } },
        include: {
          location: {
            select: { id: true, timeZone: true, locale: true, hourCycle: true },
          },
          patient: { select: { firstName: true, lastName: true } },
        },
      });
      if (!row) return null;
      const tenant = withClinicLogoUrl(
        await tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: { name: true, logoKey: true, primaryColor: true },
        }),
      );
      const { location, patient, ...request } = row;
      return {
        request: toRecord(request),
        patientName: `${patient.firstName} ${patient.lastName}`.trim(),
        clinic: tenant,
        location: {
          timeZone: requireLocationTimeZone(location),
          locale: location.locale,
          hourCycle: location.hourCycle,
        },
      };
    });
  }

  withLockedRequest<T>(
    id: string,
    evidence: PublicRequestEvidence,
    decide: (
      request: SignatureRequestRecord,
      dbNow: Date,
    ) => {
      write: LockedWrite | null;
      result: T;
    },
  ): Promise<T | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // Serializa los pasos sobre un mismo enlace (códigos a la vez, doble
      // firma): el siguiente espera aquí y decide con lo ya confirmado.
      // DX-461: primero el paciente vivo (FOR KEY SHARE), en el orden de
      // archivar (paciente → solicitudes). Si no, firmar bloquea la solicitud,
      // archivar bloquea al paciente y espera la solicitud, y el INSERT del
      // consentimiento (FK al paciente) espera a archivar: deadlock. Así la
      // firma espera al COMMIT de archivar y ve al paciente archivado (null =
      // enlace no válido); también cubre un archivado anterior a DX-461.
      const live = await tx.$queryRaw<{ id: string }[]>`
        SELECT p."id" FROM "patients" p
         WHERE p."id" = (SELECT sr."patientId" FROM "signature_requests" sr
                          WHERE sr."id" = ${id}::uuid)
           AND p."deletedAt" IS NULL
         FOR KEY SHARE`;
      if (live.length === 0) return null;
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "signature_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
      if (locked.length === 0) return null;
      const row = await tx.signatureRequest.findUniqueOrThrow({
        where: { id },
      });
      const request = toRecord(row);
      // DX-425: la hora de la BD en esta transacción, redondeada igual que
      // el trigger `signature_requests_evidence_clock` (TIMESTAMP(3), UTC):
      // lo que `decide` sella con ella coincide con lo que queda guardado.
      const [{ now: dbNow }] = await tx.$queryRaw<{ now: Date }[]>`
        SELECT (pg_catalog.transaction_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS now`;
      const { write, result } = decide(request, dbNow);
      if (!write) return result;

      if (write.budget) {
        await this.acceptBudget(tx, tenantId, request, write.budget);
      }
      await tx.signatureRequest.update({ where: { id }, data: write.patch });
      if (write.consent) {
        // DX-019-ter: el logo del instante de la firma (no el del envío: no
        // está en el texto congelado, así que cambiarlo no anula el enlace).
        const tenant = await tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: { logoKey: true },
        });
        await tx.patientConsent.create({
          data: {
            tenantId,
            patientId: request.patientId,
            signatureRequestId: request.id,
            ...write.consent,
            clinicLogoKey: clinicLogoKeyToFreeze(tenant.logoKey),
          },
        });
      }
      for (const event of write.audit) {
        // Sin código, token ni texto: quién (el paciente), qué solicitud, por
        // dónde (LINK) y el paso.
        await writeAuditEvent(tx, {
          tenantId,
          locationId: request.locationId,
          actor: { kind: 'patient' },
          action: event.action,
          resourceType: 'SIGNATURE_REQUEST',
          resourceId: request.id,
          patient: { kind: 'patient', id: request.patientId },
          requestId: evidence.requestId,
          ip: evidence.ipAddress,
          userAgent: evidence.userAgent,
          metadata: { origin: 'LINK', reason: event.reason },
        });
      }
      return result;
    });
  }

  /**
   * DX-415: la misma aceptación que la firma en la clínica (DX-012/DX-040),
   * con el plan y su grupo bloqueados en orden de id: se relee el presupuesto
   * y, si sigue siendo el enviado, se inserta la aceptación con sus
   * evidencias y `acceptPlanInTx` pasa el plan a ACCEPTED, sus ítems a
   * aceptados y rechaza las demás opciones abiertas del grupo. Si no, se
   * deshace todo (`RemoteBudgetChangedError`).
   */
  private async acceptBudget(
    tx: Prisma.TransactionClient,
    tenantId: string,
    request: SignatureRequestRecord,
    budget: RemoteBudgetAcceptanceInsert,
  ): Promise<void> {
    // DX-101-bis: el núcleo compartido con el portal del paciente; aquí, con
    // la comprobación de la foto enviada y las evidencias del enlace.
    await acceptBudgetInTx(tx, {
      tenantId,
      patientId: request.patientId,
      planId: budget.planId,
      locationId: budget.locationId,
      changed: () => new RemoteBudgetChangedError(),
      decide: (source) => {
        if (!budget.stillMatches(source)) throw new RemoteBudgetChangedError();
        return {
          signerName: budget.signerName,
          signature: budget.signature,
          content: budget.content,
          contentHash: budget.contentHash,
          acceptanceHash: budget.acceptanceHash,
          acceptedAt: budget.acceptedAt,
          acceptedById: budget.acceptedById,
          ipAddress: budget.ipAddress,
          userAgent: budget.userAgent,
          evidence: {
            channel: 'REMOTE_LINK',
            signatureRequestId: request.id,
            remoteChannel: budget.remoteChannel,
            remoteDestinationMasked: budget.remoteDestinationMasked,
            remoteSentAt: budget.remoteSentAt,
            remoteOpenedAt: budget.remoteOpenedAt,
            remoteVerifiedAt: budget.remoteVerifiedAt,
          },
        };
      },
    });
  }
}
