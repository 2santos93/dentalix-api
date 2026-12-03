import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  CatalogKind,
  ClinicRole,
  Prisma,
  PrismaClient,
  Sex,
} from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PasswordService } from '../src/shared/crypto/password.service';
import { hostFor } from './support/tenant-host';
import { registerVerified } from './support/register-verified';
import { resetDatabase } from './support/e2e-fixtures';
import {
  UNSUPPORTED_LOCALE,
  REGIONAL_CARACAS_FIXTURE,
  REGIONAL_NEW_YORK_FIXTURE,
  locationBody,
  registerBody,
} from './support/location-fixtures';
import { seedParProviderRates } from './support/par-provider-rates';
import { createAppValidationPipe } from '../src/shared/validation/app-validation-pipe';

// DX-513-bis: ítems con el catálogo en otra moneda que el plan necesitan tasa.
let dropParRates: (() => Promise<void>) | undefined;

// DIRECT_URL (superusuario, sin RLS) solo para sembrar miembros con rol y para
// limpiar entre tenants — mismo criterio que payment-plans.e2e-spec.ts.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const passwordService = new PasswordService();
const PASSWORD = 'S3cret!!';
const PLAN_NOTE = 'Nota clínica que no debe salir en el estado de cuenta';

interface Session {
  tenantId: string;
  userId: string;
  accessToken: string;
  subdomain: string;
}

interface StatementBody {
  issuedAt: string;
  clinic: { name: string; logoUrl: string | null };
  patient: {
    id: string;
    firstName: string;
    docType: string;
    docTypeLabel: string | null;
    docTypeName: string;
    docNumber: string | null;
  };
  range: { from: string | null; to: string | null };
  summary: {
    currency: string;
    budgeted: number;
    paid: number;
    balance: number;
    overdueCount: number;
    overdueAmount: number;
    nextInstallment: {
      dueDate: string;
      amount: number;
      sequence: number | null;
    } | null;
  }[];
  plans: {
    id: string;
    status: string;
    currency: string;
    budgeted: number;
    countsTowardsBalance: boolean;
    paid: number;
    balance: number;
  }[];
  movements: {
    id: string;
    amount: number;
    currency: string;
    voided: boolean;
    voidedBy: { id: string; fullName: string | null } | null;
    voidReason: string | null;
    location: { id: string; name: string };
    treatmentPlanId: string;
  }[];
  installments: {
    treatmentPlanId: string;
    sequence: number | null;
    status: string;
    outstanding: number;
  }[];
}

async function cleanup(): Promise<void> {
  await resetDatabase(raw);
  dropParRates ??= await seedParProviderRates(raw);
}

