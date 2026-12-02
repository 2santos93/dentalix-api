import {
  BadRequestException,
  Body,
  Controller,
  Get,
  INestApplication,
  NotFoundException,
  Param,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  closeErrorReporting,
  flushErrorReporting,
  initErrorReporting,
} from '../src/shared/observability/error-reporting/error-reporter';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { createE2eApp } from './support/create-e2e-app';
import {
  CaptureTransport,
  TEST_DSN,
  captureTransport,
} from './support/error-reporting-capture';
import {
  REGIONAL_CARACAS_FIXTURE,
  registerBody,
} from './support/location-fixtures';
import { registerVerified } from './support/register-verified';
import { hostFor } from './support/tenant-host';
import { purgeTenantsBySubdomain } from './support/tenant-purge';

// DX-087: un 500 provocado llega al servicio de errores con el request id y
// el tenant id y SIN datos del paciente (ni el cuerpo, ni la query, ni el
// mensaje del error); los 4xx y los 5xx previstos no se envían. El envío se
// comprueba con un transporte falso que guarda el sobre en memoria: nunca se
// habla con un servicio real.

const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const SUB = 'errores-e2e';
const EMAIL = 'errores@e2e.com';
const PASSWORD = 'Errores-Clave-2026!';
const PATIENT_NAME = 'Gertrudis Zapata';
const PATIENT_DOC = '987654321';
const PATIENT_PHONE = '+584145551234';
const PATIENT_EMAIL = 'gertrudis.zapata@correo.com';
const PATIENT_ID = '0b6f3c1e-2d4a-4f5b-9c8d-7e6f5a4b3c2d';
const REQUEST_ID = 'dx087-e2e-request-0001';

// Rutas que solo existen en este test, para provocar cada tipo de error.
@Controller('test-errors')
class ErrorsController {
  constructor(private readonly prisma: PrismaService) {}

  @Post('patients/:id')
  boom(@Param('id') id: string, @Body() body: unknown): never {
    throw new Error(
      `No se pudo guardar ${id}: ${JSON.stringify(body)} (${PATIENT_NAME})`,
    );
  }

  // PrismaClientValidationError: su mensaje reproduce la query con sus
  // argumentos (el nombre del paciente).
  @Get('prisma-validation')
  prismaValidation(): Promise<unknown> {
    const args = {
      where: { name: PATIENT_NAME, fullName: PATIENT_NAME },
    } as unknown as Prisma.TenantFindFirstArgs;
    return this.prisma.tenant.findFirst(args);
  }

  // P2025 conocido y no mapeado: el 500 del filtro de Prisma.
  @Get('prisma-known')
  prismaKnown(): never {
    throw new Prisma.PrismaClientKnownRequestError(
      `Fila de ${PATIENT_NAME} no encontrada`,
      { code: 'P2025', clientVersion: Prisma.prismaVersion.client },
    );
  }

  @Get('bad-request')
  badRequest(): never {
    throw new BadRequestException(`Documento ${PATIENT_DOC} inválido`);
  }

  @Get('not-found')
  notFound(): never {
    throw new NotFoundException('Paciente no encontrado');
  }

  @Get('unavailable')
  unavailable(): never {
    throw new ServiceUnavailableException('dependencia caída');
  }
}

