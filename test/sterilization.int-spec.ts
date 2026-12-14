import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import type { AuditRequestContext } from '../src/modules/audit/domain/audit-request-context';
import { PrismaSterilizationRepository } from '../src/modules/sterilization/infrastructure/prisma-sterilization.repository';
import {
  SterilizationUseCases,
  type CreateLoadInput,
  type LoadView,
} from '../src/modules/sterilization/application/sterilization.use-cases';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';
import { purgeTenantsBySubdomain } from './support/tenant-purge';

// DX-192 · Libro de esterilización con el caso de uso y el repositorio REALES
// sobre Postgres como dentalix_app (RLS FORCE). `raw` (DIRECT_URL, owner)
// siembra, comprueba y limpia. Reloj real: la base fija sus horas con now().
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);
const repo = new PrismaSterilizationRepository(prisma, tenantContext);
const uc = new SterilizationUseCases(repo, tenantContext, () => new Date());

const SUBDOMAIN = 'dx192-esteril';
const OTHER_SUBDOMAIN = 'dx192-esteril-b';
const EMAILS = ['asistente', 'admin', 'norte', 'ajena'].map(
  (u) => `${u}@${SUBDOMAIN}.test`,
);

interface Seeded {
  tenantId: string;
  otherTenantId: string;
  sede: string;
  norte: string;
  otherSede: string;
  asistente: string;
  admin: string;
  /** Asistente restringida a la Sede Norte (DX-089). */
  asistenteNorte: string;
  ajena: string;
  patient: string;
  appointment: string;
  otherPatient: string;
  otherAppointment: string;
}
let s: Seeded;

const audit = (
  userId: string,
  role: ClinicRole,
  tenantId: string = s.tenantId,
): AuditRequestContext => ({
  tenantId,
  locationId: null,
  actor: { userId, role },
  requestId: 'dx192-int',
  ip: null,
  userAgent: null,
});
const asAssistant = () => audit(s.asistente, ClinicRole.ASSISTANT);
const asAdmin = () => audit(s.admin, ClinicRole.ADMIN);
/** Como un miembro con su cabecera de sede y sus sedes permitidas. */
const as = <T>(
  fn: () => Promise<T>,
  opts: { tenantId?: string; header?: string; allowed?: string[] } = {},
) =>
  tenantContext.run(opts.tenantId ?? s.tenantId, opts.header, fn, opts.allowed);

const hoursAgo = (h: number) =>
  new Date(Date.now() - h * 3_600_000).toISOString();
const loadInput = (
  sterilizerId: string,
  over: Partial<CreateLoadInput> = {},
): CreateLoadInput => ({
  sterilizerId,
  startedAt: hoursAgo(2),
  program: '134 °C · 4 min (envuelto)',
  durationMinutes: 4,
  temperatureC: 134,
  pressureBar: 2.1,
  physicalResult: 'OK',
  chemicalResult: 'OK',
  packageCount: 6,
  contents: 'Kits de exodoncia y curetas',
  ...over,
});

async function member(
  tenantId: string,
  email: string,
  fullName: string,
  role: ClinicRole,
  locations: string[] = [],
): Promise<string> {
  const user = await raw.user.create({
    data: { email, passwordHash: 'x', fullName },
  });
  const m = await raw.clinicMembership.create({
    data: { tenantId, userId: user.id, role },
  });
  for (const locationId of locations) {
    await raw.membershipLocation.create({
      data: { tenantId, membershipId: m.id, locationId },
    });
  }
  return user.id;
}

let slot = 0;
async function appointment(
  tenantId: string,
  patientId: string,
  locationId: string,
  providerId: string,
  status: 'SCHEDULED' | 'CANCELLED' = 'SCHEDULED',
): Promise<string> {
  // Cada cita en su hora: sin solaparse por paciente ni por profesional.
  const start = new Date(Date.now() + ++slot * 3_600_000);
  return (
    await raw.appointment.create({
      data: {
        tenantId,
        patientId,
        locationId,
        providerId,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
        status,
      },
    })
  ).id;
}

