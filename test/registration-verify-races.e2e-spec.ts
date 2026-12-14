import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { createAppValidationPipe } from '../src/shared/validation/app-validation-pipe';
import { REGISTRATION_LINK_INVALID } from '../src/modules/auth/application/use-cases/register-clinic.use-case';
import {
  generateRegistrationToken,
  hashRegistrationToken,
} from '../src/modules/auth/application/registration-token';
import { REGISTRATION_REPOSITORY } from '../src/modules/auth/domain/ports/registration-repository.port';
import type { RegistrationRepository } from '../src/modules/auth/domain/ports/registration-repository.port';
import {
  registerVerified,
  waitForPendingRegistration,
} from './support/register-verified';
import {
  REGIONAL_CARACAS_FIXTURE,
  registerBody,
} from './support/location-fixtures';
import { purgeTenantsBySubdomain } from './support/tenant-purge';
import { deferred, waitFor } from './support/wait-for';

/**
 * DX-195 (TST-023), DX-195-bis: caminos de fallo de la confirmación del registro (DX-144,
 * DX-149-bis) por HTTP, con la app entera:
 * - otra clínica toma el subdominio entre la petición y la confirmación;
 * - dos confirmaciones simultáneas del mismo enlace.
 *
 * `raw` es la conexión de administración (DIRECT_URL) para comprobar y
 * limpiar sin contexto de tenant.
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const RUN = randomBytes(4).toString('hex');
const PASSWORD = 'Caracas-2026!';
const SUBDOMAIN_TAKEN_WHILE_CONFIRMING =
  'Mientras confirmabas, otra clínica tomó ese subdominio. Vuelve a registrarte con otro.';

const subdomains: string[] = [];
const emails: string[] = [];

function owner(label: string, subdomain: string) {
  const email = `dra.${label}.${RUN}@clinica-altamira.test`;
  emails.push(email);
  return registerBody(REGIONAL_CARACAS_FIXTURE, {
    clinicName: `Clínica Dental Altamira ${label}`,
    subdomain,
    email,
    password: PASSWORD,
    fullName: 'Dra. María Rodríguez',
  });
}

function newSubdomain(label: string): string {
  const subdomain = `dx195-${label}-${RUN}`;
  subdomains.push(subdomain);
  return subdomain;
}

describe('DX-195 · confirmación del registro: subdominio tomado y doble uso (e2e)', () => {
  let app: INestApplication<App>;
  const api = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(createAppValidationPipe());
    await app.init();
    await app.listen(0, '127.0.0.1');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await purgeTenantsBySubdomain(raw, subdomains);
    await raw.user.deleteMany({ where: { email: { in: emails } } });
    await raw.pendingRegistration.deleteMany({
      where: { email: { in: emails } },
    });
    await app.close();
    await raw.$disconnect();
  });

  /** `POST /auth/register` (202) y fija en el pendiente el hash de un token propio. */
  async function requestLink(
    body: ReturnType<typeof owner>,
  ): Promise<{ token: string }> {
    await api()
      .post('/api/v1/auth/register')
      .set('X-Tenant-Host', 'localhost')
      .send(body)
      .expect(202);
    await waitForPendingRegistration(raw, body.email);
    const token = generateRegistrationToken();
    const { count } = await raw.pendingRegistration.updateMany({
      where: { email: body.email },
      data: { tokenHash: hashRegistrationToken(token) },
    });
    expect(count).toBe(1);
    return { token };
  }

  const confirm = (token: string) =>
    api()
      .post('/api/v1/auth/register/verify')
      .send({ token, password: PASSWORD });

  const pendingWith = (token: string) =>
    raw.pendingRegistration.count({
      where: { tokenHash: hashRegistrationToken(token) },
    });

  it('otra clínica toma el subdominio entre la petición y la confirmación: 409 en español, sin crear clínica, usuario ni membresía', async () => {
    const subdomain = newSubdomain('tomado');
    const late = owner('tarde', subdomain);
    const { token } = await requestLink(late);

    // Entre medias, otra persona pide y confirma la MISMA dirección.
    const first = await registerVerified(app, owner('primera', subdomain));
    const tenantsBefore = await raw.tenant.findMany({
      where: { subdomain },
      select: { id: true },
    });
    expect(tenantsBefore).toEqual([{ id: first.body.tenantId }]);

    const res = await confirm(token);

    expect(res.status).toBe(409);
    expect((res.body as { message: string }).message).toBe(
      SUBDOMAIN_TAKEN_WHILE_CONFIRMING,
    );
    // Sin clínica nueva: la única con ese subdominio es la de la primera, con
    // su única membresía (la de su dueña).
    expect(
      await raw.tenant.findMany({ where: { subdomain }, select: { id: true } }),
    ).toEqual(tenantsBefore);
    expect(
      await raw.clinicMembership.findMany({
        where: { tenantId: first.body.tenantId },
        select: { userId: true },
      }),
    ).toEqual([{ userId: first.body.userId }]);
    // Ni usuario ni membresía para quien llegó tarde.
    expect(await raw.user.count({ where: { email: late.email } })).toBe(0);
    expect(
      await raw.clinicMembership.count({
        where: { user: { email: late.email } },
      }),
    ).toBe(0);
    // DX-195-bis: el 409 es definitivo, así que consume el pendiente (ni email
    // ni hash de la contraseña se quedan hasta la purga); reintentar el
    // enlace da el 404 de enlace usado.
    expect(await pendingWith(token)).toBe(0);
    expect(
      await raw.pendingRegistration.count({ where: { email: late.email } }),
    ).toBe(0);
    const again = await confirm(token);
    expect(again.status).toBe(404);
    expect((again.body as { message: string }).message).toBe(
      REGISTRATION_LINK_INVALID,
    );
    expect(await raw.user.count({ where: { email: late.email } })).toBe(0);

    // Y puede volver a registrarse en el acto con otro subdominio, sin
    // esperar al enfriamiento (DX-144): el pendiente viejo ya no lo bloquea.
    const other = newSubdomain('otro');
    const { token: retry } = await requestLink({ ...late, subdomain: other });
    const created = await confirm(retry);
    expect(created.status).toBe(201);
    expect(await raw.tenant.count({ where: { subdomain: other } })).toBe(1);
  });

  it('dos confirmaciones simultáneas del mismo enlace: una clínica, un 201 y un 404 REGISTRATION_LINK_INVALID', async () => {
    const subdomain = newSubdomain('doble');
    const body = owner('doble', subdomain);
    const { token } = await requestLink(body);

    // Barrera en consumePending: las dos confirmaciones pasan todas las
    // comprobaciones con el enlace vigente y abren la transacción del alta
    // antes de que ninguna borre el pendiente. Así la carrera se decide donde
    // importa (el DELETE del pendiente, con su candado de fila), no antes.
    const pending = app.get<RegistrationRepository>(REGISTRATION_REPOSITORY, {
      strict: false,
    });
    const consumeReal = pending.consumePending.bind(pending);
    const release = deferred();
    const consumed: boolean[] = [];
    let arrived = 0;
    jest
      .spyOn(pending, 'consumePending')
      .mockImplementation(async (id, tokenHash, tx) => {
        arrived += 1;
        await release.promise;
        const won = await consumeReal(id, tokenHash, tx);
        consumed.push(won);
        return won;
      });

    const both = Promise.all([
      confirm(token).then((r) => r),
      confirm(token).then((r) => r),
    ]);
    await waitFor(
      () => arrived >= 2,
      'las dos confirmaciones llegan a consumir el pendiente',
      { timeoutMs: 15_000 },
    );
    release.resolve();
    const responses = await both;

    expect(responses.map((r) => r.status).sort()).toEqual([201, 404]);
    const ok = responses.find((r) => r.status === 201)!;
    const lost = responses.find((r) => r.status === 404)!;
    expect((lost.body as { message: string }).message).toBe(
      REGISTRATION_LINK_INVALID,
    );
    const created = ok.body as { tenantId: string; userId: string };
    expect(
      await raw.tenant.findMany({ where: { subdomain }, select: { id: true } }),
    ).toEqual([{ id: created.tenantId }]);
    expect(
      await raw.user.findMany({
        where: { email: body.email },
        select: { id: true },
      }),
    ).toEqual([{ id: created.userId }]);
    expect(
      await raw.clinicMembership.count({
        where: { tenantId: created.tenantId },
      }),
    ).toBe(1);
    expect(await pendingWith(token)).toBe(0);
    // Las dos llegaron al alta: la carrera la decidió consumePending.
    expect(consumed.sort()).toEqual([false, true]);
  });
});
