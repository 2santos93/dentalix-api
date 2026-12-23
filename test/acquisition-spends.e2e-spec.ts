import { INestApplication } from '@nestjs/common';
import {
  ClinicRole,
  ExtraPermission,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  Clinic,
  createE2eApp,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';
import { TokenService } from '../src/shared/crypto/token.service';
import {
  ACQUISITION_SPEND_MESSAGES,
  type AcquisitionSpendMonth,
} from '../src/modules/patient-sources/domain/acquisition-spend';
import { UNKNOWN_CURRENCY_MESSAGE } from '../src/shared/money/currency-messages';
import { type AcquisitionReturnReport } from '../src/modules/reports/application/use-cases/get-acquisition-return.use-case';
import { ACQUISITION_RETURN_FORBIDDEN_MESSAGE } from '../src/modules/reports/presentation/acquisition-return.controller';

/**
 * DX-557 · Inversión en captación y su retorno por HTTP real con Postgres:
 * quién la ve, la validación, la auditoría, la cifra del ticket y el
 * aislamiento. La conversión con dos monedas, en acquisition-return.int-spec.
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };
const SPENDS = '/acquisition-spends';
const RETURN = '/reports/acquisition-return';

describe('Inversión en captación (DX-557, e2e)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let sedeA: string;
  let sedeB: string;
  let instagramA: string;
  let googleA: string;
  let instagramB: string;

  const as = (clinic: Clinic, token = clinic.adminToken) => {
    const set = (req: request.Test) =>
      req
        .set('X-Tenant-Host', clinic.host)
        .set('Authorization', `Bearer ${token}`);
    const server = () => request(app.getHttpServer());
    return {
      get: (path: string, query: object = {}) =>
        set(server().get(`/api/v1${path}`).query(query)),
      put: (body: object) => set(server().put(`/api/v1${SPENDS}`)).send(body),
    };
  };
  const message = (res: request.Response) =>
    (res.body as { message: string | string[] }).message;
  const line = (sourceId: string, amount: number, currency = 'USD') => ({
    sourceId,
    amount,
    currency,
  });

  async function sourcesOf(clinic: Clinic): Promise<Record<string, string>> {
    const res = await as(clinic).get('/patient-sources').expect(200);
    return Object.fromEntries(
      (res.body as { id: string; systemKey: string }[]).map((s) => [
        s.systemKey,
        s.id,
      ]),
    );
  }
  const locationOf = async (clinic: Clinic) =>
    (
      await raw.location.findFirstOrThrow({
        where: { tenantId: clinic.tenantId },
        select: { id: true },
      })
    ).id;

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    a = await registerClinic(app, 'dx557-a');
    b = await registerClinic(app, 'dx557-b');
    sedeA = await locationOf(a);
    sedeB = await locationOf(b);
    const sources = await sourcesOf(a);
    instagramA = sources.INSTAGRAM;
    googleA = sources.GOOGLE;
    instagramB = (await sourcesOf(b)).INSTAGRAM;
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  it('solo ADMIN: ni el resto de roles ni quien tiene los reportes financieros', async () => {
    for (const role of [ClinicRole.RECEPTION, ClinicRole.DENTIST]) {
      const member = await seedMember(raw, a, role);
      await raw.clinicMembership.updateMany({
        where: { tenantId: a.tenantId, userId: member.userId },
        data: { extraPermissions: [ExtraPermission.FINANCIAL_REPORTS_VIEW] },
      });
      const client = as(a, await loginAs(app, a.host, member.email));
      // El permiso sí abre «Captación»: el 403 es de la inversión.
      await client.get('/reports/acquisition', OCTOBER).expect(200);
      expect(message(await client.get(RETURN, OCTOBER).expect(403))).toBe(
        ACQUISITION_RETURN_FORBIDDEN_MESSAGE,
      );
      const denied = [
        await client.get(SPENDS, { month: '2026-10' }).expect(403),
        await client.put({ month: '2026-10', items: [] }).expect(403),
      ];
      for (const res of denied) {
        expect(message(res)).toBe(ACQUISITION_SPEND_MESSAGES.adminOnly);
      }
    }
  });

  it('se anota un mes, se cambia, y cada cambio queda auditado con antes y después', async () => {
    const empty = (await as(a).get(SPENDS, { month: '2026-09' }).expect(200))
      .body as AcquisitionSpendMonth;
    expect(empty).toMatchObject({ month: '2026-09', locationId: null });
    expect(empty.items).toHaveLength(9);
    expect(empty.items.every((i) => i.amount === null)).toBe(true);

    const saved = (
      await as(a)
        .put({
          month: '2026-09',
          items: [line(instagramA, 300), line(googleA, 0)],
        })
        .expect(200)
    ).body as AcquisitionSpendMonth;
    const itemOf = (m: AcquisitionSpendMonth, id: string) =>
      m.items.find((i) => i.sourceId === id);
    expect(itemOf(saved, instagramA)).toMatchObject({
      amount: 300,
      currency: 'USD',
    });
    // 0 sin nada antes: no hay nada que anotar.
    expect(itemOf(saved, googleA)).toMatchObject({ amount: null });

    await as(a)
      .put({ month: '2026-09', items: [line(instagramA, 350.5)] })
      .expect(200);
    // Lo mismo otra vez: sin evento.
    await as(a)
      .put({ month: '2026-09', items: [line(instagramA, 350.5)] })
      .expect(200);
    const events = await raw.auditEvent.findMany({
      where: {
        tenantId: a.tenantId,
        metadata: { path: ['reason'], equals: 'ACQUISITION_SPEND_SAVED' },
      },
      orderBy: { occurredAt: 'asc' },
      select: { action: true, resourceType: true, metadata: true },
    });
    expect(events).toMatchObject([
      {
        action: 'CREATE',
        resourceType: 'CLINIC_SETTINGS',
        metadata: {
          configChange: {
            after: { acquisitionSpend: 'Instagram · 2026-09 · 300.00 USD' },
          },
        },
      },
      {
        action: 'UPDATE',
        metadata: {
          configChange: {
            before: { acquisitionSpend: 'Instagram · 2026-09 · 300.00 USD' },
            after: { acquisitionSpend: 'Instagram · 2026-09 · 350.50 USD' },
          },
        },
      },
    ]);
    expect(events).toHaveLength(2);
  });

  it('300 USD y 6 pacientes nuevos: 50 USD por paciente; sin inversión, sin coste', async () => {
    await raw.patient.createMany({
      data: [...Array.from({ length: 6 }, () => instagramA), googleA].map(
        (sourceId, i) => ({
          tenantId: a.tenantId,
          firstName: 'Paciente',
          lastName: `Nuevo ${i}`,
          sourceId,
          createdAt: new Date('2026-10-10T16:00:00.000Z'),
        }),
      ),
    });
    await as(a)
      .put({ month: '2026-10', items: [line(instagramA, 300)] })
      .expect(200);
    const report = (
      await as(a)
        .get(RETURN, { ...OCTOBER, currency: 'USD' })
        .expect(200)
    ).body as AcquisitionReturnReport;
    expect(report).toMatchObject({ currency: 'USD', wholeMonths: true });
    const row = (id: string) => report.rows.find((r) => r.sourceId === id);
    expect(row(instagramA)).toMatchObject({
      invested: 300,
      newPatients: 6,
      costPerNewPatient: 50,
      returnRatio: 0,
    });
    expect(row(googleA)).toMatchObject({
      invested: null,
      newPatients: 1,
      costPerNewPatient: null,
      returnRatio: null,
    });
    // Con una sede elegida, lo de toda la clínica se avisa y no se suma.
    const sede = (
      await as(a)
        .get(RETURN, { ...OCTOBER, locationId: sedeA })
        .expect(200)
    ).body as AcquisitionReturnReport;
    expect(sede.clinicWideExcluded).toBe(true);
    expect(sede.totals.invested).toBeNull();
  });

  it('400 con un mes, importe, moneda o fuente que no valen, y no se guarda nada', async () => {
    const put = (body: object) =>
      as(a)
        .put({ month: '2026-08', items: [line(instagramA, 10)], ...body })
        .expect(400);
    await put({ month: '2026-13' });
    expect(message(await put({ month: '1999-12' }))).toBe(
      ACQUISITION_SPEND_MESSAGES.month,
    );
    await put({ items: [line(instagramA, -1)] });
    await put({ items: [line(instagramA, 1.005)] });
    await put({ items: [line(instagramA, 1e12)] });
    expect(message(await put({ items: [line(instagramA, 1, 'ZZZ')] }))).toBe(
      ACQUISITION_SPEND_MESSAGES.currency,
    );
    expect(
      message(await put({ items: [line(instagramA, 1), line(instagramA, 2)] })),
    ).toBe(ACQUISITION_SPEND_MESSAGES.repeated);
    expect(
      message(
        await as(a)
          .get(RETURN, { ...OCTOBER, currency: 'ZZZ' })
          .expect(400),
      ),
    ).toBe(UNKNOWN_CURRENCY_MESSAGE);
    expect(
      await raw.acquisitionSpend.count({
        where: { tenantId: a.tenantId, month: new Date('2026-08-01') },
      }),
    ).toBe(0);
  });

  it('un ADMIN acotado a su sede no ve ni cambia lo de toda la clínica', async () => {
    const { accessToken } = await app.get(TokenService).issue({
      sub: a.adminUserId,
      tenantId: a.tenantId,
      role: ClinicRole.ADMIN,
      loc: [sedeA],
      tv: 0,
    });
    const scoped = as(a, accessToken);
    await scoped.get(SPENDS, { month: '2026-10' }).expect(403);
    await scoped
      .put({ month: '2026-10', items: [line(instagramA, 1)] })
      .expect(403);
    await scoped
      .get(SPENDS, { month: '2026-10', locationId: sedeA })
      .expect(200);
    const report = (await scoped.get(RETURN, OCTOBER).expect(200))
      .body as AcquisitionReturnReport;
    expect(report.clinicWideExcluded).toBe(true);
    expect(report.totals.invested).toBeNull();
  });

  it('aislamiento: B con la sede de A, 403; con una fuente de A, 400 y nada guardado; no ve lo de A', async () => {
    const client = as(b);
    const denied = [
      await client.get(RETURN, { ...OCTOBER, locationId: sedeA }).expect(403),
      await client
        .get(SPENDS, { month: '2026-10', locationId: sedeA })
        .expect(403),
      await client
        .put({
          month: '2026-10',
          locationId: sedeA,
          items: [line(instagramB, 5)],
        })
        .expect(403),
    ];
    for (const res of denied) {
      expect(message(res)).toBe('No tienes acceso a esta sede.');
    }
    // La línea buena tampoco se guarda: todas o ninguna.
    expect(
      message(
        await client
          .put({
            month: '2026-10',
            locationId: sedeB,
            items: [line(instagramB, 5), line(instagramA, 5)],
          })
          .expect(400),
      ),
    ).toBe(ACQUISITION_SPEND_MESSAGES.source);
    expect(
      await raw.acquisitionSpend.count({ where: { tenantId: b.tenantId } }),
    ).toBe(0);
    const report = (await client.get(RETURN, OCTOBER).expect(200))
      .body as AcquisitionReturnReport;
    expect(report.totals).toMatchObject({ invested: null, newPatients: 0 });
    expect(report.clinicWideExcluded).toBe(false);
  });
});
