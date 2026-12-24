import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

// DX-578, capa DB de los avisos: qué escrituras los crean, para qué destinos y
// en qué transacción. Se escribe como la app (runWithTenant, dentalix_app);
// `raw` (owner) solo siembra, mira y limpia.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const prisma = new PrismaService(new TenantContextService());

const APPOINTMENT_EVENTS = [
  'appointment.created',
  'appointment.updated',
  'appointment.cancelled',
];
const PAYMENT_EVENTS = ['payment.created', 'payment.voided'];

interface Seeded {
  tenantId: string;
  locationId: string;
  patientId: string;
  userId: string;
}

async function seedClinic(subdomain: string): Promise<Seeded> {
  const { id: tenantId } = await raw.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const location = await raw.location.create({
    data: {
      ...locationData(REGIONAL_CARACAS_FIXTURE),
      tenantId,
      name: 'Sede',
    },
  });
  const patient = await raw.patient.create({
    data: { tenantId, firstName: 'Ana', lastName: subdomain },
  });
  const user = await raw.user.create({
    data: {
      email: `avisos@${subdomain}.test`,
      passwordHash: 'x',
      fullName: 'Administración',
    },
  });
  return {
    tenantId,
    locationId: location.id,
    patientId: patient.id,
    userId: user.id,
  };
}

