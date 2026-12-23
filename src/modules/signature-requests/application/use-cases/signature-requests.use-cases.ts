import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  ConsentSignerType,
  ResponsibleRelationship,
  SignatureRequestChannel,
  SignatureRequestType,
  TreatmentPlanStatus,
} from '@prisma/client';
import { describeDeliveryError } from '../../../notifications/email/application/retry-policy';
import {
  CONSENT_TEMPLATE_REPOSITORY,
  type ConsentTemplateRepository,
} from '../../../consents/domain/ports/consent-template-repository.port';
import {
  composeConsentBody,
  ConsentDocumentRenderer,
  guardianOf,
} from '../../../consents/application/use-cases/patient-consents.use-cases';
import { CONSENT_PROFESSIONAL_NOT_ELIGIBLE_CODE } from '../../../consents/domain/consent-professional';
import { matchesExpectedProcedures } from '../../../consents/domain/expected-procedures';
import { usesVariable } from '../../../consents/domain/render-consent';
import {
  composeQuoteContent,
  PLAN_NOT_FOUND_MESSAGE,
  PLAN_QUOTE_COMPOSITION,
  firstIssueValidity,
  quoteDayText,
  quoteSourceExpiry,
  quoteValidityOf,
} from '../../../treatment-plans/application/use-cases/plan-quote.use-cases';
import { quoteExpiredConflict } from '../../../treatment-plans/application/quote-expiry';
import { quoteExpiredRemoteMessage } from '../../../treatment-plans/domain/expired-quote-acceptance';
import {
  computeQuoteHash,
  type QuoteComposition,
} from '../../../treatment-plans/domain/plan-quote';
import {
  documentText,
  documentTypeName,
  type ClinicDocumentTypeNames,
} from '../../../patients/domain/document-type';
import { DocumentTypeNamesReader } from '../../../patients/domain/ports/document-type-names-repository.port';
import { PATIENT_NOT_FOUND_MESSAGE } from '../../../patients/application/assert-patient-in-clinic';
import { requireLocationFormat } from '../../../../shared/locations/location-regional';
import { resolveCatalogLanguage } from '../../../../shared/i18n/patient-language';
import {
  DEFAULT_EMAIL_LOCALE,
  EMAIL_LOCALES,
  type EmailLocale,
} from '../../../notifications/email/domain/email-message';
import { maskEmail } from '../../../../shared/privacy/mask-email';
import { civilDateIn } from '../../../../shared/time/civil-day';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type {
  SignatureRequestListRow,
  SignatureRequestSummary,
} from '../../domain/entities/signature-request.entity';
import {
  SIGNATURE_REQUEST_REPOSITORY,
  budgetNotPresentedMessage,
  type CreateSignatureRequestOptions,
  type CreateSignatureRequestRepoInput,
  type SignaturePlanOption,
  type SignatureProfessional,
  type SignatureRecipientContext,
  type SignatureRequestRepository,
} from '../../domain/ports/signature-request-repository.port';
import {
  resolveSignatureRecipient,
  type SignatureRecipient,
} from '../../domain/signature-recipient';
import { signatureRequestStatus } from '../../domain/signature-request-status';
import {
  buildSignatureUrl,
  generateSignatureToken,
  hashSignatureToken,
  signatureLinkExpiry,
} from '../../domain/signature-token';
import { SIGNATURE_CLOCK, type SignatureClock } from '../signature-clock';
import {
  SIGNATURE_EMAIL_SENDER,
  type SignatureEmailSender,
} from '../signature-email';
import type { SignatureRequestEmailVars } from '../../../notifications/email/domain/email-message';
import {
  BUDGET_SECOND_CURRENCY_SOURCE,
  composeBudgetPresentation,
  NO_SECOND_CURRENCY,
  requestedSecondCurrencyError,
  SECOND_CURRENCY_ONLY_BUDGET_MESSAGE,
  type BudgetSecondCurrencySource,
} from '../budget-presentation';

export const SIGNATURE_BUDGET_PLAN_REQUIRED_MESSAGE =
  'Elige el presupuesto que quieres enviar a aceptar.';
export const SIGNATURE_BUDGET_ROLE_MESSAGE =
  'Solo el odontólogo o la administración envían un presupuesto a aceptar.';
