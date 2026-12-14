import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import { createE2eApp } from './support/create-e2e-app';
import {
  Clinic,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';
import {
  REGIONAL_CARACAS_FIXTURE,
  REGIONAL_TOKYO_FIXTURE,
  UNSUPPORTED_LOCALE,
  locationBody,
} from './support/location-fixtures';
import { civilDateIn } from '../src/shared/time/civil-day';

// G1 (spec §3.2, DX-313/314): editar moneda, zona y formato de una sede.
// Caja abierta -> 409 antes que cualquier confirmación; con historial se pide
// confirmación; rellenar un NULL y el locale no piden nada; todo auditado y
// `location_schedules.timezone` sigue a la zona (R20). Siembra por DIRECT_URL.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

interface LocationBody {
  id: string;
  currency: string | null;
  timeZone: string | null;
  locale: string | null;
  hourCycle: string | null;
  regionalSettingsReviewedAt: string | null;
}
interface ErrorBody {
  code?: string;
  message: string;
  field?: string;
}

describe('Locations / cambio regional (e2e)', () => {
  let app: INestApplication<App>;
  let clinic: Clinic;
  let adminId: string;

  const api = (
    method: 'post' | 'patch' | 'get',
    path: string,
    token = clinic.adminToken,
  ) =>
    request(app.getHttpServer())
      [method](`/api/v1${path}`)
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);

  /** Sede nueva en VES / UTC−4 (revisada al crearla). */
  const newLocation = async (): Promise<string> =>
    (
      (
        await api('post', '/locations')
          .send(locationBody(REGIONAL_CARACAS_FIXTURE, { name: 'Sede X' }))
          .expect(201)
      ).body as LocationBody
    ).id;

  const patch = (id: string, body: object) =>
    api('patch', `/locations/${id}`).send(body);

  const openCash = (locationId: string) =>
    raw.cashSession.create({
      data: {
        tenantId: clinic.tenantId,
        locationId,
        openedById: adminId,
        status: 'OPEN',
      },
    });

  /** Caja ya cerrada: nace abierta y se cierra con su arqueo (DX-027). */
  const closedCash = async (locationId: string) => {
    const session = await openCash(locationId);
    await api('post', `/cash-sessions/${session.id}/close`)
      .send({ counts: [] })
      .expect(201);
    return session;
  };

  const addExpense = (locationId: string) =>
    raw.expense.create({
      data: {
        tenantId: clinic.tenantId,
        locationId,
        category: 'Otros',
        amount: 1000,
        currency: 'VES',
        invoiceDate: new Date('2026-10-01'),
        createdById: adminId,
      },
    });

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'g1-zona');
    adminId = clinic.adminUserId;
  });

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  it('currency change with an open cash session is 409 LOCATION_REGIONAL_CASH_OPEN', async () => {
    const id = await newLocation();
    await openCash(id);
    const res = await patch(id, { currency: 'EUR' }).expect(409);
    expect((res.body as ErrorBody).code).toBe('LOCATION_REGIONAL_CASH_OPEN');
    expect((res.body as ErrorBody).message).toBe(
      'Cierra la caja abierta de la sede antes de cambiar su moneda o su zona horaria.',
    );
    const after = await raw.location.findUniqueOrThrow({ where: { id } });
    expect(after.currency).toBe('VES');
  });

  it('zone change with an open cash session is 409 even when confirmed', async () => {
    const id = await newLocation();
    await openCash(id);
    const res = await patch(id, {
      timeZone: 'Asia/Tokyo',
      confirmRegionalChange: true,
    }).expect(409);
    expect((res.body as ErrorBody).code).toBe('LOCATION_REGIONAL_CASH_OPEN');
  });

  it('currency change with history and no confirmation', async () => {
    const id = await newLocation();
    await addExpense(id);
    const res = await patch(id, { currency: 'EUR' }).expect(409);
    const body = res.body as ErrorBody;
    expect(body.code).toBe('LOCATION_REGIONAL_CHANGE_UNCONFIRMED');
    expect(body.message).toContain('La sede ya tiene movimientos en VES.');
  });

  it('zone change with history and no confirmation', async () => {
    const id = await newLocation();
    await addExpense(id);
    const res = await patch(id, { timeZone: 'Asia/Tokyo' }).expect(409);
    const body = res.body as ErrorBody;
    expect(body.code).toBe('LOCATION_REGIONAL_CHANGE_UNCONFIRMED');
    expect(body.message).toContain('Las citas conservan su hora');
    expect(body.message).toContain('horario de la sede y de los profesionales');
  });

  it('a location whose only history is an expense counts as history', async () => {
    const clean = await newLocation();
    await patch(clean, { currency: 'EUR' }).expect(200);
    const withExpense = await newLocation();
    await addExpense(withExpense);
    await patch(withExpense, { currency: 'EUR' }).expect(409);
  });

  it('currency change confirmed is 200 and audited with before/after', async () => {
    const id = await newLocation();
    await addExpense(id);
    const res = await patch(id, {
      currency: 'eur',
      confirmRegionalChange: true,
    }).expect(200);
    const body = res.body as LocationBody;
    expect(body.currency).toBe('EUR');
    expect(body.timeZone).toBe('America/Caracas');

    const event = await raw.auditEvent.findFirstOrThrow({
      where: { resourceType: 'LOCATION', resourceId: id, action: 'UPDATE' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(event.metadata).toMatchObject({
      regionalSettings: {
        before: {
          currency: 'VES',
          timeZone: 'America/Caracas',
          locale: 'es-VE',
        },
        after: {
          currency: 'EUR',
          timeZone: 'America/Caracas',
          locale: 'es-VE',
        },
        reviewed: true,
      },
    });
  });

  it('locale change needs no confirmation', async () => {
    const id = await newLocation();
    await addExpense(id);
    const res = await patch(id, { locale: 'es-mx' }).expect(200);
    expect((res.body as LocationBody).locale).toBe('es-MX');
  });

  it('confirmRegionalSettings without changes marks reviewed', async () => {
    const id = await newLocation();
    await raw.location.update({
      where: { id },
      data: { regionalSettingsReviewedAt: null },
    });
    const res = await patch(id, { confirmRegionalSettings: true }).expect(200);
    const body = res.body as LocationBody;
    expect(body.regionalSettingsReviewedAt).not.toBeNull();
    expect(body.currency).toBe('VES');
  });

  it('null currency is 400', async () => {
    const id = await newLocation();
    const res = await patch(id, { currency: null }).expect(400);
    expect((res.body as ErrorBody).message).toBe(
      'La sede tiene que tener moneda, zona horaria, formato regional y reloj.',
    );
  });

  // G1-B (DX-350, spec §4.2): el reloj se cambia como el formato: sin
  // confirmación ni caja, marca la sede revisada y queda auditado.
  it('PATCH hourCycle with an open cash session is 200', async () => {
    const id = await newLocation();
    await addExpense(id);
    await openCash(id);
    await raw.location.update({
      where: { id },
      data: { regionalSettingsReviewedAt: null },
    });
    const res = await patch(id, { hourCycle: 'h12' }).expect(200);
    const body = res.body as LocationBody;
    expect(body.hourCycle).toBe('h12');
    expect(body.regionalSettingsReviewedAt).not.toBeNull();

    const event = await raw.auditEvent.findFirstOrThrow({
      where: { resourceType: 'LOCATION', resourceId: id, action: 'UPDATE' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(event.metadata).toMatchObject({
      regionalSettings: {
        before: { locale: 'es-VE', hourCycle: 'h23' },
        after: { locale: 'es-VE', hourCycle: 'h12' },
        reviewed: true,
      },
    });
  });

  it('PATCH hourCycle null is 400', async () => {
    const id = await newLocation();
    const res = await patch(id, { hourCycle: null }).expect(400);
    expect(res.body).toMatchObject({
      field: 'hourCycle',
      message:
        'La sede tiene que tener moneda, zona horaria, formato regional y reloj.',
    });
    const invalid = await patch(id, { hourCycle: 'h24' }).expect(400);
    expect(invalid.body).toMatchObject({
      field: 'hourCycle',
      message: 'El reloj «h24» no es válido: elige 12 h o 24 h.',
    });
    const row = await raw.location.findUniqueOrThrow({ where: { id } });
    expect(row.hourCycle).toBe('h23');
  });

  it('DENTIST is 403', async () => {
    const id = await newLocation();
    const dentist = await seedMember(raw, clinic, ClinicRole.DENTIST);
    const token = await loginAs(app, clinic.host, dentist.email);
    await api('patch', `/locations/${id}`, token)
      .send({ currency: 'EUR' })
      .expect(403);
  });

  it('payment of 2026-10-20 at Caracas shows on 2026-10-21 after moving to Asia/Tokyo', async () => {
    // Caracterización: el cambio de zona NO reescribe los abonos; su día civil
    // se lee en la zona vigente de la sede (README: «Cambiar la zona de una
    // sede»). Se documenta, no se corrige.
    const id = await newLocation();
    const patient = await raw.patient.create({
      data: { tenantId: clinic.tenantId, firstName: 'Ana', lastName: 'A' },
    });
    const plan = await raw.treatmentPlan.create({
      data: {
        tenantId: clinic.tenantId,
        patientId: patient.id,
        currency: 'VES',
      },
    });
    // 17:00 del 20/10 en Caracas = 22:00 UTC = 07:00 del 21/10 en Tokio.
    const paidAt = new Date('2026-10-20T22:00:00.000Z');
    await raw.payment.create({
      data: {
        tenantId: clinic.tenantId,
        locationId: id,
        treatmentPlanId: plan.id,
        patientId: patient.id,
        amount: 100,
        currency: 'VES',
        paidAt,
      },
    });
    const zoneOf = async (): Promise<string> => {
      const list = (await api('get', '/locations').expect(200))
        .body as (LocationBody & { id: string })[];
      return list.find((l) => l.id === id)?.timeZone ?? '';
    };
    expect(civilDateIn(paidAt, await zoneOf())).toBe('2026-10-20');
    await patch(id, {
      timeZone: REGIONAL_TOKYO_FIXTURE.timeZone,
      confirmRegionalChange: true,
    }).expect(200);
    expect(civilDateIn(paidAt, await zoneOf())).toBe('2026-10-21');
    const stored = await raw.payment.findFirstOrThrow({
      where: { locationId: id },
    });
    expect(stored.paidAt.toISOString()).toBe(paidAt.toISOString());
  });

  it('a cash session opening during the change is seen: the PATCH waits for it and is 409', async () => {
    const id = await newLocation();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const insertedSignal = new Promise<void>((r) => (inserted = r));
    // Una caja que se abre (INSERT sin commit): toma KEY SHARE en la sede por
    // la FK compuesta, que choca con el FOR UPDATE del PATCH.
    const opening = raw.$transaction(
      async (tx) => {
        await tx.cashSession.create({
          data: {
            tenantId: clinic.tenantId,
            locationId: id,
            openedById: adminId,
            status: 'OPEN',
          },
        });
        inserted();
        await gate;
      },
      { timeout: 30_000 },
    );
    await insertedSignal;

    const pending = patch(id, {
      currency: 'EUR',
      confirmRegionalChange: true,
    }).then((res) => res);

    // Determinista: esperamos a que el PATCH esté BLOQUEADO en el FOR UPDATE
    // (no a un sleep fijo) antes de confirmar la caja.
    let blocked = false;
    for (let i = 0; i < 100 && !blocked; i++) {
      const rows = await raw.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND state = 'active'
          AND query LIKE '%FROM "locations"%FOR UPDATE%'`;
      blocked = Number(rows[0].n) > 0;
      if (!blocked) await new Promise((r) => setTimeout(r, 50));
    }
    expect(blocked).toBe(true);

    release();
    await opening;
    const res = await pending;
    expect(res.status).toBe(409);
    expect((res.body as ErrorBody).code).toBe('LOCATION_REGIONAL_CASH_OPEN');
    const after = await raw.location.findUniqueOrThrow({ where: { id } });
    expect(after.currency).toBe('VES');
  });

  it('both currency and zone unconfirmed: the 409 carries both warnings', async () => {
    const id = await newLocation();
    await addExpense(id);
    const res = await patch(id, {
      currency: 'EUR',
      timeZone: 'Asia/Tokyo',
    }).expect(409);
    const body = res.body as ErrorBody;
    expect(body.code).toBe('LOCATION_REGIONAL_CHANGE_UNCONFIRMED');
    expect(body.message).toContain('movimientos en VES');
    expect(body.message).toContain('Las citas conservan su hora');
  });

  it('every history probe makes a currency change need confirmation', async () => {
    const seeds: Record<string, (locationId: string) => Promise<unknown>> = {
      payment: async (locationId) => {
        const patient = await raw.patient.create({
          data: { tenantId: clinic.tenantId, firstName: 'P', lastName: 'Q' },
        });
        const plan = await raw.treatmentPlan.create({
          data: {
            tenantId: clinic.tenantId,
            patientId: patient.id,
            currency: 'VES',
          },
        });
        return raw.payment.create({
          data: {
            tenantId: clinic.tenantId,
            locationId,
            treatmentPlanId: plan.id,
            patientId: patient.id,
            amount: 1,
            currency: 'VES',
            paidAt: new Date('2026-10-01T15:00:00Z'),
          },
        });
      },
      priceList: async (locationId) =>
        raw.priceList.create({
          data: {
            tenantId: clinic.tenantId,
            locationId,
            name: `L ${locationId}`,
            currency: 'VES',
          },
        }),
      inventoryItem: async (locationId) =>
        raw.inventoryItem.create({
          data: {
            tenantId: clinic.tenantId,
            locationId,
            name: 'Guantes',
            unit: 'u',
          },
        }),
      // DX-353: las sondas que no tenían e2e. Cada fila es el ÚNICO historial
      // de la sede. El pago de gasto y el ajuste de caja nunca van solos
      // (tests de abajo).
      appointment: async (locationId) => {
        const patient = await raw.patient.create({
          data: { tenantId: clinic.tenantId, firstName: 'A', lastName: 'B' },
        });
        return raw.appointment.create({
          data: {
            tenantId: clinic.tenantId,
            locationId,
            patientId: patient.id,
            providerId: adminId,
            start: new Date('2026-10-01T14:00:00Z'),
            end: new Date('2026-10-01T14:30:00Z'),
          },
        });
      },
      cancellationPolicyVersion: async (locationId) =>
        raw.cancellationPolicyVersion.create({
          data: {
            tenantId: clinic.tenantId,
            locationId,
            version: 1,
            noticeHours: 24,
            createdById: adminId,
          },
        }),
      closedCashSession: (locationId) => closedCash(locationId),
    };
    for (const [name, seed] of Object.entries(seeds)) {
      const id = await newLocation();
      await seed(id);
      const res = await patch(id, { currency: 'EUR' });
      expect([name, res.status]).toEqual([name, 409]);
      expect((res.body as ErrorBody).code).toBe(
        'LOCATION_REGIONAL_CHANGE_UNCONFIRMED',
      );
    }
    // Control: una sede sin historial cambia de moneda sin confirmar, así que
    // cada 409 de arriba lo pone su fila.
    expect((await patch(await newLocation(), { currency: 'EUR' })).status).toBe(
      200,
    );
  });
  it('DX-353: un pago de gasto siempre comparte sede con su gasto, así que la sonda del gasto ya lo cubre', async () => {
    const elsewhere = await addExpense(await newLocation());
    const id = await newLocation();
    // La FK compuesta (tenantId, expenseId, locationId) impide un pago de
    // gasto en una sede distinta de la del gasto: no existe un historial
    // hecho solo de pagos de gasto.
    await expect(
      raw.expensePayment.create({
        data: {
          tenantId: clinic.tenantId,
          expenseId: elsewhere.id,
          locationId: id,
          amount: 100,
          currency: 'VES',
          method: 'TRANSFER',
          paidOn: new Date('2026-10-02'),
          createdById: adminId,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });

    const expense = await addExpense(id);
    await raw.expensePayment.create({
      data: {
        tenantId: clinic.tenantId,
        expenseId: expense.id,
        locationId: id,
        amount: 100,
        currency: 'VES',
        method: 'TRANSFER',
        paidOn: new Date('2026-10-02'),
        createdById: adminId,
      },
    });
    const res = await patch(id, { currency: 'EUR' });
    expect(res.status).toBe(409);
    expect((res.body as ErrorBody).code).toBe(
      'LOCATION_REGIONAL_CHANGE_UNCONFIRMED',
    );
  });
  it('DX-353: un ajuste de caja siempre va con una caja o un abono de su sede, así que esas sondas ya lo cubren', async () => {
    // Cada «kind» exige su caja de origen o su abono (o la línea de vuelto de
    // un abono) en la MISMA sede (dx_cash_adjustment_guard y DX-570): no
    // existe un historial hecho solo de ajustes.
    const original = await closedCash(await newLocation());
    const id = await newLocation();
    const correction = (originalSessionId: string) =>
      raw.cashSessionAdjustment.create({
        data: {
          tenantId: clinic.tenantId,
          locationId: id,
          kind: 'CORRECTION',
          originalSessionId,
          currency: 'VES',
          method: 'CASH',
          amount: 50,
          reason: 'Corrección de cuadre',
          createdById: adminId,
        },
      });
    // Prisma no expone el texto del RAISE: P2003 es su foreign_key_violation.
    await expect(correction(original.id)).rejects.toMatchObject({
      code: 'P2003',
    });

    await correction((await closedCash(id)).id);
    const res = await patch(id, { currency: 'EUR' });
    expect(res.status).toBe(409);
    expect((res.body as ErrorBody).code).toBe(
      'LOCATION_REGIONAL_CHANGE_UNCONFIRMED',
    );
  });

  // G1-B (DX-350, spec §7): la zona se guarda con su mayúscula canónica, y
  // una zona igual a la guardada salvo mayúsculas no es un cambio.
  it('POST /locations with asia/kolkata stores Asia/Kolkata', async () => {
    const res = await api('post', '/locations')
      .send(
        locationBody(REGIONAL_TOKYO_FIXTURE, {
          name: 'Sede Kolkata',
          timeZone: 'asia/kolkata',
        }),
      )
      .expect(201);
    const body = res.body as LocationBody;
    expect(body.timeZone).toBe('Asia/Kolkata');
    const row = await raw.location.findUniqueOrThrow({
      where: { id: body.id },
    });
    expect(row.timeZone).toBe('Asia/Kolkata');
  });

  /** Zona guardada antes de canonicalizar (G1): tal cual llegó, sin revisar. */
  const storeRawZone = async (id: string, zone: string) => {
    await raw.$executeRawUnsafe(
      `UPDATE "locations" SET "timeZone" = $2, "regionalSettingsReviewedAt" = NULL WHERE "id" = $1::uuid`,
      id,
      zone,
    );
  };

  it('PATCH timeZone differing only in case is not a change even with an open cash session', async () => {
    // Con historial y caja abierta un cambio de zona sería 409: este no lo es.
    const id = await newLocation();
    await addExpense(id);
    await openCash(id);
    await storeRawZone(id, 'asia/tokyo');
    const res = await patch(id, { timeZone: 'ASIA/TOKYO' }).expect(200);
    expect((res.body as LocationBody).timeZone).toBe('Asia/Tokyo');
    const row = await raw.location.findUniqueOrThrow({ where: { id } });
    expect(row.timeZone).toBe('Asia/Tokyo');
    expect(row.regionalSettingsReviewedAt).toBeNull();
  });

  it('case-only zone rewrite is not reviewed nor audited as a regional change', async () => {
    // M5: sin caja ni historial, un cambio de zona real marcaría la sede
    // revisada y se auditaría con antes/después; este solo la canonicaliza.
    const id = await newLocation();
    await storeRawZone(id, 'asia/kolkata');
    const res = await patch(id, { timeZone: 'Asia/Kolkata' }).expect(200);
    const body = res.body as LocationBody;
    expect(body.timeZone).toBe('Asia/Kolkata');
    expect(body.regionalSettingsReviewedAt).toBeNull();
    const row = await raw.location.findUniqueOrThrow({ where: { id } });
    expect(row.timeZone).toBe('Asia/Kolkata');
    expect(row.regionalSettingsReviewedAt).toBeNull();
    const events = await raw.auditEvent.findMany({
      where: { resourceType: 'LOCATION', resourceId: id, action: 'UPDATE' },
    });
    // DX-512 (patrón de DX-360): canonicalizar la zona no es un cambio, así
    // que no deja evento.
    expect(events).toHaveLength(0);
  });

  // G1-B (pre-flight I4): una sede sin formato válido solo falla donde se
  // formatea; las lecturas que solo usan la zona de la principal siguen.
  // DX-351: «sin formato» es un locale que el runtime no soporta.
  it('odontogram and audit still load when the principal location has an unsupported locale', async () => {
    const principal = await raw.location.findFirstOrThrow({
      where: { tenantId: clinic.tenantId, deletedAt: null, isActive: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const patient = await raw.patient.create({
      data: { tenantId: clinic.tenantId, firstName: 'Iris', lastName: 'I' },
    });
    await raw.location.update({
      where: { id: principal.id },
      data: { locale: UNSUPPORTED_LOCALE },
    });
    try {
      await api(
        'get',
        `/patients/${patient.id}/odontogram?asOf=2026-10-20`,
      ).expect(200);
      await api('get', '/audit-events').expect(200);
    } finally {
      await raw.location.update({
        where: { id: principal.id },
        data: { locale: principal.locale },
      });
    }
  });
});