describe('avisos de citas y cobros (DX-578, int)', () => {
  let a: Seeded;
  let b: Seeded;
  let hour = 0;

  const as = <T>(
    clinic: Seeded,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ) => prisma.runWithTenant(clinic.tenantId, fn);

  const endpoint = (
    clinic: Seeded,
    events: string[],
    over: Partial<Prisma.WebhookEndpointUncheckedCreateInput> = {},
  ) =>
    as(clinic, (tx) =>
      tx.webhookEndpoint.create({
        data: {
          tenantId: clinic.tenantId,
          name: 'Panel propio',
          url: 'https://hooks.example.com/dentalix',
          events,
          secretCipher: 'v1.x',
          createdById: clinic.userId,
          ...over,
        },
      }),
    );

  // Cada cita, a otra hora: el solape no pinta nada aquí.
  const appointment = (
    clinic: Seeded,
  ): Prisma.AppointmentUncheckedCreateInput => {
    const start = new Date(Date.UTC(2027, 5, 1, hour++));
    return {
      tenantId: clinic.tenantId,
      locationId: clinic.locationId,
      patientId: clinic.patientId,
      providerId: clinic.userId,
      start,
      end: new Date(start.getTime() + 30 * 60_000),
    };
  };

  const events = async (clinic: Seeded) =>
    (
      await raw.webhookDelivery.findMany({
        where: { tenantId: clinic.tenantId },
        orderBy: [{ occurredAt: 'asc' }, { eventType: 'asc' }],
      })
    ).map((d) => d.eventType);

  async function clean() {
    const tenantId = { in: [a.tenantId, b.tenantId] };
    await raw.job.deleteMany({ where: { tenantId } });
    await raw.webhookDelivery.deleteMany({ where: { tenantId } });
    await raw.webhookEndpoint.deleteMany({ where: { tenantId } });
    await raw.payment.deleteMany({ where: { tenantId } });
    await raw.productSale.deleteMany({ where: { tenantId } });
    await raw.appointment.deleteMany({ where: { tenantId } });
    await raw.patientImportBatch.deleteMany({ where: { tenantId } });
  }

  beforeAll(async () => {
    await prisma.onModuleInit();
    a = await seedClinic('avisos-int-a');
    b = await seedClinic('avisos-int-b');
  });

  afterEach(clean);

  afterAll(async () => {
    const tenantId = { in: [a.tenantId, b.tenantId] };
    await raw.patient.deleteMany({ where: { tenantId } });
    await raw.location.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { id: { in: [a.userId, b.userId] } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await raw.$disconnect();
    await prisma.onModuleDestroy();
  });

  it('una cita nueva crea un aviso y su trabajo, solo con ids', async () => {
    const target = await endpoint(a, APPOINTMENT_EVENTS);
    const created = await as(a, (tx) =>
      tx.appointment.create({ data: appointment(a) }),
    );
    const [delivery] = await raw.webhookDelivery.findMany({
      where: { tenantId: a.tenantId },
    });
    expect(delivery).toMatchObject({
      endpointId: target.id,
      eventType: 'appointment.created',
      resourceId: created.id,
      locationId: a.locationId,
      state: 'PENDING',
      attempts: 0,
    });
    const jobs = await raw.job.findMany({ where: { tenantId: a.tenantId } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      name: 'public-api.deliver-webhook',
      payload: { deliveryId: delivery.id },
      maxAttempts: 8,
      idempotencyKey: `webhook:${delivery.id}`,
    });
  });

  it('si la escritura se deshace, no queda aviso ni trabajo', async () => {
    await endpoint(a, APPOINTMENT_EVENTS);
    await expect(
      as(a, async (tx) => {
        await tx.appointment.create({ data: appointment(a) });
        throw new Error('se deshace');
      }),
    ).rejects.toThrow('se deshace');
    expect(await events(a)).toEqual([]);
    expect(await raw.job.count({ where: { tenantId: a.tenantId } })).toBe(0);
  });

  it('avisa de mover y de cambiar el estado, no de las marcas internas', async () => {
    const { id } = await as(a, (tx) =>
      tx.appointment.create({ data: appointment(a) }),
    );
    await endpoint(a, APPOINTMENT_EVENTS);
    const update = (data: Prisma.AppointmentUncheckedUpdateInput) =>
      as(a, (tx) => tx.appointment.update({ where: { id }, data }));

    await update({ notes: 'llamar antes', confirmationSentAt: new Date() });
    expect(await events(a)).toEqual([]);
    await update({ status: 'CONFIRMED' });
    await update({ end: new Date(Date.UTC(2027, 5, 20)) });
    expect(await events(a)).toEqual([
      'appointment.updated',
      'appointment.updated',
    ]);
  });

  it('cancelar y borrar avisan de la cancelación, una sola vez', async () => {
    const { id } = await as(a, (tx) =>
      tx.appointment.create({ data: appointment(a) }),
    );
    await endpoint(a, APPOINTMENT_EVENTS);
    const remove = () =>
      as(a, (tx) =>
        tx.appointment.updateMany({
          where: { id },
          data: { deletedAt: new Date() },
        }),
      );
    await remove();
    await remove();
    expect(await events(a)).toEqual(['appointment.cancelled']);
  });

  it('una escritura de varias citas crea un aviso por cada una', async () => {
    await endpoint(a, APPOINTMENT_EVENTS);
    await as(a, (tx) =>
      tx.appointment.createMany({
        data: [appointment(a), appointment(a), appointment(a)],
      }),
    );
    expect(await events(a)).toHaveLength(3);
    expect(await raw.job.count({ where: { tenantId: a.tenantId } })).toBe(3);
  });

  it('las citas importadas de otro sistema no avisan', async () => {
    await endpoint(a, APPOINTMENT_EVENTS);
    const batch = await raw.patientImportBatch.create({
      data: {
        tenantId: a.tenantId,
        createdById: a.userId,
        locationId: a.locationId,
        fileName: 'agenda.csv',
        fileSha256: 'b'.repeat(64),
        fileFormat: 'CSV',
        fileSizeBytes: 10,
        columnMapping: {},
        totalRows: 1,
        validRows: 1,
        duplicateRows: 0,
        errorRows: 0,
        preparedRows: 1,
      },
    });
    await as(a, (tx) =>
      tx.appointment.create({
        data: { ...appointment(a), importBatchId: batch.id },
      }),
    );
    expect(await events(a)).toEqual([]);
  });

  it('un cobro avisa al crearse y al anularse', async () => {
    await endpoint(a, PAYMENT_EVENTS);
    const paid = await as(a, async (tx) => {
      const sale = await tx.productSale.create({
        data: {
          tenantId: a.tenantId,
          locationId: a.locationId,
          currency: 'USD',
          total: 6,
          soldById: a.userId,
        },
      });
      return tx.payment.create({
        data: {
          tenantId: a.tenantId,
          locationId: a.locationId,
          productSaleId: sale.id,
          amount: 6,
          currency: 'USD',
          paidAt: new Date(),
          method: 'CASH',
        },
      });
    });
    const now = new Date();
    await as(a, (tx) =>
      tx.payment.update({
        where: { id: paid.id },
        data: {
          deletedAt: now,
          voidedAt: now,
          voidedById: a.userId,
          voidReason: 'Error',
        },
      }),
    );
    expect(await events(a)).toEqual(['payment.created', 'payment.voided']);
  });

  it('solo reciben los destinos activos, suscritos y de esa clínica', async () => {
    await endpoint(a, PAYMENT_EVENTS);
    await endpoint(a, APPOINTMENT_EVENTS, { active: false });
    await endpoint(a, APPOINTMENT_EVENTS, { deletedAt: new Date() });
    await endpoint(b, APPOINTMENT_EVENTS);
    await as(a, (tx) => tx.appointment.create({ data: appointment(a) }));
    expect(await events(a)).toEqual([]);
    expect(await events(b)).toEqual([]);
  });

  it('una clínica no ve las claves, destinos ni avisos de otra', async () => {
    await endpoint(a, APPOINTMENT_EVENTS);
    await as(a, (tx) => tx.appointment.create({ data: appointment(a) }));
    const seen = await as(b, async (tx) => [
      await tx.webhookEndpoint.count(),
      await tx.webhookDelivery.count(),
      await tx.apiKey.count(),
    ]);
    expect(seen).toEqual([0, 0, 0]);
  });

  it('la base rechaza un alcance, un evento o un destino que no existen', async () => {
    await expect(endpoint(a, ['patient.created'])).rejects.toThrow(
      /webhook_endpoints_events_check/,
    );
    await expect(
      endpoint(a, PAYMENT_EVENTS, { url: 'http://hooks.example.com' }),
    ).rejects.toThrow(/webhook_endpoints_url_check/);
    await expect(
      as(a, (tx) =>
        tx.apiKey.create({
          data: {
            tenantId: a.tenantId,
            name: 'Contabilidad',
            prefix: 'dxk_12345678',
            keyHash: 'a'.repeat(64),
            scopes: ['patients:write'],
            allLocations: true,
            createdById: a.userId,
          },
        }),
      ),
    ).rejects.toThrow(/api_keys_scopes_check/);
  });
});