export const SIGNATURE_BUDGET_EMPTY_MESSAGE =
  'El presupuesto no tiene ítems: agrega al menos un procedimiento antes de enviarlo.';
/** 409: solo un presupuesto «Presentado» (y sin aceptar) se envía a aceptar. */
export { budgetNotPresentedMessage };
/** Título de la solicitud BUDGET (la ficha y la página pública). */
export const BUDGET_REQUEST_TITLE = 'Presupuesto de tratamiento';
/**
 * Condiciones que acepta el paciente al firmar (se congelan en la solicitud,
 * como el texto de un consentimiento). Los importes, la validez y la moneda
 * van en la foto del presupuesto.
 */
export const BUDGET_ACCEPTANCE_TERMS =
  'Al firmar aceptas este presupuesto y el plan de tratamiento que describe, con los importes, descuentos y la moneda indicados. El presupuesto es válido hasta la fecha que figura en él; si la clínica cambia algún ítem o precio, este enlace deja de servir y recibirás uno nuevo. Si el presupuesto tenía otras opciones, aceptar esta las rechaza.';
export const SIGNATURE_TEMPLATE_REQUIRED_MESSAGE =
  'Elige la plantilla del consentimiento que quieres enviar.';
export const SIGNATURE_INVALID_HOST_MESSAGE = 'Host no válido';
// DX-421: la misma regla que la firma en la clínica (CONSENT_PROFESSIONAL_ROLES).
export const SIGNATURE_PROFESSIONAL_INVALID_MESSAGE =
  'Ese profesional no puede firmar consentimientos en esta clínica: elige un odontólogo o un administrador activo.';
export const SIGNATURE_PROFESSIONAL_REQUIRED_MESSAGE =
  'Elige el profesional que firmará el consentimiento después en la app.';
export const SIGNATURE_REQUEST_NOT_FOUND_MESSAGE =
  'Solicitud de firma no encontrada';
export const SIGNATURE_NOT_PENDING_MESSAGE =
  'Esta solicitud ya está firmada o anulada: no hay nada que anular.';

/** Historial de la ficha: las últimas solicitudes del paciente. */
export const PATIENT_SIGNATURE_REQUESTS_LIMIT = 50;

export interface SignatureActor {
  userId: string;
  /**
   * DX-421: su rol es de CONSENT_PROFESSIONAL_ROLES (odontólogo o ADMIN):
   * sin `professionalId`, el profesional que firma es él. Si no (asistente,
   * recepción), tiene que elegir uno.
   */
  consentProfessional: boolean;
  /**
   * DX-415: decide el plan (TREATMENT_PLAN_DECISION_ROLES: odontólogo y
   * ADMIN). Solo él envía un presupuesto a aceptar: al firmarlo el paciente,
   * el plan pasa a ACCEPTED a nombre de quien lo envió, y la asistente y
   * recepción no aceptan planes (DX-040).
   */
  decidesPlans: boolean;
}

/** Fila de la ficha con su estado efectivo (caducar depende de la hora). */
export function toSignatureRequestSummary(
  row: SignatureRequestListRow,
  now: Date,
): SignatureRequestSummary {
  const { request, consent } = row;
  return {
    id: request.id,
    patientId: request.patientId,
    locationId: request.locationId,
    type: request.type,
    channel: request.channel,
    templateId: request.templateId,
    templateVersion: request.templateVersion,
    treatmentPlanId: request.treatmentPlanId,
    title: request.title,
    destinationMasked: request.destinationMasked,
    signerType: request.signerType,
    signerName: request.signerName,
    professionalUserId: request.professionalUserId,
    professionalName: request.professionalName,
    // Un presupuesto queda completo con la firma del paciente: no lleva
    // firma del profesional (la aceptación en la clínica tampoco).
    status: signatureRequestStatus(
      {
        ...request,
        countersigned:
          request.type === SignatureRequestType.BUDGET ||
          consent?.countersignedAt != null,
      },
      now,
    ),
    sentAt: request.createdAt,
    sentByName: row.sentByName,
    origin: request.origin,
    expiresAt: request.expiresAt,
    openedAt: request.openedAt,
    verifiedAt: request.verifiedAt,
    lockedAt: request.lockedAt,
    failedAttempts: request.failedAttempts,
    signedAt: request.signedAt,
    revokedAt: request.revokedAt,
    consentId: consent?.id ?? null,
    signedIpAddress:
      consent?.ipAddress ?? row.budgetAcceptance?.ipAddress ?? null,
    budgetAcceptanceId: row.budgetAcceptance?.id ?? null,
    countersignedAt: consent?.countersignedAt ?? null,
    signedPdfStatus: consent?.signedPdf?.status ?? null,
    signedPdfDocumentId: consent?.signedPdf?.documentId ?? null,
    signedPdfCopySentAt: consent?.signedPdf?.copySentAt ?? null,
  };
}

