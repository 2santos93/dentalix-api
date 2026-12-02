import { loadDocumentRegional } from '../../../shared/locations/document-regional';
import { withClinicLogoUrl } from '../../../shared/storage/clinic-logo-url';
import { Injectable } from '@nestjs/common';
import {
  DataConsentChannel,
  DataConsentScope,
  MedicalHistorySubmissionStatus,
  Prisma,
} from '@prisma/client';
import {
  staffDisplayName,
  staffNameSelect,
} from '../../../shared/staff/staff-display-name';
import { lockLivePatientOrConflict } from '../../../shared/patients/lock-live-patient';
import { isValidTimeZone } from '../../../shared/time/civil-day';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { writeAuditEvent } from '../../audit/infrastructure/prisma-audit-event.repository';
import {
  insertMedicalHistoryVersionInTx,
  latestMedicalHistoryVersionInTx,
  mapMedicalHistoryVersion,
} from '../../medical-history/infrastructure/repositories/prisma-medical-history.repository';
import { lockPatientAnamnesis } from '../../medical-history/infrastructure/repositories/anamnesis-lock';
import { lastAnamnesisReview } from '../../medical-history/domain/medical-alert-flags';
import type { AnamnesisAnswers } from '../domain/anamnesis-questionnaire';
import type {
  MedicalHistorySubmission,
  SubmissionSummary,
} from '../domain/entities/medical-history-submission.entity';
import {
  type AcceptInput,
  type IssueRequestInput,
  LiveAnamnesisLinkError,
  type IssuedRequest,
  type MedicalHistorySubmissionRepository,
  OutdatedPolicyError,
  type PublicSubmissionView,
  type RequestAppointment,
  type ReminderAnamnesisFacts,
  type RequestContext,
  type ReviewOutcome,
  type SubmissionDetail,
  type SubmitInput,
  type SubmitOutcome,
} from '../domain/ports/medical-history-submission-repository.port';

function summaryInclude(tenantId: string) {
  return {
    patient: { select: { id: true, firstName: true, lastName: true } },
    appointment: { select: { id: true, start: true } },
    location: { select: { id: true, name: true } },
    createdBy: { select: staffNameSelect(tenantId) },
    reviewedBy: { select: staffNameSelect(tenantId) },
  } satisfies Prisma.MedicalHistorySubmissionInclude;
}

type Row = Prisma.MedicalHistorySubmissionGetPayload<Record<string, never>>;
type SummaryRow = Prisma.MedicalHistorySubmissionGetPayload<{
  include: ReturnType<typeof summaryInclude>;
}>;

function toEntity(row: Row): MedicalHistorySubmission {
  return {
    id: row.id,
    tenantId: row.tenantId,
    patientId: row.patientId,
    appointmentId: row.appointmentId,
    locationId: row.locationId,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    openedAt: row.openedAt,
    status: row.status,
    questionnaireVersion: row.questionnaireVersion,
    answers: (row.answers as AnamnesisAnswers | null) ?? null,
    submittedAt: row.submittedAt,
    reviewedById: row.reviewedById,
    reviewedAt: row.reviewedAt,
    rejectReason: row.rejectReason,
    resultingVersionId: row.resultingVersionId,
    origin: row.origin,
    createdById: row.createdById,
    createdAt: row.createdAt,
  };
}

function toSummary(row: SummaryRow): SubmissionSummary {
  return {
    id: row.id,
    patient: {
      id: row.patient.id,
      fullName: `${row.patient.firstName} ${row.patient.lastName}`.trim(),
    },
    appointment: row.appointment
      ? { id: row.appointment.id, start: row.appointment.start }
      : null,
    location: { id: row.location.id, name: row.location.name },
    status: row.status,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    origin: row.origin,
    createdByName: staffDisplayName(row.createdBy),
    submittedAt: row.submittedAt,
    reviewedAt: row.reviewedAt,
    reviewedByName: staffDisplayName(row.reviewedBy),
    rejectReason: row.rejectReason,
    resultingVersionId: row.resultingVersionId,
  };
}

