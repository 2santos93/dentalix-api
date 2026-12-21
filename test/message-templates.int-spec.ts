import { Logger } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaEmailOutboxRepository } from '../src/modules/notifications/email/infrastructure/repositories/prisma-email-outbox.repository';
import { EmailPayloadCipher } from '../src/modules/notifications/email/infrastructure/email-payload-cipher';
import type { EmailDispatcher } from '../src/modules/notifications/email/application/email-dispatcher.service';
import { EmailOutbox } from '../src/modules/notifications/email/application/email-outbox.service';
import type { MailConfig } from '../src/modules/notifications/email/infrastructure/mail-config';
import type { AppointmentReminderEmailVars } from '../src/modules/notifications/email/domain/email-message';
import { PrismaMessageTemplateRepository } from '../src/modules/message-templates/infrastructure/prisma-message-template.repository';
import type { AuditRequestContext } from '../src/modules/audit/domain/audit-request-context';
import type { MessageTemplateId } from '../src/modules/message-templates/domain/ports/message-template-repository.port';
import {
  MessageTemplateReader,
  SendMessageTemplateTestUseCase,
} from '../src/modules/message-templates/application/message-templates.use-cases';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  sampleEmailFor,
  sampleEmailVars,
} from '../src/modules/message-templates/application/message-samples';
import { MESSAGE_KEYS } from '../src/modules/message-templates/domain/message-catalog';
import { emailTemplateOf } from '../src/modules/notifications/email/application/templates/editable-text';

// DX-565, capa de BD: message_templates contra Postgres. RLS FORCE por
// clínica (ni se ve ni se escribe la fila de otra), el texto se lee AL
// ENCOLAR (cambiarlo cambia el siguiente email, nunca el ya encolado: el
// payload cifrado guarda el email ya renderizado), cada idioma por separado,
// restablecer vuelve al de siempre, la auditoría va en la misma transacción
// y la prueba de Ajustes, una por persona en la ventana, bajo candado.

const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);
const outboxRepo = new PrismaEmailOutboxRepository(prisma);
const templates = new PrismaMessageTemplateRepository(prisma, tenantContext);
const cipher = new EmailPayloadCipher(randomBytes(32));

const SUBDOMAINS = ['dx565-int-a', 'dx565-int-b'];
const USER_EMAIL = 'admin@dx565-int.test';

const config: MailConfig = {
  transport: 'console',
  smtpUrl: null,
  fileDir: null,
  from: 'no-reply@x.co',
  dispatchIntervalMs: 0,
  retryBaseMs: 60_000,
  leaseSeconds: 300,
  batchSize: 20,
  encryptionKey: randomBytes(32),
  ephemeralKey: false,
  production: false,
  quotas: {
    tenantDaily: 1000,
    recipientDaily: 1000,
    recipientCooldownSeconds: 0,
  },
  platformQuotas: { recipientDaily: 1000, recipientCooldownSeconds: 0 },
};
// Sin despachar: el payload cifrado sigue ahí para leer lo encolado.
const idleDispatcher = { kick: () => undefined } as unknown as EmailDispatcher;
const outbox = new EmailOutbox(outboxRepo, cipher, idleDispatcher, config);

const REMINDER: MessageTemplateId = {
  key: 'appointment-reminder',
  channel: 'EMAIL',
  language: 'es',
};

const vars: AppointmentReminderEmailVars = {
  patientName: 'Ana',
  guardianName: null,
  startsAtLabel: 'martes 20 de octubre de 2026 a las 9:30 a. m.',
  locationName: 'Sede Altamira',
  locationAddress: null,
  providerName: 'Dra. Laura Gómez',
  confirmUrl: null,
  unsubscribeUrl: null,
};