function responsibleDocument(
  doc: SignatureRecipientContext['responsibles'][number]['document'],
  names: ClinicDocumentTypeNames,
): string | null {
  if (!doc.docNumber) return null;
  return doc.docType
    ? documentText(
        documentTypeName(doc.docType, doc.docTypeLabel, names),
        doc.docNumber,
      )
    : doc.docNumber;
}

function decideRecipient(
  ctx: SignatureRecipientContext,
  names: ClinicDocumentTypeNames,
  patientDocument: string | null,
  now: Date,
): SignatureRecipient {
  return resolveSignatureRecipient({
    patient: { ...ctx.patient, document: patientDocument },
    responsibles: ctx.responsibles.map((r) => ({
      ...r,
      documentText: responsibleDocument(r.document, names),
    })),
    majorityAge: ctx.majorityAge,
    today: civilDateIn(now, ctx.timeZone),
    timeZone: ctx.timeZone,
    majorityReview: ctx.majorityReview,
  });
}

export interface SignatureRequestOptions {
  templates: {
    id: string;
    title: string;
    version: number;
    /** El texto pinta {{tratamiento}}: sin plan, una frase neutra (DX-060). */
    usesTreatment: boolean;
    /** La última vez que el paciente lo firmó y quedó completo (o null). */
    lastCompletedAt: Date | null;
    /** DX-421-bis: lo que espera en el plan, por nombre (vacío = nada). */
    expectedProcedures: string[];
  }[];
  /**
   * Quienes firman un consentimiento como profesional (DX-421:
   * CONSENT_PROFESSIONAL_ROLES, odontólogo y ADMIN vivos).
   */
  professionals: SignatureProfessional[];
  /** El propio usuario si es uno de ellos; si no, null (debe elegir). */
  defaultProfessionalId: string | null;
  /** Planes del paciente para {{tratamiento}}, también para recepción. */
  plans: (Omit<SignaturePlanOption, 'catalogItemIds'> & {
    /** DX-421-bis: plantillas que esperan procedimientos que el plan no trae. */
    mismatchedTemplateIds: string[];
  })[];
  recipient: {
    allowed: boolean;
    /** Por qué no se puede enviar (sin email, menor sin responsable, baja). */
    reason: string | null;
    destinationMasked: string | null;
    signerType: 'PATIENT' | 'GUARDIAN' | null;
    signerName: string | null;
    /**
     * DX-060-bis: con un tutor, su documento y su relación según la ficha
     * (precargan el modal, que puede corregirlos); `null` si no constan.
     */
    signerDocument: string | null;
    signerRelationship: ResponsibleRelationship | null;
    minor: boolean;
  };
}

/**
 * `GET /patients/:patientId/signature-requests/options`: lo que necesita el
 * modal «Enviar a firmar», también para recepción (que no lee las plantillas
 * ni la ficha clínica): plantillas activas (título, versión, si usan
 * {{tratamiento}} y si el paciente ya las completó), profesionales que pueden
 * firmar, planes del paciente (estado y fecha, como los ve recepción en
 * «Presupuestos») y a quién iría (enmascarado) o por qué no se puede.
 */
@Injectable()
export class GetSignatureRequestOptionsUseCase {
  constructor(
    @Inject(SIGNATURE_REQUEST_REPOSITORY)
    private readonly repo: SignatureRequestRepository,
    @Inject(CONSENT_TEMPLATE_REPOSITORY)
    private readonly templates: ConsentTemplateRepository,
    private readonly documentTypeNames: DocumentTypeNamesReader,
    @Inject(SIGNATURE_CLOCK) private readonly clock: SignatureClock,
  ) {}