async function seed(): Promise<Seeded> {
  const tenant = await raw.tenant.create({
    data: { name: SUBDOMAIN, subdomain: SUBDOMAIN },
  });
  const other = await raw.tenant.create({
    data: { name: OTHER_SUBDOMAIN, subdomain: OTHER_SUBDOMAIN },
  });
  const location = (tenantId: string, name: string) =>
    raw.location
      .create({
        data: locationData(REGIONAL_CARACAS_FIXTURE, { tenantId, name }),
      })
      .then((l) => l.id);
  const sede = await location(tenant.id, 'Sede Chacao');
  const norte = await location(tenant.id, 'Sede Norte');
  const otherSede = await location(other.id, 'Sede Ajena');
  const asistente = await member(
    tenant.id,
    EMAILS[0],
    'Ana Pérez',
    ClinicRole.ASSISTANT,
  );
  const admin = await member(
    tenant.id,
    EMAILS[1],
    'Dra. Carmen Rojas',
    ClinicRole.ADMIN,
  );
  const asistenteNorte = await member(
    tenant.id,
    EMAILS[2],
    'Luis Méndez',
    ClinicRole.ASSISTANT,
    [norte],
  );
  const ajena = await member(
    other.id,
    EMAILS[3],
    'Dra. Ajena',
    ClinicRole.ADMIN,
  );
  const patient = await raw.patient.create({
    data: { tenantId: tenant.id, firstName: 'Luisa', lastName: 'Fernández' },
  });
  const otherPatient = await raw.patient.create({
    data: { tenantId: other.id, firstName: 'Pedro', lastName: 'Ajeno' },
  });
  return {
    tenantId: tenant.id,
    otherTenantId: other.id,
    sede,
    norte,
    otherSede,
    asistente,
    admin,
    asistenteNorte,
    ajena,
    patient: patient.id,
    appointment: await appointment(tenant.id, patient.id, sede, admin),
    otherPatient: otherPatient.id,
    otherAppointment: await appointment(
      other.id,
      otherPatient.id,
      otherSede,
      ajena,
    ),
  };
}

const newSterilizer = (name: string, over: object = {}) =>
  as(() =>
    uc.createSterilizer({ name, locationId: s.sede, ...over }, asAdmin()),
  );
const newLoad = (sterilizerId: string, over: Partial<CreateLoadInput> = {}) =>
  as(() => uc.createLoad(loadInput(sterilizerId, over), asAssistant()));
const released = async (sterilizerId: string): Promise<LoadView> => {
  const load = await newLoad(sterilizerId);
  return as(() => uc.release(load.id, asAssistant()));
};

