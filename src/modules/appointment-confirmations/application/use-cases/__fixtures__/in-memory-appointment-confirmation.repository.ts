import { randomUUID } from 'node:crypto';
import type { EarlierWindow } from '@prisma/client';
import {
  AppointmentConfirmationRepository,
  ConfirmationLookup,
  IssueConfirmationInput,
  RespondConfirmationInput,
  RespondOutcome,
  SetWantsEarlierInput,
  SetWantsEarlierOutcome,
} from '../../../domain/ports/appointment-confirmation-repository.port';
import {
  AppointmentConfirmation,
  ClinicBranding,
  ConfirmationAppointment,
  ConfirmationWhatsappNotice,
} from '../../../domain/entities/appointment-confirmation.entity';
import { parsePhone } from '../../../../../shared/phone/phone-number';
import {
  isLateLinkCancellation,
  linkResponseBlock,
  type LinkCancellationPolicy,
} from '../../../domain/link-cancellation-policy';
import {
  confirmationLinkAuditEvent,
  confirmationResponseAuditEvent,
  earlierRequestAuditEvent,
} from '../../../domain/confirmation-audit';
import { computeCancellationNotice } from '../../../../cancellation-policies/domain/cancellation-policy';
import type { AuditEventDraft } from '../../../../audit/domain/audit-event';
import type { TenantContextService } from '../../../../../shared/tenancy/tenant-context.service';

type StoredConfirmation = AppointmentConfirmation & { tokenHash: string };

/**
 * Doble en memoria de un solo tenant (el aislamiento real lo prueban los e2e
 * con Postgres + RLS). Reproduce la semántica del repositorio Prisma: revocar
 * al emitir, un solo uso y "no tocar la cita si cambió".
 */
export class InMemoryAppointmentConfirmationRepository implements AppointmentConfirmationRepository {
  readonly appointments = new Map<
    string,
    ConfirmationAppointment & {
      confirmationSentAt: Date | null;
      callbackRequestedAt: Date | null;
      /** DX-291: versión comunicada guardada al responder. */
      policyVersionId: string | null;
      /** DX-291: si la cancelación por el enlace fue tardía. */
      noticeLate: boolean | null;
    }
  >();
  /** DX-291: política vigente de la sede (una sola sede en el doble). */
  policy: LinkCancellationPolicy | null = null;
  readonly confirmations: StoredConfirmation[] = [];
  /** DX-361: eventos que el repositorio Prisma escribe en la transacción. */
  readonly auditEvents: AuditEventDraft[] = [];
  branding: ClinicBranding | null = {
    name: 'Clínica Sonrisa',
    primaryColor: '#0E7490',
    logoUrl: null,
  };

  /** El tenant de los eventos de la respuesta sale del contexto, como en Prisma. */
  constructor(private readonly tenantContext?: TenantContextService) {}

  addAppointment(overrides: Partial<ConfirmationAppointment> = {}) {
    const start = overrides.start ?? new Date(Date.now() + 24 * 3600_000);
    const appointment = {
      id: randomUUID(),
      start,
      end: new Date(start.getTime() + 30 * 60_000),
      status: 'SCHEDULED' as const,
      wantsEarlier: false,
      earlierWindow: null as EarlierWindow | null,
      updatedAt: new Date(),
      calendarAlarmHours: 24,
      patientFirstName: 'Ana María',
      patientPhone: '+58 414 555 0101',
      patientPreferredLanguage: null as string | null,
      providerName: 'Dra. Pérez',
      locationId: 'loc-principal',
      locationName: 'Sede Principal',
      locationAddress: 'Av. Francisco de Miranda, Torre Europa, piso 3',
      // Sin región por defecto: cada test fija la suya (DX-329, m13).
      locationPhoneRegion: null,
      locationTimeZone: 'America/Caracas',
      locationLocale: 'es-VE',
      locationHourCycle: 'h12' as const,
      preVisitInstructions: {} as Readonly<Record<string, string>>,
      ...overrides,
      confirmationSentAt: null,
      callbackRequestedAt: null,
      policyVersionId: null as string | null,
      noticeLate: null as boolean | null,
    };
    this.appointments.set(appointment.id, appointment);
    return appointment;
  }

  /**
   * DX-565-quater: lo que la regla de destinatario del WhatsApp lee de cada
   * cita, por id. Sin entrada: un adulto sin responsables cuyo móvil es su
   * teléfono.
   */
  readonly whatsappNotices = new Map<
    string,
    Partial<ConfirmationWhatsappNotice['notice']>
  >();

  findWhatsappNotice(id: string): Promise<ConfirmationWhatsappNotice | null> {
    const a = this.appointments.get(id);
    if (!a) return Promise.resolve(null);
    const phone = parsePhone(a.patientPhone, null);
    const notice = this.whatsappNotices.get(id) ?? {};
    return Promise.resolve({
      locationId: a.locationId,
      locationTimeZone: a.locationTimeZone,
      patientPhone: a.patientPhone,
      locationPhoneRegion: a.locationPhoneRegion,
      notice: {
        patient: {
          firstName: a.patientFirstName ?? '',
          birthDate: null,
          emergencyContactName: null,
          mobileE164: phone?.mobile ? phone.e164 : null,
        },
        responsibles: [],
        majorityAge: 18,
        majorityReview: null,
        ...notice,
      },
    });
  }

