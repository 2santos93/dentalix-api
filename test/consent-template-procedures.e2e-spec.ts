import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  Clinic,
  createE2eApp,
  registerClinic,
  resetDatabase,
} from './support/e2e-fixtures';
import { CONSENT_PROCEDURE_UNKNOWN_MESSAGE } from '../src/modules/consents/application/use-cases/consent-templates.use-cases';
import type { ConsentTemplate } from '../src/modules/consents/domain/entities/consent-template.entity';
import type { SignatureRequestOptions } from '../src/modules/signature-requests/application/use-cases/signature-requests.use-cases';

/**
 * DX-421-bis · Procedimientos que espera una plantilla de consentimiento, por
 * HTTP real con Postgres: alta, edición, auditoría, el aviso en las opciones
 * del plan y el aislamiento entre clínicas.
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

describe('Procedimientos esperados del consentimiento (DX-421-bis, e2e)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let endodoncia: string;
  let implante: string;
  let deB: string;

  const as = (clinic: Clinic) => {
    const set = (req: request.Test) =>
      req
        .set('X-Tenant-Host', clinic.host)
        .set('Authorization', `Bearer ${clinic.adminToken}`);
    const server = () => request(app.getHttpServer());
    return {
      get: (path: string) => set(server().get(`/api/v1${path}`)),
      post: (path: string, body: object) =>
        set(server().post(`/api/v1${path}`)).send(body),
      patch: (path: string, body: object) =>
        set(server().patch(`/api/v1${path}`)).send(body),
    };
  };
  const message = (res: request.Response) =>
    (res.body as { message: string }).message;
  const names = (t: ConsentTemplate) => t.procedures.map((p) => p.name);

  const catalogItem = async (
    clinic: Clinic,
    labelEs: string,
    kind: 'PROCEDURE' | 'DIAGNOSIS' = 'PROCEDURE',
  ) =>
    (
      await raw.dentalCatalogItem.create({
        data: {
          tenantId: clinic.tenantId,
          code: `DX421-${labelEs}`,
          kind,
          labelEs,
          color: '#3366CC',
        },
        select: { id: true },
      })
    ).id;
  const createTemplate = async (title: string, procedureIds?: string[]) =>
    (
      await as(a)
        .post('/consent-templates', {
          title,
          body: 'Yo, {{paciente}}, autorizo {{tratamiento}}.',
          procedureIds,
        })
        .expect(201)
    ).body as ConsentTemplate;

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    a = await registerClinic(app, 'dx421bis-a');
    b = await registerClinic(app, 'dx421bis-b');
    endodoncia = await catalogItem(a, 'Endodoncia de prueba');
    implante = await catalogItem(a, 'Implante de prueba');
    deB = await catalogItem(b, 'Endodoncia de prueba');
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  it('se eligen, se cambian sin subir la versión y queda auditado por su nombre', async () => {
    const created = await createTemplate('Endodoncia', [endodoncia]);
    expect(names(created)).toEqual(['Endodoncia de prueba']);
    expect(names(await createTemplate('General'))).toEqual([]);

    const both = (
      await as(a)
        .patch(`/consent-templates/${created.id}`, {
          procedureIds: [implante, endodoncia],
        })
        .expect(200)
    ).body as ConsentTemplate;
    expect(names(both)).toEqual(['Endodoncia de prueba', 'Implante de prueba']);
    expect(both.version).toBe(1);

    // Un cambio que no los menciona no los toca; [] los quita.
    const renamed = await as(a)
      .patch(`/consent-templates/${created.id}`, { title: 'Endodoncias' })
      .expect(200);
    expect(names(renamed.body as ConsentTemplate)).toHaveLength(2);
    const none = await as(a)
      .patch(`/consent-templates/${created.id}`, { procedureIds: [] })
      .expect(200);
    expect(names(none.body as ConsentTemplate)).toEqual([]);

    const events = await raw.auditEvent.findMany({
      where: { tenantId: a.tenantId, resourceId: created.id, action: 'UPDATE' },
      orderBy: { occurredAt: 'asc' },
      select: { metadata: true },
    });
    expect(events[0].metadata).toMatchObject({
      reason: 'CONSENT_TEMPLATE_UPDATED',
      changedFields: ['procedures'],
      configChange: {
        before: { procedures: ['Endodoncia de prueba'] },
        after: { procedures: ['Endodoncia de prueba', 'Implante de prueba'] },
      },
    });
  });

  it('las opciones del plan avisan de la plantilla que no encaja, y solo de esa', async () => {
    const endo = await createTemplate('Consentimiento de endodoncia', [
      endodoncia,
    ]);
    const patient = await raw.patient.create({
      data: { tenantId: a.tenantId, firstName: 'Ana', lastName: 'Prueba' },
      select: { id: true },
    });
    const plan = async (catalogItemId: string) =>
      (
        await raw.treatmentPlan.create({
          data: {
            tenantId: a.tenantId,
            patientId: patient.id,
            currency: 'USD',
            items: {
              create: {
                tenantId: a.tenantId,
                toothNumber: '11',
                catalogItemId,
                price: 100,
              },
            },
          },
          select: { id: true },
        })
      ).id;
    const withEndo = await plan(endodoncia);
    const withoutEndo = await plan(implante);

    // Un procedimiento retirado del catálogo sigue encajando con su plan.
    await raw.dentalCatalogItem.update({
      where: { id: endodoncia },
      data: { deletedAt: new Date() },
    });
    const options = (
      await as(a)
        .get(`/patients/${patient.id}/signature-requests/options`)
        .expect(200)
    ).body as SignatureRequestOptions;
    const mismatched = (id: string) =>
      options.plans.find((p) => p.id === id)?.mismatchedTemplateIds;
    expect(mismatched(withEndo)).toEqual([]);
    expect(mismatched(withoutEndo)).toEqual([endo.id]);
    expect(
      options.templates.find((t) => t.id === endo.id)?.expectedProcedures,
    ).toEqual(['Endodoncia de prueba']);
    expect(options.plans[0]).not.toHaveProperty('catalogItemIds');

    // Y se puede conservar al editar, pero no añadir a otra plantilla.
    await as(a)
      .patch(`/consent-templates/${endo.id}`, {
        procedureIds: [endodoncia, implante],
      })
      .expect(200);
    const rejected = await as(a)
      .post('/consent-templates', {
        title: 'Otra',
        body: 'Texto',
        procedureIds: [endodoncia],
      })
      .expect(400);
    expect(message(rejected)).toBe(CONSENT_PROCEDURE_UNKNOWN_MESSAGE);
  });

  it('un procedimiento de otra clínica o un diagnóstico: 400 y nada cambia', async () => {
    const template = await createTemplate('Implantes', [implante]);
    const diagnosis = await catalogItem(a, 'Caries de prueba', 'DIAGNOSIS');
    for (const id of [deB, diagnosis]) {
      const created = await as(a)
        .post('/consent-templates', {
          title: 'No se crea',
          body: 'Texto',
          procedureIds: [implante, id],
        })
        .expect(400);
      const updated = await as(a)
        .patch(`/consent-templates/${template.id}`, {
          title: 'No cambia',
          procedureIds: [id],
        })
        .expect(400);
      expect([message(created), message(updated)]).toEqual([
        CONSENT_PROCEDURE_UNKNOWN_MESSAGE,
        CONSENT_PROCEDURE_UNKNOWN_MESSAGE,
      ]);
    }
    const list = (await as(a).get('/consent-templates').expect(200))
      .body as ConsentTemplate[];
    expect(names(list.find((t) => t.id === template.id)!)).toEqual([
      'Implante de prueba',
    ]);
    expect(list.map((t) => t.title)).not.toEqual(
      expect.arrayContaining(['No se crea']),
    );
    expect(list.map((t) => t.title)).not.toEqual(
      expect.arrayContaining(['No cambia']),
    );
  });

  it('la tabla: RLS forzada y FK compuesta al catálogo de la misma clínica', async () => {
    const [flags] = await raw.$queryRaw<{ rls: boolean; force: boolean }[]>`
      SELECT relrowsecurity AS rls, relforcerowsecurity AS force
        FROM pg_class WHERE oid = 'public.consent_template_procedures'::regclass`;
    expect(flags).toEqual({ rls: true, force: true });
    const { id } = await raw.consentTemplate.findFirstOrThrow({
      where: { tenantId: a.tenantId },
      select: { id: true },
    });
    await expect(
      raw.consentTemplateProcedure.create({
        data: { tenantId: a.tenantId, templateId: id, catalogItemId: deB },
      }),
    ).rejects.toThrow(/catalog_item_fkey|Foreign key/i);
  });
});