describe('DX-192 · libro de esterilización (int)', () => {
  beforeAll(async () => {
    await prisma.onModuleInit();
    await purgeTenantsBySubdomain(raw, [SUBDOMAIN, OTHER_SUBDOMAIN]);
    await raw.user.deleteMany({ where: { email: { in: EMAILS } } });
    s = await seed();
  }, 60_000);

  afterAll(async () => {
    await purgeTenantsBySubdomain(raw, [SUBDOMAIN, OTHER_SUBDOMAIN]);
    await raw.user.deleteMany({ where: { email: { in: EMAILS } } });
    await Promise.all([raw.$disconnect(), prisma.$disconnect()]);
  });

  it('el caso del ticket: el autoclave continúa la planilla (carga 125), nace en cuarentena, se libera y se usa en la cita; todo auditado', async () => {
    const autoclave = await newSterilizer('Autoclave 1', {
      brand: 'W&H',
      model: 'Lisa 22',
      nextLoadNumber: 125,
    });
    expect(autoclave).toMatchObject({
      code: 'A1',
      codePrefix: 'S1-A1',
      number: 1,
      nextLoadNumber: 125,
    });
    const load = await newLoad(autoclave.id);
    expect(load).toMatchObject({
      code: 'S1-A1-125',
      loadNumber: 125,
      status: 'QUARANTINE',
      biologicalResult: 'NOT_RUN',
      packageCount: 6,
      releasable: true,
      releaseBlocker: null,
      createdById: s.asistente,
    });
    const freed = await as(() => uc.release(load.id, asAssistant()));
    expect(freed).toMatchObject({ status: 'RELEASED', releasable: false });
    expect(freed.decidedAt).not.toBeNull();

    const use = await as(() =>
      uc.registerUse(
        {
          appointmentId: s.appointment,
          code: ' s1-a1-125 ',
          packageDescription: 'Kit de exodoncia',
        },
        asAssistant(),
      ),
    );
    expect(use).toMatchObject({
      code: 'S1-A1-125',
      loadNumber: 125,
      loadStatus: 'RELEASED',
      appointmentId: s.appointment,
      patientId: s.patient,
      packageDescription: 'Kit de exodoncia',
    });
    const listed = await as(() =>
      uc.listUses({ patientId: s.patient }, asAssistant()),
    );
    expect(listed.items.map((u) => u.id)).toContain(use.id);

    const events = await raw.auditEvent.findMany({
      where: { tenantId: s.tenantId, resourceId: load.id },
      orderBy: { occurredAt: 'asc' },
      select: { action: true, metadata: true, patientId: true },
    });
    expect(
      events.map((e) => [
        e.action,
        (e.metadata as { reason?: string }).reason,
        e.patientId,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['CREATE', 'STERILIZATION_LOAD_CREATED', null],
        ['UPDATE', 'STERILIZATION_LOAD_RELEASED', null],
        ['CREATE', 'STERILIZATION_PACKAGE_USED', s.patient],
      ]),
    );
    const sterilizerEvents = await raw.auditEvent.count({
      where: {
        tenantId: s.tenantId,
        resourceType: 'STERILIZER',
        resourceId: autoclave.id,
      },
    });
    expect(sterilizerEvents).toBe(1);
  });

  it('numeración correlativa sin carreras: 8 cargas a la vez del mismo autoclave toman 8 números seguidos y distintos', async () => {
    const autoclave = await newSterilizer('Autoclave concurrencia');
    const loads = await Promise.all(
      Array.from({ length: 8 }, () => newLoad(autoclave.id)),
    );
    expect(loads.map((l) => l.loadNumber).sort((x, y) => x - y)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    const after = await raw.sterilizer.findUniqueOrThrow({
      where: { id: autoclave.id },
    });
    expect(after.lastLoadNumber).toBe(8);
    // El contador del papel solo sube: bajar a un número usado es 400.
    await expect(
      as(() =>
        uc.updateSterilizer(autoclave.id, { nextLoadNumber: 3 }, asAdmin()),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('la base protege: número único por autoclave, sin DELETE, lo registrado no se edita, nace en cuarentena y la liberación exige los controles', async () => {
    const autoclave = await newSterilizer('Autoclave protegido');
    const load = await newLoad(autoclave.id, { containsImplants: true });
    const base = {
      tenantId: s.tenantId,
      locationId: s.sede,
      sterilizerId: autoclave.id,
      startedAt: new Date(),
      program: 'Duplicado',
      durationMinutes: 4,
      temperatureC: 134,
      physicalResult: 'OK' as const,
      chemicalResult: 'OK' as const,
      packageCount: 1,
      contents: 'x',
      expiresOn: new Date('2099-01-01'),
      createdById: s.asistente,
    };
    // UNIQUE(sterilizerId, loadNumber), también para el dueño.
    await expect(
      raw.sterilizationLoad.create({
        data: { ...base, loadNumber: load.loadNumber },
      }),
    ).rejects.toThrow();
    // Nace en cuarentena aunque se pida liberada.
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizationLoad.create({
          data: {
            ...base,
            loadNumber: 99,
            status: 'RELEASED',
            decidedAt: new Date(),
            decidedById: s.asistente,
          },
        }),
      ),
    ).rejects.toThrow();
    // Sin DELETE para la app.
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizationLoad.delete({ where: { id: load.id } }),
      ),
    ).rejects.toThrow();
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizer.delete({ where: { id: autoclave.id } }),
      ),
    ).rejects.toThrow();
    // Lo registrado no se edita.
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizationLoad.update({
          where: { id: load.id },
          data: { contents: 'Reescrito' },
        }),
      ),
    ).rejects.toThrow();
    // Con implantables, la base no deja liberar sin biológico NEGATIVO.
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizationLoad.update({
          where: { id: load.id },
          data: {
            status: 'RELEASED',
            decidedAt: new Date(),
            decidedById: s.asistente,
          },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      as(() => uc.release(load.id, asAssistant())),
    ).rejects.toMatchObject({
      response: { code: 'LOAD_IMPLANTS_NEED_NEGATIVE_BI' },
    });
    await as(() =>
      uc.recordBiologicalResult(load.id, { result: 'NEGATIVE' }, asAssistant()),
    );
    const freed = await as(() => uc.release(load.id, asAssistant()));
    expect(freed.status).toBe('RELEASED');
    // Liberada no se vuelve a decidir.
    await expect(
      as(() => uc.reject(freed.id, 'Tarde', asAssistant())),
    ).rejects.toBeInstanceOf(ConflictException);
    // La sede y el número del autoclave no cambian.
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizer.update({
          where: { id: autoclave.id },
          data: { locationId: s.norte },
        }),
      ),
    ).rejects.toThrow();
  });

  it('FKs compuestas: la carga con un autoclave de otra sede, el uso con la cita de otro paciente y el uso con una carga de otra sede fallan', async () => {
    const autoclave = await newSterilizer('Autoclave FK');
    const load = await released(autoclave.id);
    await expect(
      raw.sterilizationLoad.create({
        data: {
          tenantId: s.tenantId,
          locationId: s.norte,
          sterilizerId: autoclave.id,
          loadNumber: 500,
          startedAt: new Date(),
          program: 'x',
          durationMinutes: 4,
          temperatureC: 134,
          physicalResult: 'OK',
          chemicalResult: 'OK',
          packageCount: 1,
          contents: 'x',
          expiresOn: new Date('2099-01-01'),
          createdById: s.asistente,
        },
      }),
    ).rejects.toThrow();
    const otro = await raw.patient.create({
      data: { tenantId: s.tenantId, firstName: 'Otro', lastName: 'Paciente' },
    });
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizationPackageUse.create({
          data: {
            tenantId: s.tenantId,
            locationId: s.sede,
            loadId: load.id,
            appointmentId: s.appointment,
            patientId: otro.id,
            createdById: s.asistente,
          },
        }),
      ),
    ).rejects.toThrow();
    const norteAppt = await appointment(
      s.tenantId,
      s.patient,
      s.norte,
      s.admin,
    );
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizationPackageUse.create({
          data: {
            tenantId: s.tenantId,
            locationId: s.sede,
            loadId: load.id,
            appointmentId: norteAppt,
            patientId: s.patient,
            createdById: s.asistente,
          },
        }),
      ),
    ).rejects.toThrow();
    // Y por el caso de uso: el código de la sede principal en una cita de la
    // Norte es 404 (no es de esa sede).
    await expect(
      as(() =>
        uc.registerUse(
          { appointmentId: norteAppt, code: load.code },
          asAssistant(),
        ),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('paquetes: en cuarentena, rechazada o vencida no se usan; cita cancelada tampoco; el uso no se edita ni se borra', async () => {
    const autoclave = await newSterilizer('Autoclave usos');
    const quarantine = await newLoad(autoclave.id);
    const use = (code: string, appointmentId = s.appointment) =>
      as(() => uc.registerUse({ appointmentId, code }, asAssistant()));
    await expect(use(quarantine.code)).rejects.toMatchObject({
      response: { code: 'LOAD_IN_QUARANTINE' },
    });
    const failed = await newLoad(autoclave.id, { chemicalResult: 'FAIL' });
    expect(failed).toMatchObject({ status: 'REJECTED' });
    expect(failed.rejectionReason).toMatch(/químico/);
    await expect(use(failed.code)).rejects.toMatchObject({
      response: { code: 'LOAD_REJECTED' },
    });
    // Vencida: un ciclo de hace 3 días con vencimiento el mismo día.
    const old = await newLoad(autoclave.id, {
      startedAt: hoursAgo(72),
      expiresOn: new Date(Date.now() - 72 * 3_600_000)
        .toISOString()
        .slice(0, 10),
    });
    await as(() => uc.release(old.id, asAssistant()));
    await expect(use(old.code)).rejects.toMatchObject({
      response: { code: 'LOAD_EXPIRED' },
    });
    const ok = await released(autoclave.id);
    const cancelled = await appointment(
      s.tenantId,
      s.patient,
      s.sede,
      s.admin,
      'CANCELLED',
    );
    await expect(use(ok.code, cancelled)).rejects.toMatchObject({
      response: { code: 'APPOINTMENT_NOT_USABLE' },
    });
    const done = await use(ok.code);
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizationPackageUse.update({
          where: { id: done.id },
          data: { packageDescription: 'Reescrito' },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      prisma.runWithTenant(s.tenantId, (tx) =>
        tx.sterilizationPackageUse.delete({ where: { id: done.id } }),
      ),
    ).rejects.toThrow();
  });

  it('biológico positivo: rechaza la carga liberada y la lista de afectados va desde el último negativo; cada lectura queda auditada por paciente', async () => {
    const autoclave = await newSterilizer('Autoclave positivo');
    const before = await released(autoclave.id); // 1: antes del negativo
    await as(() =>
      uc.recordBiologicalResult(
        before.id,
        { result: 'NEGATIVE' },
        asAssistant(),
      ),
    );
    const l2 = await released(autoclave.id);
    const l3 = await released(autoclave.id);
    const p2 = await raw.patient.create({
      data: { tenantId: s.tenantId, firstName: 'Mario', lastName: 'Gómez' },
    });
    const a2 = await appointment(s.tenantId, p2.id, s.sede, s.admin);
    for (const [code, appt] of [
      [before.code, s.appointment],
      [l2.code, s.appointment],
      [l3.code, a2],
    ] as const) {
      await as(() =>
        uc.registerUse({ appointmentId: appt, code }, asAssistant()),
      );
    }
    const positive = await as(() =>
      uc.recordBiologicalResult(l3.id, { result: 'POSITIVE' }, asAssistant()),
    );
    expect(positive).toMatchObject({
      status: 'REJECTED',
      biologicalResult: 'POSITIVE',
    });
    expect(positive.rejectionReason).toMatch(/biológico/);
    // Repetirlo es 409; corregirlo exige motivo.
    await expect(
      as(() =>
        uc.recordBiologicalResult(l3.id, { result: 'POSITIVE' }, asAssistant()),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      as(() =>
        uc.recordBiologicalResult(l3.id, { result: 'NEGATIVE' }, asAssistant()),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    const affected = await as(() => uc.affected(l3.id, asAdmin()));
    expect(affected.window).toEqual({
      afterLoadNumber: before.loadNumber,
      beforeLoadNumber: null,
    });
    expect(affected.items.map((i) => i.code).sort()).toEqual(
      [l2.code, l3.code].sort(),
    );
    expect(affected).toMatchObject({ patientsCount: 2, appointmentsCount: 2 });
    const reads = await raw.auditEvent.findMany({
      where: {
        tenantId: s.tenantId,
        resourceId: l3.id,
        action: 'VIEW',
      },
      select: { patientId: true, metadata: true },
    });
    expect(reads.map((r) => r.patientId).sort()).toEqual(
      [s.patient, p2.id].sort(),
    );
    // Sin positivo no hay lista.
    await expect(as(() => uc.affected(l2.id, asAdmin()))).rejects.toMatchObject(
      { response: { code: 'LOAD_BI_NOT_POSITIVE' } },
    );
  });

  it('aviso de frecuencia: la sede sin biológico negativo en más días de los de la clínica avisa en el libro', async () => {
    await as(() => uc.updateSettings(1, asAdmin()));
    try {
      const autoclave = await newSterilizer('Autoclave aviso', {
        locationId: s.norte,
      });
      await as(() =>
        uc.createLoad(
          loadInput(autoclave.id, { startedAt: hoursAgo(60) }),
          asAssistant(),
        ),
      );
      const list = await as(() => uc.listLoads({ locationId: s.norte }));
      expect(list.biWarnings).toEqual([
        expect.objectContaining({
          locationId: s.norte,
          overdue: true,
          lastNegativeAt: null,
          maxDays: 1,
        }),
      ]);
    } finally {
      await as(() => uc.updateSettings(7, asAdmin()));
    }
    expect(await as(() => uc.getSettings())).toEqual({
      biologicalIndicatorMaxDays: 7,
    });
    await expect(
      as(() => uc.updateSettings(31, asAdmin())),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('aislamiento: RLS FORCE en las tres tablas; la otra clínica no ve ni usa nada de A; la asistente de la Norte no toca la principal', async () => {
    const forced = await raw.$queryRaw<
      {
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }[]
    >`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
       WHERE relname IN ('sterilizers', 'sterilization_loads', 'sterilization_package_uses')
       ORDER BY relname`;
    expect(forced).toEqual([
      {
        relname: 'sterilization_loads',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: 'sterilization_package_uses',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: 'sterilizers',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ]);
    const autoclave = await newSterilizer('Autoclave aislado');
    const load = await released(autoclave.id);
    const asOther = <T>(fn: () => Promise<T>) =>
      as(fn, { tenantId: s.otherTenantId });
    const counts = await prisma.runWithTenant(s.otherTenantId, async (tx) => [
      await tx.sterilizer.count(),
      await tx.sterilizationLoad.count(),
      await tx.sterilizationPackageUse.count(),
    ]);
    expect(counts).toEqual([0, 0, 0]);
    const other = audit(s.ajena, ClinicRole.ADMIN, s.otherTenantId);
    await expect(asOther(() => uc.getLoad(load.id))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      asOther(() => uc.getLoadByCode(load.code)),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      asOther(() => uc.release(load.id, other)),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      asOther(() =>
        uc.updateSterilizer(autoclave.id, { name: 'Intruso' }, other),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    // El código de A en una cita de B: 404 (la sede S1 de B es otra).
    await expect(
      asOther(() =>
        uc.registerUse(
          { appointmentId: s.otherAppointment, code: load.code },
          other,
        ),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      asOther(() => uc.listUses({ patientId: s.patient }, other)),
    ).rejects.toBeInstanceOf(NotFoundException);
    // La insert directa con el tenant de A desde B la corta RLS.
    await expect(
      prisma.runWithTenant(s.otherTenantId, (tx) =>
        tx.sterilizer.create({
          data: {
            tenantId: s.tenantId,
            locationId: s.sede,
            number: 900,
            name: 'Colado',
          },
        }),
      ),
    ).rejects.toThrow();

    // DX-089: la asistente de la Norte.
    const norteOnly = <T>(fn: () => Promise<T>) =>
      as(fn, { allowed: [s.norte] });
    await expect(norteOnly(() => uc.getLoad(load.id))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      norteOnly(() => uc.getLoadByCode(load.code)),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      norteOnly(() => uc.listSterilizers({ locationId: s.sede })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const visible = await norteOnly(() => uc.listLoads({}));
    expect(visible.items.every((l) => l.locationId === s.norte)).toBe(true);
  });

  it('fusión (DX-266): los paquetes usados del absorbido pasan al conservado', async () => {
    const autoclave = await newSterilizer('Autoclave fusión');
    const load = await released(autoclave.id);
    const kept = await raw.patient.create({
      data: { tenantId: s.tenantId, firstName: 'Conservada', lastName: 'Díaz' },
    });
    const absorbed = await raw.patient.create({
      data: { tenantId: s.tenantId, firstName: 'Conservada', lastName: 'Díaz' },
    });
    const appt = await appointment(s.tenantId, absorbed.id, s.sede, s.admin);
    const use = await as(() =>
      uc.registerUse({ appointmentId: appt, code: load.code }, asAssistant()),
    );
    const result = await prisma.runWithTenant(
      s.tenantId,
      (tx) =>
        tx.$queryRaw<{ result: { moved: Record<string, number> } }[]>`
        SELECT dx_merge_patients(${absorbed.id}::uuid, ${kept.id}::uuid,
                                 ${s.admin}::uuid) AS result`,
    );
    expect(result[0].result.moved).toMatchObject({
      sterilization_package_uses: 1,
      appointments: 1,
    });
    const after = await raw.sterilizationPackageUse.findUniqueOrThrow({
      where: { id: use.id },
    });
    expect(after).toMatchObject({ patientId: kept.id, appointmentId: appt });
  });
});