  async execute(
    patientId: string,
    actor: SignatureActor,
  ): Promise<SignatureRequestOptions> {
    const ctx = await this.repo.loadRecipientContext(patientId);
    if (!ctx) throw new NotFoundException(PATIENT_NOT_FOUND_MESSAGE);
    const [templates, professionals, plans, completed, names] =
      await Promise.all([
        this.templates.list({ active: true }),
        this.repo.listProfessionals(),
        this.repo.listPlans(patientId),
        this.repo.listCompletedConsents(patientId),
        this.documentTypeNames.get(),
      ]);
    const lastCompleted = new Map<string, Date>();
    for (const c of completed) {
      const seen = lastCompleted.get(c.templateId);
      if (!seen || c.signedAt > seen)
        lastCompleted.set(c.templateId, c.signedAt);
    }
    const recipient = decideRecipient(ctx, names, null, this.clock());
    return {
      templates: templates.map((t) => ({
        id: t.id,
        title: t.title,
        version: t.version,
        usesTreatment: usesVariable(t.body, 'tratamiento'),
        lastCompletedAt: lastCompleted.get(t.id) ?? null,
        expectedProcedures: t.procedures.map((p) => p.name),
      })),
      professionals,
      // Solo si quien envía puede firmar como profesional (la misma lista).
      defaultProfessionalId: professionals.some((p) => p.id === actor.userId)
        ? actor.userId
        : null,
      plans: plans.map(({ catalogItemIds, ...plan }) => ({
        ...plan,
        mismatchedTemplateIds: templates
          .filter((t) => !matchesExpectedProcedures(t, catalogItemIds))
          .map((t) => t.id),
      })),
      recipient: recipient.ok
        ? {
            allowed: true,
            reason: null,
            destinationMasked: maskEmail(recipient.email),
            signerType: recipient.signerType,
            signerName: recipient.signerName,
            // El del paciente no hace falta: solo el tutor lo escribe.
            signerDocument:
              recipient.signerType === ConsentSignerType.GUARDIAN
                ? recipient.signerDocument
                : null,
            signerRelationship: recipient.signerRelationship,
            minor: recipient.minor,
          }
        : {
            allowed: false,
            reason: recipient.reason,
            destinationMasked: null,
            signerType: null,
            signerName: null,
            signerDocument: null,
            signerRelationship: null,
            minor: false,
          },
    };
  }
}

export interface CreateSignatureRequestInput {
  type: SignatureRequestType;
  channel: SignatureRequestChannel;
  templateId?: string;
  treatmentPlanId?: string;
  professionalId?: string;
  /**
   * DX-560 (solo BUDGET): segunda moneda orientativa que elige quien envía
   * (ISO 4217, distinta de la del plan y del catálogo de monedas). Sin ella,
   * la de la sede si es distinta de la del plan; si no, ninguna.
   */
  secondCurrency?: string;
  /**
   * DX-060-bis (solo CONSENT, cuando firma el responsable de un menor):
   * nombre, documento y relación del tutor, como en la firma en la clínica.
   * Sin ellos, los del responsable en la ficha. El texto congelado abre con
   * la cláusula de representación; sin nombre o sin documento, 400.
   */
  guardianName?: string;
  guardianDocument?: string;
  guardianRelationship?: ResponsibleRelationship;
}

export interface CreatedSignatureRequest extends SignatureRequestSummary {
  /** false si el email no se pudo encolar (la solicitud queda registrada). */
  emailQueued: boolean;
}

/**
 * `POST /patients/:patientId/signature-requests` (DX-243): congela el texto
 * del consentimiento (plantilla + paciente + plan + profesional, como la
 * vista previa en pantalla) y lo envía por email al paciente o, si es menor,
 * a su responsable. El token solo viaja en el email; se guarda su hash.
 * Anula la solicitud anterior del mismo paciente y plantilla que aún
 * esperaba. Nada que falle deja una solicitud a medias: todo se comprueba
 * antes de escribir.
 *
 * BUDGET (DX-415): congela la FOTO del presupuesto de un plan «Presentado»
 * (la misma que firma la aceptación en la clínica, DX-012) y su hash; anula
 * el enlace anterior del mismo plan que aún esperaba.
 */
