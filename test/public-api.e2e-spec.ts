import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import { JobWorker } from '../src/modules/jobs/application/job-worker.service';
import { verifyWebhookSignature } from '../src/modules/public-api/domain/webhook-signature';
import { WebhookNetwork } from '../src/modules/public-api/infrastructure/webhook-sender';
import {
  Clinic,
  createE2eApp,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';
import {
  TestWebhookNetwork,
  startWebhookReceiver,
  type WebhookReceiver,
} from './support/webhook-receiver';

// DX-578 en HTTP real: claves (alcances, sedes, caducidad, revocación,
// auditoría), lecturas de la API pública con lista blanca, y avisos firmados
// contra un receptor HTTPS local (reintento, reenvío y SSRF). La clínica B
// ataca con los ids de A.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const HOOK_URL = 'https://hooks.example.com/dentalix';
const ALL_SCOPES = [
  'appointments:read',
  'availability:read',
  'patients:read',
  'payments:read',
];

interface CreatedKey {
  id: string;
  key: string;
  prefix: string;
}
interface Page {
  data: Record<string, unknown>[];
  nextCursor: string | null;
}

describe('API pública de la clínica (e2e, DX-578)', () => {
  let receiver: WebhookReceiver;
  let network: TestWebhookNetwork;
  let app: INestApplication<App>;
  let clinic: Clinic;
  let other: Clinic;
  let reception: string;
  let east: string;
  let west: string;
  let patientEast: string;
  let patientWest: string;
  let hour = 0;

  const api = () => request(app.getHttpServer());
  const staff = (
    method: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    { c = clinic, token = c.adminToken }: { c?: Clinic; token?: string } = {},
  ) =>
    api()
      [method](`/api/v1/integrations/${path}`)
      .set('X-Tenant-Host', c.host)
      .set('Authorization', `Bearer ${token}`);
  const open = (path: string, key: string, c: Clinic = clinic) =>
    api()
      .get(`/api/v1/public/v1/${path}`)
      .set('X-Tenant-Host', c.host)
      .set('Authorization', `Bearer ${key}`);
  const ids = (res: { body: unknown }) =>
    (res.body as Page).data.map((row) => row.id);

  async function createKey(
    body: Record<string, unknown> = {},
    c: Clinic = clinic,
  ): Promise<CreatedKey> {
    const res = await staff('post', 'api-keys', { c })
      .send({ name: 'Contabilidad', scopes: ALL_SCOPES, ...body })
      .expect(201);
    return res.body as CreatedKey;
  }

  const enableMfa = (c: Clinic, on = true) =>
    raw.user.update({
      where: { id: c.adminUserId },
      data: on
        ? { mfaEnabledAt: new Date(), mfaTotpSecretEnc: 'v1.prueba' }
        : { mfaEnabledAt: null, mfaTotpSecretEnc: null },
    });

  async function appointment(patientId: string, locationId: string) {
    const start = new Date(Date.UTC(2027, 5, 1, hour++));
    const { id } = await raw.appointment.create({
      data: {
        tenantId: clinic.tenantId,
        locationId,
        patientId,
        providerId: clinic.adminUserId,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
        reason: 'Dolor en el 36',
        notes: 'Toma anticoagulantes',
      },
    });
    return id;
  }

  async function payment(locationId: string, voided = false) {
    const sale = await raw.productSale.create({
      data: {
        tenantId: clinic.tenantId,
        locationId,
        currency: 'USD',
        total: 45,
        soldById: clinic.adminUserId,
      },
    });
    const now = new Date();
    const { id } = await raw.payment.create({
      data: {
        tenantId: clinic.tenantId,
        locationId,
        productSaleId: sale.id,
        amount: 45,
        currency: 'USD',
        paidAt: new Date(Date.UTC(2027, 0, 1, hour++)),
        method: 'CASH',
        notes: 'nota interna',
        ...(voided && {
          deletedAt: now,
          voidedAt: now,
          voidedById: clinic.adminUserId,
          voidReason: 'Error',
        }),
      },
    });
    return id;
  }

  beforeAll(async () => {
    receiver = await startWebhookReceiver();
    network = new TestWebhookNetwork(receiver);
    app = await createE2eApp((builder) =>
      builder.overrideProvider(WebhookNetwork).useValue(network),
    );
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'api-publica-a');
    other = await registerClinic(app, 'api-publica-b');
    const member = await seedMember(raw, clinic, ClinicRole.RECEPTION);
    reception = await loginAs(app, clinic.host, member.email);
    east = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: clinic.tenantId },
      })
    ).id;
    west = (
      await raw.location.create({
        data: {
          ...locationData(REGIONAL_CARACAS_FIXTURE),
          tenantId: clinic.tenantId,
          name: 'Sede Oeste',
        },
      })
    ).id;
    const patient = async (firstName: string) =>
      (
        await raw.patient.create({
          data: {
            tenantId: clinic.tenantId,
            firstName,
            lastName: 'Rivas',
            docNumber: `V578${firstName}`,
            phone: '+584125550101',
            address: 'Av. Principal',
          },
        })
      ).id;
    patientEast = await patient('Ana');
    patientWest = await patient('Luis');
    await enableMfa(clinic);
    await enableMfa(other);
  });

  afterAll(async () => {
    // El receptor, primero: si la app no arrancó, jest no se queda colgado.
    await receiver.close();
    await app.close();
    await raw.$disconnect();
  });

  describe('claves', () => {
    it('solo la crea un ADMIN con la verificación en dos pasos', async () => {
      const body = { name: 'X', scopes: ['patients:read'] };
      await staff('post', 'api-keys', { token: reception })
        .send(body)
        .expect(403);
      await enableMfa(clinic, false);
      const denied = await staff('post', 'api-keys').send(body).expect(403);
      expect(denied.body).toMatchObject({ code: 'INTEGRATIONS_MFA_REQUIRED' });
      await enableMfa(clinic);
      await staff('post', 'api-keys').send(body).expect(201);
    });

    it('se enseña una vez; después, el prefijo y el último uso', async () => {
      const created = await createKey();
      expect(created.key).toMatch(/^dxk_[\w-]{43}$/);
      await open('locations', created.key).expect(200);
      const list = await staff('get', 'api-keys').expect(200);
      expect(list.headers['cache-control']).toContain('no-store');
      expect(JSON.stringify(list.body)).not.toContain(created.key);
      const row = (list.body as Record<string, unknown>[]).find(
        (k) => k.id === created.id,
      );
      expect(row).toMatchObject({
        prefix: created.key.slice(0, 12),
        status: 'ACTIVE',
        createdByName: 'Dr. Owner',
      });
      expect(row?.lastUsedAt).toEqual(expect.any(String));
      const stored = await raw.apiKey.findUniqueOrThrow({
        where: { id: created.id },
      });
      expect(JSON.stringify(stored)).not.toContain(created.key);
    });

    it('audita el alta, el uso (una vez al día) y la revocación, sin la clave', async () => {
      const created = await createKey();
      await open('patients', created.key).expect(200);
      await raw.apiKey.update({
        where: { id: created.id },
        data: { lastUsedAt: new Date(Date.now() - 1000) },
      });
      await open('patients', created.key).expect(200);
      await staff('post', `api-keys/${created.id}/revoke`).expect(200);
      const events = await raw.auditEvent.findMany({
        where: { resourceType: 'API_KEY', resourceId: created.id },
        orderBy: { occurredAt: 'asc' },
      });
      expect(events.map((e) => [e.action, e.actorUserId])).toEqual([
        ['CREATE', clinic.adminUserId],
        ['VIEW', null],
        ['UPDATE', clinic.adminUserId],
      ]);
      expect(JSON.stringify(events)).not.toContain(created.key);
    });

    it('revocada o caducada deja de valer en la siguiente petición', async () => {
      const revoked = await createKey();
      await open('patients', revoked.key).expect(200);
      // Revocar no pide segundo factor.
      await enableMfa(clinic, false);
      await staff('post', `api-keys/${revoked.id}/revoke`).expect(200);
      await enableMfa(clinic);
      const res = await open('patients', revoked.key).expect(401);
      expect(res.body).toMatchObject({ code: 'API_KEY_INVALID' });

      const expired = await createKey({
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      await open('patients', expired.key).expect(200);
      await raw.apiKey.update({
        where: { id: expired.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await open('patients', expired.key).expect(401);
      await staff('post', 'api-keys')
        .send({
          name: 'Pasada',
          scopes: ALL_SCOPES,
          expiresAt: '2020-01-01T00:00:00Z',
        })
        .expect(400);
    });

    it('otra clínica no la usa, no la ve y no la revoca', async () => {
      const mine = await createKey();
      await open('patients', mine.key, other).expect(401);
      await open('patients', clinic.adminToken).expect(401);
      await api()
        .get('/api/v1/public/v1/patients')
        .set('X-Tenant-Host', clinic.host)
        .expect(401);
      // ISOLATION_COVERS: POST /integrations/api-keys/:id/revoke
      await staff('post', `api-keys/${mine.id}/revoke`, { c: other }).expect(
        404,
      );
      const list = await staff('get', 'api-keys', { c: other }).expect(200);
      expect(list.body).toEqual([]);
      await staff('post', 'api-keys', { c: other })
        .send({ name: 'X', scopes: ALL_SCOPES, locationIds: [east] })
        .expect(404);
      await open('patients', mine.key).expect(200);
    });

    it('la clave no abre las rutas del personal', async () => {
      const { key } = await createKey();
      await api()
        .get('/api/v1/patients')
        .set('X-Tenant-Host', clinic.host)
        .set('Authorization', `Bearer ${key}`)
        .expect(401);
    });
  });

  describe('lecturas', () => {
    let eastAppointment: string;
    let westAppointment: string;
    let eastPayment: string;
    let westPayment: string;

    beforeAll(async () => {
      eastAppointment = await appointment(patientEast, east);
      westAppointment = await appointment(patientWest, west);
      eastPayment = await payment(east);
      westPayment = await payment(west, true);
    });

    it('con el alcance de citas no se leen pacientes, cobros ni huecos', async () => {
      const { key } = await createKey({ scopes: ['appointments:read'] });
      await open('appointments', key).expect(200);
      for (const path of [
        'patients',
        `patients/${patientEast}`,
        'payments',
        `payments/${eastPayment}`,
        'availability',
      ]) {
        const res = await open(path, key).expect(403);
        expect(res.body).toMatchObject({ code: 'API_KEY_SCOPE_REQUIRED' });
      }
    });

    it('una clave de una sede no ve nada de la otra', async () => {
      const { key } = await createKey({ locationIds: [east] });
      expect(ids(await open('appointments', key).expect(200))).toEqual([
        eastAppointment,
      ]);
      expect(ids(await open('patients', key).expect(200))).toEqual([
        patientEast,
      ]);
      expect(ids(await open('payments', key).expect(200))).toEqual([
        eastPayment,
      ]);
      const locations = await open('locations', key).expect(200);
      expect((locations.body as { id: string }[]).map((l) => l.id)).toEqual([
        east,
      ]);
      await open(`appointments/${westAppointment}`, key).expect(404);
      await open(`patients/${patientWest}`, key).expect(404);
      await open(`payments/${westPayment}`, key).expect(404);
      await open(`appointments?locationId=${west}`, key).expect(403);
      await open(`payments?locationId=${west}`, key).expect(403);
      await open(
        `availability?locationId=${west}&providerId=${clinic.adminUserId}&from=2027-06-01&to=2027-06-01&durationMinutes=30`,
        key,
      ).expect(403);
    });

    it('otra clínica no lee por id', async () => {
      const { key } = await createKey({}, other);
      // ISOLATION_COVERS: GET /public/v1/appointments/:id
      await open(`appointments/${eastAppointment}`, key, other).expect(404);
      // ISOLATION_COVERS: GET /public/v1/patients/:id
      await open(`patients/${patientEast}`, key, other).expect(404);
      // ISOLATION_COVERS: GET /public/v1/payments/:id
      await open(`payments/${eastPayment}`, key, other).expect(404);
      await open(`appointments?locationId=${east}`, key, other)
        .expect(200)
        .expect(({ body }) => expect((body as Page).data).toEqual([]));
      await open(`appointments?patientId=${patientEast}`, key, other)
        .expect(200)
        .expect(({ body }) => expect((body as Page).data).toEqual([]));
      await open(`payments?locationId=${east}`, key, other)
        .expect(200)
        .expect(({ body }) => expect((body as Page).data).toEqual([]));
      await open(
        `availability?locationId=${east}&providerId=${clinic.adminUserId}&from=2027-06-01&to=2027-06-01&durationMinutes=30`,
        key,
        other,
      ).expect(404);
    });

    it('devuelve solo la lista blanca: nada clínico ni interno', async () => {
      const { key } = await createKey();
      const appt = await open(`appointments/${eastAppointment}`, key);
      expect(Object.keys(appt.body as object).sort()).toEqual([
        'appointmentType',
        'createdAt',
        'end',
        'id',
        'location',
        'patientId',
        'providerId',
        'start',
        'status',
        'updatedAt',
      ]);
      const patient = await open(`patients/${patientEast}`, key);
      expect(Object.keys(patient.body as object).sort()).toEqual([
        'createdAt',
        'email',
        'firstName',
        'id',
        'lastName',
        'patientCode',
        'phone',
        'updatedAt',
      ]);
      const voided = await open(`payments/${westPayment}`, key);
      expect(voided.body).toEqual({
        id: westPayment,
        amount: '45.00',
        currency: 'USD',
        paidAt: expect.any(String) as string,
        method: 'CASH',
        paymentMethod: null,
        patientId: null,
        location: { id: west, name: 'Sede Oeste' },
        status: 'VOIDED',
        voidedAt: expect.any(String) as string,
        createdAt: expect.any(String) as string,
      });
      expect(voided.headers['cache-control']).toContain('no-store');
    });

    it('pagina sin repetir ni perder filas y filtra por rango', async () => {
      const { key } = await createKey();
      const seen: unknown[] = [];
      let cursor: string | null = null;
      do {
        const res: { body: unknown } = await open(
          `appointments?limit=1${cursor ? `&cursor=${cursor}` : ''}`,
          key,
        ).expect(200);
        seen.push(...ids(res));
        cursor = (res.body as Page).nextCursor;
      } while (cursor);
      expect(seen).toEqual([eastAppointment, westAppointment]);

      const { start } = await raw.appointment.findUniqueOrThrow({
        where: { id: westAppointment },
      });
      const after = `appointments?from=${start.toISOString()}`;
      expect(ids(await open(after, key))).toEqual([westAppointment]);
      const before = `appointments?to=${start.toISOString()}`;
      expect(ids(await open(before, key))).toEqual([eastAppointment]);
    });

    it.each([
      'appointments?limit=101',
      'appointments?cursor=xx',
      'appointments?from=2027-06-01',
      'appointments?from=2027-06-02T00:00:00Z&to=2027-06-01T00:00:00Z',
      'appointments/no-uuid',
    ])('400: %s', async (path) => {
      const { key } = await createKey();
      await open(path, key).expect(400);
    });

    it('da los huecos con los ids de «locations»', async () => {
      const { key } = await createKey({ scopes: ['availability:read'] });
      const locations = await open('locations', key).expect(200);
      const [location] = locations.body as {
        id: string;
        providers: { id: string }[];
      }[];
      expect(location.providers.map((p) => p.id)).toEqual([clinic.adminUserId]);
      const res = await open(
        `availability?locationId=${location.id}&providerId=${location.providers[0].id}&from=2027-06-07&to=2027-06-11&durationMinutes=30`,
        key,
      ).expect(200);
      const body = res.body as { timeZone: string; openings: object[] };
      expect(body.timeZone).toBe('America/Caracas');
      expect(body.openings.length).toBeGreaterThan(0);
      expect(Object.keys(body.openings[0]).sort()).toEqual(['end', 'start']);
    });
  });

  describe('avisos', () => {
    const drain = () => app.get(JobWorker).drain();
    const deliveries = async (id: string) =>
      (await staff('get', `webhooks/${id}/deliveries`).expect(200))
        .body as Record<string, unknown>[];
    const retryNow = () =>
      raw.job.updateMany({
        where: { name: 'public-api.deliver-webhook', state: 'PENDING' },
        data: { runAt: new Date(Date.now() - 60_000) },
      });

    async function createEndpoint(events: string[]) {
      const res = await staff('post', 'webhooks')
        .send({ name: 'Panel propio', url: HOOK_URL, events })
        .expect(201);
      return res.body as { id: string; secret: string };
    }

    afterEach(async () => {
      receiver.received.length = 0;
      receiver.state.status = 200;
      network.trusted = true;
      await raw.webhookEndpoint.updateMany({
        data: { deletedAt: new Date(), active: false },
      });
      await raw.job.deleteMany({
        where: { name: 'public-api.deliver-webhook' },
      });
    });

    it('llega firmado, solo con ids, y queda como entregado', async () => {
      const { id, secret } = await createEndpoint(['appointment.created']);
      const appointmentId = await appointment(patientEast, east);
      await drain();
      expect(receiver.received).toHaveLength(1);
      const [hook] = receiver.received;
      expect(hook.path).toBe('/dentalix');
      expect(JSON.parse(hook.body)).toEqual({
        id: expect.any(String) as string,
        type: 'appointment.created',
        occurredAt: expect.any(String) as string,
        data: { id: appointmentId, locationId: east },
      });
      expect(
        verifyWebhookSignature(
          hook.body,
          hook.headers['dentalix-signature'] as string,
          secret,
          Math.floor(Date.now() / 1000),
        ),
      ).toBe(true);
      const [delivery] = await deliveries(id);
      expect(delivery).toMatchObject({
        state: 'DELIVERED',
        attempts: 1,
        responseStatus: 200,
        errorCode: null,
      });
      const list = await staff('get', 'webhooks').expect(200);
      expect(JSON.stringify(list.body)).not.toContain(secret);
      const stored = await raw.webhookEndpoint.findUniqueOrThrow({
        where: { id },
      });
      expect(stored.secretCipher).not.toContain(secret);
    });

    it('si falla, espera y reintenta con el mismo aviso; una redirección es un fallo', async () => {
      const { id } = await createEndpoint(['appointment.created']);
      await appointment(patientEast, east);
      receiver.state.status = 302;
      await drain();
      expect((await deliveries(id))[0]).toMatchObject({
        state: 'PENDING',
        attempts: 1,
        responseStatus: 302,
      });
      const waiting = await raw.job.findFirstOrThrow({
        where: { name: 'public-api.deliver-webhook' },
      });
      expect(waiting.state).toBe('PENDING');
      receiver.state.status = 204;
      await retryNow();
      await drain();
      expect(receiver.received).toHaveLength(2);
      expect(receiver.received[1].body).toBe(receiver.received[0].body);
      expect((await deliveries(id))[0]).toMatchObject({
        state: 'DELIVERED',
        attempts: 2,
      });
    });

    it('agotados los intentos queda fallido y se puede reenviar', async () => {
      const { id } = await createEndpoint(['appointment.created']);
      await appointment(patientEast, east);
      receiver.state.status = 500;
      for (let attempt = 0; attempt < 8; attempt++) {
        await retryNow();
        await drain();
      }
      const [failed] = await deliveries(id);
      expect(failed).toMatchObject({ state: 'FAILED', attempts: 8 });
      receiver.state.status = 200;
      const resend = () =>
        staff('post', `webhook-deliveries/${failed.id as string}/resend`);
      await resend().expect(200);
      await resend().expect(409);
      await drain();
      expect((await deliveries(id))[0]).toMatchObject({
        state: 'DELIVERED',
        attempts: 9,
      });
    });

    it('si el nombre resuelve a una dirección interna, no se conecta', async () => {
      const { id } = await createEndpoint(['appointment.created']);
      await appointment(patientEast, east);
      network.trusted = false;
      await drain();
      expect(receiver.received).toHaveLength(0);
      expect((await deliveries(id))[0]).toMatchObject({
        state: 'PENDING',
        responseStatus: null,
        errorCode: 'ADDRESS_NOT_ALLOWED',
      });
    });

    it.each([
      'http://hooks.example.com/',
      'https://127.0.0.1/',
      'https://localhost/',
      'https://hooks.example.com:5432/',
    ])('rechaza el destino %s', async (url) => {
      const res = await staff('post', 'webhooks')
        .send({ name: 'X', url, events: ['payment.created'] })
        .expect(400);
      expect(res.body).toMatchObject({ code: 'WEBHOOK_URL_NOT_ALLOWED' });
    });

    it('en pausa no avisa; quitarlo destruye el secreto', async () => {
      const { id } = await createEndpoint(['appointment.created']);
      await staff('patch', `webhooks/${id}`)
        .send({ active: false })
        .expect(200);
      await appointment(patientEast, east);
      expect(await deliveries(id)).toEqual([]);
      await staff('delete', `webhooks/${id}`).expect(204);
      await staff('get', `webhooks/${id}/deliveries`).expect(404);
      const stored = await raw.webhookEndpoint.findUniqueOrThrow({
        where: { id },
      });
      expect(stored.secretCipher).toBe('');
    });

    it('otra clínica no ve, cambia, quita ni reenvía', async () => {
      const { id } = await createEndpoint(['appointment.created']);
      await appointment(patientEast, east);
      await drain();
      const [delivery] = await deliveries(id);
      const c = other;
      // ISOLATION_COVERS: PATCH /integrations/webhooks/:id
      await staff('patch', `webhooks/${id}`, { c })
        .send({ active: false })
        .expect(404);
      // ISOLATION_COVERS: DELETE /integrations/webhooks/:id
      await staff('delete', `webhooks/${id}`, { c }).expect(404);
      // ISOLATION_COVERS: GET /integrations/webhooks/:id/deliveries
      await staff('get', `webhooks/${id}/deliveries`, { c }).expect(404);
      // ISOLATION_COVERS: POST /integrations/webhook-deliveries/:id/resend
      await staff(
        'post',
        `webhook-deliveries/${delivery.id as string}/resend`,
        {
          c,
        },
      ).expect(404);
    });
  });
});
