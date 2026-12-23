import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  RECALL_NOTICE_DEFAULTS,
  RECALL_NOTICE_LIMITS,
  RECALL_NOTICE_SETTINGS_REASON,
  RECALL_NOTICE_WINDOW_MESSAGE,
} from '../src/modules/recall/domain/recall-notice-settings';
import { RECALL_NOTICE_SETTINGS_FORBIDDEN_MESSAGE } from '../src/modules/recall/presentation/recall-notice-settings.controller';
import { createE2eApp } from './support/create-e2e-app';
import {
  type Clinic,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';
import { recallTypesOf } from './support/recall-types';

// DX-391 por HTTP contra Postgres: Ajustes › Recall › Avisos automáticos
// (solo ADMIN, validación en español, por sede, auditado) y que el desenlace
// del aviso automático no se puede registrar a mano. El barrido se prueba en
// recall-notices.int-spec.ts.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const SETTINGS = { ...RECALL_NOTICE_DEFAULTS, enabled: true };
const URL = '/api/v1/recall-notice-settings';

describe('Avisos automáticos de recall (e2e, DX-391)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let locationA: string;
  let locationB: string;

  const as = (req: request.Test, clinic: Clinic, token = clinic.adminToken) =>
    req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);
  const list = (clinic: Clinic, token?: string) =>
    as(request(app.getHttpServer()).get(URL), clinic, token);
  const save = (
    clinic: Clinic,
    locationId: string,
    body: object,
    token?: string,
  ) =>
    as(
      request(app.getHttpServer()).put(`${URL}/${locationId}`),
      clinic,
      token,
    ).send(body);
  const messageOf = (res: request.Response) =>
    JSON.stringify((res.body as { message: unknown }).message);

  beforeAll(async () => {
    await resetDatabase(raw);
    app = await createE2eApp();
    a = await registerClinic(app, 'dx391-e2e-a');
    b = await registerClinic(app, 'dx391-e2e-b');
    const first = async (tenantId: string) =>
      (
        await raw.location.findFirstOrThrow({
          where: { tenantId },
          orderBy: { createdAt: 'asc' },
        })
      ).id;
    locationA = await first(a.tenantId);
    locationB = await first(b.tenantId);
  });

  afterAll(async () => {
    await app?.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  it('sin configurar: apagados y con los valores propuestos', async () => {
    const res = await list(a).expect(200);
    expect(res.body).toEqual([
      {
        locationId: locationA,
        locationName: expect.any(String) as string,
        ...RECALL_NOTICE_DEFAULTS,
        updatedAt: null,
      },
    ]);
  });

  it.each([ClinicRole.DENTIST, ClinicRole.RECEPTION, ClinicRole.ASSISTANT])(
    '%s: 403 en español al ver y al guardar',
    async (role) => {
      const member = await seedMember(raw, a, role);
      const token = await loginAs(app, a.host, member.email);
      for (const res of [
        await list(a, token).expect(403),
        await save(a, locationA, SETTINGS, token).expect(403),
      ]) {
        expect(messageOf(res)).toContain(
          RECALL_NOTICE_SETTINGS_FORBIDDEN_MESSAGE,
        );
      }
    },
  );

  it.each([
    [{ daysBefore: 61 }, RECALL_NOTICE_LIMITS.daysBefore.message],
    [{ repeatEveryDays: 6 }, RECALL_NOTICE_LIMITS.repeatEveryDays.message],
    [{ maxNotices: 0 }, RECALL_NOTICE_LIMITS.maxNotices.message],
    [{ maxMonthsOverdue: 1.5 }, RECALL_NOTICE_LIMITS.maxMonthsOverdue.message],
    [{ sendFromHour: 19, sendUntilHour: 9 }, RECALL_NOTICE_WINDOW_MESSAGE],
  ])('valida en español: %j', async (patch, message) => {
    const res = await save(a, locationA, { ...SETTINGS, ...patch }).expect(400);
    expect(messageOf(res)).toContain(message);
  });

  it('guardar queda auditado con el antes y el después; repetir lo mismo no deja evento', async () => {
    const events = () =>
      raw.auditEvent.findMany({
        where: {
          tenantId: a.tenantId,
          resourceType: 'CLINIC_SETTINGS',
          resourceId: locationA,
        },
      });
    const res = await save(a, locationA, SETTINGS).expect(200);
    expect(res.body).toMatchObject({ locationId: locationA, ...SETTINGS });
    const [event, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(event.metadata).toMatchObject({
      reason: RECALL_NOTICE_SETTINGS_REASON,
    });
    await save(a, locationA, SETTINGS).expect(200);
    expect(await events()).toHaveLength(1);
    expect((await list(a).expect(200)).body).toMatchObject([SETTINGS]);
  });

  it('la sede de otra clínica: 404 y sin cambios', async () => {
    const res = await save(a, locationB, SETTINGS).expect(404);
    expect(messageOf(res)).toContain('Sede no encontrada');
    expect((await list(b).expect(200)).body).toMatchObject([
      { locationId: locationB, enabled: false, updatedAt: null },
    ]);
    await save(a, 'no-es-un-id', SETTINGS).expect(400);
  });

  it('una sede sin zona horaria no los puede activar: 409', async () => {
    const { timeZone } = await raw.location.findUniqueOrThrow({
      where: { id: locationB },
    });
    await raw.location.update({
      where: { id: locationB },
      data: { timeZone: 'Zona/Inexistente' },
    });
    const res = await save(b, locationB, SETTINGS).expect(409);
    expect(res.body).toMatchObject({ code: 'LOCATION_TIMEZONE_REQUIRED' });
    await save(b, locationB, { ...SETTINGS, enabled: false }).expect(200);
    await raw.location.update({ where: { id: locationB }, data: { timeZone } });
  });

  it('«Aviso enviado» solo lo escribe el barrido: a mano, 400', async () => {
    const { HYGIENE } = await recallTypesOf(raw, a.tenantId);
    const patient = await raw.patient.create({
      data: { tenantId: a.tenantId, firstName: 'Carmen', lastName: 'Rondón' },
    });
    const recall = await raw.patientRecall.create({
      data: {
        tenantId: a.tenantId,
        patientId: patient.id,
        recallTypeId: HYGIENE,
        intervalMonths: 6,
        lastDoneAt: new Date('2026-01-10T00:00:00Z'),
        locationId: locationA,
        createdById: a.adminUserId,
        updatedById: a.adminUserId,
      },
      select: { id: true },
    });
    await as(
      request(app.getHttpServer()).post(`/api/v1/recall/${recall.id}/contacts`),
      a,
    )
      .send({ channel: 'EMAIL', outcome: 'NOTICE_SENT' })
      .expect(400);
    expect(
      await raw.recallContact.count({ where: { recallId: recall.id } }),
    ).toBe(0);
  });
});
