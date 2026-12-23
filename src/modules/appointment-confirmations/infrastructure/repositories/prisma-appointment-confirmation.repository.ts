import { localizedTextMapFromJson } from '../../../../shared/i18n/localized-text';
import { isHourCycle } from '../../../../shared/locations/location-regional';
import { DEFAULT_CALENDAR_ALARM_HOURS } from '../../../../shared/calendar/appointment-calendar';
import { MOVABLE_STATUSES } from '../../../waitlist/domain/opening-candidates';
import { withClinicLogoUrl } from '../../../../shared/storage/clinic-logo-url';
import { Inject, Injectable } from '@nestjs/common';
import {
  AppointmentConfirmationResponse,
  AppointmentStatus,
  Prisma,
} from '@prisma/client';
import {
  WAITLIST_TRANSITIONS,
  type WaitlistTransitions,
} from '../../../waitlist/domain/ports/waitlist-transitions.port';
import {
  computeCancellationNotice,
  type CancellationNotice,
} from '../../../cancellation-policies/domain/cancellation-policy';
import { writeAuditEvent } from '../../../audit';
import {
  confirmationLinkAuditEvent,
  confirmationResponseAuditEvent,
  earlierRequestAuditEvent,
} from '../../domain/confirmation-audit';
import {
  linkResponseBlock,
  type LinkCancellationPolicy,
} from '../../domain/link-cancellation-policy';
import {
  parsePhone,
  phoneRegionOrNull,
} from '../../../../shared/phone/phone-number';
import {
  loadMajorityReview,
  loadNoticeResponsibles,
  loadTenantMajorityAge,
} from '../../../patients/infrastructure/notices/notice-context';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import {
  AppointmentConfirmationRepository,
  ConfirmationLookup,
  IssueConfirmationInput,
  RespondConfirmationInput,
  RespondOutcome,
  SetWantsEarlierInput,
  SetWantsEarlierOutcome,
} from '../../domain/ports/appointment-confirmation-repository.port';
import {
  AppointmentConfirmation,
  ClinicBranding,
  ConfirmationAppointment,
  ConfirmationWhatsappNotice,
} from '../../domain/entities/appointment-confirmation.entity';
import {
  membershipNameSelect,
  membershipDisplayName,
} from '../../../../shared/staff/staff-display-name';

/** Solo lo que el flujo necesita: nada clínico (ni motivo ni notas). */
const APPOINTMENT_SELECT = {
  id: true,
  start: true,
  end: true,
  status: true,
  wantsEarlier: true,
  earlierWindow: true,
  updatedAt: true,
  providerId: true,
  locationId: true,
  patient: {
    select: { firstName: true, phone: true, preferredLanguage: true },
  },
  // Sin filtrar `deletedAt` (DX-329, m17): la sede de la cita da el prefijo.
  location: {
    select: {
      name: true,
      address: true,
      defaultPhoneRegion: true,
      // DX-354: la página pública pinta con el formato de la sede de la cita.
      timeZone: true,
      locale: true,
      hourCycle: true,
      // DX-469: la alarma del evento «Añadir a mi calendario».
      reminderSettings: { select: { calendarAlarmHours: true } },
    },
  },
  // DX-564: las indicaciones previas de su tipo (texto general de la clínica,
  // nada del paciente); aunque el tipo esté retirado, la cita lo conserva.
  appointmentType: { select: { preVisitInstructions: true } },
} as const satisfies Prisma.AppointmentSelect;

type SelectedAppointment = Prisma.AppointmentGetPayload<{
  select: typeof APPOINTMENT_SELECT;
}>;

const CONFIRMATION_SELECT = {
  id: true,
  appointmentId: true,
  expiresAt: true,
  appointmentStart: true,
  appointmentStatus: true,
  respondedAt: true,
  response: true,
  revokedAt: true,
} as const satisfies Prisma.AppointmentConfirmationSelect;