describe('DX-565 · message_templates en la BD (int)', () => {
  let tenantA: string;
  let tenantB: string;
  let userId: string;
  const ctx = (tenantId: string): AuditRequestContext => ({
    tenantId,
    locationId: null,
    actor: { userId, role: 'ADMIN' },
    requestId: null,
    ip: null,
    userAgent: null,
  });
  const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
    tenantContext.run(tenantId, fn);

  async function purge(): Promise<void> {
    const tenants = await owner.tenant.findMany({
      where: { subdomain: { in: SUBDOMAINS } },
      select: { id: true },
    });
    const ids = tenants.map((t) => t.id);
    await owner.messageTemplate.deleteMany({
      where: { tenantId: { in: ids } },
    });
    await owner.emailOutbox.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.auditEvent.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.tenant.deleteMany({ where: { id: { in: ids } } });
    await owner.user.deleteMany({ where: { email: USER_EMAIL } });
  }

  const payloadOf = async (id: string) => {
    const row = await owner.emailOutbox.findUniqueOrThrow({ where: { id } });
    return cipher.decrypt(Buffer.from(row.payload!));
  };

  beforeAll(async () => {
    Logger.overrideLogger(false);
    await prisma.onModuleInit();
    await purge();
    const [a, b] = await Promise.all(
      SUBDOMAINS.map((subdomain) =>
        owner.tenant.create({
          data: { name: `Clínica ${subdomain}`, subdomain },
        }),
      ),
    );
    tenantA = a.id;
    tenantB = b.id;
    userId = (
      await owner.user.create({
        data: {
          email: USER_EMAIL,
          passwordHash: 'x',
          fullName: 'Laura Gómez',
          emailVerifiedAt: new Date(),
        },
      })
    ).id;
  });

  afterAll(async () => {
    await purge();
    await prisma.onModuleDestroy();
    await owner.$disconnect();
    Logger.overrideLogger(true);
  });

  beforeEach(async () => {
    await owner.messageTemplate.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
  });

  it('RLS FORCE: B no ve el texto de A ni puede escribir una fila con la clínica de A', async () => {
    await inTenant(tenantA, () =>
      templates.save(
        REMINDER,
        { subject: 'De A', body: 'Texto de A' },
        ctx(tenantA),
      ),
    );
    expect(await inTenant(tenantB, () => templates.list())).toEqual([]);
    expect(await inTenant(tenantB, () => templates.find(REMINDER))).toBeNull();
    expect(
      await outboxRepo.findMessageTemplate(tenantB, REMINDER.key, 'es'),
    ).toBeNull();
    await expect(
      prisma.runWithTenant(tenantB, (tx) =>
        tx.messageTemplate.create({
          data: {
            tenantId: tenantA,
            key: 'quote-follow-up',
            channel: 'EMAIL',
            language: 'es',
            subject: 'x',
            body: 'y',
            updatedById: userId,
          },
        }),
      ),
    ).rejects.toThrow(/row-level security/);
    // Y la fila de A sigue intacta.
    expect(await inTenant(tenantA, () => templates.find(REMINDER))).toEqual({
      subject: 'De A',
      body: 'Texto de A',
    });
  });

  it('los CHECK: email con asunto, WhatsApp sin él, canal e idioma cerrados', async () => {
    const insert = (
      data: Partial<Prisma.MessageTemplateUncheckedCreateInput>,
    ) =>
      owner.messageTemplate.create({
        data: {
          tenantId: tenantA,
          key: 'appointment-reminder',
          channel: 'EMAIL',
          language: 'es',
          subject: 'x',
          body: 'y',
          updatedById: userId,
          ...data,
        },
      });
    await expect(insert({ subject: null })).rejects.toThrow(/subject_check/);
    await expect(
      insert({ key: 'appointment-confirmation', channel: 'WHATSAPP' }),
    ).rejects.toThrow(/subject_check/);
    await expect(insert({ channel: 'SMS' })).rejects.toThrow(/channel_check/);
    await expect(insert({ language: 'fr' })).rejects.toThrow(/language_check/);
    await expect(insert({ body: 'x'.repeat(2001) })).rejects.toThrow(
      /body_check/,
    );
  });

  it('cambiar el recordatorio cambia el siguiente email y nunca el ya encolado', async () => {
    const first = await outbox.enqueue({
      tenantId: tenantA,
      to: 'ana@ejemplo.com',
      template: 'appointment-reminder',
      vars,
    });
    await inTenant(tenantA, () =>
      templates.save(
        REMINDER,
        {
          subject: 'Te esperamos en {clinica}',
          body: 'Hola {paciente}, nuevo texto.',
        },
        ctx(tenantA),
      ),
    );
    const second = await outbox.enqueue({
      tenantId: tenantA,
      to: 'ana@ejemplo.com',
      template: 'appointment-reminder',
      vars,
    });
    const before = await payloadOf(first.id);
    const after = await payloadOf(second.id);
    expect(before.subject).toBe(
      'Recordatorio de tu cita en Clínica dx565-int-a',
    );
    expect(before.text).toContain('Te recordamos tu cita');
    expect(before.text).not.toContain('nuevo texto');
    expect(after.subject).toBe('Te esperamos en Clínica dx565-int-a');
    expect(after.text).toContain('Hola Ana, nuevo texto.');
    expect(after.text).not.toContain('Te recordamos tu cita');
    // La otra clínica sigue con el de siempre.
    const other = await outbox.enqueue({
      tenantId: tenantB,
      to: 'ana@ejemplo.com',
      template: 'appointment-reminder',
      vars,
    });
    expect((await payloadOf(other.id)).subject).toBe(
      'Recordatorio de tu cita en Clínica dx565-int-b',
    );
  });

  it('cada idioma por separado: el texto en español no cambia el email en inglés', async () => {
    await inTenant(tenantA, () =>
      templates.save(
        REMINDER,
        { subject: 'Solo es', body: 'Solo es.' },
        ctx(tenantA),
      ),
    );
    const en = await outbox.enqueue({
      tenantId: tenantA,
      to: 'ana@ejemplo.com',
      template: 'appointment-reminder',
      locale: 'en',
      vars,
    });
    const email = await payloadOf(en.id);
    expect(email.subject).toBe(
      'Reminder: your appointment at Clínica dx565-int-a',
    );
    expect(email.text).not.toContain('Solo es.');
  });

  it('restablecer: borra la fila con su evento (DELETE) y el siguiente email vuelve al de siempre', async () => {
    await inTenant(tenantA, () =>
      templates.save(
        REMINDER,
        { subject: 'Propio', body: 'Propio.' },
        ctx(tenantA),
      ),
    );
    const events = () =>
      owner.auditEvent.count({
        where: {
          tenantId: tenantA,
          resourceType: 'CLINIC_SETTINGS',
          metadata: { path: ['reason'], equals: 'MESSAGE_TEMPLATE_RESET' },
        },
      });
    const resetBefore = await events();
    expect(
      await inTenant(tenantA, () => templates.reset(REMINDER, ctx(tenantA))),
    ).toBe(true);
    expect(await events()).toBe(resetBefore + 1);
    // Sin fila: no hace nada ni deja evento.
    expect(
      await inTenant(tenantA, () => templates.reset(REMINDER, ctx(tenantA))),
    ).toBe(false);
    expect(await events()).toBe(resetBefore + 1);
    const next = await outbox.enqueue({
      tenantId: tenantA,
      to: 'ana@ejemplo.com',
      template: 'appointment-reminder',
      vars,
    });
    expect((await payloadOf(next.id)).subject).toBe(
      'Recordatorio de tu cita en Clínica dx565-int-a',
    );
  });

  it('la prueba: dos a la vez de la misma persona encolan UNA (candado y ventana de 5 min)', async () => {
    const prepare = () =>
      outbox.prepareInTx({
        tenantId: tenantA,
        to: USER_EMAIL,
        template: 'appointment-reminder',
        vars,
        subjectPrefix: '[Prueba] ',
      });
    const [p1, p2] = await Promise.all([prepare(), prepare()]);
    const results = await inTenant(tenantA, () =>
      Promise.all(
        [p1, p2].map((p) =>
          templates.recordTestSend(p, REMINDER, false, ctx(tenantA), 300),
        ),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({
      ok: false,
      retryAfterSeconds: expect.any(Number) as number,
    });
    const sent = await owner.emailOutbox.findMany({
      where: { tenantId: tenantA, toMasked: 'ad***@dx565-int.test' },
    });
    expect(sent).toHaveLength(1);
    expect((await payloadOf(sent[0].id)).subject).toMatch(/^\[Prueba\] /);
    expect(
      await inTenant(tenantA, () =>
        templates.testCooldownRemaining(userId, 300),
      ),
    ).toBeGreaterThan(0);
  });

  it('render al encolar en cada email del catálogo (DX-565-ter: también las variantes y los tres estados de la reserva online): el siguiente sale con el texto de la clínica', async () => {
    const keys = MESSAGE_KEYS.filter((key) => emailTemplateOf(key));
    expect(keys).toHaveLength(23); // DX-171: + la encuesta y su variante; DX-563: + el grupo familiar
    for (const key of keys) {
      const id = { key, channel: 'EMAIL', language: 'es' } as const;
      // La serie lleva su lista de fechas (obligatoria, DX-565-ter).
      const body = key.startsWith('appointment-series')
        ? 'Texto propio.\n\nTus fechas:\n{fechas}'
        : key === 'appointment-reminder-family'
          ? 'Texto propio.\n\nHorarios:\n{citas}'
          : 'Texto propio.';
      await inTenant(tenantA, () =>
        templates.save(id, { subject: `Propio de ${key}`, body }, ctx(tenantA)),
      );
      const sample = sampleEmailFor(key, 'Clínica dx565-int-a')!;
      const queued = await outbox.enqueue({
        tenantId: tenantA,
        to: 'ana@ejemplo.com',
        template: sample.template,
        vars: sample.vars as never,
      });
      const email = await payloadOf(queued.id);
      expect([key, email.subject]).toEqual([key, `Propio de ${key}`]);
      expect(email.text).toContain('Texto propio.');
      if (key.startsWith('appointment-series')) {
        expect(email.html).toContain(
          '<strong>Tus fechas:</strong><br />1. martes 20 de octubre de 2026 a las 9:30 a. m.',
        );
      }
    }
  });

  it('DX-565-ter: la reserva online lee la fila de SU estado (las otras dos no se tocan)', async () => {
    await inTenant(tenantA, async () => {
      for (const key of [
        'online-booking-received-booked',
        'online-booking-received-accepted',
        'online-booking-received-requested',
      ] as const) {
        await templates.save(
          { key, channel: 'EMAIL', language: 'es' },
          { subject: `Estado ${key}`, body: 'Hola {paciente}.' },
          ctx(tenantA),
        );
      }
    });
    for (const state of ['BOOKED', 'ACCEPTED', 'REQUESTED'] as const) {
      const queued = await outbox.enqueue({
        tenantId: tenantA,
        to: 'ana@ejemplo.com',
        template: 'online-booking-received',
        vars: sampleEmailVars(
          'online-booking-received',
          'Clínica dx565-int-a',
          false,
          state,
        ),
      });
      const email = await payloadOf(queued.id);
      expect([state, email.subject]).toEqual([
        state,
        `Estado online-booking-received-${state.toLowerCase()}`,
      ]);
    }
  });

  it('DX-565-ter: la migración de {fechas} añade la lista a la serie guardada sin ella (y solo a esa)', async () => {
    const sql = readFileSync(
      join(
        __dirname,
        '../prisma/migrations/20270217090000_dx565ter_series_dates/migration.sql',
      ),
      'utf8',
    )
      // Sin el SET LOCAL (fuera de una transacción no aplica).
      .replace(/^SET LOCAL.*$/m, '');
    const row = (key: string, language: string, body: string) => ({
      id: randomUUID(),
      tenantId: tenantB,
      key,
      channel: 'EMAIL',
      language,
      subject: 'Tus citas',
      body,
      updatedById: userId,
    });
    await owner.messageTemplate.createMany({
      data: [
        row('appointment-series', 'es', 'Te agendamos {cantidad} citas.'),
        row('appointment-series-guardian', 'en', 'We booked {cantidad}.'),
        row('quote-follow-up', 'es', 'Sin tocar.'),
        row('appointment-reminder', 'en', 'Untouched.'),
        row('signature-request', 'es', 'x'.repeat(1990)),
      ],
    });
    // Una que ya la lleva y otra que no cabe: no cambian.
    await owner.messageTemplate.createMany({
      data: [
        {
          ...row('appointment-series', 'en', 'Already:\n{fechas}'),
        },
        {
          ...row('appointment-series-guardian', 'es', 'y'.repeat(1980)),
        },
      ],
    });
    await owner.$executeRawUnsafe(sql);
    const after = await owner.messageTemplate.findMany({
      where: { tenantId: tenantB },
      select: { key: true, language: true, body: true },
    });
    const bodyOf = (key: string, language: string) =>
      after.find((r) => r.key === key && r.language === language)!.body;
    expect(bodyOf('appointment-series', 'es')).toBe(
      'Te agendamos {cantidad} citas.\n\nFechas y horas:\n{fechas}',
    );
    expect(bodyOf('appointment-series-guardian', 'en')).toBe(
      'We booked {cantidad}.\n\nDates and times:\n{fechas}',
    );
    expect(bodyOf('appointment-series', 'en')).toBe('Already:\n{fechas}');
    expect(bodyOf('appointment-series-guardian', 'es')).toBe('y'.repeat(1980));
    expect(bodyOf('quote-follow-up', 'es')).toBe('Sin tocar.');
    expect(bodyOf('appointment-reminder', 'en')).toBe('Untouched.');
    await owner.messageTemplate.deleteMany({ where: { tenantId: tenantB } });
  });

  it('DX-565-bis: al responsable de un menor, el texto de la variante; al paciente, el suyo (cada fila por su clave)', async () => {
    for (const template of [
      'appointment-reminder',
      'quote-follow-up',
      'appointment-series',
      'signature-request',
      // DX-565-ter
      'post-op-instructions',
      'signed-consent-copy',
      'external-order-copy',
    ] as const) {
      const variant = `${template}-guardian` as const;
      const dates = template === 'appointment-series' ? '\n\n{fechas}' : '';
      await inTenant(tenantA, async () => {
        await templates.save(
          { key: template, channel: 'EMAIL', language: 'es' },
          {
            subject: `Paciente ${template}`,
            body: `Para {paciente}.${dates}`,
          },
          ctx(tenantA),
        );
        await templates.save(
          { key: variant, channel: 'EMAIL', language: 'es' },
          {
            subject: `Responsable ${template}`,
            body: `Hola {responsable}, sobre {paciente}.${dates}`,
          },
          ctx(tenantA),
        );
      });
      const send = (guardian: boolean) =>
        outbox.enqueue({
          tenantId: tenantA,
          to: 'carlos@ejemplo.com',
          template,
          vars: sampleEmailVars(template, 'Clínica dx565-int-a', guardian),
        });
      const toPatient = await payloadOf((await send(false)).id);
      const toGuardian = await payloadOf((await send(true)).id);
      expect([template, toPatient.subject]).toEqual([
        template,
        `Paciente ${template}`,
      ]);
      expect(toPatient.text).toContain('Para Ana.');
      expect([template, toGuardian.subject]).toEqual([
        template,
        `Responsable ${template}`,
      ]);
      expect(toGuardian.text).toContain('Hola Carlos, sobre Ana.');
    }
    // Sin variante guardada, al responsable le llega el texto de siempre
    // aunque la del paciente esté guardada.
    await inTenant(tenantA, () =>
      templates.reset(
        { key: 'quote-follow-up-guardian', channel: 'EMAIL', language: 'es' },
        ctx(tenantA),
      ),
    );
    const plain = await payloadOf(
      (
        await outbox.enqueue({
          tenantId: tenantA,
          to: 'carlos@ejemplo.com',
          template: 'quote-follow-up',
          vars: sampleEmailVars('quote-follow-up', 'Clínica dx565-int-a', true),
        })
      ).id,
    );
    expect(plain.subject).toBe(
      'Hay un presupuesto de Ana pendiente en Clínica dx565-int-a',
    );
  });

  it('DX-565-bis: la oferta de hueco por email, en inglés con el texto de la clínica en inglés', async () => {
    await owner.tenant.update({
      where: { id: tenantA },
      data: { patientLanguages: ['es', 'en'] },
    });
    try {
      await inTenant(tenantA, () =>
        templates.save(
          { key: 'slot-offer', channel: 'EMAIL', language: 'en' },
          {
            subject: 'Free slot at {clinica}',
            body: 'Hi {paciente}, slot on {fecha}.',
          },
          ctx(tenantA),
        ),
      );
      const queued = await outbox.enqueue({
        tenantId: tenantA,
        to: 'john@ejemplo.com',
        template: 'slot-offer',
        locale: 'en',
        vars: sampleEmailVars('slot-offer', 'Clínica dx565-int-a'),
      });
      const email = await payloadOf(queued.id);
      expect(email.subject).toBe('Free slot at Clínica dx565-int-a');
      expect(email.text).toContain(
        'Hi Ana, slot on martes 20 de octubre de 2026.',
      );
      expect(email.html).toContain('<html lang="en">');
      expect(email.text).toContain('View the slot');
    } finally {
      await owner.tenant.update({
        where: { id: tenantA },
        data: { patientLanguages: ['es'] },
      });
    }
  });

  it('H8: el texto de un idioma que la clínica retiró no sale (sale el de por defecto); vuelve si lo ofrece otra vez', async () => {
    const EN = { ...REMINDER, language: 'en' } as const;
    const reader = new MessageTemplateReader(templates);
    const enqueueEn = async () =>
      payloadOf(
        (
          await outbox.enqueue({
            tenantId: tenantA,
            to: 'ana@ejemplo.com',
            template: 'appointment-reminder',
            locale: 'en',
            vars,
          })
        ).id,
      );
    try {
      await owner.tenant.update({
        where: { id: tenantA },
        data: { patientLanguages: ['es', 'en'] },
      });
      await inTenant(tenantA, () =>
        templates.save(
          EN,
          { subject: 'Own subject', body: 'Own text.' },
          ctx(tenantA),
        ),
      );
      expect((await enqueueEn()).subject).toBe('Own subject');
      expect(await inTenant(tenantA, () => reader.find(EN))).not.toBeNull();
      await owner.tenant.update({
        where: { id: tenantA },
        data: { patientLanguages: ['es'] },
      });
      expect((await enqueueEn()).subject).toBe(
        'Reminder: your appointment at Clínica dx565-int-a',
      );
      expect(await inTenant(tenantA, () => reader.find(EN))).toBeNull();
      // La fila sigue (se puede restablecer).
      expect(await inTenant(tenantA, () => templates.find(EN))).not.toBeNull();
    } finally {
      await owner.tenant.update({
        where: { id: tenantA },
        data: { patientLanguages: ['es'] },
      });
    }
  });

  it('la prueba respeta el tope diario de la clínica: 429 en español y nada encolado', async () => {
    const capped = new EmailOutbox(outboxRepo, cipher, idleDispatcher, {
      ...config,
      quotas: { ...config.quotas, tenantDaily: 0 },
    });
    const useCase = new SendMessageTemplateTestUseCase(templates, capped);
    const before = await owner.emailOutbox.count({
      where: { tenantId: tenantB },
    });
    await expect(
      inTenant(tenantB, () =>
        useCase.execute(
          { key: 'quote-follow-up', channel: 'EMAIL', language: 'es' },
          null,
          ctx(tenantB),
        ),
      ),
    ).rejects.toMatchObject({
      status: 429,
      response: {
        statusCode: 429,
        message: expect.stringMatching(
          /^La clínica alcanzó el máximo de 0 correos/,
        ) as string,
      },
    });
    expect(
      await owner.emailOutbox.count({ where: { tenantId: tenantB } }),
    ).toBe(before);
  });
});
