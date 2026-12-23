import {
  AppointmentStatus,
  Prisma,
  PrismaClient,
  type TriageFlag,
} from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import type { AllowedLocations } from '../src/shared/tenancy/location-access';
import { PrismaUrgenciesRepository } from '../src/modules/reports/infrastructure/prisma-urgencies.repository';
import {
  GetUrgenciesUseCase,
  type UrgenciesReport,
} from '../src/modules/reports/application/use-cases/get-urgencies.use-case';
import { resetDatabase } from './support/e2e-fixtures';
import { ReportSeeder } from './support/reports-fixtures';

// DX-471-bis · «Urgencias» contra Postgres de verdad, como dentalix_app
// (DATABASE_URL, sin BYPASSRLS). `raw` (DIRECT_URL, owner) solo siembra. Las
// sedes están en America/Caracas (UTC−4 fijo), salvo la de cambio de hora.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };
/** Las 00:00 del 10/11 en Caracas: se acaba de cerrar el plazo del 10/10. */
const NOW = new Date('2026-11-10T04:00:00Z');

/** Instante de la hora de pared `hhmm` del día `day` en Caracas. */
const local = (day: string, hhmm: string) =>
  new Date(`${day}T${hhmm}:00-04:00`);

interface AppointmentInput {
  locationId: string;
  providerId: string;
  start: Date;
  minutes?: number;
  typeId?: string;
  status?: AppointmentStatus;
  flags?: TriageFlag[];
  walkIn?: boolean;
  deleted?: boolean;
}

class Clinic {
  private patients = 0;
  private constructor(
    readonly tenantId: string,
    readonly seed: ReportSeeder,
    readonly main: string,
    readonly ana: string,
    readonly urgent: string,
    readonly checkup: string,
  ) {}

  static async create(subdomain: string): Promise<Clinic> {
    const tenant = await raw.tenant.create({
      data: { name: subdomain, subdomain },
    });
    const seed = new ReportSeeder(raw, tenant.id);
    const type = async (name: string, isUrgent: boolean) =>
      (
        await raw.appointmentType.create({
          data: {
            tenantId: tenant.id,
            name,
            isUrgent,
            durationMinutes: 30,
            color: '#123456',
          },
          select: { id: true },
        })
      ).id;
    return new Clinic(
      tenant.id,
      seed,
      await seed.location('Sede principal'),
      (await seed.dentist()).userId,
      await type('Urgencia', true),
      await type('Control', false),
    );
  }

  /** Cada cita con su propio paciente (EXCLUDE por paciente). */
  async appointment(
    input: AppointmentInput,
  ): Promise<{ id: string; patientId: string }> {
    const patientId = await this.seed.patient(`p${++this.patients}`);
    const { id } = await raw.appointment.create({
      data: {
        tenantId: this.tenantId,
        locationId: input.locationId,
        providerId: input.providerId,
        patientId,
        start: input.start,
        end: new Date(input.start.getTime() + (input.minutes ?? 30) * 60_000),
        status: input.status ?? AppointmentStatus.COMPLETED,
        appointmentTypeId: input.typeId ?? this.urgent,
        walkIn: input.walkIn ?? false,
        triageFlags: input.flags ?? [],
        deletedAt: input.deleted ? new Date() : null,
        ...(input.status === 'IN_CHAIR'
          ? { arrivedAt: input.start, seatedAt: input.start }
          : {}),
      },
      select: { id: true },
    });
    return { id, patientId };
  }

  async plan(
    patientId: string,
    data: Partial<Prisma.TreatmentPlanUncheckedCreateInput>,
  ): Promise<void> {
    await raw.treatmentPlan.create({
      data: {
        tenantId: this.tenantId,
        patientId,
        currency: 'USD',
        status: 'PRESENTED',
        presentedLocationId: this.main,
        ...data,
      },
    });
  }

