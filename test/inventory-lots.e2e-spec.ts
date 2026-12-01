import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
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
import { addCivilDays, civilDateIn } from '../src/shared/time/civil-day';
import { sedeTodayFixture } from './support/sede-clock';
import { INVENTORY_MESSAGES } from '../src/modules/inventory/application/inventory-errors';

/**
 * DX-078: inventario con lotes, caducidad, proveedores y «Por pedir» (e2e con
 * Postgres y dos clínicas). Cubre los criterios de la API del ticket:
 *  - una entrada de un insumo con lotes exige nº de lote y caducidad (400 en
 *    español); en uno sin lotes no se piden;
 *  - la salida sin lote descuenta FEFO y nunca deja un lote en negativo
 *    (409 en español), tampoco con dos salidas a la vez;
 *  - «Caducan pronto» (caducados + ≤ N días) y «Por pedir» (por proveedor),
 *    por sede y sin mezclar clínicas;
 *  - la valoración por sede cuadra con Σ (entradas − salidas) por lote × coste;
 *  - el coste solo lo ve el ADMIN; RECEPTION consulta y no ajusta;
 *  - el proveedor y el lote de otra clínica son 404 (DX-207).
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

interface Movement {
  id: string;
  type: string;
  quantity: number;
  lotId: string | null;
  lotNumber: string | null;
  lotExpiresOn: string | null;
  unitCost?: number | null;
}

interface Lot {
  id: string;
  lotNumber: string;
  expiresOn: string;
  quantity: number;
  unitCost?: number | null;
}

let app: INestApplication<App>;
let a: Clinic;
let b: Clinic;
let assistantA: string;
let receptionA: string;
/** Día civil de las sedes de A y B (zona de `sedeTodayFixture`). */
let today: string;

const day = (offset: number) => addCivilDays(today, offset);

function api(token: string, host: string) {
  const server = app.getHttpServer();
  const auth = (r: request.Test) =>
    r.set('X-Tenant-Host', host).set('Authorization', `Bearer ${token}`);
  return {
    get: (path: string) => auth(request(server).get(`/api/v1${path}`)),
    post: (path: string, body: object = {}) =>
      auth(request(server).post(`/api/v1${path}`)).send(body),
    patch: (path: string, body: object) =>
      auth(request(server).patch(`/api/v1${path}`)).send(body),
    delete: (path: string) => auth(request(server).delete(`/api/v1${path}`)),
  };
}

const admin = (c: Clinic) => api(c.adminToken, c.host);

async function createItem(
  c: Clinic,
  body: Record<string, unknown>,
): Promise<{ id: string }> {
  const res = await admin(c).post('/inventory/items', body).expect(201);
  return res.body as { id: string };
}

async function entry(
  c: Clinic,
  itemId: string,
  body: Record<string, unknown>,
): Promise<Movement & { movements: Movement[] }> {
  const res = await admin(c)
    .post(`/inventory/items/${itemId}/movements`, { type: 'IN', ...body })
    .expect(201);
  return res.body as Movement & { movements: Movement[] };
}

async function lotsOf(itemId: string): Promise<Map<string, number>> {
  const rows = await raw.inventoryLot.findMany({ where: { itemId } });
  return new Map(rows.map((r) => [r.lotNumber, r.quantity.toNumber()]));
}

beforeAll(async () => {
  app = await createE2eApp();
  await resetDatabase(raw);
  // DX-449: sedes con una zona lejos de su medianoche, para que el «hoy» de
  // la prueba y el de la API sean el mismo día civil durante todo el spec.
  const fixture = sedeTodayFixture();
  a = await registerClinic(app, 'lotes-a', fixture);
  b = await registerClinic(app, 'lotes-b', fixture);
  const asst = await seedMember(raw, a, ClinicRole.ASSISTANT);
  const recep = await seedMember(raw, a, ClinicRole.RECEPTION);
  assistantA = await loginAs(app, a.host, asst.email);
  receptionA = await loginAs(app, a.host, recep.email);
  today = civilDateIn(new Date(), fixture.timeZone);
});

