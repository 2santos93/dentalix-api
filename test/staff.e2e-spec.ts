import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PasswordService } from '../src/shared/crypto/password.service';
import { hostFor } from './support/tenant-host';
import { registerVerified } from './support/register-verified';
import { resetDatabase } from './support/e2e-fixtures';
import {
  REGIONAL_CARACAS_FIXTURE,
  registerBody as clinicRegisterBody,
} from './support/location-fixtures';
import { createAppValidationPipe } from '../src/shared/validation/app-validation-pipe';

// `raw` es una conexión de ADMINISTRACIÓN exclusiva para seed/cleanup — usa
// DIRECT_URL (rol owner `dentalix`, superuser) porque, con RLS aplicado, una
// conexión sin contexto de tenant (rol dentalix_app vía DATABASE_URL) ve 0
// filas y no podría sembrar/limpiar datos ajenos al tenant. Mismo patrón que
// appointments.e2e-spec.ts / role-matrix.e2e-spec.ts.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const passwordService = new PasswordService();
const SEEDED_PASSWORD = 'S3cret!!';

interface RegisterResponseBody {
  tenantId: string;
  userId: string;
}

interface LoginResponseBody {
  accessToken: string;
  refreshToken: string;
}

interface StaffMemberResponseBody {
  userId: string;
  fullName: string;
  email: string;
  role: ClinicRole;
}

async function registerAndLogin(
  app: INestApplication<App>,
  opts: { clinicName: string; subdomain: string; email: string },
): Promise<{
  tenantId: string;
  userId: string;
  accessToken: string;
  subdomain: string;
}> {
  const register = await registerVerified(
    app,
    clinicRegisterBody(REGIONAL_CARACAS_FIXTURE, {
      clinicName: opts.clinicName,
      subdomain: opts.subdomain,
      email: opts.email,
      password: SEEDED_PASSWORD,
      fullName: 'Dr. Owner',
    }),
  );
  const registerBody = register.body as RegisterResponseBody;

  const login = await request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .set('X-Tenant-Host', hostFor(opts.subdomain))
    .send({
      email: opts.email,
      password: SEEDED_PASSWORD,
    })
    .expect(201);
  const loginBody = login.body as LoginResponseBody;

  return {
    tenantId: registerBody.tenantId,
    userId: registerBody.userId,
    accessToken: loginBody.accessToken,
    subdomain: opts.subdomain,
  };
}

// Siembra un usuario con contraseña hasheada igual que el registro, más su
// membresía en la clínica (tenant) dada, con el rol pedido. Usa el cliente
// `raw` (DIRECT_URL, superuser) porque bypassa RLS -- se usa aquí solo para
// sembrar un segundo actor ADMIN que luego se degrada (ver step 4a más abajo)
// para poder probar la regla de "último admin" sin confundirla con la de "no
// puedes desactivarte a ti mismo" (mismo patrón de seed que
// appointments.e2e-spec.ts / role-matrix.e2e-spec.ts).
async function seedRoledMember(
  tenantId: string,
  email: string,
  role: ClinicRole,
  fullName: string,
): Promise<{ userId: string }> {
  const passwordHash = await passwordService.hash(SEEDED_PASSWORD);
  const user = await raw.user.create({
    data: {
      email,
      passwordHash,
      fullName,
      emailVerifiedAt: new Date(),
    },
    select: { id: true },
  });
  await raw.clinicMembership.create({
    data: { tenantId, userId: user.id, role },
  });
  return { userId: user.id };
}

async function loginAs(
  app: INestApplication<App>,
  opts: { subdomain: string; email: string; password?: string },
): Promise<LoginResponseBody> {
  const login = await request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .set('X-Tenant-Host', hostFor(opts.subdomain))
    .send({
      email: opts.email,
      password: opts.password ?? SEEDED_PASSWORD,
    })
    .expect(201);
  return login.body as LoginResponseBody;
}

