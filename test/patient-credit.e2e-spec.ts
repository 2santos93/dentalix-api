import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import {
  CatalogKind,
  ClinicRole,
  Prisma,
  PrismaClient,
  Sex,
} from '@prisma/client';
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
import { civilDateIn, civilDayRange } from '../src/shared/time/civil-day';
import {
  UNSUPPORTED_LOCALE,
  REGIONAL_CARACAS_FIXTURE,
  locationBody,
} from './support/location-fixtures';
import {
  holdPlanRowLock,
  settle,
  waitForLockWaiters,
} from './support/postgres-concurrency';

// DX-253 en HTTP real: un plan CANCELADO con 300.000 abonados traspasa 200.000
// a un plan vivo del mismo paciente (el origen queda con 100.000 a favor, el
// destino baja 200.000 y los abonos no cambian); la devolución valida importe,
// moneda, motivo y abonos (400 sin guardar nada), exige caja abierta si la
// clínica lo pide (409), en efectivo es un egreso del arqueo (DX-027) y lleva
// un comprobante numerado por sede; dos devoluciones a la vez: una 201 y otra
// 409; RECEPTION por encima del tope, 403; DENTIST/ASSISTANT, 403; otra
// clínica, 404; Idempotency-Key en las dos escrituras.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const ZONE = 'America/Caracas';
const TODAY = civilDateIn(new Date(), ZONE);

interface TransferBody {
  id: string;
  sourcePlanId: string;
  targetPlanId: string;
  amount: number;
  sourceCreditAfter: number;
}

interface RefundBody {
  id: string;
  number: string;
  amount: number;
  method: string;
  cashSessionId: string | null;
  paymentIds: string[];
  snapshot: {
    number: string;
    patient: { fullName: string };
    amount: number;
    method: string;
    reason: string;
    payments: { id: string; receiptNumber: string }[];
    creditBefore: number;
    creditAfter: number;
  };
}

interface PlanLine {
  id: string;
  paid: number;
  creditMovements: number;
  balance: number;
}