/** Prisma DateTime usa TIMESTAMP UTC sin zona en PostgreSQL. */
const utc = (date: Date) =>
  Prisma.sql`(${date.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/** Qué le hace a la cita cada respuesta del paciente. */
function appointmentPatchFor(
  response: AppointmentConfirmationResponse,
  now: Date,
): Prisma.AppointmentUpdateManyMutationInput {
  switch (response) {
    case AppointmentConfirmationResponse.CONFIRM:
      return { status: AppointmentStatus.CONFIRMED };
    case AppointmentConfirmationResponse.CANCEL:
      return { status: AppointmentStatus.CANCELLED };
    case AppointmentConfirmationResponse.CALL_ME:
      return { callbackRequestedAt: now };
  }
}

/** Fuerza el ROLLBACK de `respond` cuando la cita cambió bajo nuestros pies. */
class StaleAppointmentError extends Error {}

/** DX-291: fuerza el ROLLBACK cuando la política no deja registrar la respuesta. */
class PolicyBlockError extends Error {
  constructor(readonly outcome: 'POLICY_CHANGED' | 'ACK_REQUIRED') {
    super(outcome);
  }
}

/**
 * DX-291: política VIGENTE de una sede (la de mayor versión), con el texto
 * para el paciente, dentro de la transacción del llamador.
 */
async function currentLinkPolicy(
  tx: Prisma.TransactionClient,
  locationId: string,
): Promise<LinkCancellationPolicy | null> {
  const policy = await tx.cancellationPolicyVersion.findFirst({
    where: { locationId },
    orderBy: { version: 'desc' },
    select: {
      id: true,
      version: true,
      noticeHours: true,
      patientText: true,
      suggestedFee: true,
      currency: true,
    },
  });
  return policy
    ? {
        ...policy,
        suggestedFee:
          policy.suggestedFee === null ? null : policy.suggestedFee.toNumber(),
      }
    : null;
}

@Injectable()
export class PrismaAppointmentConfirmationRepository implements AppointmentConfirmationRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    @Inject(WAITLIST_TRANSITIONS)
    private readonly waitlist: WaitlistTransitions,
  ) {}

  private async toAppointment(
    tx: Prisma.TransactionClient,
    a: SelectedAppointment,
  ): Promise<ConfirmationAppointment> {
    // El profesional es un usuario global; su nombre se lee a través de la
    // membresía, que tiene RLS, así que solo aparece si es de esta clínica.
    // Sin filtrar `deletedAt`: si dejó la clínica, la cita sigue siendo suya.
    const membership = await tx.clinicMembership.findFirst({
      where: { userId: a.providerId },
      orderBy: { createdAt: 'desc' },
      select: membershipNameSelect,
    });
    return {
      id: a.id,
      start: a.start,
      end: a.end,
      status: a.status,
      wantsEarlier: a.wantsEarlier,
      earlierWindow: a.earlierWindow,
      updatedAt: a.updatedAt,
      calendarAlarmHours:
        a.location.reminderSettings[0]?.calendarAlarmHours ??
        DEFAULT_CALENDAR_ALARM_HOURS,
      patientFirstName: a.patient.firstName,
      patientPhone: a.patient.phone,
      patientPreferredLanguage: a.patient.preferredLanguage,
      providerName: membershipDisplayName(membership),
      locationId: a.locationId,
      locationName: a.location.name,
      locationAddress: a.location.address,
      locationPhoneRegion: phoneRegionOrNull(a.location.defaultPhoneRegion),
      locationTimeZone: a.location.timeZone,
      locationLocale: a.location.locale,
      locationHourCycle: isHourCycle(a.location.hourCycle)
        ? a.location.hourCycle
        : null,
      preVisitInstructions: localizedTextMapFromJson(
        a.appointmentType?.preVisitInstructions,
      ),
    };
  }

  async findAppointment(
    appointmentId: string,
  ): Promise<ConfirmationAppointment | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const appointment = await tx.appointment.findFirst({
        where: { id: appointmentId, deletedAt: null },
        select: APPOINTMENT_SELECT,
      });
      return appointment ? this.toAppointment(tx, appointment) : null;
    });
  }

  /**
   * DX-565-quater: lo mismo que lee el envío por WhatsApp (`loadSendContext`):
   * los responsables con su móvil y su baja de WhatsApp, la última revisión
   * de la mayoría de edad y la mayoría de edad de la clínica.
   */
  async findWhatsappNotice(
    appointmentId: string,
  ): Promise<ConfirmationWhatsappNotice | null> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const appointment = await tx.appointment.findFirst({
        where: { id: appointmentId, deletedAt: null },
        select: {
          locationId: true,
          patient: {
            select: {
              id: true,
              firstName: true,
              birthDate: true,
              emergencyContactName: true,
              phone: true,
              phoneE164: true,
            },
          },
          location: { select: { timeZone: true, defaultPhoneRegion: true } },
        },
      });
      if (!appointment) return null;
      const { patient } = appointment;
      const [responsibles, majorityReview, majorityAge] = await Promise.all([
        loadNoticeResponsibles(tx, patient.id, 'WHATSAPP'),
        loadMajorityReview(tx, patient.id),
        loadTenantMajorityAge(tx, tenantId),
      ]);
      const mobile = parsePhone(patient.phoneE164, null);
      return {
        locationId: appointment.locationId,
        locationTimeZone: appointment.location.timeZone,
        patientPhone: patient.phone,
        locationPhoneRegion: phoneRegionOrNull(
          appointment.location.defaultPhoneRegion,
        ),
        notice: {
          patient: {
            firstName: patient.firstName,
            birthDate: patient.birthDate,
            emergencyContactName: patient.emergencyContactName,
            mobileE164: mobile?.mobile ? mobile.e164 : null,
          },
          responsibles,
          majorityAge,
          majorityReview,
        },
      };
    });
  }

  async issue(input: IssueConfirmationInput): Promise<void> {
    const tenantId = this.tenantContext.requireTenantId();
    await this.prisma.runWithTenant(async (tx) => {
      // Mismo orden de locks que respond: primero cita, después enlaces.
      const [locked] = await tx.$queryRaw<
        { locationId: string; confirmationSentAt: Date | null }[]
      >`SELECT "locationId", "confirmationSentAt" FROM "appointments"
        WHERE "id" = ${input.appointmentId}::uuid FOR UPDATE`;
      // Recepción sustituye; los automáticos conservan lo ya enviado.
      if (input.revokePrevious !== false)
        await tx.appointmentConfirmation.updateMany({
          where: {
            appointmentId: input.appointmentId,
            respondedAt: null,
            revokedAt: null,
          },
          data: { revokedAt: input.now },
        });
      await tx.appointmentConfirmation.create({
        data: {
          tenantId,
          appointmentId: input.appointmentId,
          tokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
          appointmentStart: input.appointmentStart,
          appointmentStatus: input.appointmentStatus,
          createdById: input.createdById,
        },
      });
      // Un nuevo enlace de recepción reemplaza a cualquier "pide llamada"
      // anterior: la conversación vuelve a empezar desde este mensaje. El del
      // recordatorio automático (DX-026) no: la llamada sigue pendiente.
      await tx.appointment.update({
        where: { id: input.appointmentId },
        data: {
          confirmationSentAt: input.now,
          ...(input.keepCallbackRequest ? {} : { callbackRequestedAt: null }),
        },
      });
      // DX-361: recepción genera o reenvía (la cita ya tenía un enlace
      // enviado, el «Reenviar» de la agenda); sin token ni URL.
      if (input.audit && locked) {
        await writeAuditEvent(
          tx,
          confirmationLinkAuditEvent(
            { ...input.audit, tenantId },
            { id: input.appointmentId, locationId: locked.locationId },
            locked.confirmationSentAt !== null,
          ),
        );
      }
    });
  }

  findByTokenHash(tokenHash: string): Promise<ConfirmationLookup | null> {
    return this.lookup({ tokenHash });
  }

  /** DX-126: por el id del enlace (botones del recordatorio de WhatsApp). */
  findById(confirmationId: string): Promise<ConfirmationLookup | null> {
    return this.lookup({ id: confirmationId });
  }

  private async lookup(
    where: { tokenHash: string } | { id: string },
  ): Promise<ConfirmationLookup | null> {
    // REPEATABLE READ: enlace y cita se leen en dos sentencias y TIENEN que
    // verse en la misma foto. En READ COMMITTED, si otra respuesta hace COMMIT
    // entre las dos lecturas se ve el enlace aún sin responder pero la cita ya
    // CONFIRMED/CANCELLED → "la cita cambió" → 410, cuando lo correcto es
    // "ya respondido" (409). Era el fallo intermitente de "dos clics
    // simultáneos". Solo lee, así que RR no puede fallar por serialización.
    return this.prisma.runWithTenant(
      async (tx) => {
        const confirmation = await tx.appointmentConfirmation.findUnique({
          where,
          select: CONFIRMATION_SELECT,
        });
        if (!confirmation) return null;
        const appointment = await tx.appointment.findFirst({
          where: { id: confirmation.appointmentId, deletedAt: null },
          select: APPOINTMENT_SELECT,
        });
        return {
          confirmation: confirmation satisfies AppointmentConfirmation,
          appointment: appointment
            ? await this.toAppointment(tx, appointment)
            : null,
          // DX-291: la política que verá el paciente, en la misma foto.
          policy: appointment
            ? await currentLinkPolicy(tx, appointment.locationId)
            : null,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async findClinicBranding(): Promise<ClinicBranding | null> {
    // `tenants` no tiene RLS (igual que PrismaTenantBrandingRepository): se lee
    // por el id ya resuelto desde el host.
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.tenant
      .findFirst({
        where: { id: tenantId, deletedAt: null },
        select: { name: true, primaryColor: true, logoKey: true },
      })
      .then((row) => withClinicLogoUrl(row));
  }

  /**
   * DX-279/291: lo que la respuesta escribe por la política vigente de la
   * sede de la cita. Cancelar guarda la hora de la respuesta (la del servidor
   * de BD), origen PATIENT_LINK, el aviso y si es tardía (sin motivo: el
   * enlace no lo pide); cancelar tarde sin aceptar la política, o con otra
   * versión que la que vio el paciente, deshace todo (PolicyBlockError). Toda
   * respuesta guarda la versión vigente como la comunicada al paciente. Si no
   * hay que tocar la cita, el UPDATE condicional no cambia nada. Devuelve
   * además la clínica, la sede y el aviso de la cita para su evento (DX-361).
   */
  private async policyPatch(
    tx: Prisma.TransactionClient,
    input: RespondConfirmationInput,
    respondedAt: Date,
  ): Promise<{
    patch: Prisma.AppointmentUpdateManyMutationInput;
    tenantId: string;
    locationId: string;
    notice: CancellationNotice | null;
  }> {
    const appointment = await tx.appointment.findFirstOrThrow({
      where: { id: input.appointmentId },
      select: { tenantId: true, locationId: true },
    });
    const policy = await currentLinkPolicy(tx, appointment.locationId);
    const cancelling =
      input.response === AppointmentConfirmationResponse.CANCEL;
    const notice = computeCancellationNotice({
      start: input.expectedStart,
      cancelledAt: respondedAt,
      byKind: 'PATIENT_LINK',
      noticeHours: policy?.noticeHours ?? null,
    });
    const block = linkResponseBlock({
      cancelling,
      late: notice.lateCancellation,
      acknowledgePolicy: input.acknowledgePolicy === true,
      shownPolicyVersionId: input.shownPolicyVersionId,
      currentPolicyId: policy?.id ?? null,
    });
    if (block) throw new PolicyBlockError(block);
    return {
      patch: {
        ...(policy ? { policyVersionId: policy.id } : {}),
        ...(cancelling
          ? {
              cancelledAt: respondedAt,
              cancelledByKind: 'PATIENT_LINK' as const,
              noticeMinutes: notice.noticeMinutes,
              lateCancellation: notice.lateCancellation,
            }
          : {}),
      },
      tenantId: appointment.tenantId,
      locationId: appointment.locationId,
      notice: cancelling ? notice : null,
    };
  }

  async setWantsEarlier(
    input: SetWantsEarlierInput,
  ): Promise<SetWantsEarlierOutcome> {
    return this.prisma.runWithTenant(async (tx) => {
      // Misma serialización que `respond`: la fila de la cita, FOR UPDATE.
      const [locked] = await tx.$queryRaw<
        {
          tenantId: string;
          locationId: string;
          status: AppointmentStatus;
          start: Date;
          deletedAt: Date | null;
        }[]
      >`SELECT "tenantId", "locationId", "status", "start", "deletedAt"
          FROM "appointments" WHERE "id" = ${input.appointmentId}::uuid FOR UPDATE`;
      if (
        !locked ||
        locked.deletedAt !== null ||
        !MOVABLE_STATUSES.includes(locked.status) ||
        locked.start.getTime() <= input.now.getTime()
      ) {
        return 'STALE';
      }
      await tx.appointment.update({
        where: { id: input.appointmentId },
        data: input.wantsEarlier
          ? {
              wantsEarlier: true,
              earlierWindow: input.window ?? 'ANY',
              earlierRequestedAt: input.now,
            }
          : {
              wantsEarlier: false,
              earlierWindow: null,
              earlierRequestedAt: null,
            },
      });
      // DX-437: el paciente lo pidió desde el enlace (origen PUBLIC_LINK), en
      // el tenant de la cita leída bajo RLS; sin token ni URL.
      await writeAuditEvent(
        tx,
        earlierRequestAuditEvent(input.request ?? null, {
          tenantId: locked.tenantId,
          appointmentId: input.appointmentId,
          locationId: locked.locationId,
          wantsEarlier: input.wantsEarlier,
        }),
      );
      return 'OK';
    });
  }

  async respond(input: RespondConfirmationInput): Promise<RespondOutcome> {
    try {
      return await this.prisma.runWithTenant(async (tx) => {
        // Serializa todos los enlaces de la cita, incluso CALL_ME o una cita
        // ya CONFIRMED, cuyas respuestas no cambian el status.
        await tx.$queryRaw`SELECT "id" FROM "appointments"
          WHERE "id" = ${input.appointmentId}::uuid FOR UPDATE`;
        const confirmation = await tx.appointmentConfirmation.findFirst({
          where: {
            id: input.confirmationId,
            appointmentId: input.appointmentId,
          },
          select: CONFIRMATION_SELECT,
        });
        if (!confirmation || confirmation.respondedAt || confirmation.revokedAt)
          return 'ALREADY_USED';
        // El instante del request puede ser anterior a la espera del lock.
        // Reclamar con el reloj actual y clock_timestamp() verifica el plazo
        // en la propia escritura, incluso si otra sentencia hizo esperar.
        const now = new Date(Math.max(input.now.getTime(), Date.now()));
        const [claimed] = await tx.$queryRaw<{ respondedAt: Date }[]>`
          WITH response_time AS MATERIALIZED (
            SELECT GREATEST(${utc(now)}, clock_timestamp() AT TIME ZONE 'UTC') AS at
          )
          UPDATE "appointment_confirmations" AS confirmation
             SET "respondedAt" = response_time.at,
                 "response" = ${input.response}::"AppointmentConfirmationResponse",
                 "updatedAt" = response_time.at
            FROM response_time
           WHERE confirmation."id" = ${input.confirmationId}::uuid
             AND confirmation."appointmentId" = ${input.appointmentId}::uuid
             AND confirmation."respondedAt" IS NULL
             AND confirmation."revokedAt" IS NULL
             AND confirmation."expiresAt" > response_time.at
          RETURNING confirmation."respondedAt"`;
        if (!claimed) return 'STALE';

        // La cita solo se toca si sigue como al emitir el enlace; si no,
        // no se registra ninguna respuesta.
        const policy = await this.policyPatch(tx, input, claimed.respondedAt);
        const updated = await tx.appointment.updateMany({
          where: {
            id: input.appointmentId,
            deletedAt: null,
            start: input.expectedStart,
            status: input.expectedStatus,
          },
          data: {
            ...appointmentPatchFor(input.response, claimed.respondedAt),
            ...policy.patch,
          },
        });
        if (updated.count === 0) throw new StaleAppointmentError();
        // DX-361: el paciente respondió desde el enlace. En el tenant de la
        // cita leída bajo RLS (la del host; nunca un dato del cliente). Sin
        // token, hash ni URL; si algo de abajo falla, se deshace con todo.
        await writeAuditEvent(
          tx,
          confirmationResponseAuditEvent(input.request ?? null, {
            tenantId: policy.tenantId,
            appointmentId: input.appointmentId,
            locationId: policy.locationId,
            response: input.response,
            statusBefore: input.expectedStatus,
            notice: policy.notice,
            origin: input.origin ?? 'LINK',
          }),
        );
        // Una respuesta cierra todos los enlaces vivos en el mismo COMMIT.
        await tx.appointmentConfirmation.updateMany({
          where: {
            appointmentId: input.appointmentId,
            respondedAt: null,
            revokedAt: null,
          },
          data: { respondedAt: claimed.respondedAt, response: input.response },
        });
        // DX-122: el paciente canceló desde el enlace → «Pendientes por
        // agendar», en esta misma transacción (sin autor: lo hizo el paciente).
        if (input.response === AppointmentConfirmationResponse.CANCEL) {
          await this.waitlist.enqueueFromAppointment(
            tx,
            input.appointmentId,
            null,
          );
        }
        return 'OK';
      });
    } catch (error) {
      if (error instanceof StaleAppointmentError) return 'STALE';
      if (error instanceof PolicyBlockError) return error.outcome;
      throw error;
    }
  }
}
