import { prismaWaitlistTransitions } from '../src/modules/waitlist/infrastructure/waitlist-transitions';
import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import {
  AppointmentStatus,
  ClinicRole,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaPatientRepository } from '../src/modules/patients/infrastructure/repositories/prisma-patient.repository';
import {
  PATIENT_HAS_PENDING_APPOINTMENTS,
  assertNoPendingAppointments,
} from '../src/modules/patients/application/retention-guard';
import { PrismaAppointmentRepository } from '../src/modules/appointments/infrastructure/repositories/prisma-appointment.repository';
import { PrismaAppointmentSeriesRepository } from '../src/modules/appointments/infrastructure/repositories/prisma-appointment-series.repository';
import { PrismaWalkInRepository } from '../src/modules/appointments/infrastructure/repositories/prisma-walk-in.repository';
import { OutboundMessages } from '../src/modules/notifications/outbound/application/outbound-messages.service';
import { APPOINTMENT_PATIENT_ARCHIVED_MESSAGE } from '../src/shared/patients/lock-live-patient';
import type { AuditRequestContext } from '../src/modules/audit/domain/audit-request-context';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';
import { purgeTenantsBySubdomain } from './support/tenant-purge';
import {
  pauseAfterSql,
  reachedWithin,
  settle,
  sqlStop,
  waitForLockWaiters,
  type Outcome,
} from './support/postgres-concurrency';

// DX-511 (BE-061) contra Postgres (rol dentalix_app, RLS FORCE): dar cita y
// archivar al mismo paciente se serializan sobre su fila. Archivar la toma FOR
// UPDATE; crear la cita (agenda, serie, «Atender sin cita») FOR KEY SHARE, y
// los dos como primer candado sobre el paciente. La concurrencia es FORZADA:
// una transacción se detiene justo después de tomar el candado del paciente
// (pauseAfterSql) y la otra arranca; solo se suelta la primera cuando
// pg_stat_activity dice que la segunda espera ese candado.
//  - archivar → crear: la cita espera al COMMIT de archivar y da 409 «El
//    paciente está archivado…»; no queda cita viva de un paciente archivado.
//  - crear → archivar: archivar espera al COMMIT de la cita, la cuenta como
//    abierta y da el 409 de siempre (PATIENT_HAS_PENDING_APPOINTMENTS).

