import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { applySecurity } from '../src/shared/security/apply-security';
import {
  RATE_LIMIT_CONFIG,
  RateLimitConfig,
} from '../src/shared/security/rate-limit.config';
import { tooManyRequestsException } from '../src/shared/security/too-many-requests';
import {
  SecuritySettings,
  loadSecuritySettings,
} from '../src/shared/security/security-settings';
import { createAppValidationPipe } from '../src/shared/validation/app-validation-pipe';

// Las demás suites e2e corren con límites altísimos (test/setup-e2e.ts) porque
// hacen decenas de logins desde 127.0.0.1. Aquí se FUERZAN límites bajos
// sustituyendo el proveedor de configuración, para demostrar el 429 real.
const LOW_LIMITS: RateLimitConfig = {
  global: { limit: 1000, ttlMs: 60_000 },
  auth: { limit: 8, ttlMs: 60_000 },
  'subdomain-check': { limit: 3, ttlMs: 60_000 },
  'login-burst': { limit: 3, ttlMs: 60_000 },
  invitation: { limit: 2, ttlMs: 60_000 },
  password: { limit: 2, ttlMs: 60_000 },
  confirmation: { limit: 2, ttlMs: 60_000 },
  refresh: { limit: 4, ttlMs: 60_000 },
  'invitation-email': { limit: 2, ttlMs: 60_000 },
  'password-reset': { limit: 2, ttlMs: 60_000 },
  'public-files': { limit: 2, ttlMs: 60_000 },
  'direct-upload': { limit: 2, ttlMs: 60_000 },
  'patient-import': { limit: 2, ttlMs: 60_000 },
  'exchange-rates': { limit: 2, ttlMs: 60_000 },
  'exchange-header': { limit: 2, ttlMs: 60_000 },
  'caller-lookup': { limit: 2, ttlMs: 60_000 },
  anamnesis: { limit: 4, ttlMs: 60_000 },
  'anamnesis-token': { limit: 2, ttlMs: 60_000 },
  signature: { limit: 4, ttlMs: 60_000 },
  'signature-token': { limit: 2, ttlMs: 60_000 },
  'slot-offer': { limit: 4, ttlMs: 60_000 },
  'slot-token': { limit: 2, ttlMs: 60_000 },
  'copy-link': { limit: 4, ttlMs: 60_000 },
  'copy-token': { limit: 2, ttlMs: 60_000 },
  'payment-link': { limit: 4, ttlMs: 60_000 },
  'payment-link-token': { limit: 2, ttlMs: 60_000 },
  'patient-access': { limit: 4, ttlMs: 60_000 },
  'patient-access-token': { limit: 2, ttlMs: 60_000 },
  'patient-access-accept': { limit: 2, ttlMs: 60_000 },
  'prescription-verify': { limit: 2, ttlMs: 60_000 },
  'branding-host': { limit: 4, ttlMs: 60_000 },
  'branding-miss': { limit: 4, ttlMs: 60_000 },
  'online-booking': { limit: 4, ttlMs: 60_000 },
  'online-booking-write': { limit: 2, ttlMs: 60_000 },
  'appointment-series': { limit: 2, ttlMs: 60_000 },
  'recall-batch': { limit: 2, ttlMs: 60_000 },
  'bank-statement': { limit: 2, ttlMs: 60_000 },
  'waiting-room': { limit: 4, ttlMs: 60_000 },
  'waiting-room-token': { limit: 2, ttlMs: 60_000 },
  'check-in': { limit: 3, ttlMs: 60_000 },
  'clinic-export': { limit: 2, ttlMs: 60_000 },
  'whatsapp-webhook': { limit: 2, ttlMs: 60_000 },
  'public-api': { limit: 2, ttlMs: 60_000 },
  'public-api-key': { limit: 2, ttlMs: 60_000 },
};

// JWT con `sub` pero sin firma válida: JwtAuthGuard lo rechaza (401), pero el
// limitador de me/password solo lo decodifica para separar baldes por usuario.
const fakeBearer = (sub: string): string =>
  'Bearer ' +
  [
    Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
    Buffer.from(JSON.stringify({ sub })).toString('base64url'),
    'firma-invalida',
  ].join('.');