describe('Staff (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(createAppValidationPipe());
    await app.init();
    await app.listen(0, '127.0.0.1');
    await resetDatabase(raw);
  });

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  it('PATCH /staff sets and clears professionalSpecialty, rejects 81 characters (400) and a DENTIST cannot set it (403)', async () => {
    const clinic = await registerAndLogin(app, {
      clinicName: 'Clinica Staff Esp',
      subdomain: 'clinica-staff-esp',
      email: 'owner@clinica-staff-esp.com',
    });
    const dentist = await seedRoledMember(
      clinic.tenantId,
      'dentist@clinica-staff-esp.com',
      ClinicRole.DENTIST,
      'Dentist Esp',
    );
    const dentistToken = (
      await loginAs(app, {
        subdomain: 'clinica-staff-esp',
        email: 'dentist@clinica-staff-esp.com',
      })
    ).accessToken;
    const patch = (token: string, body: object) =>
      request(app.getHttpServer())
        .patch(`/api/v1/staff/${dentist.userId}`)
        .set('X-Tenant-Host', hostFor(clinic.subdomain))
        .set('Authorization', `Bearer ${token}`)
        .send(body);

    const set = await patch(clinic.accessToken, {
      professionalSpecialty: '  Ortodoncia  ',
    }).expect(200);
    expect(
      (set.body as { professionalSpecialty: string | null })
        .professionalSpecialty,
    ).toBe('Ortodoncia');
    const detail = await request(app.getHttpServer())
      .get(`/api/v1/staff/${dentist.userId}`)
      .set('X-Tenant-Host', hostFor(clinic.subdomain))
      .set('Authorization', `Bearer ${clinic.accessToken}`)
      .expect(200);
    expect(
      (detail.body as { professionalSpecialty: string | null })
        .professionalSpecialty,
    ).toBe('Ortodoncia');

    const cleared = await patch(clinic.accessToken, {
      professionalSpecialty: '',
    }).expect(200);
    expect(
      (cleared.body as { professionalSpecialty: string | null })
        .professionalSpecialty,
    ).toBeNull();

    const afterClear = await request(app.getHttpServer())
      .get(`/api/v1/staff/${dentist.userId}`)
      .set('X-Tenant-Host', hostFor(clinic.subdomain))
      .set('Authorization', `Bearer ${clinic.accessToken}`)
      .expect(200);
    expect(
      (afterClear.body as { professionalSpecialty: string | null })
        .professionalSpecialty,
    ).toBeNull();

    await patch(clinic.accessToken, {
      professionalSpecialty: 'Ortodoncia',
    }).expect(200);
    const blank = await patch(clinic.accessToken, {
      professionalSpecialty: '   ',
    }).expect(200);
    expect(
      (blank.body as { professionalSpecialty: string | null })
        .professionalSpecialty,
    ).toBeNull();

    await patch(clinic.accessToken, {
      professionalSpecialty: 'x'.repeat(81),
    }).expect(400);
    await patch(dentistToken, { professionalSpecialty: 'Endodoncia' }).expect(
      403,
    );
  });

  it('SEC-015: PATCH fija el nombre visible solo en esta clínica; la otra clínica y /me siguen con el de la cuenta', async () => {
    const a = await registerAndLogin(app, {
      clinicName: 'Clinica Nombre A',
      subdomain: 'clinica-sec015-a',
      email: 'owner@clinica-sec015-a.com',
    });
    const b = await registerAndLogin(app, {
      clinicName: 'Clinica Nombre B',
      subdomain: 'clinica-sec015-b',
      email: 'owner@clinica-sec015-b.com',
    });
    const email = 'dra.rondon@sec015.com';
    const shared = await seedRoledMember(
      a.tenantId,
      email,
      ClinicRole.DENTIST,
      'Dra. María Rondón',
    );
    await raw.clinicMembership.create({
      data: {
        tenantId: b.tenantId,
        userId: shared.userId,
        role: ClinicRole.DENTIST,
      },
    });
    const as = (clinic: { subdomain: string; accessToken: string }) => ({
      get: (path: string) =>
        request(app.getHttpServer())
          .get(`/api/v1${path}`)
          .set('X-Tenant-Host', hostFor(clinic.subdomain))
          .set('Authorization', `Bearer ${clinic.accessToken}`),
      patch: (path: string, body: object) =>
        request(app.getHttpServer())
          .patch(`/api/v1${path}`)
          .set('X-Tenant-Host', hostFor(clinic.subdomain))
          .set('Authorization', `Bearer ${clinic.accessToken}`)
          .send(body),
    });
    type Named = {
      fullName: string;
      displayName?: string | null;
      accountName?: string;
    };
    /** Nombre en el perfil, en GET /staff y en el directorio. */
    const namesFrom = async (clinic: {
      subdomain: string;
      accessToken: string;
    }) => {
      const detail = (
        await as(clinic).get(`/staff/${shared.userId}`).expect(200)
      ).body as Named;
      const list = (await as(clinic).get('/staff').expect(200))
        .body as (Named & {
        userId: string;
      })[];
      const directory = (await as(clinic).get('/staff/directory').expect(200))
        .body as { items: (Named & { id: string })[] };
      return [
        detail.fullName,
        list.find((m) => m.userId === shared.userId)?.fullName,
        directory.items.find((e) => e.id === shared.userId)?.fullName,
      ];
    };

    // Contrato nuevo: displayName, recortado; responde el efectivo y el de la cuenta.
    const set = await as(a)
      .patch(`/staff/${shared.userId}`, {
        displayName: '  Dra. Rondón (Caracas)  ',
      })
      .expect(200);
    expect(set.body as Named).toMatchObject({
      fullName: 'Dra. Rondón (Caracas)',
      displayName: 'Dra. Rondón (Caracas)',
      accountName: 'Dra. María Rondón',
    });
    expect(await namesFrom(a)).toEqual(Array(3).fill('Dra. Rondón (Caracas)'));
    expect(await namesFrom(b)).toEqual(Array(3).fill('Dra. María Rondón'));
    const user = await raw.user.findUniqueOrThrow({
      where: { id: shared.userId },
      select: { fullName: true },
    });
    expect(user.fullName).toBe('Dra. María Rondón');

    // Alias obsoleto: fullName fija el visible, nunca el de la cuenta.
    await as(a)
      .patch(`/staff/${shared.userId}`, { fullName: 'NO CONTRATAR' })
      .expect(200);
    expect(await namesFrom(b)).toEqual(Array(3).fill('Dra. María Rondón'));
    const sharedLogin = await loginAs(app, { subdomain: b.subdomain, email });
    const me = await request(app.getHttpServer())
      .get('/api/v1/me')
      .set('X-Tenant-Host', hostFor(b.subdomain))
      .set('Authorization', `Bearer ${sharedLogin.accessToken}`)
      .expect(200);
    expect((me.body as { fullName: string }).fullName).toBe(
      'Dra. María Rondón',
    );

    // Los dos a la vez, o 1 carácter tras recortar: 400. Más de 120: 400.
    await as(a)
      .patch(`/staff/${shared.userId}`, { displayName: 'X1', fullName: 'X2' })
      .expect(400);
    await as(a)
      .patch(`/staff/${shared.userId}`, { displayName: ' A ' })
      .expect(400);
    await as(a)
      .patch(`/staff/${shared.userId}`, { displayName: 'x'.repeat(121) })
      .expect(400);

    // null lo borra: A vuelve a ver el de la cuenta.
    const cleared = await as(a)
      .patch(`/staff/${shared.userId}`, { displayName: null })
      .expect(200);
    expect(cleared.body as Named).toMatchObject({
      fullName: 'Dra. María Rondón',
      displayName: null,
    });
    expect(await namesFrom(a)).toEqual(Array(3).fill('Dra. María Rondón'));

    // El dueño de la cuenta sí cambia su nombre global desde /me.
    await request(app.getHttpServer())
      .patch('/api/v1/me')
      .set('X-Tenant-Host', hostFor(b.subdomain))
      .set('Authorization', `Bearer ${sharedLogin.accessToken}`)
      .send({ fullName: 'María Rondón Pérez' })
      .expect(200);
    expect(await namesFrom(a)).toEqual(Array(3).fill('María Rondón Pérez'));
    expect(await namesFrom(b)).toEqual(Array(3).fill('María Rondón Pérez'));
  });

  it('lists a seeded member, logs in as it, updates role, enforces write permission (403), and deactivates (409/204)', async () => {
    const subdomain = 'clinica-staff-a';
    const clinicA = await registerAndLogin(app, {
      clinicName: 'Clinica Staff A',
      subdomain,
      email: 'owner@clinica-staff-a.com',
    });

    // --- 1. Seed a DENTIST directly (invitations now own onboarding; this
    // module no longer creates staff) -> GET /staff includes it (with email)
    // -> the seeded DENTIST can log in on the clinic host.
    const dentistEmail = 'dentist@clinica-staff-a.com';
    const dentist = await seedRoledMember(
      clinicA.tenantId,
      dentistEmail,
      ClinicRole.DENTIST,
      'Seeded Dentist',
    );

    const listAfterCreate = await request(app.getHttpServer())
      .get('/api/v1/staff')
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .set('Authorization', `Bearer ${clinicA.accessToken}`)
      .expect(200);
    const listAfterCreateBody =
      listAfterCreate.body as StaffMemberResponseBody[];
    expect(
      listAfterCreateBody.find((m) => m.userId === dentist.userId),
    ).toMatchObject({
      userId: dentist.userId,
      email: dentistEmail,
      role: ClinicRole.DENTIST,
    });

    const dentistLogin = await loginAs(app, {
      subdomain,
      email: dentistEmail,
    });
    expect(dentistLogin.accessToken).toBeDefined();
    expect(dentistLogin.refreshToken).toBeDefined();
    const dentistToken = dentistLogin.accessToken;

    // --- 2. ADMIN PATCHes the DENTIST's role to ASSISTANT -> 200, role
    // updated in GET /staff.
    const patchRole = await request(app.getHttpServer())
      .patch(`/api/v1/staff/${dentist.userId}`)
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .set('Authorization', `Bearer ${clinicA.accessToken}`)
      .send({ role: ClinicRole.ASSISTANT })
      .expect(200);
    expect((patchRole.body as StaffMemberResponseBody).role).toBe(
      ClinicRole.ASSISTANT,
    );

    const listAfterPatch = await request(app.getHttpServer())
      .get('/api/v1/staff')
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .set('Authorization', `Bearer ${clinicA.accessToken}`)
      .expect(200);
    const listAfterPatchBody = listAfterPatch.body as StaffMemberResponseBody[];
    expect(
      listAfterPatchBody.find((m) => m.userId === dentist.userId),
    ).toMatchObject({ userId: dentist.userId, role: ClinicRole.ASSISTANT });

    // --- 3. A DENTIST (no write permission on /staff) PATCHes -> 403. The
    // token was issued while the actor's role was still DENTIST -- the JWT
    // carries a role snapshot from login time (RolesGuard reads it straight
    // off the JWT payload, not a fresh DB lookup), so it stays a valid
    // DENTIST-permission probe even though that same user was demoted to
    // ASSISTANT in step 2 above.
    await request(app.getHttpServer())
      .patch(`/api/v1/staff/${dentist.userId}`)
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .set('Authorization', `Bearer ${dentistToken}`)
      .send({ role: ClinicRole.RECEPTION })
      .expect(403);

    // --- 4a. DELETE the last ADMIN -> 409. With OWNER gone, STAFF_WRITE_ROLES
    // is ADMIN-only, so exercising "cannot deactivate the last admin" with an
    // actor different from the target (i.e. NOT tripping the "cannot
    // deactivate yourself" check, which runs first) needs a bit of setup:
    // seed a second ADMIN, log it in (JWT role claim: ADMIN), then have
    // clinicA legitimately PATCH that second admin's role down to DENTIST.
    // That leaves clinicA as the sole ACTIVE admin in the DB, while the
    // second admin's already-issued JWT still claims role ADMIN -- the
    // RolesGuard reads the role straight off the JWT, not a fresh DB lookup
    // (same snapshot behaviour exploited by the DENTIST-token probe in step 3
    // above), so that stale token still clears STAFF_WRITE_ROLES and can
    // attempt to deactivate clinicA as a genuinely different actor.
    const secondAdminEmail = 'admin2@clinica-staff-a.com';
    const secondAdmin = await seedRoledMember(
      clinicA.tenantId,
      secondAdminEmail,
      ClinicRole.ADMIN,
      'Seeded Admin',
    );
    const secondAdminLogin = await loginAs(app, {
      subdomain,
      email: secondAdminEmail,
    });

    await request(app.getHttpServer())
      .patch(`/api/v1/staff/${secondAdmin.userId}`)
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .set('Authorization', `Bearer ${clinicA.accessToken}`)
      .send({ role: ClinicRole.DENTIST })
      .expect(200);

    await request(app.getHttpServer())
      .delete(`/api/v1/staff/${clinicA.userId}`)
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .set('Authorization', `Bearer ${secondAdminLogin.accessToken}`)
      .expect(409);

    // Sole ADMIN is still listed (delete above must not have taken effect).
    const listAfterFailedDelete = await request(app.getHttpServer())
      .get('/api/v1/staff')
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .set('Authorization', `Bearer ${clinicA.accessToken}`)
      .expect(200);
    expect(
      (listAfterFailedDelete.body as StaffMemberResponseBody[]).some(
        (m) => m.userId === clinicA.userId && m.role === ClinicRole.ADMIN,
      ),
    ).toBe(true);

    // --- 4b. DELETE a normal member (the demoted second admin, now DENTIST)
    // -> 204, and it disappears from GET /staff.
    await request(app.getHttpServer())
      .delete(`/api/v1/staff/${secondAdmin.userId}`)
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .set('Authorization', `Bearer ${clinicA.accessToken}`)
      .expect(204);

    const listAfterDelete = await request(app.getHttpServer())
      .get('/api/v1/staff')
      .set('X-Tenant-Host', hostFor(clinicA.subdomain))
      .set('Authorization', `Bearer ${clinicA.accessToken}`)
      .expect(200);
    expect(
      (listAfterDelete.body as StaffMemberResponseBody[]).find(
        (m) => m.userId === secondAdmin.userId,
      ),
    ).toBeUndefined();
  });
});
