import {
  clinicLogoKeyToFreeze,
  clinicLogoPublicUrl,
} from '../../../../shared/storage/clinic-logo-url';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  staffDisplayName,
  staffNameSelect,
} from '../../../../shared/staff/staff-display-name';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { loadDocumentRegional } from '../../../../shared/locations/document-regional';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { resolveReferenceLocation } from '../../../../shared/locations/reference-location';
import {
  PatientConsent,
  StoredPatientConsentDocument,
  PatientConsentSummary,
} from '../../domain/entities/patient-consent.entity';
import {
  AlreadyCountersignedError,
  ConsentSigningContext,
  CountersignTarget,
  CreateCountersignatureRepoInput,
  CreatePatientConsentRepoInput,
  PatientConsentRepository,
  TemplateVersionChangedError,
} from '../../domain/ports/patient-consent-repository.port';

/** Columnas del listado: todo menos el texto, las firmas, IP y UA. */
const SUMMARY_SELECT = {
  id: true,
  tenantId: true,
  patientId: true,
  templateId: true,
  templateVersion: true,
  treatmentPlanId: true,
  title: true,
  signerType: true,
  signerName: true,
  signerDocument: true,
  professionalName: true,
  contentHash: true,
  signedAt: true,
  recordedById: true,
  ...REMOTE_SELECT_FIELDS(),
} satisfies Prisma.PatientConsentSelect;

/**
 * DX-243: lo que dice si es a distancia y si ya firmó el profesional: las
 * evidencias congeladas, quién debe firmar (de la solicitud) y la hora de su
 * firma. Sin la firma del profesional en sí (pesa).
 */
function REMOTE_SELECT_FIELDS() {
  return {
    signatureRequestId: true,
    remoteChannel: true,
    remoteDestinationMasked: true,
    remoteSentAt: true,
    remoteOpenedAt: true,
    remoteVerifiedAt: true,
    signatureRequest: { select: { professionalUserId: true } },
    countersignature: { select: { signedAt: true } },
  } as const;
}

type RemoteFields = Prisma.PatientConsentGetPayload<{
  select: ReturnType<typeof REMOTE_SELECT_FIELDS>;
}> & { signedAt: Date };

/** Evidencias, hora de la firma del profesional y si está completo. */
function remoteOf(
  row: RemoteFields,
): Pick<PatientConsentSummary, 'remote' | 'professionalSignedAt' | 'complete'> {
  if (
    !row.signatureRequestId ||
    !row.remoteChannel ||
    !row.remoteDestinationMasked ||
    !row.remoteSentAt ||
    !row.remoteOpenedAt ||
    !row.remoteVerifiedAt ||
    !row.signatureRequest
  ) {
    // Firmado en pantalla: las dos firmas a la vez (el CHECK lo garantiza).
    return { remote: null, professionalSignedAt: row.signedAt, complete: true };
  }
  const countersignedAt = row.countersignature?.signedAt ?? null;
  return {
    remote: {
      signatureRequestId: row.signatureRequestId,
      channel: row.remoteChannel,
      destinationMasked: row.remoteDestinationMasked,
      sentAt: row.remoteSentAt,
      openedAt: row.remoteOpenedAt,
      verifiedAt: row.remoteVerifiedAt,
      professionalUserId: row.signatureRequest.professionalUserId,
    },
    professionalSignedAt: countersignedAt,
    complete: countersignedAt !== null,
  };
}

const FULL_INCLUDE = {
  signatureRequest: { select: { professionalUserId: true } },
  countersignature: {
    select: {
      signedAt: true,
      professionalName: true,
      professionalSignature: true,
      contentHash: true,
    },
  },
} as const;

type PrismaPatientConsent = Prisma.PatientConsentGetPayload<{
  include: typeof FULL_INCLUDE;
}>;

function toSummary(
  row: Prisma.PatientConsentGetPayload<{ select: typeof SUMMARY_SELECT }>,
): PatientConsentSummary {
  return {
    id: row.id,
    tenantId: row.tenantId,
    patientId: row.patientId,
    templateId: row.templateId,
    templateVersion: row.templateVersion,
    treatmentPlanId: row.treatmentPlanId,
    title: row.title,
    signerType: row.signerType,
    signerName: row.signerName,
    signerDocument: row.signerDocument,
    professionalName: row.professionalName,
    contentHash: row.contentHash,
    signedAt: row.signedAt,
    recordedById: row.recordedById,
    ...remoteOf(row),
  };
}