async function buildApp(
  limits: RateLimitConfig,
  settings: Partial<SecuritySettings> = {},
): Promise<INestApplication<App>> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(RATE_LIMIT_CONFIG)
    .useValue(limits)
    .compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>();
  applySecurity(app, {
    ...loadSecuritySettings((k) => process.env[k]),
    ...settings,
  });
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(createAppValidationPipe());
  await app.init();
  await app.listen(0, '127.0.0.1');
  return app;
}

const login = (app: INestApplication<App>, email: string, xff?: string) => {
  const req = request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .send({ email, password: 'Wrong-pass-1' });
  return xff ? req.set('X-Forwarded-For', xff) : req;
};

function expectTooMany(res: request.Response): void {
  expect(res.status).toBe(429);
  const retryAfter = Number(res.headers['retry-after']);
  expect(Number.isInteger(retryAfter)).toBe(true);
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(60);
  expect(res.body).toEqual(tooManyRequestsException(retryAfter).getResponse());
  // Solo Retry-After: sin las cabeceras X-RateLimit-* / Retry-After-<nombre>
  // de la librería (setHeaders: false).
  const extra = Object.keys(res.headers).filter(
    (h) => h.startsWith('x-ratelimit') || h.startsWith('retry-after-'),
  );
  expect(extra).toEqual([]);
}