/** DX-290: un enlace que el paciente aún puede abrir y enviar en `now`. */
function liveLinkWhere(
  patientId: string,
  now: Date,
): Prisma.MedicalHistorySubmissionWhereInput {
  return {
    patientId,
    status: MedicalHistorySubmissionStatus.PENDING_PATIENT,
    revokedAt: null,
    expiresAt: { gt: now },
  };
}

/** La última decisión SENSITIVE_HEALTH del paciente es «autoriza». */
async function sensitiveHealthGranted(
  tx: Prisma.TransactionClient,
  patientId: string,
): Promise<boolean> {
  const latest = await tx.dataProcessingConsent.findFirst({
    where: { patientId, scope: DataConsentScope.SENSITIVE_HEALTH },
    // DX-058: el mismo desempate que el estado vigente (consent-state).
    orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
    select: { granted: true },
  });
  return latest?.granted === true;
}

/** Fuerza el ROLLBACK de una aceptación que llegó tarde. */
class SubmissionNotSubmittedError extends Error {
  constructor(readonly status: MedicalHistorySubmissionStatus) {
    super('submission is not SUBMITTED');
  }
}

/**
 * Envíos de la anamnesis por enlace (DX-099). Todo bajo RLS
 * (`runWithTenant`): un envío, un paciente o un token de otra clínica no
 * existen. Sin delete (trigger de la BD); el ciclo de vida lo vigila además
 * `medical_history_submissions_guard`.
 */