  findAppointment(id: string): Promise<ConfirmationAppointment | null> {
    return Promise.resolve(this.appointments.get(id) ?? null);
  }

  issue(input: IssueConfirmationInput): Promise<void> {
    const issuedFor = this.appointments.get(input.appointmentId);
    if (input.audit && issuedFor) {
      this.auditEvents.push(
        confirmationLinkAuditEvent(
          input.audit,
          issuedFor,
          issuedFor.confirmationSentAt !== null,
        ),
      );
    }
    for (const c of this.confirmations) {
      if (
        input.revokePrevious !== false &&
        c.appointmentId === input.appointmentId &&
        !c.respondedAt &&
        !c.revokedAt
      ) {
        c.revokedAt = input.now;
      }
    }
    this.confirmations.push({
      id: randomUUID(),
      appointmentId: input.appointmentId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      appointmentStart: input.appointmentStart,
      appointmentStatus: input.appointmentStatus,
      respondedAt: null,
      response: null,
      revokedAt: null,
    });
    const appointment = this.appointments.get(input.appointmentId);
    if (appointment) appointment.confirmationSentAt = input.now;
    return Promise.resolve();
  }

  findByTokenHash(tokenHash: string): Promise<ConfirmationLookup | null> {
    return this.lookup((c) => c.tokenHash === tokenHash);
  }

  findById(confirmationId: string): Promise<ConfirmationLookup | null> {
    return this.lookup((c) => c.id === confirmationId);
  }

  private lookup(
    match: (c: StoredConfirmation) => boolean,
  ): Promise<ConfirmationLookup | null> {
    const found = this.confirmations.find(match);
    if (!found) return Promise.resolve(null);
    return Promise.resolve({
      confirmation: {
        id: found.id,
        appointmentId: found.appointmentId,
        expiresAt: found.expiresAt,
        appointmentStart: found.appointmentStart,
        appointmentStatus: found.appointmentStatus,
        respondedAt: found.respondedAt,
        response: found.response,
        revokedAt: found.revokedAt,
      },
      appointment: this.appointments.get(found.appointmentId) ?? null,
      policy: this.policy,
    });
  }

  findClinicBranding(): Promise<ClinicBranding | null> {
    return Promise.resolve(this.branding);
  }

  setWantsEarlier(
    input: SetWantsEarlierInput,
  ): Promise<SetWantsEarlierOutcome> {
    const a = this.appointments.get(input.appointmentId);
    if (
      !a ||
      !['SCHEDULED', 'CONFIRMED'].includes(a.status) ||
      a.start.getTime() <= input.now.getTime()
    ) {
      return Promise.resolve('STALE');
    }
    a.wantsEarlier = input.wantsEarlier;
    a.earlierWindow = input.wantsEarlier ? (input.window ?? 'ANY') : null;
    this.auditEvents.push(
      earlierRequestAuditEvent(input.request ?? null, {
        tenantId: this.tenantContext?.getTenantId() ?? 'tenant-sentinel',
        appointmentId: a.id,
        locationId: a.locationId,
        wantsEarlier: input.wantsEarlier,
      }),
    );
    return Promise.resolve('OK');
  }

  respond(input: RespondConfirmationInput): Promise<RespondOutcome> {
    const confirmation = this.confirmations.find(
      (c) => c.id === input.confirmationId,
    );
    if (!confirmation || confirmation.respondedAt || confirmation.revokedAt) {
      return Promise.resolve('ALREADY_USED');
    }
    const appointment = this.appointments.get(input.appointmentId);
    if (
      !appointment ||
      confirmation.expiresAt.getTime() <= input.now.getTime() ||
      appointment.start.getTime() !== input.expectedStart.getTime() ||
      appointment.status !== input.expectedStatus
    ) {
      return Promise.resolve('STALE');
    }
    const late = isLateLinkCancellation(
      appointment.start,
      input.now,
      this.policy,
    );
    const block = linkResponseBlock({
      cancelling: input.response === 'CANCEL',
      late,
      acknowledgePolicy: input.acknowledgePolicy === true,
      shownPolicyVersionId: input.shownPolicyVersionId,
      currentPolicyId: this.policy?.id ?? null,
    });
    if (block) return Promise.resolve(block);
    if (this.policy) appointment.policyVersionId = this.policy.id;
    if (input.response === 'CANCEL') appointment.noticeLate = late;
    for (const link of this.confirmations) {
      if (
        link.appointmentId === input.appointmentId &&
        !link.respondedAt &&
        !link.revokedAt
      ) {
        link.respondedAt = input.now;
        link.response = input.response;
      }
    }
    this.auditEvents.push(
      confirmationResponseAuditEvent(input.request ?? null, {
        tenantId: this.tenantContext?.getTenantId() ?? 'tenant-en-memoria',
        appointmentId: appointment.id,
        locationId: appointment.locationId,
        response: input.response,
        statusBefore: appointment.status,
        notice:
          input.response === 'CANCEL'
            ? computeCancellationNotice({
                start: appointment.start,
                cancelledAt: input.now,
                byKind: 'PATIENT_LINK',
                noticeHours: this.policy?.noticeHours ?? null,
              })
            : null,
      }),
    );
    if (input.response === 'CONFIRM') appointment.status = 'CONFIRMED';
    if (input.response === 'CANCEL') appointment.status = 'CANCELLED';
    if (input.response === 'CALL_ME')
      appointment.callbackRequestedAt = input.now;
    return Promise.resolve('OK');
  }
}