afterAll(async () => {
  await resetDatabase(raw);
  await app.close();
  await raw.$disconnect();
});

describe('proveedores (DX-078)', () => {
  it('alta, edición y baja auditadas; nombre único; RECEPTION solo consulta; nada de otra clínica', async () => {
    const created = await admin(a)
      .post('/inventory/suppliers', {
        name: 'Dental Andina',
        contact: 'Ana Pérez · ventas@ejemplo.com',
        notes: 'Entrega los martes',
      })
      .expect(201);
    const supplier = created.body as { id: string; name: string };
    expect(supplier.name).toBe('Dental Andina');

    // Nombre único entre los vivos, sin distinguir mayúsculas.
    const dup = await admin(a)
      .post('/inventory/suppliers', { name: 'DENTAL ANDINA' })
      .expect(409);
    expect(dup.body).toMatchObject({
      code: 'INVENTORY_SUPPLIER_NAME_TAKEN',
      message: INVENTORY_MESSAGES.supplierNameTaken,
    });

    await api(assistantA, a.host)
      .patch(`/inventory/suppliers/${supplier.id}`, { contact: null })
      .expect(200);
    await api(receptionA, a.host)
      .post('/inventory/suppliers', { name: 'Recepción' })
      .expect(403);
    const listed = await api(receptionA, a.host)
      .get('/inventory/suppliers')
      .expect(200);
    expect((listed.body as { name: string }[]).map((s) => s.name)).toEqual([
      'Dental Andina',
    ]);

    // B no ve los de A, ni los puede usar, editar o borrar.
    expect(
      (await admin(b).get('/inventory/suppliers').expect(200)).body,
    ).toEqual([]);
    const foreign = await admin(b)
      .post('/inventory/items', {
        name: 'Con proveedor ajeno',
        unit: 'caja',
        supplierId: supplier.id,
      })
      .expect(404);
    expect(foreign.body).toMatchObject({
      message: INVENTORY_MESSAGES.supplierNotFound,
    });
    await admin(b)
      .patch(`/inventory/suppliers/${supplier.id}`, { name: 'x' })
      .expect(404);

    // Con un insumo que lo usa no se borra (409); sin él, sí.
    const item = await createItem(a, {
      name: 'Guantes',
      unit: 'caja',
      supplierId: supplier.id,
    });
    const inUse = await admin(a)
      .delete(`/inventory/suppliers/${supplier.id}`)
      .expect(409);
    expect(inUse.body).toMatchObject({ code: 'INVENTORY_SUPPLIER_IN_USE' });
    await admin(b)
      .patch(`/inventory/items/${item.id}`, { supplierId: null })
      .expect(404);
    await admin(a)
      .patch(`/inventory/items/${item.id}`, { supplierId: null })
      .expect(200);
    await admin(a).delete(`/inventory/suppliers/${supplier.id}`).expect(200);
    await admin(a).delete(`/inventory/items/${item.id}`).expect(200);

    const events = await raw.auditEvent.findMany({
      where: { tenantId: a.tenantId, resourceType: 'INVENTORY_SUPPLIER' },
      orderBy: { occurredAt: 'asc' },
    });
    expect(events.map((e) => e.action)).toEqual(['CREATE', 'UPDATE', 'DELETE']);
    // El contacto y las notas (texto libre) no entran con su valor.
    expect(JSON.stringify(events)).not.toContain('ventas@ejemplo.com');
    expect(JSON.stringify(events)).not.toContain('martes');
  });
});