@Injectable()
export class PrismaMedicalHistorySubmissionRepository implements MedicalHistorySubmissionRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  private requireTenantId(): string {
    const tenantId = this.tenantContext.getTenantId();
    if (!tenantId) throw new Error('No tenant in context');
    return tenantId;
  }

  loadRequestContext(patientId: string): Promise<RequestContext | null> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const patient = await tx.patient.findFirst({
        where: { id: patientId, deletedAt: null },
        select: {
          id: true,
          firstName: true,
          phone: true,
          reminderOptOutAt: true,
          contactChannel: true,
        },
      });
      if (!patient) return null;
      const [tenant, granted, policy] = await Promise.all([
        tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: { name: true },
        }),
        sensitiveHealthGranted(tx, patientId),
        tx.privacyPolicyVersion.findFirst({
          where: { tenantId },
          select: { id: true },
        }),
      ]);
      return {
        patient,
        clinicName: tenant.name,
        sensitiveHealthGranted: granted,
        hasPrivacyPolicy: policy !== null,
      };
    });
  }

  loadReminderFacts(
    patientId: string,
    locationId: string,
    now: Date,
  ): Promise<ReminderAnamnesisFacts | null> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // Bajo RLS: un paciente de otra clínica no existe. Se leen también los
      // archivados, para decir por qué no llevan enlace.
      const patient = await tx.patient.findFirst({
        where: { id: patientId },
        select: { deletedAt: true },
      });
      if (!patient) return null;
      const [
        setting,
        tenant,
        version,
        review,
        awaiting,
        live,
        granted,
        policy,
      ] = await Promise.all([
        tx.locationReminderSettings.findFirst({
          where: { locationId },
          select: { sendAnamnesis: true },
        }),
        // `tenants` es global (sin RLS): por el id del contexto.
        tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: { anamnesisValidityMonths: true },
        }),
        tx.medicalHistoryVersion.findFirst({
          where: { patientId, deletedAt: null },
          orderBy: { version: 'desc' },
          select: { createdAt: true },
        }),
        tx.medicalHistoryReview.findFirst({
          where: { patientId },
          orderBy: { reviewedAt: 'desc' },
          select: { reviewedAt: true },
        }),
        tx.medicalHistorySubmission.findFirst({
          where: {
            patientId,
            status: MedicalHistorySubmissionStatus.SUBMITTED,
          },
          select: { id: true },
        }),
        tx.medicalHistorySubmission.findFirst({
          where: liveLinkWhere(patientId, now),
          select: { id: true },
        }),
        sensitiveHealthGranted(tx, patientId),
        tx.privacyPolicyVersion.findFirst({
          where: { tenantId },
          select: { id: true },
        }),
      ]);
      return {
        settingEnabled: setting?.sendAnamnesis === true,
        patientArchived: patient.deletedAt !== null,
        awaitingReview: awaiting !== null,
        liveLink: live !== null,
        // Misma regla que la agenda (DX-247): la más reciente entre la
        // versión vigente y la última confirmación «Sin cambios hoy».
        lastReviewedAt: version
          ? lastAnamnesisReview(version.createdAt, review?.reviewedAt ?? null)
          : null,
        validityMonths: tenant.anamnesisValidityMonths,
        sensitiveHealthGranted: granted,
        hasPrivacyPolicy: policy !== null,
      };
    });
  }

  async findAppointmentForLink(
    appointmentId: string,
  ): Promise<(RequestAppointment & { timeZone: string | null }) | null> {
    const row = await this.prisma.runWithTenant((tx) =>
      tx.appointment.findFirst({
        where: { id: appointmentId, deletedAt: null },
        select: {
          id: true,
          patientId: true,
          locationId: true,
          start: true,
          status: true,
          location: { select: { timeZone: true } },
        },
      }),
    );
    if (!row) return null;
    const zone = row.location.timeZone;
    return {
      id: row.id,
      patientId: row.patientId,
      locationId: row.locationId,
      start: row.start,
      status: row.status,
      timeZone: zone && isValidTimeZone(zone) ? zone : null,
    };
  }

  latestForAppointment(
    appointmentId: string,
  ): Promise<SubmissionSummary | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.medicalHistorySubmission.findFirst({
        where: { appointmentId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: summaryInclude(this.requireTenantId()),
      });
      return row ? toSummary(row) : null;
    });
  }

  findAppointment(appointmentId: string): Promise<RequestAppointment | null> {
    return this.prisma.runWithTenant((tx) =>
      tx.appointment.findFirst({
        where: { id: appointmentId, deletedAt: null },
        select: {
          id: true,
          patientId: true,
          locationId: true,
          start: true,
          status: true,
        },
      }),
    );
  }

  issue(input: IssueRequestInput): Promise<IssuedRequest> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // DX-476: primero el paciente vivo (el orden de archivar), 409 si ya
      // está archivado: nunca un enlace vivo de un paciente archivado.
      await lockLivePatientOrConflict(tx, input.patientId);
      // DX-290: dos altas del mismo paciente a la vez (dos recordatorios,
      // recordatorio y recepción) se serializan: la segunda ve el enlace de
      // la primera.
      await lockPatientAnamnesis(tx, tenantId, input.patientId);
      if (input.keepLiveLinkAt) {
        const live = await tx.medicalHistorySubmission.findFirst({
          where: liveLinkWhere(input.patientId, input.keepLiveLinkAt),
          select: { id: true },
        });
        if (live) throw new LiveAnamnesisLinkError();
      }
      const locationId =
        input.locationId ?? (await this.tenantContext.writeLocationId(tx));
      // Un solo enlace vivo por paciente: emitir otro anula los que aún
      // esperaban respuesta (como reenviar la confirmación de cita, DX-005).
      await tx.medicalHistorySubmission.updateMany({
        where: {
          patientId: input.patientId,
          status: MedicalHistorySubmissionStatus.PENDING_PATIENT,
        },
        data: {
          status: MedicalHistorySubmissionStatus.EXPIRED,
          revokedAt: new Date(),
        },
      });
      const row = await tx.medicalHistorySubmission.create({
        data: {
          tenantId,
          patientId: input.patientId,
          appointmentId: input.appointmentId,
          locationId,
          tokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
          questionnaireVersion: input.questionnaireVersion,
          origin: input.origin,
          createdById: input.createdById,
        },
      });
      // DX-290: el alta y su evento, juntos o ninguno.
      if (input.audit) await writeAuditEvent(tx, input.audit(row.id));
      const location = await tx.location.findFirstOrThrow({
        where: { id: locationId },
        select: { defaultPhoneRegion: true },
      });
      return {
        submission: toEntity(row),
        locationPhoneRegion: location.defaultPhoneRegion,
      };
    });
  }

  listForPatient(
    patientId: string,
    limit: number,
  ): Promise<SubmissionSummary[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.medicalHistorySubmission.findMany({
        where: { patientId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        include: summaryInclude(this.requireTenantId()),
      });
      return rows.map(toSummary);
    });
  }

  listInbox(
    status: MedicalHistorySubmissionStatus,
    limit: number,
  ): Promise<SubmissionSummary[]> {
    return this.prisma.runWithTenant(async (tx) => {
      const rows = await tx.medicalHistorySubmission.findMany({
        where: {
          status,
          patient: { deletedAt: null },
          ...this.tenantContext.locationScope(),
        },
        // Por revisar: las más antiguas primero (las que llevan más
        // esperando). El resto, las más recientes.
        orderBy:
          status === MedicalHistorySubmissionStatus.SUBMITTED
            ? [{ submittedAt: 'asc' }, { id: 'asc' }]
            : [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        include: summaryInclude(this.requireTenantId()),
      });
      return rows.map(toSummary);
    });
  }

  countInbox(status: MedicalHistorySubmissionStatus): Promise<number> {
    return this.prisma.runWithTenant((tx) =>
      tx.medicalHistorySubmission.count({
        where: {
          status,
          patient: { deletedAt: null },
          ...this.tenantContext.locationScope(),
        },
      }),
    );
  }

  findDetail(id: string): Promise<SubmissionDetail | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.medicalHistorySubmission.findFirst({
        where: { id, patient: { deletedAt: null } },
        include: summaryInclude(this.requireTenantId()),
      });
      if (!row) return null;
      return { submission: toEntity(row), summary: toSummary(row) };
    });
  }

  findByTokenHash(tokenHash: string): Promise<PublicSubmissionView | null> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.medicalHistorySubmission.findFirst({
        where: { tokenHash },
        include: {
          patient: { select: { firstName: true, deletedAt: true } },
        },
      });
      if (!row) return null;
      const [tenant, granted, policy, regional] = await Promise.all([
        tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: { name: true, logoKey: true, primaryColor: true },
        }),
        sensitiveHealthGranted(tx, row.patientId),
        tx.privacyPolicyVersion.findFirst({
          where: { tenantId },
          orderBy: { version: 'desc' },
          select: {
            id: true,
            version: true,
            sensitiveHealthText: true,
            policyText: true,
          },
        }),
        // DX-354: el enlace es público (sin sede activa): la sede principal.
        loadDocumentRegional(tx, tenantId, null),
      ]);
      return {
        submission: toEntity(row),
        patientFirstName: row.patient.firstName,
        patientDeleted: row.patient.deletedAt !== null,
        clinic: withClinicLogoUrl(tenant),
        regional,
        sensitiveHealthGranted: granted,
        policy,
      };
    });
  }

  markOpened(id: string): Promise<boolean> {
    // `openedAt: null` y PENDING_PATIENT en el where: dos aperturas a la vez
    // solo marcan una, y nunca se toca un envío ya enviado o caducado.
    return this.prisma.runWithTenant(async (tx) => {
      const { count } = await tx.medicalHistorySubmission.updateMany({
        where: {
          id,
          openedAt: null,
          status: MedicalHistorySubmissionStatus.PENDING_PATIENT,
        },
        data: { openedAt: new Date() },
      });
      return count > 0;
    });
  }

  submit(input: SubmitInput): Promise<SubmitOutcome> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      // DX-461: primero el paciente vivo (FOR KEY SHARE), en el orden de
      // archivar (paciente → envíos). Si no, este UPDATE bloquea el envío,
      // archivar bloquea al paciente y espera el envío, y el INSERT de la
      // autorización (FK al paciente) espera a archivar: deadlock. Así se
      // espera al COMMIT de archivar y, archivado, no se escribe nada.
      const live = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "patients"
         WHERE "id" = ${input.patientId}::uuid AND "deletedAt" IS NULL
         FOR KEY SHARE`;
      if (live.length === 0) return 'GONE';
      // Un solo uso: la transición es condicional. Un segundo POST (o uno
      // después de caducar o de anularse) no encuentra la fila en
      // PENDING_PATIENT y no escribe nada.
      const { count } = await tx.medicalHistorySubmission.updateMany({
        where: {
          id: input.id,
          status: MedicalHistorySubmissionStatus.PENDING_PATIENT,
          revokedAt: null,
          expiresAt: { gt: input.now },
        },
        data: {
          status: MedicalHistorySubmissionStatus.SUBMITTED,
          answers: input.answers as unknown as Prisma.InputJsonValue,
          submittedAt: input.now,
        },
      });
      if (count === 0) return 'GONE';
      // DX-290: respondida la anamnesis, ningún otro enlace del paciente
      // sigue vivo (no debería haberlo: uno solo por paciente).
      await tx.medicalHistorySubmission.updateMany({
        where: {
          patientId: input.patientId,
          id: { not: input.id },
          status: MedicalHistorySubmissionStatus.PENDING_PATIENT,
        },
        data: {
          status: MedicalHistorySubmissionStatus.EXPIRED,
          revokedAt: input.now,
        },
      });

      const audit = {
        tenantId,
        locationId: null,
        actor: { kind: 'patient' as const },
        patient: { kind: 'patient' as const, id: input.patientId },
        requestId: input.requestId,
        ip: input.evidence.ipAddress,
        userAgent: input.evidence.userAgent,
      };
      if (input.consentPolicyVersionId) {
        // La política tiene que ser la vigente (la que se le mostró).
        const current = await tx.privacyPolicyVersion.findFirst({
          where: { tenantId },
          orderBy: { version: 'desc' },
          select: { id: true },
        });
        if (current?.id !== input.consentPolicyVersionId) {
          throw new OutdatedPolicyError();
        }
        await tx.dataProcessingConsent.create({
          data: {
            tenantId,
            patientId: input.patientId,
            policyVersionId: current.id,
            scope: DataConsentScope.SENSITIVE_HEALTH,
            granted: true,
            channel: DataConsentChannel.PATIENT_LINK,
            recordedById: null,
            recordedAt: input.now,
            ipAddress: input.evidence.ipAddress,
            userAgent: input.evidence.userAgent?.slice(0, 512) ?? null,
          },
        });
        await writeAuditEvent(tx, {
          ...audit,
          action: 'CREATE',
          resourceType: 'DATA_CONSENT',
          resourceId: null,
          metadata: { origin: 'LINK', reason: 'ANAMNESIS_LINK' },
        });
      }
      // Sin respuestas en la auditoría: solo quién (el paciente), qué envío
      // y por dónde.
      await writeAuditEvent(tx, {
        ...audit,
        action: 'UPDATE',
        resourceType: 'MEDICAL_HISTORY_SUBMISSION',
        resourceId: input.id,
        metadata: { origin: 'LINK', reason: 'ANAMNESIS_SUBMITTED' },
      });
      return 'SUBMITTED';
    });
  }

  async accept(input: AcceptInput): Promise<ReviewOutcome> {
    const tenantId = this.requireTenantId();
    try {
      return await this.prisma.runWithTenant(async (tx) => {
        const locked = await this.lockSubmission(tx, input.id);
        if (!locked) return { kind: 'NOT_FOUND' };
        if (locked.status !== MedicalHistorySubmissionStatus.SUBMITTED) {
          return { kind: 'CONFLICT', status: locked.status };
        }
        // Bajo el candado por paciente (el mismo del guardado y de «Sin
        // cambios hoy»): la vigente que se usa para armar la versión es la
        // que de verdad queda debajo.
        await lockPatientAnamnesis(tx, tenantId, locked.patientId);
        const latest = await latestMedicalHistoryVersionInTx(
          tx,
          locked.patientId,
        );
        const version = await insertMedicalHistoryVersionInTx(tx, {
          tenantId,
          patientId: locked.patientId,
          data: input.build(latest ? mapMedicalHistoryVersion(latest) : null),
          createdById: input.reviewerId,
          source: 'PATIENT_FORM',
        });
        const { count } = await tx.medicalHistorySubmission.updateMany({
          where: {
            id: input.id,
            status: MedicalHistorySubmissionStatus.SUBMITTED,
          },
          data: {
            status: MedicalHistorySubmissionStatus.ACCEPTED,
            reviewedById: input.reviewerId,
            reviewedAt: new Date(),
            resultingVersionId: version.id,
          },
        });
        if (count === 0) {
          throw new SubmissionNotSubmittedError(locked.status);
        }
        const row = await tx.medicalHistorySubmission.findUniqueOrThrow({
          where: { id: input.id },
        });
        return { kind: 'OK', submission: toEntity(row) };
      });
    } catch (err) {
      if (err instanceof SubmissionNotSubmittedError) {
        return { kind: 'CONFLICT', status: err.status };
      }
      throw err;
    }
  }

  reject(input: {
    id: string;
    reviewerId: string;
    reason: string;
  }): Promise<ReviewOutcome> {
    return this.prisma.runWithTenant(async (tx) => {
      const locked = await this.lockSubmission(tx, input.id);
      if (!locked) return { kind: 'NOT_FOUND' };
      if (locked.status !== MedicalHistorySubmissionStatus.SUBMITTED) {
        return { kind: 'CONFLICT', status: locked.status };
      }
      const row = await tx.medicalHistorySubmission.update({
        where: { id: input.id },
        data: {
          status: MedicalHistorySubmissionStatus.REJECTED,
          reviewedById: input.reviewerId,
          reviewedAt: new Date(),
          rejectReason: input.reason,
        },
      });
      return { kind: 'OK', submission: toEntity(row) };
    });
  }

  revoke(input: { id: string; now: Date }): Promise<ReviewOutcome> {
    return this.prisma.runWithTenant(async (tx) => {
      const locked = await this.lockSubmission(tx, input.id);
      if (!locked) return { kind: 'NOT_FOUND' };
      if (locked.status !== MedicalHistorySubmissionStatus.PENDING_PATIENT) {
        return { kind: 'CONFLICT', status: locked.status };
      }
      const row = await tx.medicalHistorySubmission.update({
        where: { id: input.id },
        data: {
          status: MedicalHistorySubmissionStatus.EXPIRED,
          revokedAt: input.now,
        },
      });
      return { kind: 'OK', submission: toEntity(row) };
    });
  }

  /**
   * Bloquea la fila del envío hasta el COMMIT (bajo RLS): dos revisiones a la
   * vez se ordenan aquí y la segunda ve el estado que dejó la primera.
   */
  private async lockSubmission(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<{
    patientId: string;
    status: MedicalHistorySubmissionStatus;
  } | null> {
    const rows = await tx.$queryRaw<
      { patientId: string; status: MedicalHistorySubmissionStatus }[]
    >`SELECT "patientId", "status"
      FROM "medical_history_submissions"
      WHERE "id" = ${id}::uuid
      FOR UPDATE`;
    return rows[0] ?? null;
  }
}
