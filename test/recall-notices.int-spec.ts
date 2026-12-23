import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { MAILER } from '../src/modules/notifications/email/domain/ports/mailer.port';
import {
  MAIL_CONFIG,
  type MailConfig,
} from '../src/modules/notifications/email/infrastructure/mail-config';
import {
  RecallNoticeSweep,
  recallNoticeDailyCap,
} from '../src/modules/recall/application/recall-notice-sweep';
import {
  CreateRecallContactUseCase,
  ListDueRecallsUseCase,
} from '../src/modules/recall/application/use-cases/recall.use-cases';
import { RECALL_NOTICE_CLOCK } from '../src/modules/recall/domain/ports/recall-notice-repository.port';
import { RECALL_NOTICE_DEFAULTS } from '../src/modules/recall/domain/recall-notice-settings';
import { RECALL_REPOSITORY } from '../src/modules/recall/domain/ports/recall-repository.port';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { addCivilDays } from '../src/shared/time/civil-day';
import { CapturingMailer } from './support/capture-mailer';
import { resetDatabase } from './support/e2e-fixtures';
import {
  caracas,
  quoteFunnelSeeding,
  type FunnelClinic,
} from './support/quote-funnel-fixtures';
import {
  seedDefaultRecallTypes,
  type DefaultRecallTypes,
} from './support/recall-types';

// DX-391 · los avisos automáticos de recall contra Postgres de verdad, con la
// app REAL (AppModule) como `dentalix_app` bajo RLS y un reloj FIJO: la
// secuencia de un vencimiento, una prueba por condición de parada, los topes,
// dos sedes con secuencias distintas, la tarea de WhatsApp, las guardas de la
// BD y la fusión de pacientes. `owner` (DIRECT_URL) solo siembra y mira.
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

/** Todos los recalls del spec vencen este día (base + 6 meses). */
const LAST_DONE = '2025-12-10';
const DUE = '2026-06-10';
/** Mediodía de la sede, `days` después del vencimiento. */
const at = (days: number) => caracas(addCivilDays(DUE, days), '12:00');

interface Seeded {
  patientId: string;
  recallId: string;
  email: string;
}