@Injectable()
export class CreateSignatureRequestUseCase {
  constructor(
    @Inject(SIGNATURE_REQUEST_REPOSITORY)
    private readonly repo: SignatureRequestRepository,
    private readonly renderer: ConsentDocumentRenderer,
    private readonly documentTypeNames: DocumentTypeNamesReader,
    @Inject(SIGNATURE_EMAIL_SENDER)
    private readonly email: SignatureEmailSender,
    private readonly tenantContext: TenantContextService,
    @Inject(SIGNATURE_CLOCK) private readonly clock: SignatureClock,
    // DX-502: v4, o como antes de DX-502 con PLAN_QUOTE_COMPOSE_V4=false.
    @Optional()
    @Inject(PLAN_QUOTE_COMPOSITION)
    private readonly composition: QuoteComposition = 'current',
    // DX-560: la segunda moneda de la sede y su tasa guardada (nunca el
    // proveedor). Sin ella (tests), el enlace va sin segunda moneda.
    @Optional()
    @Inject(BUDGET_SECOND_CURRENCY_SOURCE)
    private readonly secondCurrency: BudgetSecondCurrencySource = NO_SECOND_CURRENCY,
  ) {}

  async execute(
    patientId: string,
    input: CreateSignatureRequestInput,
    actor: SignatureActor,
    link: { protocol: string; host: string | null },
  ): Promise<CreatedSignatureRequest> {
    if (input.type === SignatureRequestType.BUDGET) {
      return this.createBudget(patientId, input, actor, link);
    }
    if (input.secondCurrency !== undefined) {
      throw new BadRequestException(SECOND_CURRENCY_ONLY_BUDGET_MESSAGE);
    }
    if (!input.templateId) {
      throw new BadRequestException(SIGNATURE_TEMPLATE_REQUIRED_MESSAGE);
    }
    if (!link.host) {
      throw new BadRequestException(SIGNATURE_INVALID_HOST_MESSAGE);
    }
    const professionalId =
      input.professionalId ?? (actor.consentProfessional ? actor.userId : null);
    if (!professionalId) {
      throw new BadRequestException(SIGNATURE_PROFESSIONAL_REQUIRED_MESSAGE);
    }
    const professional = await this.repo.findProfessional(professionalId);
    if (!professional) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: CONSENT_PROFESSIONAL_NOT_ELIGIBLE_CODE,
        message: SIGNATURE_PROFESSIONAL_INVALID_MESSAGE,
      });
    }

    const now = this.clock();
    // El mismo texto que vería en pantalla (404 paciente/plan/plantilla, 400
    // plantilla desactivada, 409 sede sin formato si pinta {{fecha}}).
    const prepared = await this.renderer.render(
      patientId,
      { templateId: input.templateId, treatmentPlanId: input.treatmentPlanId },
      professional.id,
      now,
    );
    // SEC-045: la solicitud se guarda en la sede del texto (la activa o, sin
    // ella, la principal); un miembro restringido no escribe en otra sede
    // (después no podría ni anularla).
    this.tenantContext.assertLocationAllowed(prepared.context.location.id);
    const ctx = await this.repo.loadRecipientContext(patientId);
    if (!ctx) throw new NotFoundException(PATIENT_NOT_FOUND_MESSAGE);
    const recipient = decideRecipient(
      ctx,
      // DX-524: el nombre de la sede del texto.
      await this.documentTypeNames.get(prepared.context.location.id),
      prepared.document,
      now,
    );
    if (!recipient.ok) {
      throw new UnprocessableEntityException(recipient.reason);
    }
    // DX-060-bis: si firma el responsable, el texto lleva la misma cláusula
    // de representación que en la clínica (400 sin nombre o sin documento).
    const guardian =
      recipient.signerType === ConsentSignerType.GUARDIAN
        ? guardianOf({
            signerType: ConsentSignerType.GUARDIAN,
            guardianName: input.guardianName ?? recipient.signerName,
            guardianDocument:
              input.guardianDocument ?? recipient.signerDocument ?? undefined,
            guardianRelationship:
              input.guardianRelationship ??
              recipient.signerRelationship ??
              undefined,
          })
        : null;
    // DX-421: con el responsable, «Yo, <responsable>, en representación de
    // <menor>, autorizo…» (y la cláusula del principio).
    const body = composeConsentBody(prepared.source, prepared.values, guardian);
    // El formato de la sede pinta la caducidad del email (409 si le falta).
    const format = requireLocationFormat(prepared.context.location);
    await this.email.assertCanSend(recipient.email);

    const token = generateSignatureToken();
    const expiresAt = signatureLinkExpiry(now);
    const destinationMasked = maskEmail(recipient.email);
    return this.createAndSend(
      {
        locationId: prepared.context.location.id,
        patientId,
        type: input.type,
        channel: input.channel,
        templateId: prepared.template.id,
        templateVersion: prepared.template.version,
        treatmentPlanId: input.treatmentPlanId ?? null,
        title: prepared.title,
        body,
        professionalUserId: professional.id,
        professionalName: prepared.context.professionalName,
        signerType: recipient.signerType,
        // Quien firma es quien nombra la cláusula (sellado con el texto).
        signerName: guardian?.name ?? recipient.signerName,
        signerDocument: guardian?.document ?? recipient.signerDocument,
        destination: recipient.email,
        destinationMasked,
        tokenHash: hashSignatureToken(token),
        expiresAt,
        createdById: actor.userId,
        createdAt: now,
      },
      now,
      {
        to: recipient.email,
        locale: signatureEmailLocale(ctx.patient.preferredLanguage),
        vars: {
          recipientFirstName: recipient.greetingName,
          patientFirstName: recipient.patientFirstName,
          clinicName: prepared.context.clinicName,
          url: buildSignatureUrl(link.protocol, link.host, token),
          expiresAtLabel: format.longDateTime(
            expiresAt,
            prepared.context.timeZone,
          ),
        },
      },
    );
  }

  /**
   * DX-415: envía a aceptar el presupuesto de un plan «Presentado». La sede es
   * la del presupuesto (la activa o, sin ella, la principal); el profesional
   * que nombra el presupuesto es el que creó el plan, y la solicitud queda a
   * nombre de quien la envía (no hay firma del profesional después).
   */
  private async createBudget(
    patientId: string,
    input: CreateSignatureRequestInput,
    actor: SignatureActor,
    link: { protocol: string; host: string | null },
  ): Promise<CreatedSignatureRequest> {
    if (!actor.decidesPlans) {
      throw new ForbiddenException(SIGNATURE_BUDGET_ROLE_MESSAGE);
    }
    if (!input.treatmentPlanId) {
      throw new BadRequestException(SIGNATURE_BUDGET_PLAN_REQUIRED_MESSAGE);
    }
    if (!link.host) {
      throw new BadRequestException(SIGNATURE_INVALID_HOST_MESSAGE);
    }
    const ctx = await this.repo.loadRecipientContext(patientId);
    if (!ctx) throw new NotFoundException(PATIENT_NOT_FOUND_MESSAGE);
    const budget = await this.repo.loadBudget(patientId, input.treatmentPlanId);
    if (!budget) throw new NotFoundException(PLAN_NOT_FOUND_MESSAGE);
    const { quote } = budget;
    // SEC-045: como el consentimiento, no se escribe en una sede ajena.
    this.tenantContext.assertLocationAllowed(quote.location.id);
    if (
      quote.plan.status !== TreatmentPlanStatus.PRESENTED ||
      quote.acceptance
    ) {
      throw new ConflictException(
        budgetNotPresentedMessage(
          quote.acceptance ? TreatmentPlanStatus.ACCEPTED : quote.plan.status,
        ),
      );
    }
    if (quote.items.length === 0) {
      throw new BadRequestException(SIGNATURE_BUDGET_EMPTY_MESSAGE);
    }
    // DX-560: la segunda moneda elegida, distinta de la del plan y existente.
    if (input.secondCurrency !== undefined) {
      const error = await requestedSecondCurrencyError(
        this.secondCurrency,
        input.secondCurrency,
        quote.plan.currency,
      );
      if (error) throw new BadRequestException(error);
    }

    const now = this.clock();
    // DX-379 (C): un presupuesto vencido no se envía a firmar a distancia (el
    // paciente no puede elegir cómo aceptarlo): primero se actualizan sus
    // precios («Actualizar precios» renueva la validez).
    const expiry = quoteSourceExpiry(quote, now);
    if (expiry.expired && expiry.validUntil !== null) {
      throw quoteExpiredConflict(
        expiry.validUntil,
        quoteExpiredRemoteMessage(quoteDayText(quote, expiry.validUntil)),
      );
    }
    // DX-524: el nombre de la sede del plan, como en el presupuesto.
    const names = await this.documentTypeNames.get(quote.location.id);
    // DX-379: la validez guardada del plan (fijada al presentarlo). Un plan
    // sin ella (anterior a DX-379) la recibe ahora: enviarlo a firmar es
    // emitirlo, con la misma regla que la primera impresión (M-3); se guarda
    // en la transacción que crea la solicitud y la foto lleva esas fechas.
    const firstIssue = firstIssueValidity(quote, now);
    const content = composeQuoteContent(
      quote,
      firstIssue ?? quoteValidityOf(quote, now),
      names,
      this.composition,
    );
    const recipient = decideRecipient(
      ctx,
      names,
      content.patient.document,
      now,
    );
    if (!recipient.ok) {
      throw new UnprocessableEntityException(recipient.reason);
    }
    const format = requireLocationFormat(budget.location);
    await this.email.assertCanSend(recipient.email);
    // DX-560: cómo lo verá el paciente, congelado con la solicitud.
    const presentation = await composeBudgetPresentation(
      quote,
      content,
      this.secondCurrency,
      now,
      input.secondCurrency,
    );

    const token = generateSignatureToken();
    const expiresAt = signatureLinkExpiry(now);
    return this.createAndSend(
      {
        locationId: quote.location.id,
        patientId,
        type: SignatureRequestType.BUDGET,
        channel: input.channel,
        templateId: null,
        templateVersion: null,
        treatmentPlanId: quote.plan.id,
        title: BUDGET_REQUEST_TITLE,
        body: BUDGET_ACCEPTANCE_TERMS,
        budgetContent: content,
        budgetContentHash: computeQuoteHash(content),
        budgetPresentation: presentation,
        professionalUserId: actor.userId,
        professionalName: (
          content.professionalName ?? content.clinicName
        ).slice(0, 200),
        signerType: recipient.signerType,
        signerName: recipient.signerName,
        signerDocument: recipient.signerDocument,
        destination: recipient.email,
        destinationMasked: maskEmail(recipient.email),
        tokenHash: hashSignatureToken(token),
        expiresAt,
        createdById: actor.userId,
        createdAt: now,
      },
      now,
      {
        to: recipient.email,
        locale: signatureEmailLocale(ctx.patient.preferredLanguage),
        vars: {
          recipientFirstName: recipient.greetingName,
          patientFirstName: recipient.patientFirstName,
          clinicName: content.clinicName,
          url: buildSignatureUrl(link.protocol, link.host, token),
          expiresAtLabel: format.longDateTime(
            expiresAt,
            quote.location.timeZone,
          ),
        },
      },
      { planQuoteValidity: firstIssue ?? undefined },
    );
  }

  /**
   * DX-149-ter: guarda la solicitud y encola el email del enlace en UNA
   * transacción (el email, preparado antes de abrirla, lleva ya el id de la
   * solicitud). La misma transacción anula las anteriores del documento y
   * cancela sus emails pendientes; el tope del destinatario se cuenta bajo su
   * candado al encolar. Si no cabe (otro envío al mismo paciente ganó la
   * carrera), 429 en español y no queda nada a medias: ni solicitud nueva ni
   * la anterior anulada. El despachador se despierta tras el COMMIT. Nunca se
   * registra la URL ni el destinatario.
   */
  private async createAndSend(
    input: CreateSignatureRequestRepoInput,
    now: Date,
    link: { to: string; vars: SignatureRequestEmailVars; locale?: EmailLocale },
    options: CreateSignatureRequestOptions = {},
  ): Promise<CreatedSignatureRequest> {
    const id = randomUUID();
    const mail = await this.email.prepareLink({ ...link, referenceId: id });
    const created = await this.repo.create(
      { ...input, id },
      (tx, superseded) => mail.insert(tx, superseded),
      options,
    );
    mail.kick();
    const row = await this.repo.findById(created.id);
    if (!row) throw new NotFoundException(SIGNATURE_REQUEST_NOT_FOUND_MESSAGE);
    return { ...toSignatureRequestSummary(row, now), emailQueued: true };
  }
}

