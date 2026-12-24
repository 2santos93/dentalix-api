import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient, Sex } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import { addCivilDays, civilDateIn } from '../src/shared/time/civil-day';
import { pinCatalogCurrency } from './support/catalog-currency';
import { createE2eApp } from './support/create-e2e-app';
import {
  Clinic,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';
import { SEDE_FIXTURE_ZONE } from './support/sede-clock';

// DX-579 por HTTP: vender productos en el mostrador. Criterios del ticket: 2
// cepillos a 3 USD son un recibo de 6 USD y 2 existencias menos; no se vende
// lo que no hay salvo que un ADMIN lo confirme; anular devuelve existencias y
// anula el recibo; una venta sin paciente no crea ficha. Y las carreras.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const RATE = 36.5;
// Hoy y mañana en la sede: la corrida puede cruzar su medianoche.
const RATE_DAYS = [0, 1].map((n) =>
  addCivilDays(civilDateIn(new Date(), SEDE_FIXTURE_ZONE), n),
);

interface SaleBody {
  id: string;
  saleId: string;
  receiptNumber: string;
  currency: string;
  payments: { id: string; patientId: string | null; amount: number }[];
}
interface ErrorBody {
  code: string;
  message: string;
  canOverride?: boolean;
  total?: number;
  collected?: number;
  shortages?: { itemId: string; available: number }[];
}

describe('Venta de productos (e2e, DX-579)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let reception: string;
  let assistant: string;
  let dentist: string;
  let cash: string;
  let mobile: string;
  let patient: string;
  let otherPatient: string;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, clinic: Clinic, token = clinic.adminToken) =>
    req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);

  async function product(
    name: string,
    price: number,
    stock: number,
    over: Record<string, unknown> = {},
    clinic = a,
  ): Promise<string> {
    const { id } = (
      await as(api().post('/api/v1/inventory/items'), clinic)
        .send({
          name,
          unit: 'unidad',
          sellable: true,
          salePrice: price,
          ...over,
        })
        .expect(201)
    ).body as { id: string };
    if (stock > 0 && !over.tracksLots) {
      await as(api().post(`/api/v1/inventory/items/${id}/movements`), clinic)
        .send({ type: 'IN', quantity: stock })
        .expect(201);
    }
    return id;
  }

  const sell = (
    itemId: string,
    quantity: number,
    amount: number,
    over: Record<string, unknown> = {},
    token = reception,
    key?: string,
  ) => {
    const req = as(api().post('/api/v1/product-sales'), a, token);
    return (key ? req.set('Idempotency-Key', key) : req).send({
      lines: [{ itemId, quantity }],
      payments: [{ amount, currency: 'USD', paymentMethodId: cash }],
      ...over,
    });
  };
  const stockOf = async (id: string) =>
    (await raw.inventoryItem.findUniqueOrThrow({ where: { id } })).stock //
      .toNumber();
  const voidSale = (paymentId: string, token = a.adminToken) =>
    as(api().delete(`/api/v1/payments/${paymentId}`), a, token).send({
      reason: 'Se llevó otro producto',
    });

  /** La tasa es global: otra spec de la misma corrida no puede heredarla. */
  const cleanRates = () =>
    raw.exchangeRateSnapshot.deleteMany({
      where: { date: { in: RATE_DAYS }, currency: 'VES' },
    });

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    await cleanRates();
    for (const date of RATE_DAYS) {
      await raw.exchangeRateSnapshot.create({
        data: { date, currency: 'VES', rate: RATE },
      });
    }
    a = await registerClinic(app, 'dx579-e2e-a');
    b = await registerClinic(app, 'dx579-e2e-b');
    await pinCatalogCurrency(raw, a.tenantId, 'USD');
    await pinCatalogCurrency(raw, b.tenantId, 'USD');
    const login = async (role: ClinicRole) =>
      loginAs(app, a.host, (await seedMember(raw, a, role)).email);
    reception = await login(ClinicRole.RECEPTION);
    assistant = await login(ClinicRole.ASSISTANT);
    dentist = await login(ClinicRole.DENTIST);
    const methods = (
      await as(api().get('/api/v1/payment-methods'), a).expect(200)
    ).body as { id: string; legacyMethod: string | null }[];
    cash = methods.find((m) => m.legacyMethod === 'CASH')!.id;
    mobile = (
      (
        await as(api().post('/api/v1/payment-methods'), a)
          .send({
            name: 'Pago móvil',
            kind: 'DIGITAL',
            requiresReference: true,
          })
          .expect(201)
      ).body as { id: string }
    ).id;
    const createPatient = async (clinic: Clinic) =>
      (
        (
          await as(api().post('/api/v1/patients'), clinic)
            .send({
              firstName: 'Luisa',
              lastName: 'Compra',
              docType: 'NATIONAL_ID',
              docNumber: 'DX579-E2E',
              sex: Sex.F,
            })
            .expect(201)
        ).body as { id: string }
      ).id;
    patient = await createPatient(a);
    otherPatient = await createPatient(b);
  });

  afterAll(async () => {
    await cleanRates();
    await raw.$disconnect();
    await app.close();
  });

  it('2 cepillos a 3 USD sin paciente: recibo de 6 USD, 2 existencias menos y ninguna ficha nueva', async () => {
    const item = await product('Cepillo', 3, 10);
    const patients = await raw.patient.count();
    const sale = (await sell(item, 2, 6).expect(201)).body as SaleBody;
    expect(sale).toMatchObject({
      currency: 'USD',
      payments: [{ id: sale.id, patientId: null, amount: 6 }],
    });
    expect(sale.receiptNumber).toBeTruthy();
    expect(await stockOf(item)).toBe(8);
    expect(await raw.patient.count()).toBe(patients);

    const receipt = (
      await as(
        api().get(`/api/v1/payments/${sale.id}/receipt`),
        a,
        reception,
      ).expect(200)
    ).body as Record<string, unknown>;
    expect(receipt).toMatchObject({
      snapshot: {
        patient: null,
        productSale: {
          currency: 'USD',
          lines: [{ name: 'Cepillo', quantity: 2, unitPrice: 3, amount: 6 }],
        },
      },
    });

    const audit = await raw.auditEvent.findMany({
      where: { tenantId: a.tenantId, resourceId: sale.id },
      select: { action: true, resourceType: true },
    });
    expect(audit).toContainEqual({ action: 'CREATE', resourceType: 'PAYMENT' });
  });

  it('anular devuelve las existencias una sola vez y anula el recibo', async () => {
    const item = await product('Hilo dental', 2, 5);
    const sale = (await sell(item, 3, 6).expect(201)).body as SaleBody;
    expect(await stockOf(item)).toBe(2);
    const results = await Promise.all([voidSale(sale.id), voidSale(sale.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(await stockOf(item)).toBe(5);
    expect(
      await raw.productSale.findUniqueOrThrow({ where: { id: sale.saleId } }),
    ).toMatchObject({ voidReason: 'Se llevó otro producto' });
    expect(
      (
        await raw.paymentReceipt.findFirstOrThrow({
          where: { paymentId: sale.id },
        })
      ).voidedAt,
    ).not.toBeNull();
  });

  it('se anula aunque el artículo se haya borrado', async () => {
    const item = await product('Enjuague', 4, 1);
    const sale = (await sell(item, 1, 4).expect(201)).body as SaleBody;
    await as(api().delete(`/api/v1/inventory/items/${item}`), a).expect(200);
    await voidSale(sale.id).expect(200);
    expect(await stockOf(item)).toBe(1);
  });

  it('no vende lo que no hay; solo un ADMIN puede confirmarlo', async () => {
    const item = await product('Seda', 1, 1);
    const denied = (await sell(item, 2, 2).expect(409)).body as ErrorBody;
    expect(denied).toMatchObject({
      code: 'PRODUCT_SALE_STOCK_INSUFFICIENT',
      canOverride: false,
      shortages: [{ itemId: item, available: 1 }],
    });
    const confirm = { confirmNegativeStock: true };
    await sell(item, 2, 2, confirm).expect(409);
    const asked = (await sell(item, 2, 2, {}, a.adminToken).expect(409))
      .body as ErrorBody;
    expect(asked.canOverride).toBe(true);
    // Nada quedó de los intentos: ni venta, ni cobro, ni salida.
    expect(await stockOf(item)).toBe(1);
    expect(await raw.productSaleLine.count({ where: { itemId: item } })).toBe(
      0,
    );
    await sell(item, 2, 2, confirm, a.adminToken).expect(201);
    expect(await stockOf(item)).toBe(-1);
  });

  it('con lotes sale antes lo que caduca antes, no se vende lo caducado y vuelve a su lote', async () => {
    const item = await product('Cera', 5, 0, { tracksLots: true });
    const today = civilDateIn(new Date(), SEDE_FIXTURE_ZONE);
    const entry = (lotNumber: string, days: number) =>
      as(api().post(`/api/v1/inventory/items/${item}/movements`), a)
        .send({
          type: 'IN',
          quantity: 2,
          lotNumber,
          expiresOn: addCivilDays(today, days),
        })
        .expect(201);
    await entry('CADUCADO', -5);
    await entry('PRONTO', 30);
    await entry('TARDE', 300);
    const lots = async () =>
      Object.fromEntries(
        (await raw.inventoryLot.findMany({ where: { itemId: item } })).map(
          (l) => [l.lotNumber, l.quantity.toNumber()],
        ),
      );
    const over = (
      await sell(
        item,
        5,
        25,
        { confirmNegativeStock: true },
        a.adminToken,
      ).expect(409)
    ).body as ErrorBody;
    expect(over).toMatchObject({
      canOverride: false,
      shortages: [{ available: 4 }],
    });
    const sale = (await sell(item, 3, 15).expect(201)).body as SaleBody;
    expect(await lots()).toEqual({ CADUCADO: 2, PRONTO: 0, TARDE: 1 });
    await voidSale(sale.id).expect(200);
    expect(await lots()).toEqual({ CADUCADO: 2, PRONTO: 2, TARDE: 2 });
  });

  it('en otra moneda y dividida; las formas de pago tienen que sumar el total', async () => {
    const item = await product('Kit ortodoncia', 10, 9);
    const line = (amount: number, currency = 'USD') =>
      currency === 'USD'
        ? { amount, currency, paymentMethodId: cash }
        : {
            amount,
            currency,
            paymentMethodId: mobile,
            reference: `REF-${amount}`,
          };
    const split = (
      await sell(item, 1, 0, {
        payments: [line(4), line(219, 'VES')],
      }).expect(201)
    ).body as SaleBody;
    expect(split.payments).toHaveLength(2);
    expect(await stockOf(item)).toBe(8);

    const short = (await sell(item, 1, 9.99).expect(409)).body as ErrorBody;
    expect(short).toMatchObject({
      code: 'PRODUCT_SALE_AMOUNT_MISMATCH',
      total: 10,
      collected: 9.99,
    });
    await sell(item, 1, 0, { payments: [line(400, 'VES')] }).expect(409);
    await sell(item, 1, 0, { payments: [line(365, 'VES')] }).expect(201);
    // Anular una línea anula la venta entera, con una sola devolución.
    await voidSale(split.payments[1].id).expect(200);
    expect(await stockOf(item)).toBe(8);
  });

  it('con billete mayor: vuelto exacto, nunca un resto a favor', async () => {
    const item = await product('Pasta', 6, 5);
    const change = (amount: number) => ({
      tendered: 10,
      change: [{ paymentMethodId: cash, currency: 'USD', amount }],
    });
    await sell(item, 1, 6, change(4)).expect(201);
    await sell(item, 1, 6, change(3)).expect(422);
    await sell(item, 1, 6, {
      ...change(4),
      payments: [
        { amount: 3, currency: 'USD', paymentMethodId: cash },
        { amount: 3, currency: 'USD', paymentMethodId: cash },
      ],
    }).expect(400);
    expect(await stockOf(item)).toBe(4);
  });

  it('dos ventas a la vez de lo último: una entra y la otra no', async () => {
    const item = await product('Último', 3, 2);
    const results = await Promise.all([sell(item, 2, 6), sell(item, 2, 6)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await stockOf(item)).toBe(0);
  });

  it('doble clic con la misma clave: una venta, también si era lo último', async () => {
    const item = await product('Doble clic', 3, 1);
    const key = randomUUID();
    const results = await Promise.all([
      sell(item, 1, 3, {}, reception, key),
      sell(item, 1, 3, {}, reception, key),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    const [first, second] = results.map((r) => r.body as SaleBody);
    expect(second.id).toBe(first.id);
    expect(second.saleId).toBe(first.saleId);
    expect(await stockOf(item)).toBe(0);
    await sell(item, 2, 6, {}, reception, key).expect(422);
  });

  it('ventas cruzadas de los mismos productos no se interbloquean', async () => {
    const x = await product('Cruzado X', 1, 50);
    const y = await product('Cruzado Y', 1, 50);
    const both = (first: string, second: string) =>
      sell(first, 1, 2, {
        lines: [
          { itemId: first, quantity: 1 },
          { itemId: second, quantity: 1 },
        ],
      });
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => (i % 2 ? both(x, y) : both(y, x))),
    );
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(201));
    expect([await stockOf(x), await stockOf(y)]).toEqual([44, 44]);
  });

  it('a un paciente: queda en la venta y no toca su deuda ni sus abonos', async () => {
    const item = await product('Férula', 20, 2);
    const sale = (await sell(item, 1, 20, { patientId: patient }).expect(201))
      .body as SaleBody;
    expect(
      await raw.productSale.findUniqueOrThrow({ where: { id: sale.saleId } }),
    ).toMatchObject({ patientId: patient });
    expect(await raw.payment.count({ where: { patientId: patient } })).toBe(0);
    const cashRows = (
      await as(api().get('/api/v1/payments'), a, reception)
        .query({
          from: addCivilDays(civilDateIn(new Date(), SEDE_FIXTURE_ZONE), -1),
          to: civilDateIn(new Date(), SEDE_FIXTURE_ZONE),
          pageSize: 100,
        })
        .expect(200)
    ).body as {
      items: { id: string; patient: unknown; productSale: unknown }[];
    };
    expect(cashRows.items.find((r) => r.id === sale.id)).toMatchObject({
      patient: { id: patient },
      productSale: { lines: [{ name: 'Férula', quantity: 1 }] },
    });
  });

  it('nada de otra clínica: ni producto, ni paciente, ni medio, ni comprobante', async () => {
    const mine = await product('Propio', 3, 5);
    const theirs = await product('Ajeno', 3, 5, {}, b);
    await sell(theirs, 1, 3).expect(404);
    await sell(mine, 1, 3, { patientId: otherPatient }).expect(404);
    const pay = (over: Record<string, unknown>) => ({
      payments: [
        { amount: 3, currency: 'USD', paymentMethodId: cash, ...over },
      ],
    });
    const [{ id: theirCash }] = (
      await as(api().get('/api/v1/payment-methods'), b).expect(200)
    ).body as { id: string }[];
    await sell(mine, 1, 3, pay({ paymentMethodId: theirCash })).expect(400);
    await sell(mine, 1, 3, pay({ proofUploadId: randomUUID() })).expect(400);
    await sell(mine, 1, 3, {
      tendered: 5,
      change: [{ paymentMethodId: theirCash, currency: 'USD', amount: 2 }],
    }).expect(400);
    expect(await stockOf(mine)).toBe(5);
    expect(await stockOf(theirs)).toBe(5);
  });

  it('vende quien cobra; el precio lo pone un ADMIN', async () => {
    const item = await product('Permisos', 3, 5);
    await sell(item, 1, 3, {}, dentist).expect(403);
    await sell(item, 1, 3, {}, assistant).expect(403);
    await as(api().get('/api/v1/product-sales/products'), a, dentist).expect(
      403,
    );
    await as(api().patch(`/api/v1/inventory/items/${item}`), a, assistant)
      .send({ salePrice: 1 })
      .expect(403);
    await as(api().patch(`/api/v1/inventory/items/${item}`), a, assistant)
      .send({ name: 'Permisos 2' })
      .expect(200);
    await as(api().patch(`/api/v1/inventory/items/${item}`), a)
      .send({ salePrice: null })
      .expect(400);
    await as(api().patch(`/api/v1/inventory/items/${item}`), a)
      .send({ sellable: false })
      .expect(200);
    const gone = (await sell(item, 1, 3).expect(409)).body as ErrorBody;
    expect(gone.code).toBe('PRODUCT_SALE_NOT_FOR_SALE');
  });

  it('busca por nombre o código, con el código exacto el primero', async () => {
    await product('A con 7590', 1, 1, { sku: '75900012' });
    const exact = await product('Z exacto', 1, 1, { sku: '7590' });
    const list = (
      await as(api().get('/api/v1/product-sales/products'), a, reception)
        .query({ query: '7590' })
        .expect(200)
    ).body as { id: string; name: string; available: number }[];
    expect(list.map((p) => p.name)).toEqual(['Z exacto', 'A con 7590']);
    expect(list[0]).toMatchObject({ id: exact, available: 1 });
  });

  it('cantidades enteras, sin repetir producto', async () => {
    const item = await product('Validación', 3, 5);
    await sell(item, 1.5, 4.5).expect(400);
    await sell(item, 0, 3).expect(400);
    const line = { itemId: item, quantity: 1 };
    await sell(item, 1, 6, { lines: [line, line] }).expect(400);
    await sell(item, 1, 3, { lines: [] }).expect(400);
  });

  it('en rentabilidad van en «Productos», nunca en lo cobrado; anulada, no cuenta', async () => {
    const today = civilDateIn(new Date(), SEDE_FIXTURE_ZONE);
    const period = {
      from: addCivilDays(today, -1),
      to: addCivilDays(today, 1),
    };
    interface Report {
      total: {
        currencies: {
          currency: string;
          income: number;
          products: number;
          productsCount: number;
        }[];
      };
    }
    const usd = async (basis: string) =>
      (
        (
          await as(api().get('/api/v1/reports/profitability'), a)
            .query({ ...period, basis })
            .expect(200)
        ).body as Report
      ).total.currencies.find((c) => c.currency === 'USD')!;
    const before = { CASH: await usd('CASH'), ACCRUAL: await usd('ACCRUAL') };
    const item = await product('Informe', 7, 5);
    const sale = (await sell(item, 2, 14).expect(201)).body as SaleBody;
    for (const basis of ['CASH', 'ACCRUAL'] as const) {
      const after = await usd(basis);
      expect(after.income).toBe(0);
      expect(after.products).toBeCloseTo(before[basis].products + 14, 2);
      const lines = (
        await as(api().get('/api/v1/reports/profitability/lines'), a)
          .query({
            ...period,
            basis,
            side: 'PRODUCTS',
            currency: 'USD',
            pageSize: 100,
          })
          .expect(200)
      ).body as { total: number; lines: { concept: string; amount: number }[] };
      expect(lines.total).toBeCloseTo(after.products, 2);
      expect(lines.lines).toContainEqual(
        expect.objectContaining({ concept: sale.receiptNumber, amount: 14 }),
      );
    }
    await voidSale(sale.id).expect(200);
    expect(await usd('CASH')).toEqual(before.CASH);
    expect(await usd('ACCRUAL')).toEqual(before.ACCRUAL);
  });
});
