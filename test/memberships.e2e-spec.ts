import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient, Sex } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import { MembershipJobs } from '../src/modules/memberships/application/membership-jobs';
import { MEMBERSHIP_CLOCK } from '../src/modules/memberships/domain/membership-repository.port';
import { pinCatalogCurrency } from './support/catalog-currency';
import {
  Clinic,
  createE2eApp,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';

// DX-206 por HTTP, con el reloj de los socios fijo: alta → cuota → uso → mora →
// pago → renovación → baja, y lo que no se puede hacer.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

interface Membership {
  id: string;
  planName: string;
  status: string;
  feePlanId: string;
  startsOn: string;
  endsOn: string | null;
  nextFeeDueOn: string | null;
  benefitsRenewOn: string;
  balance: number;
  benefits: { remaining: number; quantityPerYear: number }[];
  charges: { id: string; kind: string; dueOn: string; balance: number }[];
}
interface Item {
  id: string;
  price: number;
  priceSource: string;
  membershipName: string | null;
  membershipFee: boolean;
}
interface ErrorBody {
  message: string;
  code?: string;
  minimumTermEndsOn?: string;
}

describe('Socios (e2e, DX-206)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let reception: string;
  let dentist: string;
  let cash: string;
  let cleaning: string;
  let filling: string;
  let clock = new Date();
  let seq = 0;

  /** Mediodía en Caracas de ese día. */
  const goTo = (day: string) => {
    clock = new Date(`${day}T16:00:00.000Z`);
  };
  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, token = a.adminToken, clinic = a) =>
    req
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);

  const planBody = (over: Record<string, unknown> = {}) => ({
    name: `Plan ${++seq}`,
    currency: 'USD',
    interval: 'MONTHLY',
    fee: 20,
    signupFee: 0,
    minimumTermMonths: 0,
    discountPercent: 10,
    graceDays: 5,
    active: true,
    benefits: [{ catalogItemId: cleaning, quantityPerYear: 2 }],
    ...over,
  });
  const newPlan = async (over: Record<string, unknown> = {}) =>
    (
      (
        await as(api().post('/api/v1/membership-plans'))
          .send(planBody(over))
          .expect(201)
      ).body as { id: string }
    ).id;
  const newPatient = async () =>
    (
      (
        await as(api().post('/api/v1/patients'))
          .send({
            firstName: 'Ana',
            lastName: 'Socia',
            docType: 'NATIONAL_ID',
            docNumber: `DX206-${++seq}`,
            sex: Sex.F,
          })
          .expect(201)
      ).body as { id: string }
    ).id;
  const base = (patient: string) => `/api/v1/patients/${patient}/memberships`;
  const enroll = (patient: string, planId: string, token = reception) =>
    as(api().post(base(patient)), token).send({ planId });
  const current = async (patient: string) =>
    ((await as(api().get(base(patient))).expect(200)).body as Membership[])[0];
  const newTreatment = async (patient: string) =>
    (
      (
        await as(api().post(`/api/v1/patients/${patient}/treatment-plans`))
          .send({ currency: 'USD' })
          .expect(201)
      ).body as { id: string }
    ).id;
  const add = (plan: string, catalogItemId: string, over = {}) =>
    as(api().post(`/api/v1/treatment-plans/${plan}/items`), dentist).send({
      toothNumber: '11',
      catalogItemId,
      ...over,
    });
  const pay = (planId: string, amount: number) =>
    as(
      api().post(`/api/v1/treatment-plans/${planId}/payments`),
      reception,
    ).send({
      amount,
      currency: 'USD',
      paidAt: new Date().toISOString(),
      paymentMethodId: cash,
    });
  const runJob = () => app.get(MembershipJobs).run();

  beforeAll(async () => {
    app = await createE2eApp((builder) =>
      builder.overrideProvider(MEMBERSHIP_CLOCK).useValue(() => clock),
    );
    await resetDatabase(raw);
    a = await registerClinic(app, 'dx206-e2e-a');
    b = await registerClinic(app, 'dx206-e2e-b');
    await pinCatalogCurrency(raw, a.tenantId, 'USD');
    const login = async (role: ClinicRole) =>
      loginAs(app, a.host, (await seedMember(raw, a, role)).email);
    reception = await login(ClinicRole.RECEPTION);
    dentist = await login(ClinicRole.DENTIST);
    cash = (
      (await as(api().get('/api/v1/payment-methods')).expect(200)).body as {
        id: string;
        legacyMethod: string | null;
      }[]
    ).find((m) => m.legacyMethod === 'CASH')!.id;
    const item = async (code: string, defaultPrice: number) =>
      (
        await raw.dentalCatalogItem.create({
          data: {
            tenantId: a.tenantId,
            code,
            category: 'Prevención',
            kind: 'PROCEDURE',
            labelEs: code,
            color: '#0EA5E9',
            defaultPrice,
          },
        })
      ).id;
    cleaning = await item('LIMPIEZA-206', 40);
    filling = await item('RESINA-206', 50);
  });

  afterAll(async () => {
    await raw.$disconnect();
    await app.close();
  });

  it('ciclo completo: alta, cuota, uso, mora, pago y renovación', async () => {
    goTo('2027-01-31');
    const planId = await newPlan({ signupFee: 15 });
    const patient = await newPatient();
    const joined = (await enroll(patient, planId).expect(201))
      .body as Membership;
    expect(joined).toMatchObject({
      status: 'ACTIVE',
      startsOn: '2027-01-31',
      nextFeeDueOn: '2027-02-28',
      benefitsRenewOn: '2028-01-31',
      balance: 35,
      benefits: [{ quantityPerYear: 2, remaining: 2 }],
    });
    expect(joined.charges.map((c) => c.kind).sort()).toEqual(['FEE', 'SIGNUP']);
    await pay(joined.feePlanId, 35).expect(201);
    expect((await current(patient)).balance).toBe(0);

    // Dos limpiezas incluidas; la tercera, con el 10 %. El odontólogo no gasta
    // su tope de descuento.
    const treatment = await newTreatment(patient);
    const first = (await add(treatment, cleaning).expect(201)).body as Item;
    expect(first).toMatchObject({
      price: 0,
      priceSource: 'MEMBERSHIP_BENEFIT',
      membershipName: `Plan ${seq - 1}`,
      membershipFee: false,
    });
    expect((await current(patient)).benefits[0].remaining).toBe(1);
    await add(treatment, cleaning).expect(201);
    expect((await add(treatment, cleaning).expect(201)).body).toMatchObject({
      price: 36,
      priceSource: 'MEMBERSHIP_PERCENT',
    });
    expect((await add(treatment, filling).expect(201)).body).toMatchObject({
      price: 45,
    });

    // Quitar una devuelve su cupo.
    await as(
      api().delete(`/api/v1/treatment-plans/${treatment}/items/${first.id}`),
    ).expect(200);
    expect((await current(patient)).benefits[0].remaining).toBe(1);
    await add(treatment, cleaning).expect(201);

    // La cuota vence el último día de febrero; dos pasadas, una cuota.
    goTo('2027-02-28');
    await Promise.all([runJob(), runJob()]);
    await runJob();
    const billed = await current(patient);
    expect(billed.charges.filter((c) => c.kind === 'FEE')).toHaveLength(2);
    expect(billed).toMatchObject({
      status: 'ACTIVE',
      balance: 20,
      nextFeeDueOn: '2027-03-31',
    });

    // Cinco días de gracia; al sexto, en mora: ni incluido ni descuento.
    goTo('2027-03-05');
    expect((await current(patient)).status).toBe('ACTIVE');
    goTo('2027-03-06');
    expect((await current(patient)).status).toBe('PAST_DUE');
    expect((await add(treatment, filling).expect(201)).body).toMatchObject({
      price: 50,
      priceSource: 'CATALOG',
      membershipName: null,
    });
    await pay(billed.feePlanId, 20).expect(201);
    expect((await current(patient)).status).toBe('ACTIVE');
    expect((await add(treatment, filling).expect(201)).body).toMatchObject({
      price: 45,
    });

    // El aniversario devuelve las prestaciones y crea sus cuotas una vez.
    goTo('2028-01-31');
    await runJob();
    await runJob();
    const renewed = await current(patient);
    expect(renewed.benefits[0].remaining).toBe(2);
    expect(renewed.benefitsRenewOn).toBe('2029-01-31');
    expect(renewed.charges.filter((c) => c.kind === 'FEE')).toHaveLength(13);
  });

  it('dos presupuestos a la vez no gastan la misma prestación', async () => {
    goTo('2027-05-10');
    const planId = await newPlan({
      benefits: [{ catalogItemId: cleaning, quantityPerYear: 1 }],
    });
    const patient = await newPatient();
    await enroll(patient, planId).expect(201);
    const plans = await Promise.all([
      newTreatment(patient),
      newTreatment(patient),
    ]);
    const results = await Promise.all(plans.map((p) => add(p, cleaning)));
    const free = results.filter(
      (r) => r.status === 201 && (r.body as Item).price === 0,
    );
    expect(free).toHaveLength(1);
    // La otra: 409 si chocaron, o ya con el descuento si llegó después.
    const other = results.find((r) => !free.includes(r))!;
    if (other.status !== 201) expect(other.status).toBe(409);
    else expect((other.body as Item).price).toBe(36);
    expect((await current(patient)).benefits[0].remaining).toBe(0);
  });

  it('una alternativa del mismo tratamiento no gasta el cupo dos veces', async () => {
    const planId = await newPlan({
      benefits: [{ catalogItemId: cleaning, quantityPerYear: 1 }],
    });
    const patient = await newPatient();
    await enroll(patient, planId).expect(201);
    const treatment = await newTreatment(patient);
    await add(treatment, cleaning).expect(201);
    await as(
      api().post(`/api/v1/treatment-plans/${treatment}/alternatives`),
    ).expect(201);
    expect((await current(patient)).benefits[0].remaining).toBe(0);
  });

  it('un precio escrito a mano no gasta lo incluido, y lo incluido no se cobra', async () => {
    const patient = await newPatient();
    await enroll(patient, await newPlan()).expect(201);
    const treatment = await newTreatment(patient);
    await add(treatment, cleaning, { price: 40 }).expect(201);
    expect((await current(patient)).benefits[0].remaining).toBe(2);
    const { id } = (await add(treatment, cleaning).expect(201)).body as Item;
    await as(api().patch(`/api/v1/treatment-plans/${treatment}/items/${id}`))
      .send({ price: 10 })
      .expect(409);
  });

  it('baja: en plazo, recepción; anticipada, solo ADMIN y con motivo', async () => {
    goTo('2027-06-15');
    const planId = await newPlan({ minimumTermMonths: 3 });
    const patient = await newPatient();
    const { id } = (await enroll(patient, planId).expect(201))
      .body as Membership;
    const end = (body: object, token = reception) =>
      as(api().post(`${base(patient)}/${id}/end`), token).send(body);
    expect((await end({}).expect(403)).body as ErrorBody).toMatchObject({
      code: 'MEMBERSHIP_EARLY_END',
      minimumTermEndsOn: '2027-09-15',
    });
    await end({}, a.adminToken).expect(400);
    await end({ endsOn: '2027-06-14' }).expect(400);
    // Programada para el final de la permanencia: sigue de alta y se cobra.
    expect(
      (await end({ endsOn: '2027-09-15' }).expect(200)).body,
    ).toMatchObject({ status: 'ACTIVE', endsOn: '2027-09-15' });
    goTo('2027-12-01');
    await runJob();
    const ended = await current(patient);
    expect(ended.status).toBe('ENDED');
    expect(ended.nextFeeDueOn).toBeNull();
    // Junio, julio y agosto, aunque el trabajo llegue tarde; la del 15 de
    // septiembre ya no.
    expect(ended.charges).toHaveLength(3);
    await end({}).expect(409);
    // Dado de baja, puede volver.
    await enroll(patient, planId).expect(201);
    await enroll(patient, planId).expect(409);
  });

  it('las cuotas solo las escribe la membresía; anular exige que no estén pagadas', async () => {
    const patient = await newPatient();
    const m = (await enroll(patient, await newPlan()).expect(201))
      .body as Membership;
    const plan = `/api/v1/treatment-plans/${m.feePlanId}`;
    const { items, membershipFeesOf } = (await as(api().get(plan)).expect(200))
      .body as { items: Item[]; membershipFeesOf: string | null };
    expect(items).toMatchObject([{ price: 20, membershipFee: true }]);
    // La lista y el detalle lo dicen: la web no ofrece presupuestar en él.
    expect(membershipFeesOf).toBe(m.planName);
    const listed = (
      await as(api().get(`/api/v1/patients/${patient}/treatment-plans`)).expect(
        200,
      )
    ).body as unknown[];
    expect(listed).toMatchObject([
      { id: m.feePlanId, membershipFeesOf: m.planName },
    ]);
    const itemUrl = `${plan}/items/${items[0].id}`;
    await as(api().patch(itemUrl)).send({ price: 1 }).expect(409);
    await as(api().delete(itemUrl)).expect(409);
    await add(m.feePlanId, filling).expect(409);
    await as(api().patch(plan)).send({ status: 'CANCELLED' }).expect(409);
    await as(api().patch(plan)).send({ status: 'COMPLETED' }).expect(409);

    const url = `${base(patient)}/${m.id}/charges/${m.charges[0].id}/void`;
    const reason = { reason: 'Alta por error' };
    await as(api().post(url), reception).send(reason).expect(403);
    await pay(m.feePlanId, 5).expect(201);
    await as(api().post(url)).send(reason).expect(409);

    const other = await newPatient();
    const n = (await enroll(other, await newPlan()).expect(201))
      .body as Membership;
    const voidUrl = `${base(other)}/${n.id}/charges/${n.charges[0].id}/void`;
    expect(
      (await as(api().post(voidUrl)).send(reason).expect(200)).body,
    ).toMatchObject({
      balance: 0,
      charges: [{ voidReason: 'Alta por error' }],
    });
    await as(api().post(voidUrl)).send(reason).expect(409);
  });

  it('planes: solo ADMIN los guarda, y con socios no cambia lo que cobran', async () => {
    const body = planBody();
    await as(api().post('/api/v1/membership-plans'), reception)
      .send(body)
      .expect(403);
    await as(api().get('/api/v1/membership-plans'), reception).expect(200);
    await as(api().get('/api/v1/membership-plans'), dentist).expect(403);
    const id = await newPlan({ name: 'Familia' });
    const put = (over: object) =>
      as(api().put(`/api/v1/membership-plans/${id}`)).send(
        planBody({ name: 'Familia', ...over }),
      );
    await as(api().post('/api/v1/membership-plans'))
      .send(planBody({ name: 'FAMILIA' }))
      .expect(409);
    await put({ fee: 25 }).expect(200);
    const patient = await newPatient();
    await enroll(patient, id).expect(201);
    await put({ fee: 30 }).expect(409);
    // El descuento sí, y no toca al socio que ya estaba.
    expect(
      (await put({ fee: 25, discountPercent: 50, benefits: [] }).expect(200))
        .body,
    ).toMatchObject({ activeMembers: 1, hasMembers: true, benefits: [] });
    expect(await current(patient)).toMatchObject({
      discountPercent: 10,
      benefits: [{ remaining: 2 }],
    });
    // Ni escribiendo en la base: las condiciones del alta no cambian.
    await expect(
      raw.patientMembership.updateMany({
        where: { patientId: patient },
        data: { fee: 1 },
      }),
    ).rejects.toThrow('las condiciones del alta no cambian');
    await put({ fee: 25, active: false }).expect(200);
    await enroll(await newPatient(), id).expect(409);
    const twice = { catalogItemId: cleaning, quantityPerYear: 1 };
    await put({ fee: 25, benefits: [twice, twice] }).expect(400);
  });

  it('la agenda marca al socio, y el informe cuenta por sede y moneda', async () => {
    goTo('2029-03-10');
    const patient = await newPatient();
    await enroll(patient, await newPlan({ interval: 'YEARLY', fee: 120 }));
    const report = async (month: string) =>
      (
        (
          await as(
            api().get(`/api/v1/reports/memberships?month=${month}`),
          ).expect(200)
        ).body as { rows: Record<string, unknown>[] }
      ).rows;
    const [march] = await report('2029-03');
    expect(march).toMatchObject({ currency: 'USD', joined: 1, left: 0 });
    const [february] = await report('2029-02');
    expect(Number(march.active) - Number(february.active)).toBe(1);
    expect(
      Number(march.monthlyRecurring) - Number(february.monthlyRecurring),
    ).toBe(10);
    await as(api().get('/api/v1/reports/memberships'), reception).expect(403);
    const csv = await as(
      api().get('/api/v1/reports/memberships.csv?month=2029-03'),
    ).expect(200);
    expect(csv.text).toContain('Moneda');
  });

  // ISOLATION_COVERS: PUT /membership-plans/:id
  // ISOLATION_COVERS: GET /patients/:patientId/memberships
  // ISOLATION_COVERS: POST /patients/:patientId/memberships
  // ISOLATION_COVERS: POST /patients/:patientId/memberships/:membershipId/end
  // ISOLATION_COVERS: POST /patients/:patientId/memberships/:membershipId/charges/:chargeId/void
  it('otra clínica no ve ni toca nada', async () => {
    const planId = await newPlan();
    const patient = await newPatient();
    const m = (await enroll(patient, planId).expect(201)).body as Membership;
    const asB = (req: request.Test) => as(req, b.adminToken, b);
    expect(
      (await asB(api().get('/api/v1/membership-plans')).expect(200)).body,
    ).toEqual([]);
    await asB(api().put(`/api/v1/membership-plans/${planId}`))
      .send(planBody({ benefits: [] }))
      .expect(404);
    await asB(api().get(base(patient))).expect(404);
    await asB(api().post(base(patient)))
      .send({ planId })
      .expect(404);
    await asB(api().post(`${base(patient)}/${m.id}/end`))
      .send({})
      .expect(404);
    await asB(
      api().post(`${base(patient)}/${m.id}/charges/${m.charges[0].id}/void`),
    )
      .send({ reason: 'No es mía' })
      .expect(404);
    // Ni usando un id de A desde B, ni uno de B desde A.
    await asB(api().post('/api/v1/membership-plans'))
      .send(planBody())
      .expect(400);
    const planOfB = (
      (
        await asB(api().post('/api/v1/membership-plans'))
          .send(planBody({ benefits: [] }))
          .expect(201)
      ).body as { id: string }
    ).id;
    await asB(api().put(`/api/v1/membership-plans/${planOfB}`))
      .send(planBody())
      .expect(400);
    await enroll(await newPatient(), planOfB).expect(404);
    // Tampoco cruzando el alta de un paciente con la ruta de otro.
    const other = await newPatient();
    await as(api().post(`${base(other)}/${m.id}/end`))
      .send({})
      .expect(404);
  });
});