function mapToEntity(row: PrismaPatientConsent): PatientConsent {
  return {
    id: row.id,
    tenantId: row.tenantId,
    patientId: row.patientId,
    templateId: row.templateId,
    templateVersion: row.templateVersion,
    treatmentPlanId: row.treatmentPlanId,
    title: row.title,
    body: row.body,
    signerType: row.signerType,
    signerName: row.signerName,
    signerDocument: row.signerDocument,
    professionalName: row.professionalName,
    patientSignature: row.patientSignature,
    // A distancia, la firma del profesional vive en su propia tabla.
    professionalSignature:
      row.professionalSignature ??
      row.countersignature?.professionalSignature ??
      null,
    contentHash: row.contentHash,
    signedAt: row.signedAt,
    recordedById: row.recordedById,
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
    ...remoteOf(row),
  };
}

const UNKNOWN_PROFESSIONAL = 'Profesional';

@Injectable()
export class PrismaPatientConsentRepository implements PatientConsentRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * Todo bajo `runWithTenant` (RLS): un paciente o un plan de otra clínica no
   * se ven y salen como "no encontrado". El plan se busca además por
   * `patientId`: un plan de OTRO paciente de la misma clínica tampoco vale.
   * `tenants` y `users` no tienen RLS (tablas globales): se acotan por el
   * tenant del contexto y por el usuario del token.
   */
  async loadSigningContext(params: {
    patientId: string;
    treatmentPlanId?: string;
    professionalUserId: string;
  }): Promise<ConsentSigningContext | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(
      async (tx) => {
        const patient = await tx.patient.findFirst({
          where: { id: params.patientId, deletedAt: null },
          select: {
            firstName: true,
            lastName: true,
            documentType: true,
            docTypeLabel: true,
            docNumber: true,
          },
        });
        if (!patient) return null;

        const [tenant, user, membership, location] = await Promise.all([
          tx.tenant.findFirst({
            where: { id: tenantId, deletedAt: null },
            select: { name: true },
          }),
          tx.user.findFirst({
            where: { id: params.professionalUserId },
            select: staffNameSelect(tenantId),
          }),
          // DX-421: el rol de la membresía VIVA (la regla del profesional).
          tx.clinicMembership.findFirst({
            where: {
              tenantId,
              userId: params.professionalUserId,
              deletedAt: null,
              user: { deletedAt: null },
            },
            select: { role: true },
          }),
          resolveReferenceLocation(
            tx,
            tenantId,
            this.tenantContext.getLocationId() ?? null,
          ),
        ]);

        let plan: ConsentSigningContext['plan'];
        if (params.treatmentPlanId !== undefined) {
          const found = await tx.treatmentPlan.findFirst({
            where: {
              id: params.treatmentPlanId,
              patientId: params.patientId,
              deletedAt: null,
            },
            select: {
              id: true,
              items: {
                where: { deletedAt: null },
                orderBy: { createdAt: 'asc' },
                select: { toothNumber: true, catalogItemId: true },
              },
            },
          });
          if (!found) {
            plan = null;
          } else {
            const catalog = await tx.dentalCatalogItem.findMany({
              where: { id: { in: found.items.map((i) => i.catalogItemId) } },
              select: { id: true, labelEs: true },
            });
            const labels = new Map(catalog.map((c) => [c.id, c.labelEs]));
            plan = {
              id: found.id,
              items: found.items.map((item) => ({
                label: labels.get(item.catalogItemId) ?? 'Procedimiento',
                toothNumber: item.toothNumber,
              })),
            };
          }
        }

        const { documentType, ...rest } = patient;
        return {
          patient: { ...rest, docType: documentType },
          clinicName: tenant?.name ?? '',
          professionalName: staffDisplayName(user) ?? UNKNOWN_PROFESSIONAL,
          professionalRole: membership?.role ?? null,
          timeZone: location.timeZone,
          location: {
            id: location.id,
            locale: location.locale,
            hourCycle: location.hourCycle,
          },
          plan,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async create(input: CreatePatientConsentRepoInput): Promise<PatientConsent> {
    const tenantId = this.tenantContext.requireTenantId();
    // Append-only: un INSERT. Este repositorio no tiene update ni delete, y un
    // trigger de la base rechaza ambos (20261016180000_patient_consents).
    const row = await this.prisma.runWithTenant(async (tx) => {
      // DX-019-ter: el consentimiento congela la clave del logo de este
      // instante, leída en la transacción que lo firma (fuera de
      // `contentHash`: la protege el trigger). NULL = se firmó sin logo.
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { logoKey: true },
      });
      // DX-058: la versión de la plantilla se vuelve a comprobar AQUÍ, con la
      // fila bloqueada en FOR SHARE hasta el COMMIT: espera a una edición en
      // curso (que la toma FOR UPDATE) y lee la versión ya confirmada. Así no
      // queda hueco entre la comprobación del caso de uso y el INSERT.
      const [template] = await tx.$queryRaw<{ version: number }[]>`
        SELECT "version" FROM "consent_templates"
         WHERE "id" = ${input.templateId}::uuid AND "tenantId" = ${tenantId}::uuid
           FOR SHARE`;
      if (!template || template.version !== input.templateVersion) {
        throw new TemplateVersionChangedError();
      }
      return tx.patientConsent.create({
        data: {
          tenantId,
          ...input,
          clinicLogoKey: clinicLogoKeyToFreeze(tenant.logoKey),
        },
        include: FULL_INCLUDE,
      });
    });
    return mapToEntity(row);
  }

  async listByPatient(patientId: string): Promise<PatientConsentSummary[]> {
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.patientConsent.findMany({
        where: { patientId },
        orderBy: [{ signedAt: 'desc' }, { id: 'desc' }],
        select: SUMMARY_SELECT,
      }),
    );
    return rows.map(toSummary);
  }

  async findCountersignTarget(
    patientId: string,
    id: string,
  ): Promise<CountersignTarget | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.patientConsent.findFirst({
        where: { id, patientId },
        select: {
          id: true,
          patientId: true,
          contentHash: true,
          signatureRequest: {
            select: { professionalUserId: true, professionalName: true },
          },
          countersignature: { select: { id: true } },
        },
      }),
    );
    if (!row) return null;
    return {
      id: row.id,
      patientId: row.patientId,
      contentHash: row.contentHash,
      remote: row.signatureRequest,
      countersigned: row.countersignature !== null,
    };
  }

  async countersign(
    input: CreateCountersignatureRepoInput,
    onCompleted?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<PatientConsentSummary> {
    const tenantId = this.tenantContext.requireTenantId();
    try {
      // Un INSERT: la tabla es append-only y su trigger exige que el
      // consentimiento sea a distancia y no tenga ya la firma.
      const row = await this.prisma.runWithTenant(async (tx) => {
        await tx.patientConsentCountersignature.create({
          data: { tenantId, ...input },
        });
        // DX-422: el estado del PDF firmado nace PENDING con la firma que
        // lo completa, y su trabajo se encola en la misma transacción.
        await tx.signedConsentPdf.create({
          data: {
            tenantId,
            patientId: input.patientId,
            consentId: input.consentId,
          },
        });
        await onCompleted?.(tx);
        return tx.patientConsent.findFirstOrThrow({
          where: { id: input.consentId, patientId: input.patientId },
          select: SUMMARY_SELECT,
        });
      });
      return toSummary(row);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new AlreadyCountersignedError();
      }
      throw error;
    }
  }

  async findDocument(
    patientId: string,
    id: string,
  ): Promise<StoredPatientConsentDocument | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.patientConsent.findFirst({
        where: { id, patientId },
        include: {
          ...FULL_INCLUDE,
          // DX-354: la sede de una firma a distancia, para el `regional`.
          signatureRequest: {
            select: { professionalUserId: true, locationId: true },
          },
          patient: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              documentType: true,
              docTypeLabel: true,
              docNumber: true,
            },
          },
        },
      });
      if (!row) return null;
      const tenant = await tx.tenant.findFirst({
        where: { id: tenantId },
        select: { name: true },
      });
      const {
        patient: { documentType, ...patient },
        ...consent
      } = row;
      // DX-354: el consentimiento no guarda sede propia. La de su solicitud de
      // firma a distancia; uno firmado en pantalla, la sede en contexto o, sin
      // ella, la principal. Un impreso nunca se formatea con el navegador.
      const regional = await loadDocumentRegional(
        tx,
        tenantId,
        consent.signatureRequest?.locationId ??
          this.tenantContext.getLocationId() ??
          null,
      );
      return {
        ...mapToEntity(consent),
        regional,
        clinic: {
          name: tenant?.name ?? '',
          // DX-019-ter: el logo congelado al firmar, nunca el de hoy; NULL
          // = se firmó sin logo y se reimprime sin él.
          logoUrl: clinicLogoPublicUrl(consent.clinicLogoKey),
        },
        patient: { ...patient, docType: documentType },
        countersignature: consent.countersignature,
      };
    });
  }
}