describe('Servicio de errores (e2e, DX-087)', () => {
  let app: INestApplication<App>;
  let capture: CaptureTransport;
  let tenantId: string;

  const cleanup = async (): Promise<void> => {
    await purgeTenantsBySubdomain(raw, [SUB]);
    await raw.user.deleteMany({ where: { email: EMAIL } });
  };

  /** Lo enviado hasta ahora (vacía la cola del SDK sin apagarlo). */
  const sentEvents = async (): Promise<Record<string, unknown>[]> => {
    await flushErrorReporting();
    return capture.events();
  };

  beforeAll(async () => {
    capture = captureTransport();
    await initErrorReporting(
      {
        dsn: TEST_DSN,
        environment: 'test',
        release: 'dx087e2e',
        appRole: 'api',
      },
      { transport: capture.transport },
    );
    app = await createE2eApp({ controllers: [ErrorsController] });
    await cleanup();
    const register = await registerVerified(
      app,
      registerBody(REGIONAL_CARACAS_FIXTURE, {
        clinicName: 'Errores E2E',
        subdomain: SUB,
        email: EMAIL,
        password: PASSWORD,
        fullName: 'Dra. Errores',
      }),
    );
    ({ tenantId } = register.body as { tenantId: string });
  });

  afterAll(async () => {
    await app.close();
    await closeErrorReporting();
    await cleanup();
    await raw.$disconnect();
  });

  beforeEach(() => {
    capture.raw.length = 0;
  });

  it('un 500 no controlado llega con request id, tenant id, ruta plantilla y release, sin datos del paciente', async () => {
    const res = await request(app.getHttpServer())
      .post(
        `/api/v1/test-errors/patients/${PATIENT_ID}?query=${encodeURIComponent(PATIENT_NAME)}&doc=${PATIENT_DOC}`,
      )
      .set('X-Tenant-Host', hostFor(SUB))
      .set('X-Request-Id', REQUEST_ID)
      .set('Authorization', 'Bearer eyJhbGciOi.secreto.firma')
      .set('Cookie', 'dx_refresh=secreto-de-cookie')
      .send({
        firstName: 'Gertrudis',
        lastName: 'Zapata',
        documentNumber: PATIENT_DOC,
        phone: PATIENT_PHONE,
        email: PATIENT_EMAIL,
        birthDate: '1990-01-01',
        notes: 'Alergia a la penicilina',
      })
      .expect(500);
    expect(res.body).toMatchObject({ requestId: REQUEST_ID });

    const events = await sentEvents();
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      level: 'error',
      release: 'dx087e2e',
      environment: 'test',
      tags: {
        request_id: REQUEST_ID,
        tenant_id: tenantId,
        route: '/api/v1/test-errors/patients/:id',
        method: 'POST',
        status: '500',
        app_role: 'api',
      },
    });
    const exception = (event.exception as { values: Record<string, unknown>[] })
      .values[0];
    expect(exception.type).toBe('Error');
    expect(exception.value).toBeUndefined();
    expect(event.request).toBeUndefined();
    expect(event.user).toBeUndefined();

    const sent = capture.raw.join('\n');
    for (const leaked of [
      'Gertrudis',
      'Zapata',
      PATIENT_DOC,
      '5551234',
      PATIENT_EMAIL,
      '1990-01-01',
      'penicilina',
      'secreto',
      'eyJhbGciOi',
      PATIENT_ID,
      SUB,
    ]) {
      expect({ leaked, found: sent.includes(leaked) }).toEqual({
        leaked,
        found: false,
      });
    }
  });

  it('los 500 de Prisma (validación y conocido sin mapear) también llegan, sin el mensaje', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/test-errors/prisma-validation')
      .set('X-Tenant-Host', hostFor(SUB))
      .set('X-Request-Id', 'dx087-e2e-request-0002')
      .expect(500);
    await request(app.getHttpServer())
      .get('/api/v1/test-errors/prisma-known')
      .set('X-Tenant-Host', hostFor(SUB))
      .set('X-Request-Id', 'dx087-e2e-request-0003')
      .expect(500);

    const events = await sentEvents();
    expect(
      events.map((e) => ({
        type: (e.exception as { values: { type: string }[] }).values[0].type,
        tags: e.tags,
      })),
    ).toEqual([
      {
        type: 'PrismaClientValidationError',
        tags: expect.objectContaining({
          request_id: 'dx087-e2e-request-0002',
          tenant_id: tenantId,
          route: '/api/v1/test-errors/prisma-validation',
        }) as unknown,
      },
      {
        type: 'PrismaClientKnownRequestError',
        tags: expect.objectContaining({
          request_id: 'dx087-e2e-request-0003',
          tenant_id: tenantId,
          route: '/api/v1/test-errors/prisma-known',
        }) as unknown,
      },
    ]);
    expect(capture.raw.join('\n')).not.toContain('Gertrudis');
  });

  it('los 4xx esperados y los 5xx previstos (503) NO se envían', async () => {
    const server = app.getHttpServer();
    await request(server)
      .get('/api/v1/test-errors/bad-request')
      .set('X-Tenant-Host', hostFor(SUB))
      .expect(400);
    await request(server)
      .get('/api/v1/test-errors/not-found')
      .set('X-Tenant-Host', hostFor(SUB))
      .expect(404);
    await request(server)
      .get('/api/v1/test-errors/unavailable')
      .set('X-Tenant-Host', hostFor(SUB))
      .expect(503);
    await request(server).get('/api/v1/patients').expect(401);
    await request(server).get('/api/v1/no-existe').expect(404);

    expect(await sentEvents()).toEqual([]);
  });
});
