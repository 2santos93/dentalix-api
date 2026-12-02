import { INestApplication } from '@nestjs/common';
import { CatalogKind, Prisma, PrismaClient, Sex } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import { createE2eApp } from './support/create-e2e-app';
import { Clinic, registerClinic, resetDatabase } from './support/e2e-fixtures';
import { addCivilDays, civilDateIn } from '../src/shared/time/civil-day';
import { safeTodayZone, sedeTodayFixture } from './support/sede-clock';

// DX-044 en HTTP real (caja, saldo e inventario):
// - dos POST /payments simultáneos con la misma Idempotency-Key devuelven el
//   MISMO abono y dejan una sola fila;
// - el saldo del plan y los ingresos del dashboard (totales del período)
//   cuentan cada abono una vez, en la moneda pedida, con los abonos
//   resumidos en la BD;
// - el listado del inventario y «bajo mínimo» salen del stock materializado
//   (filtrado y paginado en la BD), y otra clínica no ve nada.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const FIXTURE = sedeTodayFixture();
const ZONE = safeTodayZone();
const TODAY = civilDateIn(new Date(), ZONE);
// El dashboard toma `to` exclusivo: el período de hoy es [hoy, mañana).
const TOMORROW = addCivilDays(TODAY, 1);
const VES_PER_USD = 40;

interface ItemBody {
  id: string;
  name: string;
  stock: number;
  lowStock: boolean;
  stockStatus: string;
}