describe('Saldo a favor: traspaso y devolución (e2e, DX-253)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let receptionA: string;
  let dentistA: string;
  let assistantA: string;
  let sede: string;
  let patientId: string;
  let origin: string;
  let target: string;
  let otherPlan: string;
  let originPayment: string;
  let otherPayment: string;

  const api = () => request(app.getHttpServer());
  /**
   * DX-450: el plan retenido FOR NO KEY UPDATE por otra transacción; quien
   * escriba sobre el saldo del plan espera aquí (visto en pg_locks, por PID).
   */
  const holdPlanLock = (planId: string) => holdPlanRowLock(raw, planId);
  /** Lanza las peticiones, espera a que TODAS estén bloqueadas y suelta. */
  const raceOnPlanLock = async (
    planId: string,
    launch: () => request.Test[],
  ): Promise<request.Response[]> => {
    const lock = await holdPlanLock(planId);
    let attempts: ReturnType<typeof settle<request.Response>>[] = [];
    try {
      attempts = launch().map((test) =>
        settle(test as unknown as Promise<request.Response>),
      );
      await waitForLockWaiters(raw, [lock.pid], attempts.length);
    } finally {
      lock.release();
      await lock.done;
    }
    return (await Promise.all(attempts)).map((o) => {
      if (o.status === 'rejected') throw o.reason;
      return o.value;
    });
  };
  const as = (req: request.Test, clinic: Clinic, token = clinic.adminToken) => {
    const withAuth = req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);
    // La sede de A (la de la caja y la serie del comprobante).
    return clinic === a && sede
      ? withAuth.set('X-Location-Id', sede)
      : withAuth;
  };
  const transfer = (
    body: Record<string, unknown>,
    { token = a.adminToken, key }: { token?: string; key?: string } = {},
  ) => {
    const req = as(
      api().post(`/api/v1/treatment-plans/${origin}/credit-transfers`),
      a,
      token,
    );
    return (key ? req.set('Idempotency-Key', key) : req).send(body);
  };
  const refund = (
    body: Record<string, unknown>,
    { token = a.adminToken, key }: { token?: string; key?: string } = {},
  ) => {
    const req = as(
      api().post(`/api/v1/treatment-plans/${origin}/credit-refunds`),
      a,
      token,
    );
    return (key ? req.set('Idempotency-Key', key) : req).send({
      currency: 'VES',
      method: 'CASH',
      reason: 'El paciente se muda de ciudad',
      paymentIds: [originPayment],
      ...body,
    });
  };
  const counts = async () => ({
    transfers: await raw.patientCreditTransfer.count({
      where: { tenantId: a.tenantId },
    }),
    refunds: await raw.patientCreditRefund.count({
      where: { tenantId: a.tenantId },
    }),
    entries: await raw.patientCreditEntry.count({
      where: { tenantId: a.tenantId },
    }),
  });
  const planLines = async (): Promise<PlanLine[]> =>
    (
      (
        await as(
          api().get(`/api/v1/patients/${patientId}/account-statement`),
          a,
        ).expect(200)
      ).body as { plans: PlanLine[] }
    ).plans;

  async function seedPlan(price: number, tag: string): Promise<string> {
    const item = (
      await as(api().post('/api/v1/catalog/items'), a)
        .send({
          code: `DX253-${tag}`,
          kind: CatalogKind.PROCEDURE,
          labelEs: `Corona ${tag}`,
          color: '#2A2B3C',
          defaultPrice: price,
        })
        .expect(201)
    ).body as { id: string };
    const planId = (
      (
        await as(api().post(`/api/v1/patients/${patientId}/treatment-plans`), a)
          .send({ notes: `Plan ${tag}`, currency: 'VES' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const planItem = (
      await as(api().post(`/api/v1/treatment-plans/${planId}/items`), a)
        .send({ toothNumber: '11', catalogItemId: item.id })
        .expect(201)
    ).body as { id: string };
    await as(
      api().patch(`/api/v1/treatment-plans/${planId}/items/${planItem.id}`),
      a,
    )
      .send({ status: 'DONE' })
      .expect(200);
    return planId;
  }

  async function pay(planId: string, amount: number): Promise<string> {
    return (
      (
        await as(api().post(`/api/v1/treatment-plans/${planId}/payments`), a)
          .send({ amount, currency: 'VES', paidAt: TODAY, method: 'TRANSFER' })
          .expect(201)
      ).body as { id: string }
    ).id;
  }

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    a = await registerClinic(app, 'dx253-a');
    b = await registerClinic(app, 'dx253-b');
    sede = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: a.tenantId },
        select: { id: true },
      })
    ).id;
    receptionA = await loginAs(
      app,
      a.host,
      (await seedMember(raw, a, ClinicRole.RECEPTION)).email,
    );
    dentistA = await loginAs(
      app,
      a.host,
      (await seedMember(raw, a, ClinicRole.DENTIST)).email,
    );
    assistantA = await loginAs(
      app,
      a.host,
      (await seedMember(raw, a, ClinicRole.ASSISTANT)).email,
    );
    patientId = (
      (
        await as(api().post('/api/v1/patients'), a)
          .send({
            firstName: 'Ana',
            lastName: 'Favor',
            docType: 'NATIONAL_ID',
            docNumber: 'DX253-1',
            sex: Sex.F,
          })
          .expect(201)
      ).body as { id: string }
    ).id;
    origin = await seedPlan(500_000, 'ORIGEN');
    target = await seedPlan(400_000, 'DESTINO');
    otherPlan = await seedPlan(100_000, 'OTRO');
    originPayment = await pay(origin, 300_000);
    otherPayment = await pay(otherPlan, 10_000);
    await as(api().patch(`/api/v1/treatment-plans/${origin}`), a)
      .send({ status: 'CANCELLED' })
      .expect(200);
  });

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  it('DENTIST y ASSISTANT: 403 en español (API)', async () => {
    for (const token of [dentistA, assistantA]) {
      const res = await transfer(
        { targetPlanId: target, amount: 1, currency: 'VES' },
        { token },
      ).expect(403);
      expect((res.body as { message: string }).message).toMatch(
        /saldo a favor/,
      );
      await refund({ amount: 1 }, { token }).expect(403);
    }
  });

  it('RECEPTION con el tope por defecto (0): 403 en español y nada guardado', async () => {
    const res = await transfer(
      { targetPlanId: target, amount: 1_000, currency: 'VES' },
      { token: receptionA },
    ).expect(403);
    expect((res.body as { message: string }).message).toMatch(
      /Recepción no puede/,
    );
    expect(await counts()).toEqual({ transfers: 0, refunds: 0, entries: 0 });
  });

  it('traspasa 200.000 del plan cancelado a un plan vivo: origen 100.000 a favor, destino −200.000, abonos intactos; Idempotency-Key', async () => {
    const key = randomUUID();
    const body = { targetPlanId: target, amount: 200_000, currency: 'VES' };
    const first = (await transfer(body, { key }).expect(201))
      .body as TransferBody;
    expect(first).toMatchObject({
      sourcePlanId: origin,
      targetPlanId: target,
      amount: 200_000,
      sourceCreditAfter: 100_000,
    });
    const again = (await transfer(body, { key }).expect(201))
      .body as TransferBody;
    expect(again.id).toBe(first.id);
    // DX-432: la huella de idempotencia es interna; ni el alta ni la repetición.
    const dtoKeys = [
      'amount',
      'createdAt',
      'createdById',
      'currency',
      'id',
      'locationId',
      'patientId',
      'reason',
      'sourceCreditAfter',
      'sourcePlanId',
      'targetPlanId',
    ];
    expect(Object.keys(first).sort()).toEqual(dtoKeys);
    expect(Object.keys(again).sort()).toEqual(dtoKeys);
    await transfer({ ...body, amount: 1 }, { key }).expect(422);
    expect(await counts()).toEqual({ transfers: 1, refunds: 0, entries: 2 });

    const lines = await planLines();
    expect(lines.find((p) => p.id === origin)).toMatchObject({
      paid: 300_000,
      creditMovements: -200_000,
      balance: -100_000,
    });
    expect(lines.find((p) => p.id === target)).toMatchObject({
      paid: 0,
      creditMovements: 200_000,
      balance: 200_000,
    });
    const balance = (
      await as(
        api().get(`/api/v1/treatment-plans/${target}/balance`),
        a,
      ).expect(200)
    ).body as { balance: number; creditMovements: number };
    expect(balance).toMatchObject({
      creditMovements: 200_000,
      balance: 200_000,
    });
    const payment = await raw.payment.findUniqueOrThrow({
      where: { id: originPayment },
      select: { amount: true, deletedAt: true, treatmentPlanId: true },
    });
    expect(payment.amount.toNumber()).toBe(300_000);
    expect(payment.deletedAt).toBeNull();
    expect(payment.treatmentPlanId).toBe(origin);
  });

  it('DX-438: el destino sin abonos que recibió el traspaso no cambia de moneda (409 PLAN_CURRENCY_LOCKED_BY_CREDIT) y su saldo sigue visible', async () => {
    const plan = await raw.treatmentPlan.findUniqueOrThrow({
      where: { id: target },
      select: { status: true },
    });
    expect(['DRAFT', 'PRESENTED']).toContain(plan.status);
    expect(
      await raw.payment.count({ where: { treatmentPlanId: target } }),
    ).toBe(0);
    const res = await as(api().patch(`/api/v1/treatment-plans/${target}`), a)
      .send({ currency: 'USD' })
      .expect(409);
    expect(res.body).toMatchObject({
      code: 'PLAN_CURRENCY_LOCKED_BY_CREDIT',
      message:
        'El plan tiene saldo a favor traspasado o devuelto: su moneda ya no cambia, porque ese saldo está en la moneda actual del plan.',
    });
    const balance = (
      await as(
        api().get(`/api/v1/treatment-plans/${target}/balance`),
        a,
      ).expect(200)
    ).body as { planCurrency: string; creditMovements: number };
    expect(balance).toMatchObject({
      planCurrency: 'VES',
      creditMovements: 200_000,
    });
  });

  it('traspaso a un plan cancelado (409) o más que el saldo (400)', async () => {
    await transfer({
      targetPlanId: target,
      amount: 100_000.01,
      currency: 'VES',
    }).expect(400);
    await as(
      api().post(`/api/v1/treatment-plans/${target}/credit-transfers`),
      a,
    )
      .send({ targetPlanId: origin, amount: 1, currency: 'VES' })
      .expect(409);
  });

  it('devolver más que el saldo, en otra moneda, sin motivo o con un abono de otro plan: 400 en español sin guardar nada', async () => {
    const before = await counts();
    const cases: Record<string, unknown>[] = [
      { amount: 100_000.01 },
      { amount: 1_000, currency: 'USD' },
      { amount: 1_000, reason: '' },
      { amount: 1_000, reason: undefined },
      { amount: 1_000, paymentIds: [] },
      { amount: 1_000, paymentIds: [otherPayment] },
    ];
    for (const body of cases) {
      const res = await refund(body).expect(400);
      expect(JSON.stringify(res.body)).toMatch(
        /saldo a favor|moneda|motivo|abono/,
      );
    }
    expect(await counts()).toEqual(before);
  });

  it('D1: con varias sedes, una devolución en efectivo sin sede explícita es 400 en español y no guarda nada', async () => {
    // Una segunda sede: sin cabecera ya no hay una única sede posible.
    await as(api().post('/api/v1/locations'), a)
      .send(locationBody(REGIONAL_CARACAS_FIXTURE, { name: 'Sede Norte' }))
      .expect(201);
    const before = await counts();
    const res = await api()
      .post(`/api/v1/treatment-plans/${origin}/credit-refunds`)
      .set('X-Tenant-Host', a.host)
      .set('Authorization', `Bearer ${a.adminToken}`)
      .send({
        amount: 1_000,
        currency: 'VES',
        method: 'CASH',
        reason: 'El paciente se muda de ciudad',
        paymentIds: [originPayment],
      })
      .expect(400);
    expect((res.body as { message: string }).message).toBe(
      'Elige la sede de la caja de la que sale el efectivo.',
    );
    expect(await counts()).toEqual(before);
  });

  it('con «exigir caja abierta» y sin caja, la devolución en efectivo es 409', async () => {
    await as(api().put('/api/v1/cash-sessions/settings'), a)
      .send({ requireOpenSession: true, blindClose: false })
      .expect(200);
    const res = await refund({ amount: 1_000 }).expect(409);
    expect((res.body as { message: string }).message).toMatch(/caja abierta/);
  });

  it('en efectivo con caja abierta es un egreso del arqueo y sale en el detalle; comprobante numerado', async () => {
    const session = (
      await as(api().post('/api/v1/cash-sessions/open'), a)
        .send({ floats: [{ currency: 'VES', amount: 50_000 }] })
        .expect(201)
    ).body as { id: string };
    const key = randomUUID();
    const res = (await refund({ amount: 40_000 }, { key }).expect(201))
      .body as RefundBody;
    expect(res.number).toMatch(/^DEV-[A-Z0-9]+-000001$/);
    // DX-432: ninguna huella ni interno de idempotencia en la respuesta.
    expect(JSON.stringify(res)).not.toMatch(/idempotency/i);
    expect(res).toMatchObject({
      amount: 40_000,
      method: 'CASH',
      cashSessionId: session.id,
      paymentIds: [originPayment],
    });
    expect(res.snapshot).toMatchObject({
      number: res.number,
      patient: { fullName: 'Ana Favor' },
      reason: 'El paciente se muda de ciudad',
      creditBefore: 100_000,
      creditAfter: 60_000,
    });
    expect(res.snapshot.payments[0].id).toBe(originPayment);
    expect(res.snapshot.payments[0].receiptNumber).toMatch(/-\d{6}$/);
    // Idempotency-Key: la misma petición devuelve la misma devolución.
    const again = (await refund({ amount: 40_000 }, { key }).expect(201))
      .body as RefundBody;
    expect(again.id).toBe(res.id);

    const detail = (
      await as(api().get(`/api/v1/cash-sessions/${session.id}`), a).expect(200)
    ).body as {
      expected: { currency: string; method: string; expected: number }[];
      creditRefunds: { number: string; amount: number }[];
    };
    expect(
      detail.expected.find((l) => l.currency === 'VES' && l.method === 'CASH')
        ?.expected,
    ).toBe(10_000);
    expect(detail.creditRefunds).toEqual([
      expect.objectContaining({ number: res.number, amount: 40_000 }),
    ]);

    const receipt = (
      await as(api().get(`/api/v1/credit-refunds/${res.id}`), a).expect(200)
    ).body as RefundBody;
    expect(receipt.snapshot.number).toBe(res.number);

    // DX-354: el comprobante lleva la región de su sede (también en el
    // listado de movimientos) y, sin reloj, `null` con 200.
    const caracas = {
      timeZone: 'America/Caracas',
      locale: 'es-VE',
      hourCycle: 'h23',
    };
    const regionalOf = async () =>
      (
        (await as(api().get(`/api/v1/credit-refunds/${res.id}`), a).expect(200))
          .body as { regional: unknown }
      ).regional;
    expect(await regionalOf()).toEqual(caracas);
    expect((res as unknown as { regional: unknown }).regional).toEqual(caracas);
    const movements = (
      await as(
        api().get(`/api/v1/patients/${patientId}/credit-movements`),
        a,
      ).expect(200)
    ).body as { refunds: { id: string; regional: unknown }[] };
    expect(movements.refunds.find((r) => r.id === res.id)?.regional).toEqual(
      caracas,
    );
    await raw.location.update({
      where: { id: sede },
      data: { locale: UNSUPPORTED_LOCALE },
    });
    try {
      expect(await regionalOf()).toBeNull();
    } finally {
      await raw.location.update({
        where: { id: sede },
        data: { locale: caracas.locale },
      });
    }
  });

  it('dos devoluciones a la vez sobre el mismo saldo: una 201 y otra 409', async () => {
    const [x, y] = await raceOnPlanLock(origin, () => [
      refund({ amount: 40_000, method: 'TRANSFER' }),
      refund({ amount: 40_000, method: 'TRANSFER' }),
    ]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    const lines = await planLines();
    expect(lines.find((p) => p.id === origin)?.balance).toBe(-20_000);
  });

  it('RECEPTION hasta el tope: dentro devuelve, por encima 403; solo ADMIN cambia el tope', async () => {
    await as(api().put('/api/v1/patient-credit/policy'), a, receptionA)
      .send({ receptionMaxAmount: 1_000_000 })
      .expect(403);
    await as(api().put('/api/v1/patient-credit/policy'), a)
      .send({ receptionMaxAmount: 10_000 })
      .expect(200);
    await refund(
      { amount: 10_000.01, method: 'TRANSFER' },
      { token: receptionA },
    ).expect(403);
    const ok = (
      await refund(
        { amount: 10_000, method: 'TRANSFER' },
        { token: receptionA },
      ).expect(201)
    ).body as RefundBody;
    expect(ok.number).toMatch(/-000003$/);
  });

  it('DX-432: el cambio del tope queda auditado con antes y después en la misma transacción; RECEPTION no lo cambia; sin cambio, sin evento', async () => {
    const policyEvents = () =>
      raw.auditEvent.findMany({
        where: {
          tenantId: a.tenantId,
          resourceType: 'PATIENT_CREDIT',
          metadata: { path: ['reason'], equals: 'POLICY' },
        },
        orderBy: { occurredAt: 'asc' },
      });
    const before = await policyEvents();
    // RECEPTION y DENTIST: 403 y ni cambio ni evento.
    for (const token of [receptionA, dentistA]) {
      await as(api().put('/api/v1/patient-credit/policy'), a, token)
        .send({ receptionMaxAmount: 777 })
        .expect(403);
    }
    expect(
      (await as(api().get('/api/v1/patient-credit/policy'), a).expect(200))
        .body,
    ).toEqual({ receptionMaxAmount: 10_000 });
    // Valores inválidos: 400 y nada.
    for (const bad of [-1, 'diez', 1.234]) {
      await as(api().put('/api/v1/patient-credit/policy'), a)
        .send({ receptionMaxAmount: bad })
        .expect(400);
    }
    expect(await policyEvents()).toHaveLength(before.length);

    await as(api().put('/api/v1/patient-credit/policy'), a)
      .send({ receptionMaxAmount: 2_500.5 })
      .expect(200);
    const events = await policyEvents();
    expect(events).toHaveLength(before.length + 1);
    expect(events[events.length - 1]).toMatchObject({
      action: 'UPDATE',
      actorUserId: a.adminUserId,
      metadata: {
        reason: 'POLICY',
        changedFields: ['creditReceptionMaxAmount'],
        configChange: {
          before: { creditReceptionMaxAmount: 10_000 },
          after: { creditReceptionMaxAmount: 2_500.5 },
        },
      },
    });
    // El mismo valor otra vez: 200 y sin evento nuevo.
    await as(api().put('/api/v1/patient-credit/policy'), a)
      .send({ receptionMaxAmount: 2_500.5 })
      .expect(200);
    expect(await policyEvents()).toHaveLength(before.length + 1);
    // Se deja como estaba para el resto de la suite.
    await as(api().put('/api/v1/patient-credit/policy'), a)
      .send({ receptionMaxAmount: 10_000 })
      .expect(200);
  });

  it('DX-432: el estado de cuenta dice por qué no se anula un abono de referencia de una devolución (y solo ese)', async () => {
    const movements = (
      await as(
        api().get(`/api/v1/patients/${patientId}/account-statement`),
        a,
      ).expect(200)
    ).body as {
      movements: {
        id: string;
        canVoid: boolean;
        voidBlockedReason: string | null;
      }[];
    };
    const byId = new Map(movements.movements.map((m) => [m.id, m]));
    expect(byId.get(originPayment)?.voidBlockedReason).toMatch(
      /^No se puede anular: el abono es referencia de la devolución DEV-[A-Z0-9]+-\d{6}/,
    );
    expect(byId.get(otherPayment)?.voidBlockedReason).toBeNull();
  });

  it('DX-432: ni el alta, ni el comprobante, ni el listado exponen idempotencyFingerprint', async () => {
    // Los de hasta aquí se crearon con la API (el alta ya se comprobó arriba).
    const listed = (
      await as(
        api().get(`/api/v1/patients/${patientId}/credit-movements`),
        a,
      ).expect(200)
    ).body as { transfers: object[]; refunds: { id: string }[] };
    expect(listed.refunds.length).toBeGreaterThan(0);
    const fetched = (
      await as(
        api().get(`/api/v1/credit-refunds/${listed.refunds[0].id}`),
        a,
      ).expect(200)
    ).body as RefundBody;
    for (const body of [fetched, ...listed.transfers, ...listed.refunds]) {
      expect(JSON.stringify(body)).not.toMatch(/idempotency/i);
    }
  });

  it('DX-517-quater: los 403 de tope dicen el importe con el texto propio de la moneda de la clínica', async () => {
    await as(api().put('/api/v1/patient-credit/policy'), a)
      .send({ receptionMaxAmount: 100 })
      .expect(200);
    await raw.tenant.update({
      where: { id: a.tenantId },
      data: { currencyTexts: { VES: 'Bs.' } },
    });
    try {
      const denied = await refund(
        { amount: 100.01, method: 'TRANSFER' },
        { token: receptionA },
      ).expect(403);
      expect((denied.body as { message: string }).message).toBe(
        'Recepción puede mover hasta Bs.\u00a0100,00 por operación: pídeselo a administración.',
      );
    } finally {
      await raw.tenant.update({
        where: { id: a.tenantId },
        data: { currencyTexts: {} },
      });
      await as(api().put('/api/v1/patient-credit/policy'), a)
        .send({ receptionMaxAmount: 10_000 })
        .expect(200);
    }
  });

  it('el 403 del tope de RECEPCIÓN dice el importe con el formato de la sede (DX-354b); sin formato, 409', async () => {
    await as(api().put('/api/v1/patient-credit/policy'), a)
      .send({ receptionMaxAmount: 100 })
      .expect(200);
    try {
      const before = await counts();
      const denied = await refund(
        { amount: 100.01, method: 'TRANSFER' },
        { token: receptionA },
      ).expect(403);
      expect((denied.body as { message: string }).message).toBe(
        'Recepción puede mover hasta VES\u00a0100,00 por operación: pídeselo a administración.',
      );

      const location = await raw.location.findUniqueOrThrow({
        where: { id: sede },
        select: { locale: true, hourCycle: true },
      });
      await raw.location.update({
        where: { id: sede },
        data: { locale: UNSUPPORTED_LOCALE },
      });
      try {
        const none = await refund(
          { amount: 100.01, method: 'TRANSFER' },
          { token: receptionA },
        ).expect(409);
        expect(none.body).toMatchObject({
          code: 'LOCATION_LOCALE_REQUIRED',
          locationId: sede,
        });
      } finally {
        await raw.location.update({ where: { id: sede }, data: location });
      }
      expect(await counts()).toEqual(before);
    } finally {
      await as(api().put('/api/v1/patient-credit/policy'), a)
        .send({ receptionMaxAmount: 10_000 })
        .expect(200);
    }
  });

  it('DX-462: el tope de RECEPCIÓN se acumula por día y sede: lo ya devuelto hoy cuenta, la que pasa del tope es 403 con lo que queda; ADMIN 201', async () => {
    // Estado propio: un plan cancelado con saldo a favor solo para este test.
    const plan = await seedPlan(5_000, 'TOPE');
    const payment = await pay(plan, 1_000);
    await as(api().patch(`/api/v1/treatment-plans/${plan}`), a)
      .send({ status: 'CANCELLED' })
      .expect(200);
    const refundOwn = (amount: number, token: string) =>
      as(
        api().post(`/api/v1/treatment-plans/${plan}/credit-refunds`),
        a,
        token,
      ).send({
        amount,
        currency: 'VES',
        method: 'TRANSFER',
        reason: 'El paciente se muda de ciudad',
        paymentIds: [payment],
      });
    // Lo que receptionA ya devolvió hoy en la sede (día civil de la sede).
    const user = await raw.user.findFirstOrThrow({
      where: { email: `reception@${a.subdomain}.test` },
      select: { id: true },
    });
    const zone = (
      await raw.location.findFirstOrThrow({
        where: { id: sede },
        select: { timeZone: true },
      })
    ).timeZone;
    const range = civilDayRange(civilDateIn(new Date(), zone), zone);
    const used = await raw.patientCreditRefund.aggregate({
      where: {
        tenantId: a.tenantId,
        locationId: sede,
        createdById: user.id,
        currency: 'VES',
        createdAt: { gte: range.start, lt: range.end },
      },
      _sum: { amount: true },
    });
    const usedToday = used._sum.amount?.toNumber() ?? 0;
    // Tope = lo usado + 100: caben 60 y 40, y la segunda de 60 pasa.
    await as(api().put('/api/v1/patient-credit/policy'), a)
      .send({ receptionMaxAmount: usedToday + 100 })
      .expect(200);
    try {
      await refundOwn(60, receptionA).expect(201);
      const before = await counts();
      const denied = await refundOwn(60, receptionA).expect(403);
      expect((denied.body as { message: string }).message).toBe(
        'Supera tu tope diario de devoluciones en esta sede. Te quedan VES\u00a040,00 hoy; pide a un administrador que la registre.',
      );
      expect(await counts()).toEqual(before);
      // DX-517-quater: con el texto propio de la moneda de la clínica.
      await raw.tenant.update({
        where: { id: a.tenantId },
        data: { currencyTexts: { VES: 'Bs.' } },
      });
      try {
        const withText = await refundOwn(60, receptionA).expect(403);
        expect((withText.body as { message: string }).message).toBe(
          'Supera tu tope diario de devoluciones en esta sede. Te quedan Bs.\u00a040,00 hoy; pide a un administrador que la registre.',
        );
      } finally {
        await raw.tenant.update({
          where: { id: a.tenantId },
          data: { currencyTexts: {} },
        });
      }
      // Lo que queda sí se puede devolver.
      await refundOwn(40, receptionA).expect(201);
      // ADMIN no tiene tope diario.
      await refundOwn(200, a.adminToken).expect(201);
    } finally {
      await as(api().put('/api/v1/patient-credit/policy'), a)
        .send({ receptionMaxAmount: 10_000 })
        .expect(200);
    }
  });

  it('inmutable: la app no puede actualizar ni borrar un asiento', async () => {
    const entry = await raw.patientCreditEntry.findFirstOrThrow({
      where: { tenantId: a.tenantId },
    });
    await expect(
      raw.patientCreditEntry.update({
        where: { id: entry.id },
        data: { amount: 1 },
      }),
    ).rejects.toThrow(/registro contable/);
  });

  // ISOLATION_COVERS: POST /treatment-plans/:id/credit-transfers
  // ISOLATION_COVERS: POST /treatment-plans/:id/credit-refunds
  // ISOLATION_COVERS: GET /credit-refunds/:id
  // ISOLATION_COVERS: GET /patients/:id/credit-movements
  it('otra clínica: 404 sobre el plan y el comprobante de A', async () => {
    const refundId = (
      await raw.patientCreditRefund.findFirstOrThrow({
        where: { tenantId: a.tenantId },
        select: { id: true },
      })
    ).id;
    await as(api().get(`/api/v1/credit-refunds/${refundId}`), b).expect(404);
    await as(
      api().post(`/api/v1/treatment-plans/${origin}/credit-transfers`),
      b,
    )
      .send({ targetPlanId: target, amount: 1, currency: 'VES' })
      .expect(404);
    await as(api().post(`/api/v1/treatment-plans/${origin}/credit-refunds`), b)
      .send({
        amount: 1,
        currency: 'VES',
        method: 'CASH',
        reason: 'Intento ajeno',
        paymentIds: [originPayment],
      })
      .expect(404);
    await as(
      api().get(`/api/v1/patients/${patientId}/credit-movements`),
      b,
    ).expect(404);
  });

  it('un plan de destino o un abono de referencia de otra clínica no se aceptan y no guardan nada', async () => {
    const tenantB = b.tenantId;
    const locationB = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: tenantB },
        select: { id: true },
      })
    ).id;
    const patientB = await raw.patient.create({
      data: {
        tenantId: tenantB,
        firstName: 'Bea',
        lastName: 'Ajena',
        docNumber: 'DX253-B',
      },
    });
    const planB = await raw.treatmentPlan.create({
      data: {
        tenantId: tenantB,
        patientId: patientB.id,
        currency: 'VES',
        status: 'ACCEPTED',
      },
    });
    const paymentB = await raw.payment.create({
      data: {
        tenantId: tenantB,
        locationId: locationB,
        treatmentPlanId: planB.id,
        patientId: patientB.id,
        amount: 1_000,
        currency: 'VES',
        paidAt: new Date(),
        method: 'CASH',
      },
    });
    const before = await counts();
    await transfer({
      targetPlanId: planB.id,
      amount: 1,
      currency: 'VES',
    }).expect(404);
    await refund({
      amount: 1,
      method: 'TRANSFER',
      paymentIds: [paymentB.id],
    }).expect(400);
    expect(await counts()).toEqual(before);
  });

  it('lista los movimientos del paciente y los audita', async () => {
    const res = (
      await as(
        api().get(`/api/v1/patients/${patientId}/credit-movements`),
        a,
      ).expect(200)
    ).body as {
      transfers: { createdById: string; createdByName: string | null }[];
      refunds: unknown[];
    };
    expect(res.transfers).toHaveLength(1);
    // DX-432: quién traspasó, con su nombre (el comprobante ya trae el de la devolución).
    const admin = await raw.user.findUniqueOrThrow({
      where: { id: a.adminUserId },
      select: { fullName: true },
    });
    expect(res.transfers[0]).toMatchObject({
      createdById: a.adminUserId,
      createdByName: admin.fullName,
    });
    // 3 de antes + 3 del tope diario (DX-462: 60, 40 de RECEPCIÓN y 200 de ADMIN).
    expect(res.refunds).toHaveLength(6);
    const events = await raw.auditEvent.count({
      where: {
        tenantId: a.tenantId,
        resourceType: 'PATIENT_CREDIT',
        action: 'CREATE',
      },
    });
    expect(events).toBeGreaterThanOrEqual(4);
  });
  describe('anular un abono cuyo saldo a favor ya salió del plan (409)', () => {
    const voidPayment = (paymentId: string, token = a.adminToken) =>
      as(api().delete(`/api/v1/payments/${paymentId}`), a, token).send({
        reason: 'Registrado por error',
      });
    const isLive = async (paymentId: string): Promise<boolean> =>
      (
        await raw.payment.findUniqueOrThrow({
          where: { id: paymentId },
          select: { deletedAt: true },
        })
      ).deletedAt === null;
    const cancel = (planId: string) =>
      as(api().patch(`/api/v1/treatment-plans/${planId}`), a)
        .send({ status: 'CANCELLED' })
        .expect(200);
    const transferFrom = (planId: string, amount: number) =>
      as(api().post(`/api/v1/treatment-plans/${planId}/credit-transfers`), a)
        .send({ targetPlanId: target, amount, currency: 'VES' })
        .expect(201);

    it('el abono de referencia de una devolución no se anula', async () => {
      const res = await voidPayment(originPayment).expect(409);
      expect((res.body as { message: string }).message).toMatch(
        /^No se puede anular: el abono es referencia de la devolución DEV-[A-Z0-9]+-000001/,
      );
      expect(await isLive(originPayment)).toBe(true);
    });

    it('si sin el abono el saldo traspasado queda al descubierto: 409; si alcanza, se anula', async () => {
      const plan = await seedPlan(100_000, 'ANULA');
      const big = await pay(plan, 60_000);
      const small = await pay(plan, 40_000);
      await cancel(plan);
      await transferFrom(plan, 50_000);

      // 60.000 + 40.000 − 50.000 = 50.000 a favor: anular 40.000 deja 10.000.
      await voidPayment(small).expect(200);
      // Sin los 60.000, el plan habría dado 50.000 que no tiene.
      const res = await voidPayment(big).expect(409);
      expect((res.body as { message: string }).message).toMatch(
        /ya se traspasó o se devolvió/,
      );
      expect(await isLive(big)).toBe(true);
      const line = (await planLines()).find((p) => p.id === plan);
      expect(line).toMatchObject({
        paid: 60_000,
        creditMovements: -50_000,
        balance: -10_000,
      });
    });

    it('cobro dividido (DX-390): anular una línea mira el cobro entero y no anula ninguna', async () => {
      const plan = await seedPlan(100_000, 'DIVIDIDO');
      const methods = (
        await as(api().get('/api/v1/payment-methods'), a).expect(200)
      ).body as { id: string; legacyMethod: string | null }[];
      const split = (
        await as(
          api().post(`/api/v1/treatment-plans/${plan}/split-payments`),
          a,
        )
          .send({
            paidAt: TODAY,
            lines: [
              {
                amount: 30_000,
                currency: 'VES',
                paymentMethodId: methods.find((m) => m.legacyMethod === 'CARD')!
                  .id,
                reference: 'DX253-T1',
              },
              {
                amount: 20_000,
                currency: 'VES',
                paymentMethodId: methods.find(
                  (m) => m.legacyMethod === 'TRANSFER',
                )!.id,
                reference: 'DX253-T2',
              },
            ],
          })
          .expect(201)
      ).body as { payments: { id: string }[] };
      const [first, second] = split.payments.map((p) => p.id);
      await cancel(plan);
      // Solo 10.000 salen, pero la línea 2 arrastra la 1: 50.000 anulados.
      await transferFrom(plan, 10_000);
      await voidPayment(second).expect(409);
      expect(await isLive(first)).toBe(true);
      expect(await isLive(second)).toBe(true);
    });

    it('un abono de un plan sin salidas se sigue anulando', async () => {
      const plan = await seedPlan(100_000, 'LIBRE');
      const payment = await pay(plan, 5_000);
      await voidPayment(payment).expect(200);
      expect(await isLive(payment)).toBe(false);
    });

    it('anulación y devolución a la vez sobre el mismo saldo: nunca las dos', async () => {
      const plan = await seedPlan(100_000, 'CARRERA');
      const payment = await pay(plan, 30_000);
      await cancel(plan);
      const [voided, refunded] = await raceOnPlanLock(plan, () => [
        voidPayment(payment),
        as(
          api().post(`/api/v1/treatment-plans/${plan}/credit-refunds`),
          a,
        ).send({
          amount: 30_000,
          currency: 'VES',
          method: 'TRANSFER',
          reason: 'Devolución en carrera',
          paymentIds: [payment],
        }),
      ]);
      const statuses = [voided.status, refunded.status];
      // O se anula primero (la devolución ve 0 a favor o el abono anulado), o
      // se devuelve primero (la anulación ve la referencia): una sola gana.
      expect(statuses.filter((code) => code < 300)).toHaveLength(1);
      const line = (await planLines()).find((p) => p.id === plan);
      expect(line?.balance).toBe(0);
    });
  });
});