const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const SUBDOMAIN = 'dx511-int';
const DAY = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00.000-04:00`);
const weeksLater = (d: Date, k: number) =>
  new Date(d.getTime() + k * 7 * 86_400_000);

/** El FOR UPDATE de archivar sobre el paciente (lockRetentionContext). */
const ARCHIVE_PATIENT_LOCK = /FROM "patients"[\s\S]*FOR UPDATE/;
/** El FOR KEY SHARE de crear la cita (lockLivePatientOrConflict). */
const CREATE_PATIENT_LOCK = /FROM "patients"[\s\S]*FOR KEY SHARE/;

interface Clinic {
  tenantId: string;
  locationId: string;
  userId: string;
  providerId: string;
  typeId: string;
}

describe('DX-511 · dar cita respeta el archivo del paciente (int, Postgres)', () => {
  const tenantContext = new TenantContextService();
  const prisma = new PrismaService(tenantContext);
  const patients = new PrismaPatientRepository(prisma, tenantContext, {
    platformMinYears: 15,
  });
  const appointments = new PrismaAppointmentRepository(
    prisma,
    tenantContext,
    prismaWaitlistTransitions,
  );
  const series = new PrismaAppointmentSeriesRepository(
    prisma,
    tenantContext,
    appointments,
    new OutboundMessages(prisma),
  );
  const walkIns = new PrismaWalkInRepository(prisma, tenantContext);
  let c: Clinic;

  beforeAll(async () => {
    await prisma.onModuleInit();
    await purgeTenantsBySubdomain(raw, [SUBDOMAIN]);
    const tenant = await raw.tenant.create({
      data: { name: SUBDOMAIN, subdomain: SUBDOMAIN },
    });
    const location = await raw.location.create({
      data: locationData(REGIONAL_CARACAS_FIXTURE, {
        tenantId: tenant.id,
        name: 'Chacao',
      }),
    });
    const user = await raw.user.create({
      data: {
        email: `${SUBDOMAIN}-${randomUUID()}@example.com`,
        passwordHash: 'x',
        fullName: 'Recepción',
      },
    });
    await raw.clinicMembership.create({
      data: { tenantId: tenant.id, userId: user.id, role: ClinicRole.ADMIN },
    });
    const provider = await raw.user.create({
      data: {
        email: `${SUBDOMAIN}-dent-${randomUUID()}@example.com`,
        passwordHash: 'x',
        fullName: 'Dra. Rosa Pérez',
      },
    });
    await raw.clinicMembership.create({
      data: {
        tenantId: tenant.id,
        userId: provider.id,
        role: ClinicRole.DENTIST,
      },
    });
    const type = await raw.appointmentType.create({
      data: {
        tenantId: tenant.id,
        name: 'Consulta de urgencia',
        durationMinutes: 30,
        color: '#DC2626',
        isUrgent: true,
      },
    });
    c = {
      tenantId: tenant.id,
      locationId: location.id,
      userId: user.id,
      providerId: provider.id,
      typeId: type.id,
    };
  });

  afterAll(async () => {
    await purgeTenantsBySubdomain(raw, [SUBDOMAIN]);
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  const asClinic = <T>(fn: () => Promise<T>) =>
    tenantContext.run(c.tenantId, c.locationId, fn);

  const ctx = (): AuditRequestContext => ({
    tenantId: c.tenantId,
    locationId: c.locationId,
    actor: { userId: c.userId, role: ClinicRole.ADMIN },
    requestId: 'req-dx511',
    ip: null,
    userAgent: null,
  });

  async function newPatient(name: string): Promise<string> {
    return (
      await raw.patient.create({
        data: {
          tenantId: c.tenantId,
          firstName: name,
          lastName: 'DX511',
          docNumber: randomUUID().slice(0, 12),
        },
      })
    ).id;
  }

  /** Archivar por el repo REAL, con la regla de siempre: sin citas abiertas. */
  const archive = (patientId: string) =>
    asClinic(() =>
      patients.archive(
        patientId,
        (state) => assertNoPendingAppointments(state.pendingAppointments),
        { now: new Date(), ctx: ctx() },
      ),
    );

  type Create = (patientId: string, hhmm: string) => Promise<unknown>;

  /** Las tres rutas que dan cita desde el personal. */
  const routes: [string, Create][] = [
    [
      'agenda (cita suelta)',
      (patientId, hhmm) =>
        asClinic(() =>
          appointments.create({
            patientId,
            providerId: c.providerId,
            start: at(hhmm),
            end: new Date(at(hhmm).getTime() + 30 * 60_000),
            createdById: c.userId,
            actorRole: ClinicRole.ADMIN,
          }),
        ),
    ],
    [
      'serie de citas',
      (patientId, hhmm) =>
        asClinic(() =>
          series.create({
            intervalWeeks: 1,
            patientId,
            providerId: c.providerId,
            locationId: c.locationId,
            chairId: null,
            appointmentTypeId: null,
            reason: null,
            notes: null,
            createdById: c.userId,
            actorRole: ClinicRole.ADMIN,
            // Semanas 2 y 3: lejos de las citas sueltas del mismo día.
            slots: [2, 3].map((k) => ({
              start: weeksLater(at(hhmm), k),
              end: weeksLater(new Date(at(hhmm).getTime() + 30 * 60_000), k),
            })),
            audit: ctx(),
            email: null,
          }),
        ),
    ],
    [
      '«Atender sin cita»',
      (patientId, hhmm) =>
        asClinic(() =>
          walkIns.create(
            {
              patient: { kind: 'existing', id: patientId },
              providerId: c.providerId,
              locationId: c.locationId,
              appointmentTypeId: c.typeId,
              chairId: null,
              start: at(hhmm),
              end: new Date(at(hhmm).getTime() + 30 * 60_000),
              arrivedAt: at(hhmm),
              triageFlags: [],
              triageNote: null,
              overbookReason: null,
              createdById: c.userId,
            },
            ctx(),
          ),
        ),
    ],
  ];

  const liveAppointments = (patientId: string) =>
    raw.appointment.count({ where: { patientId, deletedAt: null } });
  const deletedAt = async (patientId: string) =>
    (
      await raw.patient.findUniqueOrThrow({
        where: { id: patientId },
        select: { deletedAt: true },
      })
    ).deletedAt;

  function expectConflict(outcome: Outcome<unknown>): ConflictException {
    expect(outcome.status).toBe('rejected');
    const reason = (outcome as { reason: unknown }).reason;
    expect(reason).toBeInstanceOf(ConflictException);
    return reason as ConflictException;
  }

  /**
   * `first` se detiene tras el candado que casa con `match`; arranca
   * `second`; cuando `second` espera ese candado (pg_stat_activity), se
   * suelta `first`. Devuelve cómo acabó cada una.
   */
  async function race(
    match: RegExp,
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ): Promise<[Outcome<unknown>, Outcome<unknown>]> {
    const stop = sqlStop(match);
    const undo = pauseAfterSql(prisma, [stop]);
    try {
      const one = settle(first());
      const pid = await reachedWithin(stop, one, 'la primera transacción');
      const two = settle(second());
      await waitForLockWaiters(raw, [pid]);
      stop.release.open();
      return [await one, await two];
    } finally {
      undo();
    }
  }

  const hours = ['09:00', '10:00', '11:00'];

  describe.each(routes.map(([name, create], i) => [name, create, i] as const))(
    '%s',
    (name, create, i) => {
      it('archivar → crear: la cita espera al archivado y da 409; ninguna cita viva', async () => {
        const p = await newPatient(`Archivada${i}`);
        const [archived, created] = await race(
          ARCHIVE_PATIENT_LOCK,
          () => archive(p),
          () => create(p, hours[i]),
        );
        expect(archived.status).toBe('fulfilled');
        expect(expectConflict(created).message).toBe(
          APPOINTMENT_PATIENT_ARCHIVED_MESSAGE,
        );
        expect(await deletedAt(p)).not.toBeNull();
        expect(await liveAppointments(p)).toBe(0);
      });

      it('crear → archivar: archivar espera a la cita, la cuenta y da el 409 de citas abiertas', async () => {
        const p = await newPatient(`Agendada${i}`);
        const [created, archived] = await race(
          CREATE_PATIENT_LOCK,
          () => create(p, `1${3 + i}:00`),
          () => archive(p),
        );
        expect(created.status).toBe('fulfilled');
        const conflict = expectConflict(archived);
        expect(conflict.getResponse()).toMatchObject({
          code: PATIENT_HAS_PENDING_APPOINTMENTS,
        });
        expect(await deletedAt(p)).toBeNull();
        expect(await liveAppointments(p)).toBeGreaterThan(0);
      });

      it(`sin carrera: con el paciente ya archivado, ${name} da 409 y no escribe`, async () => {
        const p = await newPatient(`YaArchivada${i}`);
        await raw.patient.update({
          where: { id: p },
          data: { deletedAt: new Date() },
        });
        const outcome = await settle(create(p, `1${6 + i}:00`));
        expect(expectConflict(outcome).message).toBe(
          APPOINTMENT_PATIENT_ARCHIVED_MESSAGE,
        );
        expect(await liveAppointments(p)).toBe(0);
      });
    },
  );

  it('dos citas del mismo paciente a la vez no se esperan por el candado del paciente', async () => {
    const p = await newPatient('Doble');
    const stop = sqlStop(CREATE_PATIENT_LOCK);
    const undo = pauseAfterSql(prisma, [stop]);
    try {
      const first = settle(routes[0][1](p, '19:00'));
      await reachedWithin(stop, first, 'la primera cita');
      // La segunda termina con la primera aún detenida tras su FOR KEY SHARE.
      const second = await settle(routes[1][1](p, '19:00'));
      expect(second.status).toBe('fulfilled');
      stop.release.open();
      expect((await first).status).toBe('fulfilled');
    } finally {
      undo();
    }
    expect(
      await raw.appointment.count({
        where: { patientId: p, status: AppointmentStatus.SCHEDULED },
      }),
    ).toBe(3);
  });
});
