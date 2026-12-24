import { Injectable } from '@nestjs/common';
import { AppointmentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { ATTENDING_ROLES } from '../../staff/domain/attending';
import type { Cursor } from '../domain/cursor';

const APPOINTMENT_SELECT = {
  id: true,
  start: true,
  end: true,
  status: true,
  patientId: true,
  providerId: true,
  createdAt: true,
  updatedAt: true,
  location: { select: { id: true, name: true } },
  appointmentType: { select: { id: true, name: true } },
} satisfies Prisma.AppointmentSelect;
export type PublicAppointmentRow = Prisma.AppointmentGetPayload<{
  select: typeof APPOINTMENT_SELECT;
}>;

const PATIENT_SELECT = {
  id: true,
  patientCode: true,
  firstName: true,
  lastName: true,
  phone: true,
  email: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PatientSelect;
export type PublicPatientRow = Prisma.PatientGetPayload<{
  select: typeof PATIENT_SELECT;
}>;

const PAYMENT_SELECT = {
  id: true,
  amount: true,
  currency: true,
  paidAt: true,
  method: true,
  patientId: true,
  createdAt: true,
  voidedAt: true,
  deletedAt: true,
  location: { select: { id: true, name: true } },
  paymentMethod: { select: { id: true, name: true } },
} satisfies Prisma.PaymentSelect;
export type PublicPaymentRow = Prisma.PaymentGetPayload<{
  select: typeof PAYMENT_SELECT;
}>;

export interface RangeQuery {
  from?: Date;
  /** Excluido. */
  until?: Date;
  locationId?: string;
  cursor?: Cursor;
  take: number;
}

/**
 * DX-578: lo que lee la API pública. Listas blancas con `select`: ni motivo ni
 * notas de la cita (pueden decir algo clínico), ni documento, dirección o
 * fecha de nacimiento del paciente. La sede la acota `locationScope()`, con
 * las sedes de la clave.
 */
@Injectable()
export class PrismaPublicReadRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /** La pedida (ya comprobada) o las de la clave. */
  private scope(locationId?: string) {
    return locationId ? { locationId } : this.tenantContext.locationScope();
  }

  appointments(
    query: RangeQuery & { status?: AppointmentStatus; patientId?: string },
  ): Promise<PublicAppointmentRow[]> {
    const { cursor } = query;
    return this.prisma.runWithTenant((tx) =>
      tx.appointment.findMany({
        where: {
          deletedAt: null,
          ...this.scope(query.locationId),
          status: query.status,
          patientId: query.patientId,
          start: { gte: query.from, lt: query.until },
          ...(cursor && {
            OR: [
              { start: { gt: cursor.instant } },
              { start: cursor.instant, id: { gt: cursor.id } },
            ],
          }),
        },
        select: APPOINTMENT_SELECT,
        orderBy: [{ start: 'asc' }, { id: 'asc' }],
        take: query.take,
      }),
    );
  }

  appointment(id: string): Promise<PublicAppointmentRow | null> {
    return this.prisma.runWithTenant((tx) =>
      tx.appointment.findFirst({
        where: { id, deletedAt: null, ...this.scope() },
        select: APPOINTMENT_SELECT,
      }),
    );
  }

  /**
   * El paciente no es de ninguna sede: con una clave limitada salen los que
   * tienen una cita o un cobro en las suyas.
   */
  private patientScope(): Prisma.PatientWhereInput {
    const scope = this.tenantContext.locationScope();
    if (scope.locationId === undefined) return {};
    return {
      OR: [
        { appointments: { some: { deletedAt: null, ...scope } } },
        {
          treatmentPlans: {
            some: { payments: { some: { deletedAt: null, ...scope } } },
          },
        },
      ],
    };
  }

  patients(query: {
    cursor?: Cursor;
    take: number;
    updatedSince?: Date;
  }): Promise<PublicPatientRow[]> {
    const { cursor } = query;
    return this.prisma.runWithTenant((tx) =>
      tx.patient.findMany({
        where: {
          deletedAt: null,
          updatedAt: { gte: query.updatedSince },
          AND: [
            this.patientScope(),
            cursor
              ? {
                  OR: [
                    { createdAt: { gt: cursor.instant } },
                    { createdAt: cursor.instant, id: { gt: cursor.id } },
                  ],
                }
              : {},
          ],
        },
        select: PATIENT_SELECT,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: query.take,
      }),
    );
  }

  patient(id: string): Promise<PublicPatientRow | null> {
    return this.prisma.runWithTenant((tx) =>
      tx.patient.findFirst({
        where: { id, deletedAt: null, ...this.patientScope() },
        select: PATIENT_SELECT,
      }),
    );
  }

  /** Los anulados también salen, con su estado: si no, un contable no los vería. */
  payments(query: RangeQuery): Promise<PublicPaymentRow[]> {
    const { cursor } = query;
    return this.prisma.runWithTenant((tx) =>
      tx.payment.findMany({
        where: {
          ...this.scope(query.locationId),
          paidAt: { gte: query.from, lt: query.until },
          ...(cursor && {
            OR: [
              { paidAt: { gt: cursor.instant } },
              { paidAt: cursor.instant, id: { gt: cursor.id } },
            ],
          }),
        },
        select: PAYMENT_SELECT,
        orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
        take: query.take,
      }),
    );
  }

  payment(id: string): Promise<PublicPaymentRow | null> {
    return this.prisma.runWithTenant((tx) =>
      tx.payment.findFirst({
        where: { id, ...this.scope() },
        select: PAYMENT_SELECT,
      }),
    );
  }

  /** Sedes de la clave y quién atiende en cada una: los ids que pide «huecos». */
  async locations() {
    const allowed = this.tenantContext.scopeLocationIds();
    return this.prisma.runWithTenant(async (tx) => {
      const locations = await tx.location.findMany({
        where: {
          deletedAt: null,
          isActive: true,
          id: allowed ? { in: allowed } : undefined,
        },
        select: { id: true, name: true, timeZone: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      const members = await tx.clinicMembership.findMany({
        where: { deletedAt: null, role: { in: [...ATTENDING_ROLES] } },
        select: {
          userId: true,
          role: true,
          displayName: true,
          user: { select: { fullName: true } },
          locations: { select: { locationId: true } },
        },
        orderBy: { user: { fullName: 'asc' } },
      });
      return locations.map((location) => ({
        ...location,
        providers: members
          .filter(
            // DX-089: sin sedes apuntadas (y todo ADMIN), atiende en todas.
            (m) =>
              m.role === 'ADMIN' ||
              m.locations.length === 0 ||
              m.locations.some((l) => l.locationId === location.id),
          )
          .map((m) => ({
            id: m.userId,
            name: m.displayName ?? m.user.fullName,
          })),
      }));
    });
  }
}
