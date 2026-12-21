import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  MESSAGE_TEMPLATE_LANGUAGE_MESSAGE,
  MESSAGE_TEMPLATE_NOT_FOUND_MESSAGE,
  MESSAGE_TEMPLATE_NOT_VERIFIED_MESSAGE,
  MESSAGE_TEMPLATE_TEST_WHATSAPP_MESSAGE,
} from '../src/modules/message-templates/application/message-templates.use-cases';
import {
  MESSAGE_EMAIL_LINKS_MESSAGE,
  MESSAGE_WHATSAPP_SUBJECT_MESSAGE,
} from '../src/modules/message-templates/domain/message-template-engine';
import { defaultMessageText } from '../src/modules/message-templates/domain/message-catalog';
import { MESSAGE_TEMPLATES_FORBIDDEN_MESSAGE } from '../src/modules/message-templates/presentation/message-templates.controller';
import { EmailDispatcher } from '../src/modules/notifications/email/application/email-dispatcher.service';
import { MAILER } from '../src/modules/notifications/email/domain/ports/mailer.port';
import { CapturingMailer } from './support/capture-mailer';
import {
  Clinic,
  createE2eApp,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';

// DX-565 por HTTP contra Postgres: Ajustes › Mensajes. Solo ADMIN; 400 en
// español con el campo; guardar, restablecer y probar auditados
// (CLINIC_SETTINGS, sin sede, el cuerpo oculto); vista previa sin escribir
// nada; la prueba llega solo a quien la pide con «[Prueba]» (una cada 5 min);
// y cada clínica ve y cambia solo sus textos.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const REMINDER = '/api/v1/message-templates/appointment-reminder/EMAIL/es';
const CONFIRMATION_WA =
  '/api/v1/message-templates/appointment-confirmation/WHATSAPP/es';

interface LanguageView {
  language: string;
  offered: boolean;
  default: { subject: string | null; body: string };
  custom: {
    subject: string | null;
    body: string;
    updatedByName: string | null;
  } | null;
}
interface CatalogBody {
  languages: string[];
  messages: {
    key: string;
    channels: {
      channel: string;
      variables: { name: string }[];
      required: string[];
      languages: LanguageView[];
    }[];
  }[];
}

describe('Ajustes › Mensajes (e2e, DX-565)', () => {
  const mailer = new CapturingMailer();
  let app: INestApplication<App>;
  let clinic: Clinic;
  let other: Clinic;
  let locationId: string;
  let dentist: string;
  let reception: string;
  let assistant: string;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, token = clinic.adminToken, c = clinic) => {
    const r = req
      .set('X-Tenant-Host', c.host)
      .set('Authorization', `Bearer ${token}`);
    // En A, la sede activa viaja en la petición; el evento no debe llevarla.
    return c === clinic ? r.set('X-Location-Id', locationId) : r;
  };
  const ownerEmail = () => `owner@${clinic.subdomain}.test`;

  const events = async (tenantId = clinic.tenantId) =>
    (
      await raw.auditEvent.findMany({
        where: { tenantId, resourceType: 'CLINIC_SETTINGS' },
        orderBy: { occurredAt: 'asc' },
      })
    ).filter((e) =>
      String((e.metadata as { reason?: string }).reason).startsWith(
        'MESSAGE_TEMPLATE_',
      ),
    );

  const channelOf = (body: CatalogBody, key: string, channel: string) =>
    body.messages
      .find((m) => m.key === key)!
      .channels.find((c) => c.channel === channel)!;

  beforeAll(async () => {
    app = await createE2eApp((b) =>
      b.overrideProvider(MAILER).useValue(mailer),
    );
    await resetDatabase(raw);
    clinic = await registerClinic(app, 'dx565-e2e');
    other = await registerClinic(app, 'dx565-e2e-otra');
    locationId = (
      await raw.location.findFirstOrThrow({
        where: { tenantId: clinic.tenantId },
        select: { id: true },
      })
    ).id;
    const token = async (role: ClinicRole) =>
      loginAs(app, clinic.host, (await seedMember(raw, clinic, role)).email);
    dentist = await token(ClinicRole.DENTIST);
    reception = await token(ClinicRole.RECEPTION);
    assistant = await token(ClinicRole.ASSISTANT);
  });

  afterAll(async () => {
    await app.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  it('solo ADMIN: el resto recibe 403 en español en las cinco rutas y nada se escribe', async () => {
    for (const token of [dentist, reception, assistant]) {
      for (const res of [
        await as(api().get('/api/v1/message-templates'), token),
        await as(api().put(REMINDER), token).send({ subject: 'x', body: 'y' }),
        await as(api().delete(REMINDER), token),
        await as(api().post(`${REMINDER}/preview`), token).send({
          subject: 'x',
          body: 'y',
        }),
        await as(api().post(`${REMINDER}/test`), token).send({}),
      ]) {
        expect(res.status).toBe(403);
        expect((res.body as { message: string }).message).toBe(
          MESSAGE_TEMPLATES_FORBIDDEN_MESSAGE,
        );
      }
    }
    expect(await raw.messageTemplate.count()).toBe(0);
    expect(await events()).toHaveLength(0);
  });

  it('el catálogo: 17 mensajes (DX-565-bis: + la oferta sin enlace; DX-565-ter: seis más, la reserva online en tres; DX-171: la encuesta de satisfacción; DX-563: el recordatorio del grupo familiar) ordenados por grupo, con sus canales, variables y textos por defecto; solo español mientras la clínica no ofrezca inglés', async () => {
    const res = await as(api().get('/api/v1/message-templates')).expect(200);
    const body = res.body as CatalogBody;
    const extra = res.body as {
      syntaxHelp: string;
      messages: { guardianUsesDefault: boolean }[];
    };
    expect(body.languages).toEqual(['es']);
    // Revisión H7/H13: lo que la web explica sin texto fijo.
    // DX-565-bis: las llaves y los corchetes se escriben duplicados.
    expect(extra.syntaxHelp).toContain('duplícalo');
    // DX-565-bis: ninguno deja al responsable con el texto por defecto.
    expect(extra.messages.map((m) => m.guardianUsesDefault)).toEqual(
      Array(17).fill(false),
    );
    expect(body.messages.map((m) => m.key)).toEqual([
      'appointment-reminder',
      'appointment-reminder-family',
      'appointment-confirmation',
      'appointment-series',
      'satisfaction-survey',
      'online-booking-received-booked',
      'online-booking-received-accepted',
      'online-booking-received-requested',
      'slot-offer',
      'slot-offer-reply',
      'quote-follow-up',
      'payment-link',
      'payment-report-rejected',
      'signature-request',
      'post-op-instructions',
      'signed-consent-copy',
      'external-order-copy',
    ]);
    // DX-565-ter: cada uno con su grupo, en el orden de los grupos.
    expect(
      (res.body as { messages: { group: string }[] }).messages.map(
        (m) => m.group,
      ),
    ).toEqual([
      ...Array<string>(5).fill('APPOINTMENTS'),
      ...Array<string>(3).fill('ONLINE_BOOKING'),
      ...Array<string>(2).fill('SLOT_OFFERS'),
      ...Array<string>(3).fill('PAYMENTS'),
      ...Array<string>(4).fill('DOCUMENTS'),
    ]);
    const reminder = channelOf(body, 'appointment-reminder', 'EMAIL');
    expect(reminder.variables.map((v) => v.name)).toEqual([
      'paciente',
      'clinica',
      'sede',
      'direccion',
      'fecha',
      'hora',
      'profesional',
    ]);
    expect(reminder.languages).toEqual([
      {
        language: 'es',
        offered: true,
        default: defaultMessageText('appointment-reminder', 'EMAIL', 'es'),
        custom: null,
      },
    ]);
    expect(
      channelOf(body, 'appointment-confirmation', 'WHATSAPP').required,
    ).toEqual(['enlace']);
    // Inglés: aún no ofrecido → 400 al escribirlo.
    const en = await as(
      api().put('/api/v1/message-templates/appointment-reminder/EMAIL/en'),
    )
      .send({ subject: 'Hi', body: 'Hello' })
      .expect(400);
    expect((en.body as { message: string }).message).toBe(
      MESSAGE_TEMPLATE_LANGUAGE_MESSAGE,
    );
    await raw.tenant.update({
      where: { id: clinic.tenantId },
      data: { patientLanguages: ['es', 'en-US'] },
    });
    const after = (await as(api().get('/api/v1/message-templates')).expect(200))
      .body as CatalogBody;
    expect(after.languages).toEqual(['es', 'en']);
    expect(
      channelOf(after, 'appointment-reminder', 'EMAIL').languages.map(
        (l) => l.language,
      ),
    ).toEqual(['es', 'en']);
    // DX-565-bis: la oferta de hueco, también en inglés (email y WhatsApp,
    // con y sin enlace).
    for (const [key, channel] of [
      ['slot-offer', 'EMAIL'],
      ['slot-offer', 'WHATSAPP'],
      ['slot-offer-reply', 'WHATSAPP'],
    ]) {
      expect(
        channelOf(after, key, channel).languages.map((l) => l.language),
      ).toEqual(['es', 'en']);
    }
  });

  it('404 si el mensaje no existe o no va por ese canal; 400 si el idioma no tiene texto', async () => {
    for (const path of [
      '/api/v1/message-templates/payment-receipt/EMAIL/es',
      '/api/v1/message-templates/appointment-reminder/WHATSAPP/es',
      '/api/v1/message-templates/appointment-reminder/SMS/es',
    ]) {
      const res = await as(api().put(path))
        .send({ subject: 'x', body: 'y' })
        .expect(404);
      expect((res.body as { message: string }).message).toBe(
        MESSAGE_TEMPLATE_NOT_FOUND_MESSAGE,
      );
    }
    await as(api().put('/api/v1/message-templates/slot-offer-reply/EMAIL/es'))
      .send({ subject: 'x', body: 'y' })
      .expect(404);
    await as(
      api().put('/api/v1/message-templates/appointment-reminder/EMAIL/fr'),
    )
      .send({ subject: 'x', body: 'y' })
      .expect(400);
  });

  it('400 en español con el campo: variable desconocida, importes, {enlace}, enlaces, asunto en WhatsApp y topes', async () => {
    const bad = async (
      path: string,
      body: object,
      field: string,
      message: string,
    ) => {
      const res = await as(api().put(path)).send(body).expect(400);
      expect(res.body).toMatchObject({
        statusCode: 400,
        code: 'MESSAGE_TEMPLATE_INVALID',
        field,
        message,
      });
    };
    await bad(
      REMINDER,
      { subject: 'Hola', body: 'Hola {nombre}' },
      'body',
      'La variable {nombre} no existe.',
    );
    await bad(
      REMINDER,
      { subject: 'Hola', body: 'Debes {importe}' },
      'body',
      '{importe} no se puede usar en el recordatorio: los mensajes al paciente no llevan importes ni datos clínicos.',
    );
    await bad(
      REMINDER,
      { subject: 'Hola {fecha}', body: 'Entra en www.ejemplo.com' },
      'body',
      MESSAGE_EMAIL_LINKS_MESSAGE,
    );
    // Revisión H1: un enlace armado con una variable vacía.
    await bad(
      REMINDER,
      { subject: 'Hola', body: 'Paga en pagos{direccion}.com' },
      'body',
      MESSAGE_EMAIL_LINKS_MESSAGE,
    );
    await bad(
      REMINDER,
      { subject: 'a'.repeat(151), body: 'Hola' },
      'subject',
      'El asunto no puede pasar de 150 caracteres.',
    );
    await bad(
      CONFIRMATION_WA,
      { body: 'Hola {paciente}' },
      'body',
      'La confirmación por WhatsApp tiene que llevar {enlace}.',
    );
    await bad(
      CONFIRMATION_WA,
      { subject: 'Asunto', body: '{enlace}' },
      'subject',
      MESSAGE_WHATSAPP_SUBJECT_MESSAGE,
    );
    await bad(
      CONFIRMATION_WA,
      { body: `${'x'.repeat(1000)} {enlace}` },
      'body',
      'El texto no puede pasar de 1000 caracteres.',
    );
    expect(await raw.messageTemplate.count()).toBe(0);
    expect(await events()).toHaveLength(0);
  });

  it('la vista previa renderiza el borrador con datos de ejemplo y no escribe nada', async () => {
    const email = await as(api().post(`${REMINDER}/preview`))
      .send({
        subject: 'Tu cita en {clinica}',
        body: 'Hola {paciente} & cía, te esperamos el {fecha}[ con {profesional}].',
      })
      .expect(200);
    expect(email.body).toMatchObject({
      channel: 'EMAIL',
      subject: `Tu cita en Clinica ${clinic.subdomain}`,
    });
    const html = (email.body as { html: string }).html;
    expect(html).toContain(
      'Hola Ana &amp; cía, te esperamos el martes 20 de octubre de 2026 con Dra. Laura Gómez.',
    );
    // El resto del email, fijo (botón de confirmar).
    expect(html).toContain('Confirmar o cancelar');
    const wa = await as(api().post(`${CONFIRMATION_WA}/preview`))
      .send({ body: 'Hola {paciente}: {enlace}' })
      .expect(200);
    expect(wa.body).toEqual({
      channel: 'WHATSAPP',
      subject: null,
      html: null,
      // RFC 2606: el enlace de ejemplo nunca puede ser el de una clínica.
      text: 'Hola Ana: https://example.com/dentalix/vista-previa',
    });
    await as(api().post(`${REMINDER}/preview`))
      .send({ subject: 'x', body: 'Hola {nombre}' })
      .expect(400);
    expect(await raw.messageTemplate.count()).toBe(0);
    expect(await events()).toHaveLength(0);
  });

  // ISOLATION_COVERS: PUT /message-templates/:key/:channel/:language
  it('guardar: crea (CREATE) y cambia (UPDATE) con el asunto visible y el cuerpo oculto (longitud y huella); sin cambios no hay evento; B no ve ni toca el de A', async () => {
    const saved = await as(api().put(REMINDER))
      .send({
        subject: '  Tu cita en {clinica}  ',
        body: 'Hola {paciente}\r\n\r\n\r\nTe esperamos el {fecha} a las {hora}.',
      })
      .expect(200);
    expect(saved.body).toMatchObject({
      key: 'appointment-reminder',
      channel: 'EMAIL',
      language: 'es',
      offered: true,
      custom: {
        subject: 'Tu cita en {clinica}',
        body: 'Hola {paciente}\n\nTe esperamos el {fecha} a las {hora}.',
        updatedByName: expect.any(String) as string,
        invalid: null,
      },
    });
    const [created] = await events();
    expect(created).toMatchObject({
      action: 'CREATE',
      actorUserId: clinic.adminUserId,
      locationId: null,
    });
    const meta = created.metadata as {
      reason: string;
      configChange: { after: Record<string, unknown> };
    };
    expect(meta.reason).toBe('MESSAGE_TEMPLATE_UPDATED');
    expect(meta.configChange.after).toMatchObject({
      messageKey: 'appointment-reminder',
      channel: 'EMAIL',
      language: 'es',
      subject: 'Tu cita en {clinica}',
      bodyLength: 54,
      bodyHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
    });
    expect(JSON.stringify(created.metadata)).not.toContain('Te esperamos');

    // Lo mismo otra vez: ni fila nueva ni evento.
    await as(api().put(REMINDER))
      .send({
        subject: 'Tu cita en {clinica}',
        body: 'Hola {paciente}\n\nTe esperamos el {fecha} a las {hora}.',
      })
      .expect(200);
    expect(await events()).toHaveLength(1);

    await as(api().put(REMINDER))
      .send({ subject: 'Tu cita en {clinica}', body: 'Hola {paciente}.' })
      .expect(200);
    const updated = (await events())[1];
    expect(updated.action).toBe('UPDATE');
    expect(updated.metadata).toMatchObject({
      reason: 'MESSAGE_TEMPLATE_UPDATED',
      // Revisión H4: qué mensaje, también en un UPDATE.
      messageTemplate: {
        key: 'appointment-reminder',
        channel: 'EMAIL',
        language: 'es',
      },
      changedFields: ['body', 'bodyHash', 'bodyLength'],
      configChange: {
        before: { bodyLength: 54 },
        after: { bodyLength: 16 },
      },
    });
    expect(JSON.stringify(updated.metadata)).not.toContain('Hola {paciente}');

    // B: su catálogo sale por defecto; su PUT crea SU fila y no toca la de A.
    const bCatalog = (
      await as(
        api().get('/api/v1/message-templates'),
        other.adminToken,
        other,
      ).expect(200)
    ).body as CatalogBody;
    expect(
      channelOf(bCatalog, 'appointment-reminder', 'EMAIL').languages[0].custom,
    ).toBeNull();
    await as(api().put(REMINDER), other.adminToken, other)
      .send({ subject: 'De B', body: 'Texto de B' })
      .expect(200);
    const rows = await raw.messageTemplate.findMany({
      where: { key: 'appointment-reminder' },
      select: { tenantId: true, subject: true, body: true },
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.tenantId === clinic.tenantId)).toEqual({
      tenantId: clinic.tenantId,
      subject: 'Tu cita en {clinica}',
      body: 'Hola {paciente}.',
    });
    expect(await events(other.tenantId)).toHaveLength(1);
  });

  // ISOLATION_COVERS: POST /message-templates/:key/:channel/:language/test
  it('enviarme una prueba: llega solo a quien la pide con «[Prueba]» y el borrador, auditada; otra antes de 5 min es 429; WhatsApp no; B no recibe el texto de A', async () => {
    const res = await as(api().post(`${REMINDER}/test`))
      .send({
        subject: 'Prueba de {clinica}',
        body: 'Borrador para {paciente}.',
      })
      .expect(200);
    expect(res.body).toEqual({ sentTo: 'ow***@dx565-e2e.test' });
    await app.get(EmailDispatcher).whenIdle();
    await mailer.waitFor(ownerEmail(), /Borrador para Ana\./);
    const email = mailer.sent.find(
      (m) => m.to === ownerEmail() && m.text.includes('Borrador para Ana.'),
    )!;
    expect(email.subject).toBe(
      `[Prueba] Prueba de Clinica ${clinic.subdomain}`,
    );
    expect(email.html).not.toContain('Dejar de recibir');
    const tests = (await events()).filter(
      (e) =>
        (e.metadata as { reason: string }).reason ===
        'MESSAGE_TEMPLATE_TEST_SENT',
    );
    expect(tests).toHaveLength(1);
    expect(tests[0]).toMatchObject({
      action: 'VIEW',
      actorUserId: clinic.adminUserId,
      locationId: null,
      // Revisión H5: qué mensaje e idioma, y que era el borrador.
      metadata: {
        messageTemplate: {
          key: 'appointment-reminder',
          channel: 'EMAIL',
          language: 'es',
          draft: true,
        },
      },
    });

    const again = await as(api().post(`${REMINDER}/test`))
      .send({})
      .expect(429);
    expect(again.body).toMatchObject({
      statusCode: 429,
      retryAfterSeconds: expect.any(Number) as number,
    });
    expect((again.body as { message: string }).message).toMatch(
      /^Ya te enviamos una prueba hace un momento\. Espera \d+ minutos? para pedir otra\.$/,
    );

    const wa = await as(api().post(`${CONFIRMATION_WA}/test`))
      .send({})
      .expect(400);
    expect((wa.body as { message: string }).message).toBe(
      MESSAGE_TEMPLATE_TEST_WHATSAPP_MESSAGE,
    );

    // B, sin cuerpo: su texto guardado («De B»), nunca el de A.
    await as(api().post(`${REMINDER}/test`), other.adminToken, other)
      .send({})
      .expect(200);
    await app.get(EmailDispatcher).whenIdle();
    await mailer.waitFor(`owner@${other.subdomain}.test`, /Texto de B/);
    const bEmail = mailer.sent.find(
      (m) =>
        m.to === `owner@${other.subdomain}.test` &&
        m.text.includes('Texto de B'),
    )!;
    expect(bEmail.subject).toBe('[Prueba] De B');
    expect(bEmail.text).not.toContain('Hola Ana.');
  });

  it('la prueba exige el correo confirmado (409 en español) y no sale nada', async () => {
    await raw.user.update({
      where: { id: other.adminUserId },
      data: { emailVerifiedAt: null },
    });
    const res = await as(
      api().post('/api/v1/message-templates/quote-follow-up/EMAIL/es/test'),
      other.adminToken,
      other,
    )
      .send({})
      .expect(409);
    expect(res.body).toMatchObject({
      code: 'EMAIL_NOT_VERIFIED',
      message: MESSAGE_TEMPLATE_NOT_VERIFIED_MESSAGE,
    });
  });

  // ISOLATION_COVERS: POST /message-templates/:key/:channel/:language/preview
  it('la vista previa de B no lee nada de A (borrador propio, marca propia)', async () => {
    const res = await as(
      api().post(`${REMINDER}/preview`),
      other.adminToken,
      other,
    )
      .send({ subject: 'Hola de {clinica}', body: 'Hola {paciente}' })
      .expect(200);
    expect((res.body as { subject: string }).subject).toBe(
      `Hola de Clinica ${other.subdomain}`,
    );
    expect((res.body as { html: string }).html).not.toMatch(
      new RegExp(`Clinica ${clinic.subdomain}(?!-otra)`),
    );
  });

  // ISOLATION_COVERS: DELETE /message-templates/:key/:channel/:language
  it('restablecer: borra la fila y lo audita con el antes; sin fila no hace nada; el de B no borra el de A', async () => {
    // B restablece el suyo: el de A sigue.
    await as(api().delete(REMINDER), other.adminToken, other).expect(200);
    expect(
      await raw.messageTemplate.count({ where: { tenantId: clinic.tenantId } }),
    ).toBe(1);

    const res = await as(api().delete(REMINDER)).expect(200);
    expect(res.body).toMatchObject({
      key: 'appointment-reminder',
      channel: 'EMAIL',
      language: 'es',
      custom: null,
      default: defaultMessageText('appointment-reminder', 'EMAIL', 'es'),
    });
    expect(
      await raw.messageTemplate.count({ where: { tenantId: clinic.tenantId } }),
    ).toBe(0);
    const reset = (await events()).filter(
      (e) =>
        (e.metadata as { reason: string }).reason === 'MESSAGE_TEMPLATE_RESET',
    );
    expect(reset).toHaveLength(1);
    expect(reset[0]).toMatchObject({ action: 'DELETE', locationId: null });
    expect(reset[0].metadata).toMatchObject({
      messageTemplate: {
        key: 'appointment-reminder',
        channel: 'EMAIL',
        language: 'es',
      },
      configChange: {
        before: {
          messageKey: 'appointment-reminder',
          subject: 'Tu cita en {clinica}',
          bodyLength: 16,
        },
      },
    });
    expect(JSON.stringify(reset[0].metadata)).not.toContain('Hola {paciente}');

    const count = (await events()).length;
    await as(api().delete(REMINDER)).expect(200);
    expect(await events()).toHaveLength(count);
  });

  it('revisión H14: un texto guardado que ya no es válido sale marcado en el GET (y no se envía)', async () => {
    const owner = await raw.user.findFirstOrThrow({
      where: { id: clinic.adminUserId },
      select: { id: true },
    });
    // Un texto que el catálogo de hoy no admite (p. ej. guardado antes de un cambio).
    await raw.messageTemplate.create({
      data: {
        tenantId: clinic.tenantId,
        key: 'quote-follow-up',
        channel: 'EMAIL',
        language: 'es',
        subject: 'Hola',
        body: 'Tu cita del {fecha}',
        updatedById: owner.id,
      },
    });
    try {
      const catalog = (
        await as(api().get('/api/v1/message-templates')).expect(200)
      ).body as CatalogBody;
      expect(
        channelOf(catalog, 'quote-follow-up', 'EMAIL').languages[0].custom,
      ).toMatchObject({
        invalid: '{fecha} no se puede usar en el seguimiento del presupuesto.',
      });
    } finally {
      await raw.messageTemplate.deleteMany({
        where: { tenantId: clinic.tenantId, key: 'quote-follow-up' },
      });
    }
  });

  it('restablecer vale para un idioma que la clínica ya retiró; guardarlo, no', async () => {
    const EN = '/api/v1/message-templates/appointment-reminder/EMAIL/en';
    await as(api().put(EN))
      .send({ subject: 'Your visit at {clinica}', body: 'Hello {paciente}.' })
      .expect(200);
    await raw.tenant.update({
      where: { id: clinic.tenantId },
      data: { patientLanguages: ['es'] },
    });
    const catalog = (
      await as(api().get('/api/v1/message-templates')).expect(200)
    ).body as CatalogBody;
    expect(
      channelOf(catalog, 'appointment-reminder', 'EMAIL').languages.map((l) => [
        l.language,
        l.offered,
        l.custom?.subject ?? null,
      ]),
    ).toEqual([
      ['es', true, null],
      ['en', false, 'Your visit at {clinica}'],
    ]);
    await as(api().put(EN))
      .send({ subject: 'Again', body: 'Hello.' })
      .expect(400);
    await as(api().delete(EN)).expect(200);
    expect(
      await raw.messageTemplate.count({ where: { tenantId: clinic.tenantId } }),
    ).toBe(0);
  });

  describe('DX-565-bis', () => {
    const GUARDIAN =
      '/api/v1/message-templates/appointment-reminder-guardian/EMAIL/es';
    const REPLY = '/api/v1/message-templates/slot-offer-reply/WHATSAPP/es';

    afterEach(async () => {
      await raw.messageTemplate.deleteMany({
        where: { tenantId: clinic.tenantId },
      });
    });

    it('el GET trae la variante del responsable dentro de su mensaje, con {responsable} y {paciente} = el menor', async () => {
      const body = (
        await as(api().get('/api/v1/message-templates')).expect(200)
      ).body as {
        messages: {
          key: string;
          guardian: {
            key: string;
            title: string;
            channels: {
              channel: string;
              variables: { name: string; description: string }[];
              languages: LanguageView[];
            }[];
          } | null;
        }[];
      };
      expect(
        body.messages.map((m) => [m.key, m.guardian?.key ?? null]),
      ).toEqual([
        ['appointment-reminder', 'appointment-reminder-guardian'],
        ['appointment-reminder-family', null],
        ['appointment-confirmation', 'appointment-confirmation-guardian'],
        ['appointment-series', 'appointment-series-guardian'],
        ['satisfaction-survey', 'satisfaction-survey-guardian'],
        ['online-booking-received-booked', null],
        ['online-booking-received-accepted', null],
        ['online-booking-received-requested', null],
        ['slot-offer', null],
        ['slot-offer-reply', null],
        ['quote-follow-up', 'quote-follow-up-guardian'],
        ['payment-link', null],
        ['payment-report-rejected', null],
        ['signature-request', 'signature-request-guardian'],
        ['post-op-instructions', 'post-op-instructions-guardian'],
        ['signed-consent-copy', 'signed-consent-copy-guardian'],
        ['external-order-copy', 'external-order-copy-guardian'],
      ]);
      const variant = body.messages[0].guardian!;
      const email = variant.channels[0];
      expect(email.channel).toBe('EMAIL');
      expect(email.variables.map((v) => v.name)).toContain('responsable');
      expect(
        email.variables.find((v) => v.name === 'paciente')!.description,
      ).toMatch(/menor/);
      expect(email.languages[0]).toMatchObject({
        language: 'es',
        default: defaultMessageText(
          'appointment-reminder-guardian',
          'EMAIL',
          'es',
        ),
        custom: null,
      });
    });

    it('guardar, previsualizar y restablecer la variante del responsable por su clave, con auditoría que la nombra', async () => {
      const before = (await events()).length;
      await as(api().put(GUARDIAN))
        .send({
          subject: 'La cita de {paciente}',
          body: 'Hola {responsable}: {paciente} tiene cita el {fecha}.',
        })
        .expect(200);
      const [created] = (await events()).slice(before);
      expect(created.metadata).toMatchObject({
        messageTemplate: {
          key: 'appointment-reminder-guardian',
          channel: 'EMAIL',
          language: 'es',
        },
      });
      // La del paciente sigue sin texto guardado.
      const res = await as(api().get('/api/v1/message-templates')).expect(200);
      const catalog = res.body as CatalogBody;
      const variants = res.body as {
        messages: {
          guardian: { channels: { languages: LanguageView[] }[] } | null;
        }[];
      };
      expect(
        channelOf(catalog, 'appointment-reminder', 'EMAIL').languages[0].custom,
      ).toBeNull();
      expect(
        variants.messages[0].guardian!.channels[0].languages[0].custom,
      ).toMatchObject({ subject: 'La cita de {paciente}' });

      const preview = await as(api().post(`${GUARDIAN}/preview`))
        .send({
          subject: 'La cita de {paciente}',
          body: 'Hola {responsable}: {paciente} tiene cita el {fecha}.',
        })
        .expect(200);
      expect(preview.body).toMatchObject({
        channel: 'EMAIL',
        subject: 'La cita de Ana',
      });
      // El ejemplo escribe al responsable («Carlos») por la menor («Ana»).
      expect((preview.body as { text: string }).text).toContain(
        'Hola Carlos: Ana tiene cita el martes 20 de octubre de 2026.',
      );
      // {responsable} no existe en la del paciente.
      const bad = await as(api().put(REMINDER))
        .send({ subject: 'x', body: 'Hola {responsable}' })
        .expect(400);
      expect((bad.body as { message: string }).message).toBe(
        '{responsable} no se puede usar en el recordatorio.',
      );
      await as(api().delete(GUARDIAN)).expect(200);
      expect(
        await raw.messageTemplate.count({
          where: { tenantId: clinic.tenantId },
        }),
      ).toBe(0);
    });

    it('la oferta sin enlace: vista previa sin enlace, {enlace} no existe en ella y se guarda por su clave', async () => {
      const preview = await as(api().post(`${REPLY}/preview`))
        .send({
          body: 'Hola {paciente}, ¿te viene bien el {fecha} a las {hora}?',
        })
        .expect(200);
      expect(preview.body).toEqual({
        channel: 'WHATSAPP',
        subject: null,
        html: null,
        text: 'Hola Ana, ¿te viene bien el martes, 20 de octubre a las 9:30 a. m.?',
      });
      const bad = await as(api().put(REPLY))
        .send({ body: 'Acepta aquí: {enlace}' })
        .expect(400);
      expect((bad.body as { message: string }).message).toBe(
        '{enlace} no se puede usar en la oferta de hueco sin enlace.',
      );
      await as(api().put(REPLY))
        .send({ body: 'Hola {paciente}, hay hueco el {fecha}.' })
        .expect(200);
      expect(
        await raw.messageTemplate.findMany({
          where: { tenantId: clinic.tenantId },
          select: { key: true, channel: true, language: true },
        }),
      ).toEqual([
        { key: 'slot-offer-reply', channel: 'WHATSAPP', language: 'es' },
      ]);
      // Solo por email se prueba.
      await as(api().post(`${REPLY}/test`))
        .send({})
        .expect(400);
    });

    it('llaves y corchetes duplicados: se guardan tal cual y salen sencillos en la vista previa', async () => {
      const text = {
        subject: 'Tu cita {{confirmada}}',
        body: 'Hola {paciente} [[recordatorio]]',
      };
      const preview = await as(api().post(`${REMINDER}/preview`))
        .send(text)
        .expect(200);
      expect(preview.body).toMatchObject({ subject: 'Tu cita {confirmada}' });
      expect((preview.body as { text: string }).text).toContain(
        'Hola Ana [recordatorio]',
      );
      const saved = await as(api().put(REMINDER)).send(text).expect(200);
      expect(saved.body).toMatchObject({ custom: { ...text, invalid: null } });
    });
  });

  describe('DX-565-ter', () => {
    const path = (key: string, channel: string, language = 'es') =>
      `/api/v1/message-templates/${key}/${channel}/${language}`;

    afterEach(async () => {
      await raw.messageTemplate.deleteMany({
        where: { tenantId: clinic.tenantId },
      });
    });

    it('la serie: quitar {fechas} es un 400 con el motivo; con ella se guarda y la vista previa pinta la lista con su rótulo', async () => {
      const SERIES = path('appointment-series', 'EMAIL');
      const bad = await as(api().put(SERIES))
        .send({ subject: 'Tus citas', body: 'Te agendamos {cantidad} citas.' })
        .expect(400);
      expect(bad.body).toMatchObject({
        code: 'MESSAGE_TEMPLATE_INVALID',
        field: 'body',
        message: 'El aviso de la serie de citas tiene que llevar {fechas}.',
      });
      const inline = await as(api().put(SERIES))
        .send({ subject: 'Tus citas', body: 'Tus citas: {fechas}' })
        .expect(400);
      expect((inline.body as { message: string }).message).toBe(
        '{fechas} va sola en su línea, sin texto delante ni detrás y fuera de los corchetes.',
      );
      const text = {
        subject: 'Tus {cantidad} citas',
        body: 'Te esperamos.\n\nApunta:\n{fechas}',
      };
      const preview = await as(api().post(`${SERIES}/preview`))
        .send(text)
        .expect(200);
      expect(preview.body).toMatchObject({ subject: 'Tus 4 citas' });
      expect((preview.body as { html: string }).html).toContain(
        '<strong>Apunta:</strong><br />1. martes 20 de octubre de 2026 a las 9:30 a. m.<br />2. ',
      );
      await as(api().put(SERIES)).send(text).expect(200);
      // La variante del responsable también la exige.
      await as(api().put(path('appointment-series-guardian', 'EMAIL')))
        .send({ subject: 'Citas de {paciente}', body: 'Hola {responsable}.' })
        .expect(400);
    });

    it('los seis mensajes nuevos: vista previa de cada canal con datos de ejemplo (email y wa.me) y nada clínico', async () => {
      const cases: [string, string, Record<string, string | null>, string][] = [
        [
          'payment-link',
          'WHATSAPP',
          { body: 'Hola {paciente}, paga en {clinica}: {enlace}' },
          'Hola Ana, paga en ',
        ],
        [
          'post-op-instructions',
          'WHATSAPP',
          { body: 'Hola {paciente}, tus cuidados: {enlace}' },
          'Hola Ana, tus cuidados: https://example.com/dentalix/vista-previa',
        ],
        [
          'external-order-copy',
          'WHATSAPP',
          { body: 'Hola {paciente}, aquí {documento}: {enlace}' },
          'Hola Ana, aquí la orden de laboratorio clínico: https://example.com/dentalix/vista-previa',
        ],
        // DX-565-quater: la confirmación por WhatsApp al responsable.
        [
          'appointment-confirmation-guardian',
          'WHATSAPP',
          { body: 'Hola {responsable}, la cita de {paciente}: {enlace}' },
          'Hola Carlos, la cita de Ana: https://example.com/dentalix/vista-previa',
        ],
        [
          'external-order-copy-guardian',
          'WHATSAPP',
          { body: 'Hola {responsable}, {documento} de {paciente}: {enlace}' },
          'Hola Carlos, la orden de laboratorio clínico de Ana: https://example.com/dentalix/vista-previa',
        ],
        [
          'payment-report-rejected',
          'EMAIL',
          {
            subject: 'Tu pago',
            body: '{clinica} revisará tu pago, {paciente}.',
          },
          'revisará tu pago, Ana.',
        ],
        [
          'signed-consent-copy-guardian',
          'EMAIL',
          {
            subject: 'Copia',
            body: 'Hola {responsable}, la copia de {paciente}.',
          },
          'Hola Carlos, la copia de Ana.',
        ],
        [
          'post-op-instructions-guardian',
          'EMAIL',
          { subject: 'Cuidados', body: 'Los cuidados de {paciente}.' },
          'Los cuidados de Ana.',
        ],
        [
          'online-booking-received-requested',
          'EMAIL',
          { subject: 'Solicitud', body: 'Pediste el {fecha}[ a las {hora}].' },
          'Pediste el martes 20 de octubre de 2026 a las 9:30 a. m.',
        ],
        [
          'online-booking-received-booked',
          'EMAIL',
          { subject: 'Reservada', body: 'Reservaste en {sede}.' },
          'Reservaste en Sede Altamira.',
        ],
      ];
      for (const [key, channel, draft, expected] of cases) {
        const res = await as(api().post(`${path(key, channel)}/preview`))
          .send(draft)
          .expect(200);
        expect([key, (res.body as { text: string }).text]).toEqual([
          key,
          expect.stringContaining(expected) as string,
        ]);
      }
      // La solicitud no lleva botón; la reserva, sí.
      const requested = await as(
        api().post(
          `${path('online-booking-received-requested', 'EMAIL')}/preview`,
        ),
      )
        .send({ subject: 'S', body: 'x' })
        .expect(200);
      expect((requested.body as { html: string }).html).not.toContain(
        'Ver mi cita',
      );
      // Nada clínico ni importes: {importe} y {tratamiento} se rechazan.
      for (const [key, channel, variable] of [
        ['payment-link', 'WHATSAPP', 'importe'],
        ['post-op-instructions', 'EMAIL', 'tratamiento'],
        ['external-order-copy', 'EMAIL', 'nota'],
      ]) {
        const res = await as(api().put(path(key, channel)))
          .send({
            subject: channel === 'EMAIL' ? 'x' : null,
            body: `Hola {${variable}} {enlace}`,
          })
          .expect(400);
        expect((res.body as { message: string }).message).toMatch(
          /no se puede usar en .*importes ni datos clínicos/,
        );
      }
      expect(
        await raw.messageTemplate.count({
          where: { tenantId: clinic.tenantId },
        }),
      ).toBe(0);
    });

    it('guardar y restablecer un mensaje nuevo por su clave, con la auditoría que lo nombra; en inglés cuando la clínica lo ofrece', async () => {
      const before = (await events()).length;
      const ORDER_EN = path('external-order-copy', 'EMAIL', 'en');
      await raw.tenant.update({
        where: { id: clinic.tenantId },
        data: { patientLanguages: ['es', 'en'] },
      });
      try {
        await as(api().put(ORDER_EN))
          .send({ subject: 'Your copy', body: 'Hi {paciente}, {documento}.' })
          .expect(200);
        const preview = await as(api().post(`${ORDER_EN}/preview`))
          .send({ subject: 'Your copy', body: 'Hi {paciente}, {documento}.' })
          .expect(200);
        // {documento} en el idioma del mensaje.
        expect((preview.body as { text: string }).text).toContain(
          'Hi Ana, the lab test order.',
        );
        expect((preview.body as { html: string }).html).toContain(
          '<html lang="en">',
        );
        const [created] = (await events()).slice(before);
        expect(created.metadata).toMatchObject({
          messageTemplate: {
            key: 'external-order-copy',
            channel: 'EMAIL',
            language: 'en',
          },
        });
        await as(api().delete(ORDER_EN)).expect(200);
        expect(
          await raw.messageTemplate.count({
            where: { tenantId: clinic.tenantId },
          }),
        ).toBe(0);
      } finally {
        await raw.tenant.update({
          where: { id: clinic.tenantId },
          data: { patientLanguages: ['es'] },
        });
      }
    });
  });

  describe('DX-565-quater', () => {
    const GUARDIAN_WA =
      '/api/v1/message-templates/appointment-confirmation-guardian/WHATSAPP/es';

    afterEach(async () => {
      await raw.messageTemplate.deleteMany({
        where: { tenantId: clinic.tenantId },
      });
    });

    it('la confirmación por WhatsApp trae su variante del responsable: solo WhatsApp, {responsable}, {enlace} obligatoria y el texto de siempre por defecto', async () => {
      const body = (
        await as(api().get('/api/v1/message-templates')).expect(200)
      ).body as {
        messages: {
          key: string;
          guardian: {
            key: string;
            channels: {
              channel: string;
              required: string[];
              variables: { name: string; description: string }[];
              languages: LanguageView[];
            }[];
          } | null;
        }[];
      };
      const variant = body.messages.find(
        (m) => m.key === 'appointment-confirmation',
      )!.guardian!;
      expect(variant.key).toBe('appointment-confirmation-guardian');
      expect(variant.channels.map((c) => c.channel)).toEqual(['WHATSAPP']);
      const [wa] = variant.channels;
      expect(wa.required).toEqual(['enlace']);
      expect(wa.variables.map((v) => v.name)).toEqual([
        'paciente',
        'clinica',
        'sede',
        'direccion',
        'fecha',
        'hora',
        'profesional',
        'enlace',
        'responsable',
      ]);
      expect(
        wa.variables.find((v) => v.name === 'paciente')!.description,
      ).toMatch(/menor/);
      expect(wa.languages[0]).toMatchObject({
        language: 'es',
        default: defaultMessageText(
          'appointment-confirmation',
          'WHATSAPP',
          'es',
        ),
        custom: null,
      });
    });

    it('guardar, previsualizar y restablecer la variante por su clave, con auditoría que la nombra; sin {enlace} o con {responsable} en la del paciente, 400', async () => {
      const before = (await events()).length;
      const text = {
        body: 'Hola {responsable}, te recordamos la cita de {paciente} el {fecha}: {enlace}',
      };
      const preview = await as(api().post(`${GUARDIAN_WA}/preview`))
        .send(text)
        .expect(200);
      expect((preview.body as { text: string }).text).toMatch(
        /^Hola Carlos, te recordamos la cita de Ana el .+: https:\/\/example\.com\/dentalix\/vista-previa$/,
      );
      await as(api().put(GUARDIAN_WA)).send(text).expect(200);
      const [created] = (await events()).slice(before);
      expect(created.metadata).toMatchObject({
        messageTemplate: {
          key: 'appointment-confirmation-guardian',
          channel: 'WHATSAPP',
          language: 'es',
        },
      });
      // La del paciente sigue sin texto guardado.
      const catalog = (
        await as(api().get('/api/v1/message-templates')).expect(200)
      ).body as CatalogBody;
      expect(
        channelOf(catalog, 'appointment-confirmation', 'WHATSAPP').languages[0]
          .custom,
      ).toBeNull();

      await as(api().put(GUARDIAN_WA))
        .send({ body: 'Hola {responsable}, cita de {paciente}.' })
        .expect(400);
      await as(api().put(CONFIRMATION_WA))
        .send({ body: 'Hola {responsable}: {enlace}' })
        .expect(400);
      // No hay variante por email: esa combinación no existe (404).
      await as(
        api().put(
          '/api/v1/message-templates/appointment-confirmation-guardian/EMAIL/es',
        ),
      )
        .send({ subject: 'x', body: 'y' })
        .expect(404);

      await as(api().delete(GUARDIAN_WA)).expect(200);
      expect(
        await raw.messageTemplate.count({
          where: { tenantId: clinic.tenantId },
        }),
      ).toBe(0);
    });

    it('roles: solo quien edita Mensajes guarda la variante', async () => {
      for (const [role, token] of [
        ['RECEPTION', reception],
        ['DENTIST', dentist],
        ['ASSISTANT', assistant],
      ]) {
        for (const res of [
          await as(api().put(GUARDIAN_WA), token).send({
            body: 'Hola {responsable}: {enlace}',
          }),
          await as(api().delete(GUARDIAN_WA), token),
          await as(api().post(`${GUARDIAN_WA}/preview`), token).send({
            body: 'Hola {responsable}: {enlace}',
          }),
        ]) {
          expect([role, res.status]).toEqual([role, 403]);
        }
      }
      expect(
        await raw.messageTemplate.count({
          where: { tenantId: clinic.tenantId },
        }),
      ).toBe(0);
    });
  });
});
