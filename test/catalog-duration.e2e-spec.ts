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

// DX-283-bis: duración opcional por procedimiento del catálogo. Alta y edición
// con y sin duración, 400 en español fuera de rango, el CHECK de la BD como
// última red y la duración en los ítems de «Agendar visita» (también para
// recepción, que no lee el catálogo).
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const MESSAGE = 'La duración debe ser un múltiplo de 5 entre 5 y 480 minutos.';

interface CatalogItemBody {
  id: string;
  code: string;
  durationMinutes: number | null;
}

describe('DX-283-bis · duración por procedimiento (e2e)', () => {
  let app: INestApplication<App>;
  let clinic: Clinic;
  let reception: string;

  const call = (
    verb: 'get' | 'post' | 'patch',
    path: string,
    body?: object,
    token?: string,
  ) => {
    const r = request(app.getHttpServer())
      [verb]('/api/v1' + path)
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', 'Bearer ' + (token ?? clinic.adminToken));
    return body ? r.send(body) : r;
  };
  const procedure = (code: string, extra: object = {}) => ({
    code,
    kind: 'PROCEDURE',
    labelEs: `Procedimiento ${code}`,
    color: '#0E7490',
    ...extra,
  });

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'catalogo-duracion');
    const member = await seedMember(raw, clinic, ClinicRole.RECEPTION);
    reception = await loginAs(app, clinic.host, member.email);
  });

  afterAll(async () => {
    await app?.close();
    await raw.$disconnect();
  });

  it('alta con duración: la guarda y la devuelve; sin ella, null', async () => {
    const withDuration = await call(
      'post',
      '/catalog/items',
      procedure('DUR-60', { durationMinutes: 60 }),
    ).expect(201);
    expect((withDuration.body as CatalogItemBody).durationMinutes).toBe(60);

    const without = await call(
      'post',
      '/catalog/items',
      procedure('DUR-NONE'),
    ).expect(201);
    expect((without.body as CatalogItemBody).durationMinutes).toBeNull();

    const explicitNull = await call(
      'post',
      '/catalog/items',
      procedure('DUR-NULL', { durationMinutes: null }),
    ).expect(201);
    expect((explicitNull.body as CatalogItemBody).durationMinutes).toBeNull();

    const list = await call('get', '/catalog/items?kind=PROCEDURE').expect(200);
    const byCode = new Map(
      (list.body as CatalogItemBody[]).map((i) => [i.code, i.durationMinutes]),
    );
    expect(byCode.get('DUR-60')).toBe(60);
    expect(byCode.get('DUR-NONE')).toBeNull();
  });

  it.each([0, 3, 7, 485, 30.5, '30'])(
    'alta con duración fuera de rango (%p): 400 en español y no se crea',
    async (durationMinutes) => {
      const code = `BAD-${String(durationMinutes)}`;
      const r = await call(
        'post',
        '/catalog/items',
        procedure(code, { durationMinutes }),
      ).expect(400);
      expect(JSON.stringify(r.body)).toContain(MESSAGE);
      expect(
        await raw.dentalCatalogItem.count({
          where: { tenantId: clinic.tenantId, code },
        }),
      ).toBe(0);
    },
  );

  it('edición: fija, cambia y quita la duración; fuera de rango, 400 y no cambia', async () => {
    const created = await call(
      'post',
      '/catalog/items',
      procedure('DUR-EDIT'),
    ).expect(201);
    const id = (created.body as CatalogItemBody).id;

    const set = await call('patch', `/catalog/items/${id}`, {
      durationMinutes: 45,
    }).expect(200);
    expect((set.body as CatalogItemBody).durationMinutes).toBe(45);

    // Sin el campo, no se toca.
    const untouched = await call('patch', `/catalog/items/${id}`, {
      labelEs: 'Endodoncia molar',
    }).expect(200);
    expect((untouched.body as CatalogItemBody).durationMinutes).toBe(45);

    const bad = await call('patch', `/catalog/items/${id}`, {
      durationMinutes: 481,
    }).expect(400);
    expect(JSON.stringify(bad.body)).toContain(MESSAGE);
    expect(
      (await raw.dentalCatalogItem.findUniqueOrThrow({ where: { id } }))
        .durationMinutes,
    ).toBe(45);

    const cleared = await call('patch', `/catalog/items/${id}`, {
      durationMinutes: null,
    }).expect(200);
    expect((cleared.body as CatalogItemBody).durationMinutes).toBeNull();
  });

  it('el CHECK de la BD rechaza una duración que no es múltiplo de 5', async () => {
    await expect(
      raw.dentalCatalogItem.create({
        data: {
          tenantId: clinic.tenantId,
          code: 'CHECK-7',
          kind: 'PROCEDURE',
          labelEs: 'Fuera del CHECK',
          color: '#123456',
          durationMinutes: 7,
        },
      }),
    ).rejects.toThrow(/dental_catalog_items_duration_check/);
  });

  it('los ítems de la visita llevan la duración de su procedimiento, también para recepción', async () => {
    const [endo, cleaning] = await Promise.all([
      raw.dentalCatalogItem.create({
        data: {
          tenantId: clinic.tenantId,
          code: 'VIS-ENDO',
          kind: 'PROCEDURE',
          labelEs: 'Endodoncia',
          color: '#123456',
          durationMinutes: 90,
        },
      }),
      raw.dentalCatalogItem.create({
        data: {
          tenantId: clinic.tenantId,
          code: 'VIS-LIMP',
          kind: 'PROCEDURE',
          labelEs: 'Limpieza',
          color: '#654321',
        },
      }),
    ]);
    const patient = await raw.patient.create({
      data: {
        tenantId: clinic.tenantId,
        firstName: 'Ana',
        lastName: 'Duración',
        phone: '+584121234567',
      },
    });
    const plan = await raw.treatmentPlan.create({
      data: {
        tenantId: clinic.tenantId,
        patientId: patient.id,
        currency: 'USD',
      },
    });
    for (const [catalogItemId, toothNumber] of [
      [endo.id, '46'],
      [cleaning.id, ''],
    ]) {
      await raw.treatmentPlanItem.create({
        data: {
          tenantId: clinic.tenantId,
          planId: plan.id,
          toothNumber,
          catalogItemId,
          price: 100,
        },
      });
    }
    await call('patch', `/treatment-plans/${plan.id}`, {
      status: 'ACCEPTED',
    }).expect(200);

    const visits = await call(
      'get',
      `/treatment-plans/${plan.id}/visits`,
      undefined,
      reception,
    ).expect(200);
    const items = (
      visits.body as {
        visits: {
          planItems: {
            procedureName: string;
            durationMinutes: number | null;
          }[];
        }[];
      }
    ).visits.flatMap((v) => v.planItems);
    expect(
      Object.fromEntries(
        items.map((i) => [i.procedureName, i.durationMinutes]),
      ),
    ).toEqual({ Endodoncia: 90, Limpieza: null });
  });
});
