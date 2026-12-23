import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient, Sex } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  REDO_ALREADY_EXISTS_MESSAGE,
  REDO_COURTESY_FORBIDDEN_MESSAGE,
  REDO_NOT_DONE_MESSAGE,
  REDO_ORIGINAL_LOCKED_MESSAGE,
  WAIVED_REDO_PRICE_MESSAGE,
} from '../src/modules/treatment-plans/domain/plan-item-redo';
import { REDO_REPORT_FORBIDDEN_MESSAGE } from '../src/modules/reports/presentation/redos.controller';
import type { PlanWarranties } from '../src/modules/treatment-plans/application/use-cases/plan-item-redo.use-cases';
import type { RedosView } from '../src/modules/reports/application/use-cases/get-redos.use-case';
import { addCivilMonths, civilDateIn } from '../src/shared/time/civil-day';
import { pinCatalogCurrency } from './support/catalog-currency';
import {
  Clinic,
  createE2eApp,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';

// DX-217 de punta a punta: garantía en el catálogo → ítem realizado →
// retratamiento (sin cobro, cobrado o por cortesía) → informe y CSV.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

interface Item {
  id: string;
  planId: string;
  price: number;
  status: string;
  completedAt: string;
}

describe('DX-217 · garantías y retratamientos (e2e)', () => {
  let app: INestApplication<App>;
  let clinic: Clinic;
  let dentist: { userId: string; token: string };
  let reception: string;
  let patientId: string;
  let corona: string;
  let resina: string;
  let planId: string;
  /** Día (en la sede) en que la API dio por realizado cada ítem. */
  const completedOn: Record<string, string> = {};

  const call = (
    verb: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    token: string,
    body?: object,
    headers: Record<string, string> = {},
  ) => {
    const r = request(app.getHttpServer())
      [verb]('/api/v1' + path)
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', 'Bearer ' + token)
      .set(headers);
    return body ? r.send(body) : r;
  };
  const created = async <T = { id: string }>(path: string, body: object) =>
    (await call('post', path, clinic.adminToken, body).expect(201)).body as T;

  const newPlan = async () =>
    (
      await created(`/patients/${patientId}/treatment-plans`, {
        currency: 'USD',
      })
    ).id;

  /** Un ítem realizado por la dentista en `plan`. */
  async function doneItem(catalogItemId: string, plan = planId) {
    const item = await created<Item>(`/treatment-plans/${plan}/items`, {
      toothNumber: '16',
      catalogItemId,
      price: 300,
    });
    const done = await call(
      'patch',
      `/treatment-plans/${plan}/items/${item.id}`,
      dentist.token,
      { status: 'DONE' },
    ).expect(200);
    completedOn[item.id] = civilDateIn(
      new Date((done.body as Item).completedAt),
      'America/Caracas',
    );
    return item.id;
  }
  const redo = (
    itemId: string,
    body: object,
    token = dentist.token,
    headers?: Record<string, string>,
    plan = planId,
  ) =>
    call(
      'post',
      `/treatment-plans/${plan}/items/${itemId}/redo`,
      token,
      body,
      headers,
    );

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'garantias');
    await pinCatalogCurrency(raw, clinic.tenantId, 'USD');
    const d = await seedMember(raw, clinic, ClinicRole.DENTIST);
    dentist = {
      userId: d.userId,
      token: await loginAs(app, clinic.host, d.email),
    };
    const r = await seedMember(raw, clinic, ClinicRole.RECEPTION);
    reception = await loginAs(app, clinic.host, r.email);
    patientId = (
      await created('/patients', {
        firstName: 'María',
        lastName: 'Rodríguez',
        docType: 'NATIONAL_ID',
        docNumber: '217217',
        sex: Sex.F,
      })
    ).id;
    corona = (
      await created('/catalog/items', {
        code: 'COR',
        kind: 'PROCEDURE',
        labelEs: 'Corona',
        color: '#0E7490',
        defaultPrice: 320,
        warrantyMonths: 12,
        warrantyConditions: 'Con control anual',
      })
    ).id;
    resina = (
      await created('/catalog/items', {
        code: 'RES',
        kind: 'PROCEDURE',
        labelEs: 'Resina',
        color: '#0E7490',
        defaultPrice: 80,
      })
    ).id;
    planId = await newPlan();
  });

  afterAll(async () => {
    await app?.close();
    await raw.$disconnect();
  });

  it('catálogo: guarda la garantía; fuera de rango, 400 en español', async () => {
    const read = await call('get', '/catalog/items', clinic.adminToken).expect(
      200,
    );
    expect(read.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'COR',
          warrantyMonths: 12,
          warrantyConditions: 'Con control anual',
        }),
        expect.objectContaining({ code: 'RES', warrantyMonths: null }),
      ]),
    );
    for (const warrantyMonths of [-1, 121, 1.5]) {
      const bad = await call(
        'patch',
        `/catalog/items/${corona}`,
        clinic.adminToken,
        { warrantyMonths },
      ).expect(400);
      expect(JSON.stringify(bad.body)).toMatch(/garantía/i);
    }
  });

  it('en garantía: a 0, no se puede cobrar después, uno solo y sin repetirse por la clave', async () => {
    const original = await doneItem(corona);
    const headers = {
      'Idempotency-Key': '5b0f6b0e-7c1d-4c57-9a55-0217021702aa',
    };
    const body = { reason: 'OTHER', reasonNote: 'Se despegó al comer' };
    const first = await redo(original, body, undefined, headers).expect(201);
    const item = first.body as Item;
    expect(item).toMatchObject({ planId, price: 0, status: 'PROPOSED' });
    const again = await redo(original, body, undefined, headers).expect(201);
    expect((again.body as Item).id).toBe(item.id);

    const second = await redo(original, { reason: 'FAILURE' }).expect(409);
    expect(second.body).toMatchObject({ message: REDO_ALREADY_EXISTS_MESSAGE });

    const priced = await call(
      'patch',
      `/treatment-plans/${planId}/items/${item.id}`,
      clinic.adminToken,
      { price: 100 },
    ).expect(409);
    expect(priced.body).toMatchObject({ message: WAIVED_REDO_PRICE_MESSAGE });

    const path = `/treatment-plans/${planId}/warranties`;
    const seen = (await call('get', path, dentist.token).expect(200))
      .body as PlanWarranties;
    expect(seen.items.find((i) => i.itemId === original)).toEqual({
      itemId: original,
      warrantyUntil: addCivilMonths(completedOn[original], 12),
      warrantyActive: true,
      warrantyConditions: 'Con control anual',
      redoItemId: item.id,
      redoPlanId: planId,
    });
    expect(seen.redos).toEqual([
      expect.objectContaining({
        itemId: item.id,
        reason: 'OTHER',
        reasonNote: 'Se despegó al comer',
        original: expect.objectContaining({
          procedureName: 'Corona',
          completedOn: completedOn[original],
          performedByName: 'Miembro DENTIST',
        }) as unknown,
      }),
    ]);
    // Recepción lo ve sin el motivo, y no registra.
    const desk = await call('get', path, reception).expect(200);
    expect(JSON.stringify(desk.body)).not.toContain('despegó');
    await redo(original, { reason: 'FAILURE' }, reception).expect(403);

    // La auditoría dice que fue un retratamiento, nunca por qué.
    const events = await raw.auditEvent.findMany({
      where: { tenantId: clinic.tenantId, resourceId: item.id },
    });
    expect(events.filter((e) => e.action === 'CREATE')).toHaveLength(1);
    expect(JSON.stringify(events)).toContain('REDO');
    expect(JSON.stringify(events)).not.toContain('despegó');
  });

  it('sin garantía: al precio de hoy; sin cobro solo un ADMIN, y queda auditado', async () => {
    const charged = await doneItem(resina);
    const r = await redo(charged, { reason: 'FRACTURE' }).expect(201);
    expect(r.body).toMatchObject({ price: 80 });

    const courtesy = await doneItem(resina);
    const waive = { reason: 'FAILURE', reasonNote: 'Cortesía', waive: true };
    const denied = await redo(courtesy, waive).expect(403);
    expect(denied.body).toMatchObject({
      message: REDO_COURTESY_FORBIDDEN_MESSAGE,
    });
    const free = await redo(courtesy, waive, clinic.adminToken).expect(201);
    expect(free.body).toMatchObject({ price: 0 });
    const events = await raw.auditEvent.findMany({
      where: {
        tenantId: clinic.tenantId,
        resourceId: (free.body as Item).id,
        action: 'CREATE',
      },
    });
    expect(JSON.stringify(events)).toContain('REDO_COURTESY');
  });

  it('no realizado: 400; de otro plan: 404; motivo desconocido o nota larga: 400', async () => {
    const pending = await created<Item>(`/treatment-plans/${planId}/items`, {
      toothNumber: '11',
      catalogItemId: corona,
      price: 300,
    });
    const r = await redo(pending.id, { reason: 'FAILURE' }).expect(400);
    expect(r.body).toMatchObject({ message: REDO_NOT_DONE_MESSAGE });
    const otherPlan = await newPlan();
    await redo(
      pending.id,
      { reason: 'FAILURE' },
      undefined,
      undefined,
      otherPlan,
    ).expect(404);
    await redo(pending.id, { reason: 'BECAUSE' }).expect(400);
    await redo(pending.id, {
      reason: 'OTHER',
      reasonNote: 'x'.repeat(301),
    }).expect(400);
  });

  it('con un retratamiento vivo, el original no se desmarca ni se quita; sin él, sí, y volver a marcarlo no estrena garantía', async () => {
    const plan = await newPlan();
    const original = await doneItem(corona, plan);
    const path = `/treatment-plans/${plan}/items/${original}`;
    const free = (
      await redo(
        original,
        { reason: 'FAILURE' },
        undefined,
        undefined,
        plan,
      ).expect(201)
    ).body as Item;
    const revert = () =>
      call('patch', path, dentist.token, { status: 'ACCEPTED' });
    for (const denied of [
      await revert().expect(409),
      await call('delete', path, dentist.token).expect(409),
    ]) {
      expect(denied.body).toMatchObject({
        message: REDO_ORIGINAL_LOCKED_MESSAGE,
      });
    }
    await call(
      'delete',
      `/treatment-plans/${plan}/items/${free.id}`,
      dentist.token,
    ).expect(200);

    // Realizado hace dos años (fuera de garantía), desmarcado y vuelto a marcar.
    await raw.treatmentPlanItem.update({
      where: { id: original },
      data: { completedAt: new Date('2024-05-10T15:00:00Z') },
    });
    await revert().expect(200);
    await call('patch', path, dentist.token, { status: 'DONE' }).expect(200);
    const seen = async () =>
      (
        (
          await call(
            'get',
            `/treatment-plans/${plan}/warranties`,
            dentist.token,
          ).expect(200)
        ).body as PlanWarranties
      ).items[0];
    expect(await seen()).toMatchObject({
      warrantyUntil: '2025-05-10',
      warrantyActive: false,
    });
    // Una corrección de fecha de un ADMIN sí la mueve.
    await call('patch', path, clinic.adminToken, {
      completedAt: '2026-01-31T15:00:00.000Z',
    }).expect(200);
    expect(await seen()).toMatchObject({ warrantyUntil: '2027-01-31' });
    await call('delete', path, clinic.adminToken).expect(200);
    delete completedOn[original];
  });

  it('dos altas a la vez: una crea y la otra 409', async () => {
    const original = await doneItem(corona);
    const results = await Promise.all([
      redo(original, { reason: 'FAILURE' }),
      redo(original, { reason: 'FRACTURE' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('con el plan completado, va a otro plan abierto del paciente', async () => {
    const closed = await newPlan();
    const original = await doneItem(corona, closed);
    await raw.treatmentPlan.update({
      where: { id: closed },
      data: { status: 'COMPLETED' },
    });
    const r = await redo(
      original,
      { reason: 'DEBONDING' },
      undefined,
      undefined,
      closed,
    ).expect(201);
    const target = (r.body as Item).planId;
    expect(target).not.toBe(closed);
    const seen = (
      await call(
        'get',
        `/treatment-plans/${closed}/warranties`,
        dentist.token,
      ).expect(200)
    ).body as PlanWarranties;
    expect(seen.items[0].redoPlanId).toBe(target);
  });

  it('informe y CSV: por quien realizó el original; solo ADMIN', async () => {
    const days = Object.values(completedOn).sort();
    const query = `?from=${days[0]}&to=${days[days.length - 1]}`;
    const res = await call(
      'get',
      `/reports/redos${query}`,
      clinic.adminToken,
    ).expect(200);
    const report = res.body as RedosView;
    // 3 coronas y 2 resinas realizadas, todas rehechas; una se cobró.
    expect(report.total).toEqual({
      done: 5,
      redone: 5,
      ratePercent: 100,
      waived: [{ currency: 'USD', amount: 3 * 320 + 80 }],
    });
    expect(report.byProfessional).toEqual([
      expect.objectContaining({
        professionalId: dentist.userId,
        professionalName: 'Miembro DENTIST',
        redone: 5,
      }),
    ]);
    expect(report.byProcedure.map((p) => [p.code, p.redone])).toEqual([
      ['COR', 3],
      ['RES', 2],
    ]);
    expect(JSON.stringify(report)).not.toMatch(/Rodríguez/);

    const csv = await call(
      'get',
      `/reports/redos.csv${query}`,
      clinic.adminToken,
    ).expect(200);
    expect(csv.headers['cache-control']).toBe('no-store');
    expect(csv.headers['content-disposition']).toContain('retratamientos-');
    expect(csv.text).toContain('"Total","","",5,5,100,"USD",1040.00');

    for (const token of [dentist.token, reception]) {
      for (const path of ['/reports/redos', '/reports/redos.csv']) {
        const denied = await call('get', path + query, token).expect(403);
        expect(denied.body).toMatchObject({
          message: REDO_REPORT_FORBIDDEN_MESSAGE,
        });
      }
    }
    await call('get', '/reports/redos', clinic.adminToken).expect(400);
  });
});