describe('lotes, FEFO y errores (DX-078)', () => {
  it('entrada con lote y caducidad, salida FEFO repartida, 400 y 409 en español', async () => {
    const item = await createItem(a, {
      name: 'Lidocaína 2%',
      unit: 'cartucho',
      minStock: 5,
      tracksLots: true,
      unitCost: 2.5,
    });
    const path = `/inventory/items/${item.id}/movements`;

    // 400: entrada sin nº de lote o sin caducidad.
    for (const body of [
      { type: 'IN', quantity: 5 },
      { type: 'IN', quantity: 5, lotNumber: 'L-1' },
      { type: 'IN', quantity: 5, expiresOn: day(20) },
    ]) {
      const res = await admin(a).post(path, body).expect(400);
      expect(res.body).toMatchObject({
        message: INVENTORY_MESSAGES.lotRequiredIn,
      });
    }
    const badDate = await admin(a)
      .post(path, {
        type: 'IN',
        quantity: 5,
        lotNumber: 'L',
        expiresOn: '30/06/2027',
      })
      .expect(400);
    expect(JSON.stringify(badDate.body)).toContain('AAAA-MM-DD');

    // Entradas: A caduca antes que B; C ya caducó.
    const inA = await entry(a, item.id, {
      quantity: 10,
      lotNumber: 'A-20',
      expiresOn: day(20),
      unitCost: 3,
    });
    expect(inA).toMatchObject({
      lotNumber: 'A-20',
      lotExpiresOn: day(20),
      unitCost: 3,
    });
    await entry(a, item.id, {
      quantity: 5,
      lotNumber: 'B-60',
      expiresOn: day(60),
    });
    await entry(a, item.id, {
      quantity: 4,
      lotNumber: 'C-VENCIDO',
      expiresOn: day(-2),
    });

    // Mismo nº con otra caducidad: 409.
    const mismatch = await admin(a)
      .post(path, {
        type: 'IN',
        quantity: 1,
        lotNumber: 'A-20',
        expiresOn: day(21),
      })
      .expect(409);
    expect(mismatch.body).toMatchObject({
      code: 'INVENTORY_LOT_EXPIRY_MISMATCH',
      message: `El lote A-20 ya está registrado con caducidad ${day(20)}.`,
    });

    // Salida sin lote: del que caduca antes (A), nunca del caducado.
    const out1 = (
      await admin(a).post(path, { type: 'OUT', quantity: 3 }).expect(201)
    ).body as Movement & { movements: Movement[] };
    expect(out1.movements.map((m) => [m.lotNumber, m.quantity])).toEqual([
      ['A-20', 3],
    ]);

    // Más de lo que queda en A: se reparte A (7) + B (2).
    const out2 = (
      await admin(a).post(path, { type: 'OUT', quantity: 9 }).expect(201)
    ).body as Movement & { movements: Movement[] };
    expect(out2.movements.map((m) => [m.lotNumber, m.quantity])).toEqual([
      ['A-20', 7],
      ['B-60', 2],
    ]);
    expect(out2.id).toBe(out2.movements[0].id);

    // Más de lo vigente (B: 3; el caducado no cuenta): 409 y nada cambia.
    const before = await lotsOf(item.id);
    const tooMuch = await admin(a)
      .post(path, { type: 'OUT', quantity: 4 })
      .expect(409);
    expect(tooMuch.body).toMatchObject({
      code: 'INVENTORY_LOTS_INSUFFICIENT',
      available: 3,
      message:
        'No hay stock suficiente en los lotes vigentes: quedan 3 cartucho. Los lotes caducados se retiran eligiendo el lote.',
    });
    expect(await lotsOf(item.id)).toEqual(before);

    // El lote caducado se retira eligiéndolo; nunca por debajo de 0.
    const lots = (
      await admin(a).get(`/inventory/items/${item.id}/lots`).expect(200)
    ).body as Lot[];
    const expired = lots.find((l) => l.lotNumber === 'C-VENCIDO')!;
    const over = await admin(a)
      .post(path, { type: 'OUT', quantity: 5, lotId: expired.id })
      .expect(409);
    expect(over.body).toMatchObject({
      code: 'INVENTORY_LOT_INSUFFICIENT',
      message:
        'El lote C-VENCIDO solo tiene 4 cartucho: la salida lo dejaría en negativo.',
    });
    await admin(a)
      .post(path, { type: 'OUT', quantity: 4, lotId: expired.id })
      .expect(201);

    // Ajuste: exige el lote; uno que lo dejaría en negativo, 409.
    const noLot = await admin(a)
      .post(path, { type: 'ADJUSTMENT', quantity: -1 })
      .expect(400);
    expect(noLot.body).toMatchObject({
      message: INVENTORY_MESSAGES.lotRequiredAdjustment,
    });
    const lotB = lots.find((l) => l.lotNumber === 'B-60')!;
    await admin(a)
      .post(path, { type: 'ADJUSTMENT', quantity: -4, lotId: lotB.id })
      .expect(409);
    await admin(a)
      .post(path, { type: 'ADJUSTMENT', quantity: -1, lotId: lotB.id })
      .expect(201);

    expect(await lotsOf(item.id)).toEqual(
      new Map([
        ['A-20', 0],
        ['B-60', 2],
        ['C-VENCIDO', 0],
      ]),
    );
    // El stock del insumo (Σ de movimientos) cuadra con Σ de sus lotes.
    const detail = (
      await admin(a).get(`/inventory/items/${item.id}`).expect(200)
    ).body as {
      stock: number;
      stockStatus: string;
      nextExpiry: Lot | null;
      lots: Lot[];
    };
    expect(detail.stock).toBe(2);
    expect(detail.stockStatus).toBe('LOW');
    expect(detail.nextExpiry).toMatchObject({
      lotNumber: 'B-60',
      expiresOn: day(60),
    });
    expect(detail.lots.map((l) => l.lotNumber)).toEqual(['B-60']);

    // Cada movimiento queda en la auditoría con su lote.
    const moved = await raw.auditEvent.findMany({
      where: { tenantId: a.tenantId, resourceType: 'INVENTORY_MOVEMENT' },
    });
    expect(JSON.stringify(moved)).toContain('"lotNumber":"A-20"');

    // El lote de A desde B: 404 (B no ve el ítem) y desde un ítem de B con el
    // lote de A, 404 del lote.
    await admin(b)
      .post(path, { type: 'OUT', quantity: 1, lotId: lotB.id })
      .expect(404);
    const itemB = await createItem(b, {
      name: 'Resina B',
      unit: 'jeringa',
      tracksLots: true,
    });
    const foreignLot = await admin(b)
      .post(`/inventory/items/${itemB.id}/movements`, {
        type: 'OUT',
        quantity: 1,
        lotId: lotB.id,
      })
      .expect(404);
    expect(foreignLot.body).toMatchObject({
      message: INVENTORY_MESSAGES.lotNotFound,
    });
    await admin(b).get(`/inventory/items/${item.id}/lots`).expect(404);
  });

  it('en un insumo sin lotes no se piden lote ni caducidad; el control por lotes solo cambia con stock 0', async () => {
    const item = await createItem(a, { name: 'Algodón', unit: 'paquete' });
    const path = `/inventory/items/${item.id}/movements`;
    await admin(a).post(path, { type: 'IN', quantity: 3 }).expect(201);
    const extra = await admin(a)
      .post(path, {
        type: 'IN',
        quantity: 1,
        lotNumber: 'X',
        expiresOn: day(5),
      })
      .expect(400);
    expect(extra.body).toMatchObject({
      message: INVENTORY_MESSAGES.noLotsOnItem,
    });

    const toggle = await admin(a)
      .patch(`/inventory/items/${item.id}`, { tracksLots: true })
      .expect(409);
    expect(toggle.body).toMatchObject({ code: 'INVENTORY_TRACKS_LOTS_STOCK' });
    await admin(a).post(path, { type: 'OUT', quantity: 3 }).expect(201);
    await admin(a)
      .patch(`/inventory/items/${item.id}`, { tracksLots: true })
      .expect(200);

    const maxBelow = await admin(a)
      .patch(`/inventory/items/${item.id}`, { minStock: 5, maxStock: 4 })
      .expect(400);
    expect(maxBelow.body).toMatchObject({
      message: INVENTORY_MESSAGES.maxBelowMin,
    });
  });

  it('dos salidas a la vez sobre el mismo lote: una entra, la otra 409, y el lote nunca baja de 0', async () => {
    const item = await createItem(a, {
      name: 'Adhesivo',
      unit: 'frasco',
      tracksLots: true,
    });
    const path = `/inventory/items/${item.id}/movements`;
    await entry(a, item.id, {
      quantity: 1,
      lotNumber: 'AD-1',
      expiresOn: day(90),
    });
    const [lot] = (
      await admin(a).get(`/inventory/items/${item.id}/lots`).expect(200)
    ).body as Lot[];

    for (const body of [
      { type: 'OUT', quantity: 1, lotId: lot.id },
      { type: 'OUT', quantity: 1 },
    ]) {
      if (!('lotId' in body)) {
        await entry(a, item.id, {
          quantity: 1,
          lotNumber: 'AD-1',
          expiresOn: day(90),
        });
      }
      const results = await Promise.all([
        admin(a).post(path, body),
        api(assistantA, a.host).post(path, body),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await lotsOf(item.id)).toEqual(new Map([['AD-1', 0]]));
    }
  });
});

describe('«Caducan pronto» y «Por pedir» (DX-078)', () => {
  it('caducados y ≤ N días (30 por defecto), por sede y sin mezclar clínicas', async () => {
    const item = await createItem(a, {
      name: 'Composite A2',
      unit: 'jeringa',
      tracksLots: true,
    });
    await entry(a, item.id, {
      quantity: 2,
      lotNumber: 'EXP-VENC',
      expiresOn: day(-1),
    });
    await entry(a, item.id, {
      quantity: 2,
      lotNumber: 'EXP-20',
      expiresOn: day(20),
    });
    await entry(a, item.id, {
      quantity: 2,
      lotNumber: 'EXP-45',
      expiresOn: day(45),
    });
    const itemB = await createItem(b, {
      name: 'Composite B',
      unit: 'jeringa',
      tracksLots: true,
    });
    await entry(b, itemB.id, {
      quantity: 1,
      lotNumber: 'B-VENC',
      expiresOn: day(-3),
    });

    type Report = {
      days: number;
      items: { lotNumber: string; daysToExpiry: number; expired: boolean }[];
    };
    const mine = (r: Report) =>
      r.items.filter((l) => l.lotNumber.startsWith('EXP-'));

    const def = (
      await api(receptionA, a.host).get('/inventory/expiring').expect(200)
    ).body as Report;
    expect(def.days).toBe(30);
    expect(mine(def)).toEqual([
      expect.objectContaining({
        lotNumber: 'EXP-VENC',
        daysToExpiry: -1,
        expired: true,
      }),
      expect.objectContaining({
        lotNumber: 'EXP-20',
        daysToExpiry: 20,
        expired: false,
      }),
    ]);
    expect(def.items.some((l) => l.lotNumber.startsWith('B-'))).toBe(false);

    const wide = (await admin(a).get('/inventory/expiring?days=60').expect(200))
      .body as Report;
    expect(mine(wide).map((l) => l.lotNumber)).toEqual([
      'EXP-VENC',
      'EXP-20',
      'EXP-45',
    ]);
    const bad = await admin(a).get('/inventory/expiring?days=-1').expect(400);
    expect(JSON.stringify(bad.body)).toContain('days debe ser 0 o más.');

    const onlyB = (await admin(b).get('/inventory/expiring').expect(200))
      .body as Report;
    expect(onlyB.items.map((l) => l.lotNumber)).toEqual(['B-VENC']);
  });

  it('bajo mínimo agrupado por proveedor con la cantidad sugerida; el coste solo para el ADMIN', async () => {
    const supplier = (
      await admin(a)
        .post('/inventory/suppliers', { name: 'Zeta Insumos' })
        .expect(201)
    ).body as { id: string };
    const conMax = await createItem(a, {
      name: 'Eyectores',
      unit: 'bolsa',
      minStock: 3,
      maxStock: 10,
      supplierId: supplier.id,
      unitCost: 4.25,
    });
    await admin(a)
      .post(`/inventory/items/${conMax.id}/movements`, {
        type: 'IN',
        quantity: 2,
      })
      .expect(201);
    const sinMax = await createItem(a, {
      name: 'Baberos',
      unit: 'paquete',
      minStock: 2,
    });
    await createItem(b, { name: 'Ajeno de B', unit: 'caja', minStock: 9 });

    type Group = {
      supplierName: string | null;
      estimatedTotals?: { currency: string; amount: number }[];
      items: {
        itemId: string;
        suggestedQuantity: number;
        unitCost?: number;
        estimatedCost?: number;
      }[];
    };
    const asAdmin = (await admin(a).get('/inventory/to-order').expect(200))
      .body as { groups: Group[] };
    const zeta = asAdmin.groups.find((g) => g.supplierName === 'Zeta Insumos')!;
    expect(zeta.items).toEqual([
      expect.objectContaining({
        itemId: conMax.id,
        suggestedQuantity: 8,
        unitCost: 4.25,
        estimatedCost: 34,
      }),
    ]);
    expect(zeta.estimatedTotals).toEqual([{ currency: 'VES', amount: 34 }]);
    const none = asAdmin.groups[asAdmin.groups.length - 1];
    expect(none.supplierName).toBeNull();
    expect(none.items).toContainEqual(
      expect.objectContaining({ itemId: sinMax.id, suggestedQuantity: 4 }),
    );
    expect(JSON.stringify(asAdmin)).not.toContain('Ajeno de B');

    for (const token of [assistantA, receptionA]) {
      const res = await api(token, a.host)
        .get('/inventory/to-order')
        .expect(200);
      expect(JSON.stringify(res.body)).not.toMatch(
        /unitCost|estimatedCost|estimatedTotals/,
      );
      expect(JSON.stringify(res.body)).toContain('"suggestedQuantity":8');
    }
  });
});

describe('roles y coste (DX-078)', () => {
  it('RECEPTION consulta sin ajustar; ASSISTANT ajusta sin ver ni escribir costes; la valoración es del ADMIN', async () => {
    const item = await createItem(a, {
      name: 'Hipoclorito',
      unit: 'litro',
      tracksLots: true,
      unitCost: 6,
    });
    await entry(a, item.id, {
      quantity: 2,
      lotNumber: 'H-1',
      expiresOn: day(10),
      unitCost: 5.5,
    });

    const reception = api(receptionA, a.host);
    for (const path of [
      '/inventory/items',
      `/inventory/items/${item.id}`,
      `/inventory/items/${item.id}/movements`,
      `/inventory/items/${item.id}/lots`,
      '/inventory/expiring',
      '/inventory/to-order',
      '/inventory/suppliers',
    ]) {
      const res = await reception.get(path).expect(200);
      expect(JSON.stringify(res.body)).not.toMatch(/unitCost|estimatedCost/);
      const asAssistant = await api(assistantA, a.host).get(path).expect(200);
      expect(JSON.stringify(asAssistant.body)).not.toMatch(
        /unitCost|estimatedCost/,
      );
    }
    await reception
      .post(`/inventory/items/${item.id}/movements`, {
        type: 'OUT',
        quantity: 1,
      })
      .expect(403);
    await reception
      .patch(`/inventory/items/${item.id}`, { name: 'x' })
      .expect(403);
    await reception.get('/inventory/valuation').expect(403);

    // ASSISTANT: ajusta, pero sin coste (escribirlo es 403).
    const assistant = api(assistantA, a.host);
    const out = await assistant
      .post(`/inventory/items/${item.id}/movements`, {
        type: 'OUT',
        quantity: 1,
      })
      .expect(201);
    expect(JSON.stringify(out.body)).not.toContain('unitCost');
    const costIn = await assistant
      .post(`/inventory/items/${item.id}/movements`, {
        type: 'IN',
        quantity: 1,
        lotNumber: 'H-2',
        expiresOn: day(30),
        unitCost: 1,
      })
      .expect(403);
    expect(costIn.body).toMatchObject({
      message: INVENTORY_MESSAGES.costAdminOnly,
    });
    await assistant
      .patch(`/inventory/items/${item.id}`, { unitCost: 1 })
      .expect(403);
    await assistant.get('/inventory/valuation').expect(403);

    // ADMIN: ve el coste del ítem, del lote y de la entrada.
    const detail = (
      await admin(a).get(`/inventory/items/${item.id}`).expect(200)
    ).body as {
      unitCost: number;
      lots: Lot[];
      movements: Movement[];
    };
    expect(detail.unitCost).toBe(6);
    expect(detail.lots[0].unitCost).toBe(5.5);
    expect(detail.movements.find((m) => m.type === 'IN')?.unitCost).toBe(5.5);
  });
});

describe('valoración por sede (DX-078)', () => {
  it('cuadra con Σ (entradas − salidas) por lote × coste, más los insumos sin lotes', async () => {
    // Clínica B, que solo tiene lo de las pruebas anteriores sin coste.
    const lidocaina = await createItem(b, {
      name: 'Lidocaína B',
      unit: 'cartucho',
      tracksLots: true,
      unitCost: 2,
    });
    await entry(b, lidocaina.id, {
      quantity: 50,
      lotNumber: 'V1',
      expiresOn: day(100),
      unitCost: 1.15,
    });
    await entry(b, lidocaina.id, {
      quantity: 30,
      lotNumber: 'V2',
      expiresOn: day(200),
    }); // coste del ítem: 2
    await entry(b, lidocaina.id, {
      quantity: 7.5,
      lotNumber: 'V1',
      expiresOn: day(100),
    });
    await admin(b)
      .post(`/inventory/items/${lidocaina.id}/movements`, {
        type: 'OUT',
        quantity: 60,
      })
      .expect(201);
    const gasas = await createItem(b, {
      name: 'Gasas B',
      unit: 'paquete',
      unitCost: 0.35,
    });
    await admin(b)
      .post(`/inventory/items/${gasas.id}/movements`, {
        type: 'IN',
        quantity: 12,
      })
      .expect(201);
    await admin(b)
      .post(`/inventory/items/${gasas.id}/movements`, {
        type: 'OUT',
        quantity: 2,
      })
      .expect(201);

    const res = await admin(b).get('/inventory/valuation').expect(200);
    const [sede] = (
      res.body as {
        locations: { total: number; currency: string; uncostedLines: number }[];
      }
    ).locations;

    // Recalculado desde los movimientos crudos de cada lote.
    const lots = await raw.inventoryLot.findMany({
      where: { tenantId: b.tenantId, item: { deletedAt: null } },
      include: { movements: true, item: true },
    });
    let expected = new Prisma.Decimal(0);
    for (const lot of lots) {
      const qty = lot.movements.reduce(
        (sum, m) =>
          m.type === 'OUT' ? sum.sub(m.quantity) : sum.add(m.quantity),
        new Prisma.Decimal(0),
      );
      const cost = lot.unitCost ?? lot.item.unitCost;
      if (cost) expected = expected.add(qty.mul(cost).toDecimalPlaces(2));
    }
    expected = expected.add(new Prisma.Decimal(10).mul('0.35'));
    // 57,5 − 60 FEFO: V1 queda a 0, V2 a 27,5 → 27,5 × 2 = 55; gasas 10 × 0,35 = 3,5.
    expect(expected.toNumber()).toBe(58.5);
    expect(sede.total).toBe(expected.toNumber());
    expect(sede.currency).toBe('VES');

    // A no ve la valoración de B (su total es solo de lo suyo).
    const ofA = (await admin(a).get('/inventory/valuation').expect(200))
      .body as {
      locations: { locationId: string }[];
    };
    const sedeB = await raw.location.findFirstOrThrow({
      where: { tenantId: b.tenantId },
    });
    expect(ofA.locations.map((l) => l.locationId)).not.toContain(sedeB.id);
  });
});
