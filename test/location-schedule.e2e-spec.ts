import { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  Clinic,
  createE2eApp,
  registerClinic,
  resetDatabase,
} from './support/e2e-fixtures';
import {
  REGIONAL_TOKYO_FIXTURE,
  unconfiguredLocationInsert,
  locationBody,
  REGIONAL_CARACAS_FIXTURE,
} from './support/location-fixtures';

// GLOBAL-G1 (spec §3.4, R15): la zona es un dato de la sede. El PUT del
// horario no la guarda: desde la fase 2 (DX-351) `timezone` en el cuerpo es
// siempre 400 y la columna legada del horario ya no existe.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const WEEK = [1, 2, 3, 4, 5].map((weekday) => ({
  weekday,
  startMinute: 8 * 60,
  endMinute: 17 * 60,
}));
const MOVED =
  'La zona horaria ya no se guarda en el horario: es un dato de la sede (Ajustes → Sedes).';

describe('Horario de la sede sin zona propia (e2e, G1)', () => {
  let app: INestApplication<App>;
  let clinic: Clinic;
  let mainId: string;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, locationId?: string): request.Test => {
    const authed = req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${clinic.adminToken}`);
    return locationId ? authed.set('X-Location-Id', locationId) : authed;
  };
  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'g1-schedule-e2e');
    mainId = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: clinic.tenantId },
        select: { id: true },
      })
    ).id;
  });

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  it('PUT schedule without timezone is 200', async () => {
    const res = await as(api().put('/api/v1/locations/schedule'), mainId)
      .send({ ranges: WEEK })
      .expect(200);
    expect(res.body).toEqual({ timezone: 'America/Caracas', ranges: WEEK });
  });

  it('DX-351: PUT schedule with any timezone (even the location one) is 400 and changes nothing', async () => {
    await as(api().put('/api/v1/locations/schedule'), mainId)
      .send({ ranges: WEEK })
      .expect(200);
    for (const timezone of ['America/Caracas', 'Europe/Madrid']) {
      const res = await as(api().put('/api/v1/locations/schedule'), mainId)
        .send({ timezone, ranges: [] })
        .expect(400);
      expect((res.body as { message: string }).message).toBe(MOVED);
    }
    const after = await as(
      api().get('/api/v1/locations/schedule'),
      mainId,
    ).expect(200);
    expect(after.body).toEqual({ timezone: 'America/Caracas', ranges: WEEK });
    expect(
      (
        await raw.location.findUniqueOrThrow({
          where: { id: mainId },
          select: { timeZone: true },
        })
      ).timeZone,
    ).toBe('America/Caracas');
  });

  it('GET schedule returns the location zone (DX-351: the legacy column is gone)', async () => {
    const res = await as(api().post('/api/v1/locations'))
      .send(locationBody(REGIONAL_TOKYO_FIXTURE, { name: 'Tokio' }))
      .expect(201);
    const tokyoId = (res.body as { id: string }).id;
    const schedule = await as(
      api().get('/api/v1/locations/schedule'),
      tokyoId,
    ).expect(200);
    expect((schedule.body as { timezone: string }).timezone).toBe('Asia/Tokyo');
    const [{ count }] = await raw.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) AS count FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'location_schedules'
         AND column_name = 'timezone'`;
    expect(Number(count)).toBe(0);
  });

  it('una sede con una zona no reconocida: el PUT es 409 LOCATION_TIMEZONE_REQUIRED, y con timezone 400', async () => {
    const legacyId = await unconfiguredLocationInsert(
      raw,
      clinic.tenantId,
      'Sin configurar',
      REGIONAL_CARACAS_FIXTURE,
    );
    const res = await as(api().put('/api/v1/locations/schedule'), legacyId)
      .send({ ranges: WEEK })
      .expect(409);
    expect(res.body).toMatchObject({
      code: 'LOCATION_TIMEZONE_REQUIRED',
      locationId: legacyId,
    });
    await as(api().put('/api/v1/locations/schedule'), legacyId)
      .send({ timezone: 'America/Caracas', ranges: WEEK })
      .expect(400);
    expect(
      await raw.locationSchedule.count({ where: { locationId: legacyId } }),
    ).toBe(0);
  });

  // DX-352: la respuesta está en el contrato OpenAPI (antes salía sin esquema
  // y la web tipaba `BusinessHours` a mano), y lo publicado es lo que devuelve.
  it('OpenAPI: GET es LocationScheduleDto o null, PUT es LocationScheduleDto, y la respuesta real tiene esa forma', async () => {
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    const ref = '#/components/schemas/LocationScheduleDto';
    type Ok = { content?: Record<string, { schema?: unknown }> };
    const ok = (method: 'get' | 'put'): unknown =>
      (
        doc.paths['/api/v1/locations/schedule'][method]?.responses[
          '200'
        ] as unknown as Ok | undefined
      )?.content?.['application/json']?.schema;
    expect(ok('get')).toEqual({ nullable: true, allOf: [{ $ref: ref }] });
    expect(ok('put')).toEqual({ $ref: ref });
    const dto = doc.components?.schemas?.LocationScheduleDto as {
      required: string[];
      properties: Record<string, { type?: string; items?: { $ref: string } }>;
    };
    expect(dto.properties.timezone.type).toBe('string');
    expect(dto.properties.ranges.items?.$ref).toBe(
      '#/components/schemas/ScheduleRangeDto',
    );
    expect([...dto.required].sort()).toEqual(['ranges', 'timezone']);

    const res = await as(
      api().get('/api/v1/locations/schedule'),
      mainId,
    ).expect(200);
    expect(Object.keys(res.body as object).sort()).toEqual(
      Object.keys(dto.properties).sort(),
    );
  });
});