/** `GET /patients/:patientId/signature-requests`: lo que ve la ficha. */
@Injectable()
export class ListPatientSignatureRequestsUseCase {
  constructor(
    @Inject(SIGNATURE_REQUEST_REPOSITORY)
    private readonly repo: SignatureRequestRepository,
    @Inject(SIGNATURE_CLOCK) private readonly clock: SignatureClock,
  ) {}

  /** 404 (no lista vacía) si el paciente no es de esta clínica. */
  async execute(patientId: string): Promise<SignatureRequestSummary[]> {
    const ctx = await this.repo.loadRecipientContext(patientId);
    if (!ctx) throw new NotFoundException(PATIENT_NOT_FOUND_MESSAGE);
    const now = this.clock();
    const rows = await this.repo.listByPatient(
      patientId,
      PATIENT_SIGNATURE_REQUESTS_LIMIT,
    );
    return rows.map((row) => toSignatureRequestSummary(row, now));
  }
}

/**
 * `POST /patients/:patientId/signature-requests/:id/revoke`: anula un enlace
 * sin firmar (pendiente, abierto, bloqueado o caducado). Desde ese momento
 * responde «Enlace no válido». Cancela el email aún pendiente.
 */
@Injectable()
export class RevokeSignatureRequestUseCase {
  private readonly logger = new Logger('SignatureRequests');