describe('Rate limiting (e2e)', () => {
  describe('sin proxy de confianza (TRUST_PROXY=false)', () => {
    let app: INestApplication<App>;

    beforeAll(async () => {
      app = await buildApp(LOW_LIMITS, { trustProxyHops: 0 });
    });

    afterAll(async () => {
      await app.close();
    });

    it('POST auth/login: login-burst corta la avalancha por IP con 429 y Retry-After', async () => {
      // DX-048: solo frena avalanchas (cada intento paga argon2). La fuerza
      // bruta por cuenta/IP la corta el bloqueo por FALLOS de la BD
      // (test/login-lockout.e2e-spec.ts).
      for (let i = 0; i < LOW_LIMITS['login-burst'].limit; i++) {
        const res = await login(app, `burst${i}@sonrisa.com`);
        expect(res.status).toBe(401);
      }
      expectTooMany(await login(app, 'victim@sonrisa.com'));
    });

    it('rotar X-Forwarded-For no evade el límite si no hay proxy de confianza', async () => {
      expectTooMany(await login(app, 'victim@sonrisa.com', '203.0.113.9'));
    });

    it('POST auth/register: 429 tras el límite por IP', async () => {
      for (let i = 0; i < LOW_LIMITS.auth.limit; i++) {
        const res = await request(app.getHttpServer())
          .post('/api/v1/auth/register')
          .send({});
        expect(res.status).toBe(400);
      }
      expectTooMany(
        await request(app.getHttpServer())
          .post('/api/v1/auth/register')
          .send({}),
      );
    });

    it('POST auth/register/verify (DX-131): 429 y Retry-After tras el límite `auth` por IP, en su propio balde', async () => {
      // El balde de register ya está agotado (test anterior): verify cuenta
      // aparte (un balde por ruta) y corta en su propio límite.
      const verify = () =>
        request(app.getHttpServer())
          .post('/api/v1/auth/register/verify')
          .send({});
      for (let i = 0; i < LOW_LIMITS.auth.limit; i++) {
        expect((await verify()).status).toBe(400);
      }
      expectTooMany(await verify());
    });

    it('GET public/subdomains/:slug/availability: política propia `subdomain-check`, 429 por IP', async () => {
      for (const slug of ['libre-uno', 'libre-dos', 'libre-tres']) {
        await request(app.getHttpServer())
          .get(`/api/v1/public/subdomains/${slug}/availability`)
          .expect(200);
      }
      // Cambiar de dirección no abre otro balde: barrer direcciones choca.
      expectTooMany(
        await request(app.getHttpServer()).get(
          '/api/v1/public/subdomains/libre-cuatro/availability',
        ),
      );
    });

    it('POST auth/refresh: política propia `refresh` y 429 tras su límite', async () => {
      // DX-062: el refresh no usa la política `auth` sino la suya (holgada en
      // producción, porque la web renueva en cada carga de página).
      for (let i = 0; i < LOW_LIMITS.refresh.limit; i++) {
        const res = await request(app.getHttpServer())
          .post('/api/v1/auth/refresh')
          .send({ refreshToken: 'nope' });
        expect(res.status).toBe(401);
      }
      expectTooMany(
        await request(app.getHttpServer())
          .post('/api/v1/auth/refresh')
          .send({ refreshToken: 'nope' }),
      );
    });

    it('GET public/invitations/:token: enumerar tokens choca con el límite por IP', async () => {
      for (let i = 0; i < LOW_LIMITS.invitation.limit; i++) {
        const res = await request(app.getHttpServer()).get(
          `/api/v1/public/invitations/guess-${i}`,
        );
        expect(res.status).not.toBe(429);
      }
      expectTooMany(
        await request(app.getHttpServer()).get(
          '/api/v1/public/invitations/guess-next',
        ),
      );
    });

    it('POST public/invitations/:token/accept: 429 tras el límite por IP', async () => {
      const accept = (token: string) =>
        request(app.getHttpServer())
          .post(`/api/v1/public/invitations/${token}/accept`)
          .send({ password: 'S3cret!!-long' });
      for (let i = 0; i < LOW_LIMITS.invitation.limit; i++) {
        expect((await accept(`guess-${i}`)).status).not.toBe(429);
      }
      expectTooMany(await accept('guess-next'));
    });

    it('GET y POST public/appointment-confirmations/:token: 429 tras el límite por IP (balde por ruta)', async () => {
      const view = (token: string) =>
        request(app.getHttpServer()).get(
          `/api/v1/public/appointment-confirmations/${token}`,
        );
      const respond = (token: string) =>
        request(app.getHttpServer())
          .post(`/api/v1/public/appointment-confirmations/${token}`)
          .send({ action: 'confirm' });
      for (let i = 0; i < LOW_LIMITS.confirmation.limit; i++) {
        expect((await view(`guess-${i}`)).status).not.toBe(429);
      }
      expectTooMany(await view('guess-next'));
      for (let i = 0; i < LOW_LIMITS.confirmation.limit; i++) {
        expect((await respond(`guess-${i}`)).status).not.toBe(429);
      }
      expectTooMany(await respond('guess-next'));
    });

    it('public/medical-history/:token (DX-099): 429 por token y por IP (balde por ruta)', async () => {
      const view = (token: string) =>
        request(app.getHttpServer()).get(
          `/api/v1/public/medical-history/${token}`,
        );
      const tokenA = 'A'.repeat(43);
      // Por token: el mismo enlace admite 2 y el tercero es 429…
      for (let i = 0; i < LOW_LIMITS['anamnesis-token'].limit; i++) {
        expect((await view(tokenA)).status).not.toBe(429);
      }
      expectTooMany(await view(tokenA));
      // …pero otro token (misma IP) sigue pasando hasta el tope por IP (4).
      expect((await view('B'.repeat(43))).status).not.toBe(429);
      expectTooMany(await view('C'.repeat(43)));
      // El POST tiene su propio balde.
      const submit = await request(app.getHttpServer())
        .post(`/api/v1/public/medical-history/${tokenA}`)
        .send({});
      expect(submit.status).not.toBe(429);
    });

    it('public/sign/:token (DX-243): 429 por token y por IP (balde por ruta)', async () => {
      const view = (token: string) =>
        request(app.getHttpServer()).get(`/api/v1/public/sign/${token}`);
      const tokenA = 'D'.repeat(43);
      // Por token: el mismo enlace admite 2 y el tercero es 429…
      for (let i = 0; i < LOW_LIMITS['signature-token'].limit; i++) {
        expect((await view(tokenA)).status).not.toBe(429);
      }
      expectTooMany(await view(tokenA));
      // …pero otro token (misma IP) sigue pasando hasta el tope por IP (4).
      expect((await view('E'.repeat(43))).status).not.toBe(429);
      expectTooMany(await view('F'.repeat(43)));
      // Verificar el código tiene su propio balde.
      const verify = await request(app.getHttpServer())
        .post(`/api/v1/public/sign/${tokenA}/verify`)
        .send({ code: '000000' });
      expect(verify.status).not.toBe(429);
    });

    it('public/waiting-room/:token (DX-588): 429 por token y por IP', async () => {
      const view = (token: string) =>
        request(app.getHttpServer()).get(
          `/api/v1/public/waiting-room/${token}`,
        );
      const tokenA = 'W'.repeat(43);
      // Por token: la misma pantalla admite 2 y la tercera es 429…
      for (let i = 0; i < LOW_LIMITS['waiting-room-token'].limit; i++) {
        expect((await view(tokenA)).status).not.toBe(429);
      }
      expectTooMany(await view(tokenA));
      // …pero otro token (misma IP) sigue pasando hasta el tope por IP (4).
      expect((await view('X'.repeat(43))).status).not.toBe(429);
      expectTooMany(await view('Y'.repeat(43)));
    });

    it('public/check-in/:token (DX-265): 429 por IP, un balde por ruta', async () => {
      const identify = (token: string) =>
        request(app.getHttpServer())
          .post(`/api/v1/public/check-in/${token}`)
          .send({ documentNumber: 'V-12345678', birthDate: '1990-01-01' });
      // Por IP: 3 y la cuarta es 429, cambie o no el token…
      for (let i = 0; i < LOW_LIMITS['check-in'].limit; i++) {
        expect((await identify(`${'C'.repeat(42)}${i}`)).status).not.toBe(429);
      }
      expectTooMany(await identify('D'.repeat(43)));
      // …y ver la sede del QR tiene su propio balde.
      const view = await request(app.getHttpServer()).get(
        `/api/v1/public/check-in/${'D'.repeat(43)}`,
      );
      expect(view.status).not.toBe(429);
    });

    it('public/patient-access/:token/verify (DX-101): 429 por token y por IP (balde por ruta)', async () => {
      const verify = (token: string) =>
        request(app.getHttpServer())
          .post(`/api/v1/public/patient-access/${token}/verify`)
          .send({ birthDate: '1990-01-01' });
      const tokenA = 'P'.repeat(43);
      // Por token: el mismo enlace admite 2 y el tercero es 429…
      for (let i = 0; i < LOW_LIMITS['patient-access-token'].limit; i++) {
        expect((await verify(tokenA)).status).toBe(400);
      }
      expectTooMany(await verify(tokenA));
      // …pero otro token (misma IP) sigue pasando hasta el tope por IP (4).
      expect((await verify('Q'.repeat(43))).status).toBe(400);
      expectTooMany(await verify('R'.repeat(43)));
      // Las rutas con sesión tienen su propio balde (por IP): 401 sin cookie.
      const me = await request(app.getHttpServer()).get(
        '/api/v1/public/patient-access/me',
      );
      expect(me.status).toBe(401);
    });

    it('public/patient-access/me/plans/:planId/accept (DX-101-bis): 429 por sesión (cookie), otra sesión sigue', async () => {
      const accept = (session: string) =>
        request(app.getHttpServer())
          .post(
            '/api/v1/public/patient-access/me/plans/7a1c2e3f-4b5d-4e6f-8a9b-0c1d2e3f4a5b/accept',
          )
          .set('Cookie', `dentalix_pa=${session}`)
          .send({});
      // La cookie no es válida (401 en el guard), pero el limitador va antes
      // y cuenta por su valor: la misma sesión admite 2 y la tercera es 429…
      for (let i = 0; i < LOW_LIMITS['patient-access-accept'].limit; i++) {
        expect((await accept('sesion-a')).status).toBe(401);
      }
      expectTooMany(await accept('sesion-a'));
      // …y otra sesión (misma IP) sigue pasando.
      expect((await accept('sesion-b')).status).toBe(401);
    });

    it('public/booking (DX-016): 429 por IP en lecturas y escrituras (balde por ruta)', async () => {
      const config = () =>
        request(app.getHttpServer()).get('/api/v1/public/booking');
      for (let i = 0; i < LOW_LIMITS['online-booking'].limit; i++) {
        expect((await config()).status).not.toBe(429);
      }
      expectTooMany(await config());
      const code = () =>
        request(app.getHttpServer())
          .post('/api/v1/public/booking/verification')
          .send({});
      for (let i = 0; i < LOW_LIMITS['online-booking-write'].limit; i++) {
        expect((await code()).status).not.toBe(429);
      }
      expectTooMany(await code());
      // Reservar tiene su propio balde.
      const book = await request(app.getHttpServer())
        .post('/api/v1/public/booking')
        .send({});
      expect(book.status).not.toBe(429);
    });

    it('recuperar la contraseña (DX-010): 429 por IP en pedir, comprobar y restablecer (balde por ruta)', async () => {
      const post = (path: string, body: object) => () =>
        request(app.getHttpServer()).post(`/api/v1/auth/${path}`).send(body);
      const routes = [
        post('forgot-password', { email: 'nadie@example.com' }),
        post('reset-password/check', { token: 'x'.repeat(43) }),
        post('reset-password', {
          token: 'x'.repeat(43),
          password: 'Clave-2026!',
        }),
      ];
      for (const call of routes) {
        for (let i = 0; i < LOW_LIMITS['password-reset'].limit; i++) {
          expect((await call()).status).not.toBe(429);
        }
        expectTooMany(await call());
      }
    });

    it('POST me/password: 429 por IP+usuario (se aplica antes del JWT)', async () => {
      const change = (sub: string) =>
        request(app.getHttpServer())
          .post('/api/v1/me/password')
          .set('Authorization', fakeBearer(sub))
          .send({ currentPassword: 'a', newPassword: 'b' });
      for (let i = 0; i < LOW_LIMITS.password.limit; i++) {
        expect((await change('user-1')).status).toBe(401);
      }
      expectTooMany(await change('user-1'));
      // Otro usuario de la misma clínica (misma IP por NAT) no queda bloqueado.
      expect((await change('user-2')).status).toBe(401);
    });

    it('invitar y reenviar: 429 por clínica+usuario, no por IP (DX-088)', async () => {
      const bearer = (sub: string, tenantId: string): string =>
        'Bearer ' +
        [
          Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
          Buffer.from(JSON.stringify({ sub, tenantId })).toString('base64url'),
          'firma-invalida',
        ].join('.');
      const invite = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .post('/api/v1/staff/invitations')
          .set('Authorization', bearer(sub, tenantId))
          .send({ fullName: 'Ana', email: 'ana@x.co', role: 'ASSISTANT' });
      const resend = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .post(
            '/api/v1/staff/invitations/00000000-0000-4000-8000-000000000000/resend',
          )
          .set('Authorization', bearer(sub, tenantId));
      for (let i = 0; i < LOW_LIMITS['invitation-email'].limit; i++) {
        expect((await invite('admin-1', 'clinica-1')).status).toBe(401);
      }
      expectTooMany(await invite('admin-1', 'clinica-1'));
      // Mismo usuario en otra clínica, u otro ADMIN de la clínica: su balde.
      expect((await invite('admin-1', 'clinica-2')).status).toBe(401);
      expect((await invite('admin-2', 'clinica-1')).status).toBe(401);
      // Reenviar tiene su propio balde (por ruta) con la misma política.
      for (let i = 0; i < LOW_LIMITS['invitation-email'].limit; i++) {
        expect((await resend('admin-1', 'clinica-1')).status).toBe(401);
      }
      expectTooMany(await resend('admin-1', 'clinica-1'));
    });

    it('DX-259: pedir la subida directa (upload-url): 429 por clínica+usuario, no por IP', async () => {
      const bearer = (sub: string, tenantId: string): string =>
        'Bearer ' +
        [
          Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
          Buffer.from(JSON.stringify({ sub, tenantId })).toString('base64url'),
          'firma-invalida',
        ].join('.');
      const ask = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .post(
            '/api/v1/patients/00000000-0000-4000-8000-000000000000/documents/upload-url',
          )
          .set('Authorization', bearer(sub, tenantId))
          .send({ sizeBytes: 10, sha256: 'a'.repeat(64) });
      for (let i = 0; i < LOW_LIMITS['direct-upload'].limit; i++) {
        expect((await ask('dr-1', 'clinica-1')).status).toBe(401);
      }
      expectTooMany(await ask('dr-1', 'clinica-1'));
      expect((await ask('dr-2', 'clinica-1')).status).toBe(401);
    });

    it('SEC-054: leer tasas, un balde por clínica+usuario para rates y convert', async () => {
      const bearer = (sub: string, tenantId: string): string =>
        'Bearer ' +
        [
          Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
          Buffer.from(JSON.stringify({ sub, tenantId })).toString('base64url'),
          'firma-invalida',
        ].join('.');
      const rates = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .get('/api/v1/exchange/rates?date=2026-10-01')
          .set('Authorization', bearer(sub, tenantId));
      const convert = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .get(
            '/api/v1/exchange/convert?amount=1&from=USD&to=VES&date=2026-10-01',
          )
          .set('Authorization', bearer(sub, tenantId));
      expect((await rates('rx-1', 'clinica-1')).status).toBe(401);
      expect((await convert('rx-1', 'clinica-1')).status).toBe(401);
      expectTooMany(await rates('rx-1', 'clinica-1'));
      expectTooMany(await convert('rx-1', 'clinica-1'));
      expect((await rates('rx-2', 'clinica-1')).status).toBe(401);
    });

    it('DX-584: la tasa del menú, su propio balde por clínica+usuario (no gasta el de rates)', async () => {
      const bearer = (sub: string, tenantId: string): string =>
        'Bearer ' +
        [
          Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
          Buffer.from(JSON.stringify({ sub, tenantId })).toString('base64url'),
          'firma-invalida',
        ].join('.');
      const header = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .get('/api/v1/exchange/header')
          .set('Authorization', bearer(sub, tenantId));
      const rates = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .get('/api/v1/exchange/rates?date=2026-10-01')
          .set('Authorization', bearer(sub, tenantId));
      for (let i = 0; i < LOW_LIMITS['exchange-header'].limit; i++) {
        expect((await header('hd-1', 'clinica-1')).status).toBe(401);
      }
      expectTooMany(await header('hd-1', 'clinica-1'));
      expect((await header('hd-2', 'clinica-1')).status).toBe(401);
      expect((await rates('hd-1', 'clinica-1')).status).toBe(401);
    });

    it('DX-224: «¿Quién llama?», un balde por clínica+usuario', async () => {
      const bearer = (sub: string, tenantId: string): string =>
        'Bearer ' +
        [
          Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
          Buffer.from(JSON.stringify({ sub, tenantId })).toString('base64url'),
          'firma-invalida',
        ].join('.');
      const ask = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .post('/api/v1/patients/lookup-by-phone')
          .set('Authorization', bearer(sub, tenantId))
          .send({ phone: '0412 1234567' });
      for (let i = 0; i < LOW_LIMITS['caller-lookup'].limit; i++) {
        expect((await ask('cl-1', 'clinica-1')).status).toBe(401);
      }
      expectTooMany(await ask('cl-1', 'clinica-1'));
      expect((await ask('cl-2', 'clinica-1')).status).toBe(401);
    });

    it('DX-562: citas en serie, UN balde por clínica+usuario para todas sus rutas', async () => {
      const bearer = (sub: string, tenantId: string): string =>
        'Bearer ' +
        [
          Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
          Buffer.from(JSON.stringify({ sub, tenantId })).toString('base64url'),
          'firma-invalida',
        ].join('.');
      const preview = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .post('/api/v1/appointments/series/preview')
          .set('Authorization', bearer(sub, tenantId))
          .send({});
      const create = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .post('/api/v1/appointments/series')
          .set('Authorization', bearer(sub, tenantId))
          .send({});
      expect((await preview('as-1', 'clinica-1')).status).toBe(401);
      expect((await create('as-1', 'clinica-1')).status).toBe(401);
      // El tercero, aunque sea otra ruta de series, ya no cabe.
      expectTooMany(await preview('as-1', 'clinica-1'));
      expect((await create('as-2', 'clinica-1')).status).toBe(401);
    });

    it('DX-465: lote de intentos de recall, un balde por clínica+usuario', async () => {
      const bearer = (sub: string, tenantId: string): string =>
        'Bearer ' +
        [
          Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
          Buffer.from(JSON.stringify({ sub, tenantId })).toString('base64url'),
          'firma-invalida',
        ].join('.');
      const batch = (sub: string, tenantId: string) =>
        request(app.getHttpServer())
          .post('/api/v1/recall/contacts/batch')
          .set('Authorization', bearer(sub, tenantId))
          .send({});
      for (let i = 0; i < LOW_LIMITS['recall-batch'].limit; i++) {
        expect((await batch('rb-1', 'clinica-1')).status).toBe(401);
      }
      expectTooMany(await batch('rb-1', 'clinica-1'));
      expect((await batch('rb-2', 'clinica-1')).status).toBe(401);
    });

    it('health nunca se limita (@SkipThrottle)', async () => {
      for (let i = 0; i < 10; i++) {
        await request(app.getHttpServer()).get('/api/v1/health').expect(200);
      }
    });
  });

  describe('detrás de un proxy de confianza (TRUST_PROXY=true)', () => {
    let app: INestApplication<App>;

    beforeAll(async () => {
      app = await buildApp(LOW_LIMITS, { trustProxyHops: 1 });
    });

    afterAll(async () => {
      await app.close();
    });

    it('limita por la IP real del cliente (X-Forwarded-For), no por la del proxy', async () => {
      for (let i = 0; i < LOW_LIMITS['login-burst'].limit; i++) {
        expect(
          (await login(app, `victim${i}@sonrisa.com`, '198.51.100.1')).status,
        ).toBe(401);
      }
      expectTooMany(await login(app, 'victim@sonrisa.com', '198.51.100.1'));
      // Otro cliente detrás del mismo proxy no hereda el bloqueo.
      expect(
        (await login(app, 'victim@sonrisa.com', '198.51.100.2')).status,
      ).toBe(401);
    });

    it('solo confía en el salto del proxy: un X-Forwarded-For prefijado por el cliente no cambia la clave', async () => {
      // El proxy AÑADE la IP real al final; lo que el cliente ponga delante se
      // ignora con 1 salto de confianza.
      expectTooMany(
        await login(app, 'victim@sonrisa.com', '10.9.9.9, 198.51.100.1'),
      );
    });
  });

  describe('límite global', () => {
    let app: INestApplication<App>;

    beforeAll(async () => {
      app = await buildApp({
        ...LOW_LIMITS,
        global: { limit: 3, ttlMs: 60_000 },
      });
    });

    afterAll(async () => {
      await app.close();
    });

    it('aplica a cualquier ruta con un 429 en el mismo formato', async () => {
      const branding = () =>
        request(app.getHttpServer()).get('/api/v1/public/tenant/branding');
      for (let i = 0; i < 3; i++) {
        expect((await branding()).status).not.toBe(429);
      }
      expectTooMany(await branding());
    });

    it('DX-555: la marca por host (la pide el servidor web) va FUERA del global, con sus baldes propios', async () => {
      const byHost = (host: string) =>
        request(app.getHttpServer())
          .get('/api/v1/public/tenant/branding/by-host')
          .query({ host });
      // Más fallos que el global (3) desde una IP: el global no la corta…
      for (const host of [
        'dx555-global-1.localhost',
        'a..b',
        'dx555-global-2.localhost',
        'dx555-global-3.localhost',
      ]) {
        expect((await byHost(host)).status).toBe(404);
      }
      // …la corta su balde de fallos por IP (`branding-miss`, 4 aquí).
      // El detalle (aciertos, hosts, IPs) está en
      // test/branding-rate-limit.e2e-spec.ts.
      expectTooMany(await byHost('dx555-global-4.localhost'));
    });

    it('health y health/ready quedan fuera incluso del límite global (DX-023)', async () => {
      for (let i = 0; i < 5; i++) {
        await request(app.getHttpServer()).get('/api/v1/health').expect(200);
        await request(app.getHttpServer())
          .get('/api/v1/health/ready')
          .expect(200);
      }
    });
  });
});