describe('DX-044: caja, saldo e inventario por conjuntos (e2e)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let planId: string;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, clinic: Clinic) =>
    req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${clinic.adminToken}`);

  async function seedPlan(clinic: Clinic): Promise<string> {
    const patient = (
      await as(api().post('/api/v1/patients'), clinic)
        .send({
          firstName: 'Ana',
          lastName: 'Conjuntos',
          docType: 'NATIONAL_ID',
          docNumber: 'DX044-1',
          sex: Sex.F,
        })
        .expect(201)
    ).body as { id: string };
    const catalog = (
      await as(api().post('/api/v1/catalog/items'), clinic)
        .send({
          code: 'DX044-1',
          kind: CatalogKind.PROCEDURE,
          labelEs: 'Corona',
          color: '#2A2B3C',
          defaultPrice: 1_000,
        })
        .expect(201)
    ).body as { id: string };
    const id = (
      (
        await as(
          api().post(`/api/v1/patients/${patient.id}/treatment-plans`),
          clinic,
        )
          .send({ notes: 'Plan DX-044', currency: 'USD' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const item = (
      await as(api().post(`/api/v1/treatment-plans/${id}/items`), clinic)
        .send({ toothNumber: '11', catalogItemId: catalog.id })
        .expect(201)
    ).body as { id: string };
    await as(
      api().patch(`/api/v1/treatment-plans/${id}/items/${item.id}`),
      clinic,
    )
      .send({ status: 'DONE' })
      .expect(200);
    return id;
  }

  const pay = (body: object, key?: string) => {
    const req = as(api().post(`/api/v1/treatment-plans/${planId}/payments`), a);
    if (key) req.set('Idempotency-Key', key);
    return req.send({ method: 'TRANSFER', paidAt: TODAY, ...body });
  };

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    await raw.exchangeRateSnapshot.deleteMany({ where: { date: TODAY } });
    await raw.exchangeRateSnapshot.create({
      data: { date: TODAY, currency: 'VES', rate: VES_PER_USD },
    });
    a = await registerClinic(app, 'dx044-a', FIXTURE);
    b = await registerClinic(app, 'dx044-b', FIXTURE);
    planId = await seedPlan(a);
  });

  afterAll(async () => {
    await raw.exchangeRateSnapshot.deleteMany({ where: { date: TODAY } });
    await raw.$disconnect();
    await app.close();
  });

  it('dos POST /payments simultáneos con la misma Idempotency-Key: el mismo abono y una sola fila', async () => {
    const key = '0d44a2c1-7e5b-4f3a-9c8d-1e2f3a4b5c6d';
    const body = { amount: 100, currency: 'USD' };
    const [first, second] = await Promise.all([pay(body, key), pay(body, key)]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect((second.body as { id: string }).id).toBe(
      (first.body as { id: string }).id,
    );
    expect(
      await raw.payment.count({
        where: { tenantId: a.tenantId, idempotencyKey: key },
      }),
    ).toBe(1);
  });

  it('saldo y totales del período: cada abono una vez, en la moneda pedida', async () => {
    // 4.000 VES = 100 USD a 40; dos abonos USD iguales (se agrupan en la BD).
    await pay({ amount: 4_000, currency: 'VES' }).expect(201);
    await pay({ amount: 25.5, currency: 'USD' }).expect(201);
    await pay({ amount: 25.5, currency: 'USD' }).expect(201);

    const balance = (
      await as(
        api().get(`/api/v1/treatment-plans/${planId}/balance`),
        a,
      ).expect(200)
    ).body as {
      billable: number;
      paid: number;
      balance: number;
      paymentsCount: number;
    };
    // Lo facturable sale del catálogo (convertido a la moneda del plan).
    expect(balance).toMatchObject({ paid: 251, paymentsCount: 4 });
    expect(balance.balance).toBeCloseTo(balance.billable - 251, 2);

    const dashboard = (
      await as(
        api().get(
          `/api/v1/dashboard?from=${TODAY}&to=${TOMORROW}&currency=USD`,
        ),
        a,
      ).expect(200)
    ).body as {
      incomes: {
        totalConverted: number;
        count: number;
        byCurrency: Record<string, number>;
      };
    };
    expect(dashboard.incomes).toMatchObject({
      totalConverted: 251,
      count: 4,
      byCurrency: { USD: 151, VES: 4_000 },
    });

    const inVes = (
      await as(
        api().get(
          `/api/v1/dashboard?from=${TODAY}&to=${TOMORROW}&currency=VES`,
        ),
        a,
      ).expect(200)
    ).body as { incomes: { totalConverted: number } };
    expect(inVes.incomes.totalConverted).toBe(251 * VES_PER_USD);
  });

  it('inventario: stock materializado, «bajo mínimo» y páginas en la BD; otra clínica no ve nada', async () => {
    const create = async (name: string, minStock: number, inQty: number) => {
      const item = (
        await as(api().post('/api/v1/inventory/items'), a)
          .send({ name, unit: 'u', minStock })
          .expect(201)
      ).body as { id: string };
      await as(api().post(`/api/v1/inventory/items/${item.id}/movements`), a)
        .send({ type: 'IN', quantity: inQty })
        .expect(201);
      return item.id;
    };
    const low = await create('Anestesia DX044', 5, 3);
    await create('Guantes DX044', 1, 10);
    await create('Algodón DX044', 8, 2);
    await as(api().post(`/api/v1/inventory/items/${low}/movements`), a)
      .send({ type: 'OUT', quantity: 1.25 })
      .expect(201);

    const all = (await as(api().get('/api/v1/inventory/items'), a).expect(200))
      .body as { items: ItemBody[]; total: number };
    expect(all.total).toBe(3);
    expect(all.items.map((i) => [i.name, i.stock, i.lowStock])).toEqual([
      ['Algodón DX044', 2, true],
      ['Anestesia DX044', 1.75, true],
      ['Guantes DX044', 10, false],
    ]);

    const page2 = (
      await as(
        api().get(
          '/api/v1/inventory/items?lowStockOnly=true&pageSize=1&page=2',
        ),
        a,
      ).expect(200)
    ).body as { items: ItemBody[]; total: number };
    expect(page2.total).toBe(2);
    expect(page2.items.map((i) => [i.name, i.stockStatus])).toEqual([
      ['Anestesia DX044', 'LOW'],
    ]);

    const detail = (
      await as(api().get(`/api/v1/inventory/items/${low}`), a).expect(200)
    ).body as ItemBody & { movements: unknown[] };
    expect(detail.stock).toBe(1.75);
    expect(detail.movements).toHaveLength(2);

    const other = (
      await as(
        api().get('/api/v1/inventory/items?lowStockOnly=true'),
        b,
      ).expect(200)
    ).body as { items: ItemBody[]; total: number };
    expect(other).toMatchObject({ items: [], total: 0 });
    await as(api().get(`/api/v1/inventory/items/${low}`), b).expect(404);
  });
});