  /** Hueco reservado de una hora desde las `hhmm`. */
  async slot(input: {
    day: string;
    hhmm?: string;
    locationId?: string;
    providerId?: string | null;
    typeIds?: string[];
    releaseAtMinute?: number;
    deleted?: boolean;
  }): Promise<string> {
    const start = local(input.day, input.hhmm ?? '10:00');
    const { id } = await raw.scheduleBlock.create({
      data: {
        tenantId: this.tenantId,
        locationId: input.locationId ?? this.main,
        providerId:
          input.providerId === undefined ? this.ana : input.providerId,
        start,
        end: new Date(start.getTime() + 60 * 60_000),
        kind: 'RESERVED',
        reservedForTypeIds: input.typeIds ?? [this.urgent],
        releaseAtMinute: input.releaseAtMinute ?? null,
        deletedAt: input.deleted ? new Date() : null,
      },
      select: { id: true },
    });
    return id;
  }

  /** «Agendar igualmente»: el motivo nombra el hueco. */
  async override(
    appointment: { id: string; patientId: string },
    blockId: string,
  ): Promise<void> {
    await raw.appointmentReservedOverride.create({
      data: {
        tenantId: this.tenantId,
        patientId: appointment.patientId,
        appointmentId: appointment.id,
        blockIds: [blockId],
        reason: 'Autorizado por la dirección',
        createdById: this.ana,
      },
    });
  }
}