describe('DX-391 · avisos automáticos de recall (int)', () => {
  const clock = { now: at(0) };
  const mailer = new CapturingMailer();
  const seed = quoteFunnelSeeding(owner);
  let app: TestingModule;
  let a: FunnelClinic;
  let b: FunnelClinic;
  let types: DefaultRecallTypes;
  let typesB: DefaultRecallTypes;
  let cleaning: string;
  let n = 0;

  const asApp = <T>(
    tenantId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ) => app.get(PrismaService).runWithTenant(tenantId, fn);
  const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
    app.get(TenantContextService).run(tenantId, fn);

  /** Una pasada `days` días después del vencimiento. */
  const sweepAt = (days: number) => {
    clock.now = at(days);
    return app.get(RecallNoticeSweep).run();
  };

  async function settings(
    c: FunnelClinic,
    locationId: string,
    over: Partial<typeof RECALL_NOTICE_DEFAULTS> = {},
  ) {
    const data = { ...RECALL_NOTICE_DEFAULTS, enabled: true, ...over };
    await owner.locationRecallNoticeSettings.upsert({
      where: { tenantId_locationId: { tenantId: c.tenantId, locationId } },
      create: { id: randomUUID(), tenantId: c.tenantId, locationId, ...data },
      update: data,
    });
  }

  async function recall(
    c: FunnelClinic,
    over: {
      patientId?: string;
      typeId?: string;
      locationId?: string;
      patient?: Partial<Prisma.PatientUncheckedCreateInput>;
      recall?: Partial<Prisma.PatientRecallUncheckedCreateInput>;
    } = {},
  ): Promise<Seeded> {
    n += 1;
    const email = `paciente-${n}@recall.test`;
    const patientId =
      over.patientId ??
      (
        await owner.patient.create({
          data: {
            tenantId: c.tenantId,
            firstName: 'Carmen',
            lastName: `Recall-${n}`,
            email,
            contactChannel: 'EMAIL',
            birthDate: new Date('1988-03-15T00:00:00Z'),
            ...over.patient,
          },
        })
      ).id;
    const row = await owner.patientRecall.create({
      data: {
        tenantId: c.tenantId,
        patientId,
        recallTypeId: over.typeId ?? (c === a ? types : typesB).HYGIENE,
        intervalMonths: 6,
        lastDoneAt: new Date(`${LAST_DONE}T00:00:00Z`),
        locationId: over.locationId ?? c.main,
        createdById: c.dentist.userId,
        updatedById: c.dentist.userId,
        ...over.recall,
      },
      select: { id: true, dueAt: true },
    });
    expect(row.dueAt.toISOString().slice(0, 10)).toBe(DUE);
    return { patientId, recallId: row.id, email };
  }

  /** Cita futura (respecto del reloj del barrido) del paciente. */
  async function book(patientId: string, typeId: string | null) {
    n += 1;
    const start = new Date(at(20).getTime() + n * 60 * 60_000);
    return owner.appointment.create({
      data: {
        tenantId: a.tenantId,
        locationId: a.main,
        patientId,
        providerId: randomUUID(),
        appointmentTypeId: typeId,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
      },
    });
  }

  const notices = async (recallId: string) =>
    (
      await owner.recallNotice.findMany({
        where: { recallId },
        orderBy: { stage: 'asc' },
      })
    ).map((r) => [r.stage, r.status, r.reason]);

  beforeAll(async () => {
    await resetDatabase(owner);
    a = await seed.clinic('dx391-int-a');
    b = await seed.clinic('dx391-int-b');
    types = await seedDefaultRecallTypes(owner, a.tenantId);
    typesB = await seedDefaultRecallTypes(owner, b.tenantId);
    cleaning = (
      await owner.appointmentType.create({
        data: {
          tenantId: a.tenantId,
          name: 'Limpieza',
          durationMinutes: 30,
          color: '#0EA5E9',
        },
      })
    ).id;
    await owner.recallType.update({
      where: { id: types.HYGIENE },
      data: { appointmentTypeId: cleaning },
    });
    app = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(RECALL_NOTICE_CLOCK)
      .useValue(() => Promise.resolve(new Date(clock.now)))
      .overrideProvider(MAILER)
      .useValue(mailer)
      .compile();
    await app.init();
    // El reloj del barrido salta meses, pero los topes de email cuentan con la
    // hora real de la BD: aquí no estorban (el cupo tiene su propia prueba).
    Object.assign(app.get<MailConfig>(MAIL_CONFIG).quotas, {
      tenantDaily: 10_000,
      recipientDaily: 1_000,
      recipientCooldownSeconds: 0,
    });
  });

  afterAll(async () => {
    await app?.close();
    await seed.purge();
    await owner.$disconnect();
  }, 60_000);

  // Cada prueba parte de sedes con los ajustes por defecto y sin recalls
  // activos de las anteriores.
  beforeEach(async () => {
    await owner.patientRecall.updateMany({ data: { active: false } });
    await settings(a, a.main);
    await settings(a, a.norte, { enabled: false });
    await settings(b, b.main, { enabled: false });
  });

  it('las tablas nuevas tienen RLS forzada y una clínica no ve las de otra', async () => {
    const rows = await owner.$queryRaw<
      { relname: string; enabled: boolean; forced: boolean }[]
    >`
      SELECT relname, relrowsecurity AS enabled, relforcerowsecurity AS forced
        FROM pg_class
       WHERE relname IN ('location_recall_notice_settings', 'recall_notices')
         AND relkind = 'r'
       ORDER BY relname`;
    expect(rows).toEqual([
      {
        relname: 'location_recall_notice_settings',
        enabled: true,
        forced: true,
      },
      { relname: 'recall_notices', enabled: true, forced: true },
    ]);
    const r = await recall(a);
    await sweepAt(0);
    expect(await notices(r.recallId)).toHaveLength(1);
    const seen = (tenantId: string) =>
      asApp(tenantId, async (tx) => ({
        settings: await tx.locationRecallNoticeSettings.count({
          where: { locationId: a.main },
        }),
        notices: await tx.recallNotice.count({
          where: { recallId: r.recallId },
        }),
      }));
    expect(await seen(b.tenantId)).toEqual({ settings: 0, notices: 0 });
    expect(await seen(a.tenantId)).toEqual({ settings: 1, notices: 1 });
  });

  it('avisa 14 días antes, el día del vencimiento y a los 60 días; repetir la pasada no repite el aviso', async () => {
    const r = await recall(a);
    await sweepAt(-15);
    expect(await notices(r.recallId)).toEqual([]);
    for (const days of [-14, 0, 60]) {
      await sweepAt(days);
      await sweepAt(days);
      await sweepAt(days + 1);
    }
    expect(await notices(r.recallId)).toEqual([
      [0, 'SENT', null],
      [1, 'SENT', null],
      [2, 'SENT', null],
    ]);
    const rows = await owner.recallNotice.findMany({
      where: { recallId: r.recallId },
    });
    expect(
      await owner.emailOutbox.count({
        where: { referenceId: { in: rows.map((x) => x.id) } },
      }),
    ).toBe(3);
    expect(rows[0].recipientMasked).toMatch(/\*\*\*@recall\.test$/);

    // Queda en el historial del recall, sin autor y sin gastar intentos.
    const contacts = await owner.recallContact.findMany({
      where: { recallId: r.recallId },
    });
    expect(contacts).toHaveLength(3);
    expect(contacts[0]).toMatchObject({
      channel: 'EMAIL',
      outcome: 'NOTICE_SENT',
      authorId: null,
    });
    expect(
      await owner.patientRecall.findUniqueOrThrow({
        where: { id: r.recallId },
      }),
    ).toMatchObject({ attemptCount: 0, lastAttemptAt: null });

    // El texto no dice de qué control se trata, y lleva su enlace de baja.
    const [text] = await mailer.waitFor(r.email, /[\s\S]+/);
    expect(text).not.toMatch(/higiene|limpieza|periodon/i);
    expect(text).toMatch(/https?:\/\/\S+\/[A-Za-z0-9_-]{43}/);
  });

  it('con el tipo reservable online en la sede el email lleva el enlace; si no, el WhatsApp', async () => {
    const online = { tenantId: a.tenantId, appointmentTypeId: cleaning };
    await owner.onlineBookingSettings.create({
      data: { tenantId: a.tenantId, enabled: true },
    });
    await owner.appointmentTypeOnlineSettings.create({
      data: { ...online, visibleOnline: true, locationIds: [a.norte] },
    });
    try {
      // Solo se ofrece en la otra sede: sin enlace.
      const elsewhere = await recall(a);
      await sweepAt(0);
      expect(await notices(elsewhere.recallId)).toEqual([[1, 'SENT', null]]);
      const [plain] = await mailer.waitFor(elsewhere.email, /[\s\S]+/);
      expect(plain).not.toContain('/reservar/aviso/');

      await owner.appointmentTypeOnlineSettings.updateMany({
        where: online,
        data: { locationIds: [] },
      });
      const here = await recall(a);
      await sweepAt(0);
      const [text] = await mailer.waitFor(here.email, /[\s\S]+/);
      const token = /\/reservar\/aviso\/([A-Za-z0-9_-]{43})/.exec(text)?.[1];
      expect(token).toBeDefined();
      const links = await owner.recallBookingLink.findMany({
        where: { tenantId: a.tenantId },
      });
      expect(links).toHaveLength(1);
      // Solo el hash, atado al recall, 14 días y sin gastar.
      expect(links[0]).toMatchObject({
        patientId: here.patientId,
        recallId: here.recallId,
        locationId: a.main,
        appointmentTypeId: cleaning,
        tokenHash: createHash('sha256').update(token!).digest('hex'),
        usedAt: null,
      });
      expect(links[0].expiresAt.getTime() - at(0).getTime()).toBe(
        14 * 24 * 60 * 60_000,
      );
    } finally {
      await owner.appointmentTypeOnlineSettings.deleteMany({ where: online });
      await owner.onlineBookingSettings.deleteMany({
        where: { tenantId: a.tenantId },
      });
    }
  });

  it('dos pasadas a la vez dejan un solo aviso', async () => {
    const r = await recall(a);
    clock.now = at(0);
    const run = app.get(RecallNoticeSweep);
    const outcomes = await Promise.all([
      run.handle(a.tenantId, r.recallId, clock.now),
      run.handle(a.tenantId, r.recallId, clock.now),
    ]);
    expect(outcomes.filter((o) => o === 'SENT')).toHaveLength(1);
    expect(await notices(r.recallId)).toEqual([[1, 'SENT', null]]);
  });

  describe('se detiene', () => {
    /** Avisado el día del vencimiento; tras `stop`, a los 60 días no sale. */
    async function stops(stop: (r: Seeded) => Promise<unknown>) {
      const r = await recall(a);
      await sweepAt(0);
      expect(await notices(r.recallId)).toEqual([[1, 'SENT', null]]);
      await stop(r);
      await sweepAt(60);
      expect(await notices(r.recallId)).toEqual([[1, 'SENT', null]]);
      // La decisión, sin el filtro de los candidatos, es la misma.
      expect(
        await app
          .get(RecallNoticeSweep)
          .handle(a.tenantId, r.recallId, clock.now),
      ).toBe('NOOP');
      return r;
    }

    it('con una cita futura de ese tipo; si se cancela, sigue', async () => {
      let appointmentId = '';
      const r = await stops(async ({ patientId }) => {
        const start = new Date(at(65).getTime());
        appointmentId = (
          await owner.appointment.create({
            data: {
              tenantId: a.tenantId,
              locationId: a.main,
              patientId,
              providerId: randomUUID(),
              appointmentTypeId: cleaning,
              start,
              end: new Date(start.getTime() + 30 * 60_000),
            },
          })
        ).id;
      });
      await seed.withoutTriggers((tx) =>
        tx.appointment.update({
          where: { id: appointmentId },
          data: { status: 'CANCELLED' },
        }),
      );
      await sweepAt(61);
      expect(await notices(r.recallId)).toEqual([
        [1, 'SENT', null],
        [2, 'SENT', null],
      ]);
    });

    it('con «Rechaza»', async () => {
      await stops(({ recallId }) =>
        inTenant(a.tenantId, () =>
          app
            .get(CreateRecallContactUseCase)
            .execute(
              recallId,
              { channel: 'CALL', outcome: 'DECLINED' },
              a.dentist.userId,
            ),
        ),
      );
    });

    it('con el recall desactivado', async () => {
      await stops(({ recallId }) =>
        owner.patientRecall.update({
          where: { id: recallId },
          data: { active: false },
        }),
      );
    });

    it('con el recall en pausa', async () => {
      await stops(({ recallId }) =>
        owner.patientRecall.update({
          where: { id: recallId },
          data: {
            disabledUntil: new Date(`${addCivilDays(DUE, 90)}T00:00:00Z`),
            disabledReason: 'Tratamiento en curso',
          },
        }),
      );
    });

    // Es también lo que se hace con quien ha fallecido.
    it('con el paciente archivado', async () => {
      await stops(({ patientId }) =>
        owner.patient.update({
          where: { id: patientId },
          data: { deletedAt: at(1) },
        }),
      );
    });
  });

  it('una cita de otro tipo no lo detiene; si el tipo de recall no tiene cita enlazada, cualquiera', async () => {
    const hygiene = await recall(a);
    await book(hygiene.patientId, null);
    const checkup = await recall(a, { typeId: types.CHECKUP });
    await book(checkup.patientId, null);
    await sweepAt(0);
    expect(await notices(hygiene.recallId)).toEqual([[1, 'SENT', null]]);
    expect(await notices(checkup.recallId)).toEqual([]);
  });

  it('se detiene en el tope de avisos y en el de meses', async () => {
    await settings(a, a.main, { maxNotices: 2, repeatEveryDays: 30 });
    const capped = await recall(a);
    for (const days of [0, 30, 60, 90]) await sweepAt(days);
    expect(await notices(capped.recallId)).toEqual([
      [1, 'SENT', null],
      [2, 'SENT', null],
    ]);

    await settings(a, a.main, { maxMonthsOverdue: 1, repeatEveryDays: 20 });
    const old = await recall(a);
    for (const days of [0, 20, 40]) await sweepAt(days);
    expect(await notices(old.recallId)).toEqual([
      [1, 'SENT', null],
      [2, 'SENT', null],
    ]);
  });

  it('cada sede sigue su secuencia, su franja y su interruptor', async () => {
    await settings(a, a.main, { daysBefore: 0, repeatEveryDays: 60 });
    await settings(a, a.norte, {
      daysBefore: 30,
      repeatEveryDays: 15,
      sendFromHour: 14,
      sendUntilHour: 16,
    });
    const main = await recall(a);
    const norte = await recall(a, { locationId: a.norte });
    const offB = await recall(b);
    for (const days of [-30, 0, 15]) {
      await sweepAt(days);
      // A mediodía la Sede Norte todavía no envía.
      clock.now = caracas(addCivilDays(DUE, days), '15:00');
      await app.get(RecallNoticeSweep).run();
    }
    expect(await notices(main.recallId)).toEqual([[1, 'SENT', null]]);
    const rows = await owner.recallNotice.findMany({
      where: { recallId: norte.recallId },
      orderBy: { stage: 'asc' },
    });
    expect(rows.map((r) => [r.stage, r.decidedAt])).toEqual([
      [0, caracas(addCivilDays(DUE, -30), '15:00')],
      [1, caracas(DUE, '15:00')],
      [2, caracas(addCivilDays(DUE, 15), '15:00')],
    ]);
    expect(await notices(offB.recallId)).toEqual([]);
  });

  it('un vencido antiguo no sale el día en que se activan los avisos', async () => {
    const r = await recall(a);
    await sweepAt(30);
    expect(await notices(r.recallId)).toEqual([]);
    await sweepAt(60);
    expect(await notices(r.recallId)).toEqual([[2, 'SENT', null]]);
  });

  it('omite con su motivo a quien no quiere o no puede recibirlo, sin email', async () => {
    const cases: [string, Seeded][] = [
      [
        'OPTED_OUT',
        await recall(a, {
          patient: { reminderOptOutAt: at(-100), reminderOptOutSource: 'LINK' },
        }),
      ],
      [
        'CHANNEL_NONE',
        await recall(a, { patient: { contactChannel: 'NONE' } }),
      ],
      ['NO_EMAIL', await recall(a, { patient: { email: null } })],
      [
        'NO_PHONE',
        await recall(a, { patient: { contactChannel: 'WHATSAPP' } }),
      ],
    ];
    const before = await owner.emailOutbox.count();
    await sweepAt(0);
    for (const [reason, r] of cases) {
      expect(await notices(r.recallId)).toEqual([[1, 'SKIPPED', reason]]);
      expect(
        await owner.recallContact.count({ where: { recallId: r.recallId } }),
      ).toBe(0);
    }
    expect(await owner.emailOutbox.count()).toBe(before);
  });

  it('dos recalls del mismo paciente: sale uno y el otro se omite', async () => {
    const first = await recall(a);
    const second = await recall(a, {
      patientId: first.patientId,
      typeId: types.CHECKUP,
    });
    await sweepAt(0);
    const all = [
      ...(await notices(first.recallId)),
      ...(await notices(second.recallId)),
    ];
    expect(all).toHaveLength(2);
    expect(all).toContainEqual([1, 'SENT', null]);
    expect(all).toContainEqual([1, 'SKIPPED', 'RECENT_NOTICE']);
  });

  it('a quien prefiere WhatsApp le deja la tarea a recepción hasta que registra el contacto', async () => {
    const r = await recall(a, {
      patient: { contactChannel: 'WHATSAPP', phone: '+58 412 555 0101' },
    });
    const mail = await recall(a);
    await sweepAt(0);
    expect(await notices(r.recallId)).toEqual([[1, 'MANUAL', null]]);
    expect(
      await owner.recallContact.count({ where: { recallId: r.recallId } }),
    ).toBe(0);

    const list = (pendingNotice: boolean) =>
      inTenant(a.tenantId, () =>
        new ListDueRecallsUseCase(
          app.get(RECALL_REPOSITORY),
          () => clock.now,
        ).execute({ pendingNotice, pageSize: 100 }),
      );
    const pending = await list(true);
    expect(pending.items.map((i) => i.recallId)).toEqual([r.recallId]);
    expect(pending.items[0].whatsappNotice).not.toBeNull();
    const emailed = (await list(false)).items.find(
      (i) => i.recallId === mail.recallId,
    );
    // El aviso por email no lo saca de la lista ni pasa por un contacto.
    expect(emailed).toMatchObject({ whatsappNotice: null, lastContact: null });

    await inTenant(a.tenantId, () =>
      app
        .get(CreateRecallContactUseCase)
        .execute(
          r.recallId,
          { channel: 'WHATSAPP_LINK', outcome: 'LEFT_MESSAGE' },
          a.dentist.userId,
        ),
    );
    expect((await list(true)).items).toEqual([]);
  });

  it('la tarea de WhatsApp se va si después cambia de canal, se da de baja o retira el consentimiento', async () => {
    const whatsapp = {
      contactChannel: 'WHATSAPP' as const,
      phone: '+58 412 555 0101',
    };
    const seeded = {
      stays: await recall(a, { patient: whatsapp }),
      channel: await recall(a, { patient: whatsapp }),
      optOut: await recall(a, { patient: whatsapp }),
      consent: await recall(a, { patient: whatsapp }),
    };
    await sweepAt(0);
    const pending = () =>
      inTenant(a.tenantId, async () => {
        const list = new ListDueRecallsUseCase(
          app.get(RECALL_REPOSITORY),
          () => clock.now,
        );
        const only = await list.execute({ pendingNotice: true, pageSize: 100 });
        const all = await list.execute({ pageSize: 100 });
        const ids = only.items.map((i) => i.recallId).sort();
        // El filtro y la marca de cada fila dicen lo mismo.
        expect(
          all.items
            .filter((i) => i.whatsappNotice)
            .map((i) => i.recallId)
            .sort(),
        ).toEqual(ids);
        return ids;
      });
    expect(await pending()).toEqual(
      Object.values(seeded)
        .map((r) => r.recallId)
        .sort(),
    );
    await owner.patient.update({
      where: { id: seeded.channel.patientId },
      data: { contactChannel: 'NONE' },
    });
    await owner.patient.update({
      where: { id: seeded.optOut.patientId },
      data: { reminderOptOutAt: at(0), reminderOptOutSource: 'LINK' },
    });
    await owner.dataProcessingConsent.create({
      data: {
        tenantId: a.tenantId,
        patientId: seeded.consent.patientId,
        scope: 'GENERAL',
        granted: false,
        channel: 'LEGACY',
      },
    });
    expect(await pending()).toEqual([seeded.stays.recallId]);
  });

  it('gastado el cupo diario, no queda nada escrito y la pasada siguiente lo reintenta', async () => {
    const config = app.get<MailConfig>(MAIL_CONFIG);
    const original = config.quotas.tenantDaily;
    const sent = await owner.emailOutbox.count({
      where: { tenantId: a.tenantId, template: 'RECALL_NOTICE' },
    });
    const first = await recall(a);
    const second = await recall(a);
    try {
      (config.quotas as { tenantDaily: number }).tenantDaily = (sent + 1) * 4;
      expect(recallNoticeDailyCap(config)).toBe(sent + 1);
      const result = await sweepAt(0);
      expect(result.outcomes).toMatchObject({ SENT: 1, DAILY_CAP: 1 });
      const done = [
        ...(await notices(first.recallId)),
        ...(await notices(second.recallId)),
      ];
      expect(done).toEqual([[1, 'SENT', null]]);
      expect(
        await owner.reminderOptOutLink.count({
          where: { patientId: { in: [first.patientId, second.patientId] } },
        }),
      ).toBe(1);
    } finally {
      (config.quotas as { tenantDaily: number }).tenantDaily = original;
    }
    await sweepAt(1);
    expect(await notices(first.recallId)).toEqual([[1, 'SENT', null]]);
    expect(await notices(second.recallId)).toEqual([[1, 'SENT', null]]);
  });

  it('la BD: un aviso no se cambia ni se borra, la etapa es única y solo el aviso va sin autor', async () => {
    const r = await recall(a);
    await sweepAt(0);
    const [row] = await owner.recallNotice.findMany({
      where: { recallId: r.recallId },
    });
    await expect(
      asApp(a.tenantId, (tx) =>
        tx.recallNotice.update({ where: { id: row.id }, data: { stage: 5 } }),
      ),
    ).rejects.toThrow();
    await expect(
      asApp(a.tenantId, (tx) =>
        tx.recallNotice.delete({ where: { id: row.id } }),
      ),
    ).rejects.toThrow();
    await expect(
      asApp(a.tenantId, (tx) =>
        tx.recallNotice.create({
          data: { ...row, id: randomUUID(), emailOutboxId: randomUUID() },
        }),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      asApp(a.tenantId, (tx) =>
        tx.recallContact.create({
          data: {
            tenantId: a.tenantId,
            recallId: r.recallId,
            patientId: r.patientId,
            channel: 'CALL',
            outcome: 'NO_ANSWER',
            authorId: null,
          },
        }),
      ),
    ).rejects.toThrow(/recall_contacts_author_check/);
  });

  it('fusionar pacientes con avisos y recall del mismo tipo conserva los avisos de los dos', async () => {
    const absorbed = await recall(a);
    const kept = await recall(a);
    await sweepAt(0);
    await asApp(
      a.tenantId,
      (tx) =>
        tx.$queryRaw`SELECT dx_merge_patients(${absorbed.patientId}::uuid, ${kept.patientId}::uuid, ${a.dentist.userId}::uuid)::text AS result`,
    );
    const rows = await owner.recallNotice.findMany({
      where: { recallId: { in: [absorbed.recallId, kept.recallId] } },
    });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.patientId))).toEqual(
      new Set([kept.patientId]),
    );
    expect(
      await owner.patientRecall.count({ where: { patientId: kept.patientId } }),
    ).toBe(1);
  });
});