describe('Estado de cuenta — GET /patients/:patientId/account-statement (e2e)', () => {
  let app: INestApplication<App>;
  let clinicA: Session;
  let clinicB: Session;
  let patientId: string;
  let emptyPatientId: string;
  let catalogItemId: string;

  const server = () => app.getHttpServer();

  function as(session: Session, token = session.accessToken) {
    return {
      get: (path: string) =>
        request(server())
          .get(`/api/v1${path}`)
          .set('X-Tenant-Host', hostFor(session.subdomain))
          .set('Authorization', `Bearer ${token}`),
      post: (path: string, body: object) =>
        request(server())
          .post(`/api/v1${path}`)
          .set('X-Tenant-Host', hostFor(session.subdomain))
          .set('Authorization', `Bearer ${token}`)
          .send(body),
      patch: (path: string, body: object) =>
        request(server())
          .patch(`/api/v1${path}`)
          .set('X-Tenant-Host', hostFor(session.subdomain))
          .set('Authorization', `Bearer ${token}`)
          .send(body),
      delete: (path: string, body: object = {}) =>
        request(server())
          .delete(`/api/v1${path}`)
          .set('X-Tenant-Host', hostFor(session.subdomain))
          .set('Authorization', `Bearer ${token}`)
          .send(body),
    };
  }

  async function register(subdomain: string): Promise<Session> {
    const email = `owner@${subdomain}.com`;
    const reg = await registerVerified(
      app,
      registerBody(REGIONAL_CARACAS_FIXTURE, {
        clinicName: `Clinica ${subdomain}`,
        subdomain,
        email,
        password: PASSWORD,
        fullName: 'Dr. Owner',
      }),
    );
    const accessToken = await login(subdomain, email);
    return {
      tenantId: (reg.body as { tenantId: string }).tenantId,
      userId: (reg.body as { userId: string }).userId,
      accessToken,
      subdomain,
    };
  }

  async function login(subdomain: string, email: string): Promise<string> {
    const res = await request(server())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(subdomain))
      .send({ email, password: PASSWORD })
      .expect(201);
    return (res.body as { accessToken: string }).accessToken;
  }

  async function memberToken(
    session: Session,
    role: ClinicRole,
  ): Promise<string> {
    const email = `${role.toLowerCase()}@${session.subdomain}.com`;
    const user = await raw.user.create({
      data: {
        email,
        passwordHash: await passwordService.hash(PASSWORD),
        fullName: `Staff ${role}`,
        emailVerifiedAt: new Date(),
      },
      select: { id: true },
    });
    await raw.clinicMembership.create({
      data: { tenantId: session.tenantId, userId: user.id, role },
    });
    return login(session.subdomain, email);
  }

  async function createPatient(
    session: Session,
    docNumber: string,
  ): Promise<string> {
    const res = await as(session)
      .post('/patients', {
        firstName: 'Ana',
        lastName: 'Saldo',
        docType: 'NATIONAL_ID',
        docNumber,
        sex: Sex.F,
      })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  /** Plan con un ítem al precio dado; `accept` lo pasa a ACCEPTED. */
  async function createPlan(
    currency: string,
    price: number,
    accept = true,
  ): Promise<string> {
    const plan = await as(clinicA)
      .post(`/patients/${patientId}/treatment-plans`, {
        currency,
        notes: PLAN_NOTE,
      })
      .expect(201);
    const planId = (plan.body as { id: string }).id;
    const item = await as(clinicA)
      .post(`/treatment-plans/${planId}/items`, {
        toothNumber: '11',
        catalogItemId,
        price,
      })
      .expect(201);
    if (accept) {
      await as(clinicA)
        .patch(
          `/treatment-plans/${planId}/items/${(item.body as { id: string }).id}`,
          {
            status: 'ACCEPTED',
          },
        )
        .expect(200);
    }
    return planId;
  }

  async function pay(
    planId: string,
    amount: number,
    currency: string,
    paidAt: string,
  ): Promise<string> {
    const res = await as(clinicA)
      .post(`/treatment-plans/${planId}/payments`, {
        amount,
        currency,
        paidAt,
        method: 'CASH',
        notes: PLAN_NOTE,
      })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  // Planes del paciente (ver los totales esperados en cada test):
  //   usdPlan       USD 1000 ACCEPTED · abonos 300 + 100 (anulado) · cuotas 3
  //                 mensuales desde 2026-01-10 (todas vencidas)
  //   futurePlan    USD 200 · cuotas 2 desde 2099-01-01 (próxima cuota)
  //   vesPlan       VES 500000 · abono 200000
  //   cancelledPlan USD 500 · abono 50 · luego CANCELLED
  //   draftPlan     USD 999 PROPOSED (no facturable)
  let usdPlan: string;
  let futurePlan: string;
  let vesPlan: string;
  let cancelledPlan: string;
  let voidedPaymentId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(createAppValidationPipe());
    await app.init();
    await app.listen(0, '127.0.0.1');
    await cleanup();

    clinicA = await register('estado-cuenta-a');
    clinicB = await register('estado-cuenta-b');
    patientId = await createPatient(clinicA, 'EC-A-001');
    emptyPatientId = await createPatient(clinicA, 'EC-A-002');

    const catalog = await as(clinicA)
      .post('/catalog/items', {
        code: 'EC-RESINA',
        kind: CatalogKind.PROCEDURE,
        labelEs: 'Resina',
        color: '#2A2B3C',
        defaultPrice: 1,
      })
      .expect(201);
    catalogItemId = (catalog.body as { id: string }).id;

    usdPlan = await createPlan('USD', 1000);
    await pay(usdPlan, 300, 'USD', '2026-07-01');
    voidedPaymentId = await pay(usdPlan, 100, 'USD', '2026-07-02');
    await as(clinicA)
      .delete(`/payments/${voidedPaymentId}`, { reason: 'Cobro duplicado' })
      .expect(200);
    await as(clinicA)
      .post(`/treatment-plans/${usdPlan}/payment-plan`, {
        installmentsCount: 3,
        periodicity: 'MONTHLY',
        startDate: '2026-01-10T00:00:00.000Z',
        totalToFinance: 700,
      })
      .expect(201);

    futurePlan = await createPlan('USD', 200);
    await as(clinicA)
      .post(`/treatment-plans/${futurePlan}/payment-plan`, {
        installmentsCount: 2,
        periodicity: 'MONTHLY',
        startDate: '2099-01-01T00:00:00.000Z',
      })
      .expect(201);

    vesPlan = await createPlan('VES', 500000);
    await pay(vesPlan, 200000, 'VES', '2026-08-01');

    cancelledPlan = await createPlan('USD', 500);
    await pay(cancelledPlan, 50, 'USD', '2026-06-01');
    await as(clinicA)
      .patch(`/treatment-plans/${cancelledPlan}`, { status: 'CANCELLED' })
      .expect(200);

    await createPlan('USD', 999, false);
  });

  afterAll(async () => {
    await dropParRates?.();
    await cleanup();
    await app.close();
    await raw.$disconnect();
  });

  it('cuadra presupuestado, abonado, saldo y cuotas por moneda', async () => {
    const res = await as(clinicA)
      .get(`/patients/${patientId}/account-statement`)
      .expect(200);
    const body = res.body as StatementBody;

    expect(body.clinic.name).toBe('Clinica estado-cuenta-a');
    expect(body.patient).toMatchObject({
      id: patientId,
      docNumber: 'EC-A-001',
    });
    expect(body.range).toEqual({ from: null, to: null });

    expect(body.summary).toEqual([
      {
        currency: 'USD',
        // 1000 + 200; el cancelado (500) y el borrador (PROPOSED) no suman.
        budgeted: 1200,
        openingBalance: 0,
        openingPending: 0,
        // 300 + 50 del cancelado; el anulado (100) no suma.
        paid: 350,
        creditMovements: 0,
        balance: 850,
        convertedPaid: 350,
        convertedBalance: 850,
        // 700 en 3 cuotas (233.33/233.33/233.34) con 300 abonados: la 1 pagada,
        // la 2 con 166.66 pendiente y la 3 entera.
        overdueCount: 2,
        overdueAmount: 400,
        nextInstallment: {
          treatmentPlanId: futurePlan,
          sequence: 1,
          dueDate: '2099-01-01T00:00:00.000Z',
          amount: 100,
        },
      },
      {
        currency: 'VES',
        budgeted: 500000,
        // DX-262: sin saldo migrado.
        openingBalance: 0,
        openingPending: 0,
        paid: 200000,
        creditMovements: 0,
        balance: 300000,
        convertedPaid: 200000,
        convertedBalance: 300000,
        overdueCount: 0,
        overdueAmount: 0,
        nextInstallment: null,
      },
    ]);

    // Cada plan cuadra con sus propios abonos.
    const byId = new Map(body.plans.map((p) => [p.id, p]));
    expect(body.plans).toHaveLength(5);
    expect(byId.get(usdPlan)).toMatchObject({
      budgeted: 1000,
      paid: 300,
      balance: 700,
    });
    expect(byId.get(vesPlan)).toMatchObject({
      budgeted: 500000,
      paid: 200000,
      balance: 300000,
    });
    expect(byId.get(cancelledPlan)).toMatchObject({
      status: 'CANCELLED',
      countsTowardsBalance: false,
      paid: 50,
      balance: -50,
    });

    // La suma de los saldos por plan es el saldo de la moneda.
    const usdBalance = body.plans
      .filter((p) => p.currency === 'USD')
      .reduce((s, p) => s + p.balance, 0);
    expect(Math.round(usdBalance * 100) / 100).toBe(850);

    // Movimientos: los 4 abonos, el anulado marcado, con su sede.
    expect(body.movements).toHaveLength(4);
    const voided = body.movements.find((m) => m.id === voidedPaymentId);
    expect(voided).toMatchObject({
      voided: true,
      amount: 100,
      voidedBy: { id: clinicA.userId, fullName: 'Dr. Owner' },
      voidReason: 'Cobro duplicado',
    });
    const active = body.movements.filter((m) => !m.voided);
    expect(
      active.every((m) => m.voidedBy === null && m.voidReason === null),
    ).toBe(true);
    expect(body.movements.every((m) => m.location.name.length > 0)).toBe(true);

    // Cuotas: 3 vencidas/pagada del plan USD + 2 pendientes del futuro.
    expect(
      body.installments
        .filter((i) => i.treatmentPlanId === usdPlan)
        .map((i) => [i.sequence, i.status, i.outstanding]),
    ).toEqual([
      [1, 'PAID', 0],
      [2, 'OVERDUE', 166.66],
      [3, 'OVERDUE', 233.34],
    ]);
    expect(
      body.installments
        .filter((i) => i.treatmentPlanId === futurePlan)
        .map((i) => i.status),
    ).toEqual(['PENDING', 'PENDING']);

    // Sin datos clínicos: ni notas, ni dientes, ni ítems.
    const text = JSON.stringify(body);
    expect(text).not.toContain(PLAN_NOTE);
    expect(text).not.toContain('toothNumber');
    expect(text).not.toContain('catalogItemId');
  });

  it('filtra solo los movimientos por rango, sin tocar los totales', async () => {
    const res = await as(clinicA)
      .get(
        `/patients/${patientId}/account-statement?from=2026-07-01&to=2026-07-31`,
      )
      .expect(200);
    const body = res.body as StatementBody;
    expect(body.range).toEqual({ from: '2026-07-01', to: '2026-07-31' });
    expect(body.movements.map((m) => m.amount).sort((a, b) => a - b)).toEqual([
      100, 300,
    ]);
    expect(body.summary.find((s) => s.currency === 'USD')?.paid).toBe(350);
  });

  it('devuelve un estado vacío para un paciente sin planes ni abonos', async () => {
    const res = await as(clinicA)
      .get(`/patients/${emptyPatientId}/account-statement`)
      .expect(200);
    const body = res.body as StatementBody;
    expect(body.summary).toEqual([]);
    expect(body.plans).toEqual([]);
    expect(body.movements).toEqual([]);
    expect(body.installments).toEqual([]);
  });

  it('the statement carries the generic type, the label and the display name', async () => {
    const statement = async () =>
      (
        (
          await as(clinicA)
            .get(`/patients/${emptyPatientId}/account-statement`)
            .expect(200)
        ).body as StatementBody
      ).patient;
    expect(await statement()).toMatchObject({
      docType: 'NATIONAL_ID',
      docTypeLabel: null,
      docTypeName: 'Documento nacional',
      docNumber: 'EC-A-002',
    });

    // En vivo: el nombre local de hoy y, antes, la etiqueta del paciente.
    await raw.tenant.update({
      where: { id: clinicA.tenantId },
      data: { docTypeNameNationalId: 'Documento A' },
    });
    try {
      expect((await statement()).docTypeName).toBe('Documento A');
      await as(clinicA)
        .patch(`/patients/${emptyPatientId}`, { docTypeLabel: 'ID local' })
        .expect(200);
      expect(await statement()).toMatchObject({
        docTypeLabel: 'ID local',
        docTypeName: 'ID local',
      });
    } finally {
      await raw.tenant.update({
        where: { id: clinicA.tenantId },
        data: { docTypeNameNationalId: null },
      });
    }
  });

  // ISOLATION_COVERS: GET /patients/:patientId/account-statement
  it('aísla por clínica: otra clínica recibe 404, igual que un UUID inexistente', async () => {
    await as(clinicB)
      .get(`/patients/${patientId}/account-statement`)
      .expect(404);
    await as(clinicA)
      .get('/patients/00000000-0000-4000-8000-000000000000/account-statement')
      .expect(404);
  });

  it('aplica PAYMENT_ROLES: recepción lee, dentista y asistente reciben 403', async () => {
    const reception = await memberToken(clinicA, ClinicRole.RECEPTION);
    const dentist = await memberToken(clinicA, ClinicRole.DENTIST);
    const assistant = await memberToken(clinicA, ClinicRole.ASSISTANT);

    await as(clinicA, reception)
      .get(`/patients/${patientId}/account-statement`)
      .expect(200);
    await as(clinicA, dentist)
      .get(`/patients/${patientId}/account-statement`)
      .expect(403);
    await as(clinicA, assistant)
      .get(`/patients/${patientId}/account-statement`)
      .expect(403);
    await request(server())
      .get(`/api/v1/patients/${patientId}/account-statement`)
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .expect(401);
  });

  it('valida el UUID y el rango', async () => {
    await as(clinicA).get('/patients/no-es-uuid/account-statement').expect(400);
    await as(clinicA)
      .get(`/patients/${patientId}/account-statement?from=2026-02-30`)
      .expect(400);
    await as(clinicA)
      .get(
        `/patients/${patientId}/account-statement?from=2026-03-02&to=2026-03-01`,
      )
      .expect(400);
    await as(clinicA)
      .get(`/patients/${patientId}/account-statement?from=ayer`)
      .expect(400);
  });
  describe('DX-354: `regional`, la sede del documento', () => {
    const NEW_YORK = {
      timeZone: 'America/New_York',
      locale: 'en-US',
      hourCycle: 'h12',
    };
    const CARACAS = {
      timeZone: 'America/Caracas',
      locale: 'es-VE',
      hourCycle: 'h23',
    };
    let eastLocationId: string;
    let mainLocationId: string;

    beforeAll(async () => {
      mainLocationId = (
        await raw.location.findFirstOrThrow({
          where: { tenantId: clinicA.tenantId },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        })
      ).id;
      const east = await as(clinicA)
        .post(
          '/locations',
          locationBody(REGIONAL_NEW_YORK_FIXTURE, { name: 'Sede Este' }),
        )
        .expect(201);
      eastLocationId = (east.body as { id: string }).id;
    });

    const statementAt = (
      locationId: string | null,
      path = 'account-statement',
    ) => {
      const req = request(server())
        .get(`/api/v1/patients/${patientId}/${path}`)
        .set('X-Tenant-Host', hostFor(clinicA.subdomain))
        .set('Authorization', `Bearer ${clinicA.accessToken}`);
      return locationId ? req.set('X-Location-Id', locationId) : req;
    };

    it('devuelve regional de la sede del estado de cuenta (h12, en-US), no la principal', async () => {
      const res = await statementAt(eastLocationId).expect(200);
      expect((res.body as { regional: unknown }).regional).toEqual(NEW_YORK);
    });

    it('en «Todas las sedes» sale la sede principal', async () => {
      const res = await statementAt(null).expect(200);
      expect((res.body as { regional: unknown }).regional).toEqual(CARACAS);
    });

    it('el familiar lleva el regional de la misma sede', async () => {
      const res = await statementAt(
        eastLocationId,
        'family-account-statement',
      ).expect(200);
      expect((res.body as { regional: unknown }).regional).toEqual(NEW_YORK);
    });

    it('regional null con un formato no soportado: 200 y sin 409', async () => {
      await raw.location.update({
        where: { id: mainLocationId },
        data: { locale: UNSUPPORTED_LOCALE },
      });
      try {
        const res = await statementAt(mainLocationId).expect(200);
        expect((res.body as { regional: unknown }).regional).toBeNull();
        const family = await statementAt(
          mainLocationId,
          'family-account-statement',
        ).expect(200);
        expect((family.body as { regional: unknown }).regional).toBeNull();
      } finally {
        await raw.location.update({
          where: { id: mainLocationId },
          data: { locale: CARACAS.locale },
        });
      }
    });
  });
});