describe('Urgencias en la BD (DX-471-bis, int)', () => {
  const context = new TenantContextService();
  const prisma = new PrismaService(context);
  let now = NOW;
  const useCase = new GetUrgenciesUseCase(
    new PrismaUrgenciesRepository(prisma, context),
    () => now,
  );
  let a: Clinic;
  let b: Clinic;
  let norte: string;

  const report = (
    clinic: Clinic,
    input: {
      locationId?: string;
      allowed?: AllowedLocations;
      from?: string;
      to?: string;
    } = {},
  ): Promise<UrgenciesReport> =>
    context.run(clinic.tenantId, () =>
      useCase.execute({
        from: input.from ?? OCTOBER.from,
        to: input.to ?? OCTOBER.to,
        locationId: input.locationId,
        allowedLocationIds: input.allowed ?? 'ALL',
      }),
    );

  async function seedUrgencies(luis: string): Promise<void> {
    const main = { locationId: a.main, providerId: a.ana };
    // U1: plan presentado el día 30 a las 23:30 de la sede (ya 1/11 en UTC).
    const u1 = await a.appointment({
      ...main,
      start: local('2026-10-01', '09:00'),
      walkIn: true,
      flags: ['PAIN', 'SWELLING'],
    });
    await a.plan(u1.patientId, { presentedAt: local('2026-10-31', '23:30') });
    // U2: el día 31 ya es tarde, y un plan borrado no cuenta.
    const u2 = await a.appointment({
      ...main,
      start: local('2026-10-01', '10:00'),
      walkIn: true,
      flags: ['PAIN'],
    });
    await a.plan(u2.patientId, { presentedAt: local('2026-11-01', '00:30') });
    await a.plan(u2.patientId, {
      presentedAt: local('2026-10-02', '09:00'),
      deletedAt: new Date(),
    });
    // U3: 21:00 del 10/10 en la sede (11/10 en UTC): el plazo cierra en NOW.
    await a.appointment({ ...main, start: local('2026-10-10', '21:00') });
    // U4: aún en plazo, con un plan aceptado sin pasar por «Presentado».
    const u4 = await a.appointment({
      ...main,
      start: local('2026-10-11', '09:00'),
    });
    await a.plan(u4.patientId, {
      status: 'ACCEPTED',
      acceptedAt: local('2026-10-12', '09:00'),
    });
    // U5: 22:00 del 31/10 (1/11 en UTC): de octubre; su plan es anterior.
    const u5 = await a.appointment({
      ...main,
      start: local('2026-10-31', '22:00'),
      walkIn: true,
      flags: ['FEVER'],
    });
    await a.plan(u5.patientId, { presentedAt: local('2026-10-30', '09:00') });
    // U8 (Norte): el plan del mismo día cuenta aunque sea de antes de la hora.
    const u8 = await a.appointment({
      locationId: norte,
      providerId: luis,
      start: local('2026-10-05', '09:00'),
      walkIn: true,
      flags: ['PAIN'],
    });
    await a.plan(u8.patientId, { presentedAt: local('2026-10-05', '08:00') });
    // Fuera: otros días de la sede, sin atender, otro tipo y borrada.
    await a.appointment({
      ...main,
      start: local('2026-09-30', '23:30'),
      walkIn: true,
    });
    await a.appointment({
      ...main,
      start: local('2026-11-01', '00:30'),
      walkIn: true,
    });
    await a.appointment({
      ...main,
      start: local('2026-10-02', '09:00'),
      status: 'IN_CHAIR',
      walkIn: true,
    });
    await a.appointment({
      ...main,
      start: local('2026-10-02', '10:00'),
      typeId: a.checkup,
    });
    await a.appointment({
      ...main,
      start: local('2026-10-02', '11:00'),
      deleted: true,
    });
  }

  async function seedSlots(luis: string): Promise<void> {
    const booked = (
      day: string,
      hhmm: string,
      extra: Partial<AppointmentInput> = {},
    ) =>
      a.appointment({
        locationId: a.main,
        providerId: a.ana,
        start: local(day, hhmm),
        status: 'SCHEDULED',
        ...extra,
      });
    const other = { typeId: a.checkup };
    const release = { releaseAtMinute: 8 * 60 };

    // Usado por un tipo permitido.
    await a.slot({ day: '2026-10-06' });
    await booked('2026-10-06', '10:30');
    // Usado por otro tipo, saltándose la reserva.
    const forced = await a.slot({ day: '2026-10-07' });
    await a.override(await booked('2026-10-07', '10:00', other), forced);
    // Perdido: cancelada e inasistencia no lo usan.
    await a.slot({ day: '2026-10-08' });
    await booked('2026-10-08', '10:00', { status: 'CANCELLED' });
    await booked('2026-10-08', '10:30', { status: 'NO_SHOW' });
    // Liberado y vacío; liberado y ocupado; se podía liberar, pero lo forzaron.
    await a.slot({ day: '2026-10-09', ...release });
    await a.slot({ day: '2026-10-12', ...release });
    await booked('2026-10-12', '10:00', other);
    const early = await a.slot({ day: '2026-10-13', ...release });
    await a.override(await booked('2026-10-13', '10:00', other), early);
    // Perdido: la urgencia fue de otro profesional.
    await a.slot({ day: '2026-10-14' });
    await booked('2026-10-14', '10:00', { providerId: luis });
    // Usado: el hueco es de toda la sede.
    await a.slot({ day: '2026-10-15', providerId: null });
    await booked('2026-10-15', '10:00', { providerId: luis });
    // Perdido: las citas de al lado solo lo tocan.
    await a.slot({ day: '2026-10-16' });
    await booked('2026-10-16', '09:30');
    await booked('2026-10-16', '11:00');
    // Perdido en Norte: la urgencia fue en la otra sede.
    await a.slot({ day: '2026-10-20', locationId: norte });
    await booked('2026-10-20', '10:00');
    // Las 21:00 del 31/10 son 1/11 en UTC: del período; las 00:00, no.
    await a.slot({ day: '2026-10-31', hhmm: '21:00' });
    await a.slot({ day: '2026-11-01', hhmm: '00:00' });
    // No son huecos de urgencia, o ya no existen.
    await a.slot({ day: '2026-10-21', typeIds: [a.checkup] });
    await a.slot({ day: '2026-10-22', deleted: true });
  }

  beforeAll(async () => {
    await prisma.onModuleInit();
    await resetDatabase(raw);
    a = await Clinic.create('dx471b-a');
    b = await Clinic.create('dx471b-b');
    norte = await a.seed.location('Sede Norte');
    const luis = await a.seed.provider('Dr. Luis Bravo');
    await seedUrgencies(luis);
    await seedSlots(luis);
    await b.appointment({
      locationId: b.main,
      providerId: b.ana,
      start: local('2026-10-07', '10:00'),
      walkIn: true,
      flags: ['TRAUMA'],
    });
    await b.slot({ day: '2026-10-07' });
  });

  beforeEach(() => {
    now = NOW;
  });

  afterAll(async () => {
    await prisma.onModuleDestroy();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  it('los totales cuadran con el octubre sembrado', async () => {
    const r = await report(a);
    expect(r.totals).toEqual({
      attended: 6,
      withoutAppointment: 4,
      withAppointment: 2,
      withSignals: 4,
      plan: { closed: 4, presented: 2, rate: 0.5, open: 2, openPresented: 1 },
      slots: {
        total: 11,
        used: 4,
        usedByOtherType: 2,
        released: 2,
        releasedFilled: 1,
        lost: 5,
        usedRate: 4 / 11,
        releasedRate: 2 / 11,
        lostRate: 5 / 11,
        pending: 0,
      },
    });
    expect(r.signals).toEqual([
      { signal: 'PAIN', count: 3, rate: 0.75 },
      { signal: 'SWELLING', count: 1, rate: 0.25 },
      { signal: 'FEVER', count: 1, rate: 0.25 },
    ]);
  });

  it('las filas por sede suman el total, y una sola sede da su fila', async () => {
    const r = await report(a);
    expect(
      r.byLocation.map((l) => [l.locationName, l.attended, l.slots.total]),
    ).toEqual([
      ['Sede Norte', 1, 1],
      ['Sede principal', 5, 10],
    ]);
    const only = await report(a, { locationId: norte });
    expect(only.byLocation).toEqual([r.byLocation[0]]);
    expect(only.totals).toMatchObject({
      attended: 1,
      plan: { closed: 1, presented: 1 },
      slots: { total: 1, lost: 1 },
    });
    expect(only.signals).toEqual([{ signal: 'PAIN', count: 1, rate: 1 }]);
  });

  it('un segundo antes de la medianoche de la sede, el plazo del 10/10 sigue abierto', async () => {
    now = new Date(NOW.getTime() - 1000);
    const { plan } = (await report(a)).totals;
    expect(plan).toMatchObject({ closed: 3, open: 3 });
  });

  it('un hueco es pendiente hasta que termina, aunque ya esté ocupado', async () => {
    now = new Date(local('2026-10-06', '11:00').getTime() - 1000);
    expect((await report(a)).totals.slots).toMatchObject({
      total: 0,
      pending: 11,
    });
    now = local('2026-10-06', '11:00');
    expect((await report(a)).totals.slots).toMatchObject({
      total: 1,
      used: 1,
      pending: 10,
    });
  });

  it('un solo día: el 1/10 no arrastra la noche del 30/9', async () => {
    const r = await report(a, { from: '2026-10-01', to: '2026-10-01' });
    expect(r.totals.attended).toBe(2);
  });

  it('un miembro restringido solo suma su sede; otra es 403', async () => {
    const r = await report(a, { allowed: [norte] });
    expect(r.restrictedToLocations).toBe(true);
    expect(r.totals.attended).toBe(1);
    await expect(
      report(a, { allowed: [norte], locationId: a.main }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('cada clínica ve solo lo suyo, y la sede de otra es 403', async () => {
    const r = await report(b);
    expect(r.totals).toMatchObject({
      attended: 1,
      slots: { total: 1, used: 1 },
    });
    expect(r.signals).toEqual([{ signal: 'TRAUMA', count: 1, rate: 1 }]);
    await expect(report(b, { locationId: a.main })).rejects.toMatchObject({
      status: 403,
    });
  });

  it('con cambio de hora por medio, el plazo cierra a la medianoche de la sede', async () => {
    const c = await Clinic.create('dx471b-dst');
    // Una zona que atrasa el reloj el 25/10/2026: UTC+2 → UTC+1.
    await raw.location.update({
      where: { id: c.main },
      data: { timeZone: 'Europe/Madrid' },
    });
    await c.appointment({
      locationId: c.main,
      providerId: c.ana,
      start: new Date('2026-10-10T08:00:00Z'),
      walkIn: true,
    });
    now = new Date('2026-11-09T22:59:59Z');
    expect((await report(c)).totals.plan).toMatchObject({ closed: 0, open: 1 });
    now = new Date('2026-11-09T23:00:00Z');
    expect((await report(c)).totals.plan).toMatchObject({ closed: 1, open: 0 });
  });
});