  constructor(
    @Inject(SIGNATURE_REQUEST_REPOSITORY)
    private readonly repo: SignatureRequestRepository,
    @Inject(SIGNATURE_EMAIL_SENDER)
    private readonly email: SignatureEmailSender,
    private readonly tenantContext: TenantContextService,
    @Inject(SIGNATURE_CLOCK) private readonly clock: SignatureClock,
  ) {}

  async execute(
    patientId: string,
    id: string,
    revokedById: string,
  ): Promise<SignatureRequestSummary> {
    const found = await this.repo.findById(id);
    if (!found || found.request.patientId !== patientId) {
      throw new NotFoundException(SIGNATURE_REQUEST_NOT_FOUND_MESSAGE);
    }
    // SEC-045: una solicitud enviada desde otra sede es 403.
    this.tenantContext.assertLocationAllowed(found.request.locationId);
    const now = this.clock();
    const outcome = await this.repo.revoke({ id, revokedById, now });
    if (outcome === 'NOT_FOUND') {
      throw new NotFoundException(SIGNATURE_REQUEST_NOT_FOUND_MESSAGE);
    }
    if (outcome === 'NOT_PENDING') {
      throw new ConflictException(SIGNATURE_NOT_PENDING_MESSAGE);
    }
    try {
      await this.email.cancelPendingLink(id);
      // DX-561: el enlace iba en un aviso de seguimiento: si su email sigue
      // pendiente, tampoco sale.
      if (found.request.origin === 'FOLLOW_UP') {
        const messageId = await this.repo.followUpMessageIdOf(id);
        if (messageId) await this.email.cancelPendingFollowUp(messageId);
      }
    } catch (err) {
      this.logger.warn({
        event: 'signature_request.supersede_failed',
        signatureRequestId: id,
        error: describeDeliveryError(err),
      });
    }
    const fresh = await this.repo.findById(id);
    if (!fresh)
      throw new NotFoundException(SIGNATURE_REQUEST_NOT_FOUND_MESSAGE);
    return toSignatureRequestSummary(fresh, now);
  }
}

/**
 * DX-565: el email del enlace sale en el idioma del paciente si hay catálogo
 * para él (es/en); si no, en el de la clínica. Lo lee el responsable de un
 * menor en el idioma del menor, como el recordatorio.
 */
function signatureEmailLocale(
  preferredLanguage: string | null | undefined,
): EmailLocale {
  return resolveCatalogLanguage(
    preferredLanguage ?? null,
    EMAIL_LOCALES,
    DEFAULT_EMAIL_LOCALE,
  ).language;
}
