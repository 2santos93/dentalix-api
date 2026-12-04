import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { HandleWhatsappWebhookUseCase } from '../src/modules/whatsapp/application/handle-whatsapp-webhook.use-case';
import { GetWhatsappReplyContactUseCase } from '../src/modules/whatsapp/application/get-whatsapp-reply-contact.use-case';
import {
  WHATSAPP_CIPHER,
  type WhatsappCipher,
} from '../src/modules/whatsapp/infrastructure/whatsapp-cipher';
import { signWebhookBody } from '../src/modules/whatsapp/domain/whatsapp-webhook-signature';
import { purgeTenantsBySubdomain } from './support/tenant-purge';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

// DX-126-ter contra Postgres con la app real: el «BAJA» que llega del móvil
// de un responsable de avisos da de baja a TODOS los pacientes cuyos
// recordatorios van a ese móvil (la regla del envío), auditado por paciente,
// idempotente y solo en la clínica del número de destino (RLS); y el móvil
// del enlace wa.me de «Respondió por WhatsApp».
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const SUBDOMAINS = ['dx126ter-int-a', 'dx126ter-int-b'];
const HOUR = 3_600_000;
const REQUEST = { requestId: null, ip: null, userAgent: null };
const MOM = '+584249876543';
const CARMEN = '+584261230000';
const PEDRO = '+584121234500';

interface Clinic {
  tenantId: string;
  locationId: string;
  providerId: string;
  phoneNumberId: string;
  appSecret: string;
}

describe('DX-126-ter · responsable de avisos por WhatsApp (int)', () => {
  let moduleRef: TestingModule;
  let cipher: WhatsappCipher;
  let tenantContext: TenantContextService;
  let webhook: HandleWhatsappWebhookUseCase;
  let a: Clinic;
  let b: Clinic;

  async function seedClinic(
    subdomain: string,
    phoneNumberId: string,
  ): Promise<Clinic> {
    const tenant = await owner.tenant.create({
      data: { name: `Clínica ${subdomain}`, subdomain },
    });
    const location = await owner.location.create({
      data: locationData(REGIONAL_CARACAS_FIXTURE, {
        tenantId: tenant.id,
        name: 'Sede Altamira',
      }),
    });
    const provider = await owner.user.create({
      data: {
        email: `doc@${subdomain}.test`,
        passwordHash: 'x',
        fullName: 'Dra. Prueba',
      },
    });
    await owner.clinicMembership.create({
      data: { tenantId: tenant.id, userId: provider.id, role: 'DENTIST' },
    });
    const appSecret = randomUUID().replace(/-/g, '');
    await owner.tenant.update({
      where: { id: tenant.id },
      data: {
        whatsappPhoneNumberId: phoneNumberId,
        whatsappVerifyTokenHash: cipher.hashVerifyToken(`verify-${subdomain}`),
      },
    });
    await owner.whatsappChannel.create({
      data: {
        tenantId: tenant.id,
        phoneNumberId,
        accessTokenEnc: cipher.encryptSecret(
          'EAAG-token-de-prueba-0000',
          tenant.id,
          'accessToken',
        ),
        appSecretEnc: cipher.encryptSecret(appSecret, tenant.id, 'appSecret'),
        verifyTokenEnc: cipher.encryptSecret(
          `verify-${subdomain}`,
          tenant.id,
          'verifyToken',
        ),
        accessTokenLast4: '0000',
        templateName: 'recordatorio_cita',
      },
    });
    return {
      tenantId: tenant.id,
      locationId: location.id,
      providerId: provider.id,
      phoneNumberId,
      appSecret,
    };
  }

  async function patient(
    clinic: Clinic,
    firstName: string,
    birthDate: string,
    phone: string | null,
  ): Promise<string> {
    const row = await owner.patient.create({
      data: {
        tenantId: clinic.tenantId,
        firstName,
        lastName: 'Rojas',
        birthDate: new Date(birthDate),
        ...(phone ? { phone, phoneE164: phone } : {}),
        contactChannel: 'WHATSAPP',
        whatsappOptInAt: new Date(),
        whatsappOptInSource: 'IN_PERSON',
      },
    });
    return row.id;
  }

  async function responsible(
    clinic: Clinic,
    patientId: string,
    data: { fullName?: string; phone?: string; responsiblePatientId?: string },
  ): Promise<void> {
    await owner.patientResponsibleParty.create({
      data: {
        tenantId: clinic.tenantId,
        patientId,
        relationship: 'MOTHER',
        isPayer: true,
        receivesNotices: true,
        ...(data.responsiblePatientId
          ? { responsiblePatientId: data.responsiblePatientId }
          : {
              fullName: data.fullName ?? 'María González',
              ...(data.phone
                ? { phone: data.phone, phoneE164: data.phone }
                : {}),
            }),
      },
    });
  }

  let slots = 0;
  async function appointment(clinic: Clinic, patientId: string) {
    slots += 1;
    // Una hora distinta por cita: el mismo profesional no se solapa.
    const start = new Date(Date.now() + (48 + slots) * HOUR);
    const row = await owner.appointment.create({
      data: {
        tenantId: clinic.tenantId,
        locationId: clinic.locationId,
        patientId,
        providerId: clinic.providerId,
        start,
        end: new Date(start.getTime() + 30 * 60_000),
        status: 'SCHEDULED',
      },
    });
    return row.id;
  }

  function baja(clinic: Clinic, from: string, wamid: string) {
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'w',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: clinic.phoneNumberId },
                messages: [
                  {
                    from: from.slice(1),
                    id: wamid,
                    type: 'text',
                    text: { body: 'BAJA' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const raw = Buffer.from(JSON.stringify(body));
    return webhook.receive(
      raw,
      signWebhookBody(raw, clinic.appSecret),
      body,
      REQUEST,
    );
  }

  const optedOut = async (id: string) =>
    (await owner.patient.findUniqueOrThrow({ where: { id } }))
      .reminderOptOutSource;

  const optOutAudits = (tenantId: string, patientId: string) =>
    owner.auditEvent.count({
      where: {
        tenantId,
        resourceId: patientId,
        metadata: { path: ['reason'], equals: 'REMINDER_OPT_OUT' },
      },
    });

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await moduleRef.init();
    cipher = moduleRef.get(WHATSAPP_CIPHER);
    tenantContext = moduleRef.get(TenantContextService);
    webhook = moduleRef.get(HandleWhatsappWebhookUseCase);
    await purgeTenantsBySubdomain(owner, SUBDOMAINS);
    await owner.user.deleteMany({
      where: { email: { in: SUBDOMAINS.map((s) => `doc@${s}.test`) } },
    });
    a = await seedClinic(SUBDOMAINS[0], '3333300003');
    b = await seedClinic(SUBDOMAINS[1], '4444400004');
  });

  afterAll(async () => {
    await purgeTenantsBySubdomain(owner, SUBDOMAINS);
    await owner.user.deleteMany({
      where: { email: { in: SUBDOMAINS.map((s) => `doc@${s}.test`) } },
    });
    await moduleRef.close();
    await owner.$disconnect();
  });

  describe('«BAJA» desde el móvil del responsable', () => {
    let sofia: string;
    let luis: string;
    let pedro: string;
    let otherClinicSelf: string;
    let otherClinicMinor: string;

    beforeAll(async () => {
      // Clínica A: dos menores con la misma madre (contacto) de responsable
      // de avisos, y un adulto con su propio móvil que también la tiene.
      sofia = await patient(a, 'Sofía', '2016-04-10', null);
      luis = await patient(a, 'Luis', '2018-02-11', '+584141110001');
      pedro = await patient(a, 'Pedro', '1985-01-01', PEDRO);
      for (const id of [sofia, luis, pedro]) {
        await responsible(a, id, { phone: MOM });
      }
      // Clínica B: el MISMO móvil, de una paciente y de la responsable de
      // un menor. El webhook de A no los toca.
      otherClinicSelf = await patient(b, 'María', '1988-05-05', MOM);
      otherClinicMinor = await patient(b, 'Ana', '2017-09-09', null);
      await responsible(b, otherClinicMinor, { phone: MOM });
    });

    it('da de baja a los dos menores, auditados por paciente; el adulto y la otra clínica, no', async () => {
      await expect(baja(a, MOM, 'wamid.ter.baja.1')).resolves.toBe('OK');
      expect(await optedOut(sofia)).toBe('MESSAGE');
      expect(await optedOut(luis)).toBe('MESSAGE');
      expect(await optedOut(pedro)).toBeNull();
      expect(await optOutAudits(a.tenantId, sofia)).toBe(1);
      expect(await optOutAudits(a.tenantId, luis)).toBe(1);
      expect(await optOutAudits(a.tenantId, pedro)).toBe(0);
      // Mismo teléfono en otra clínica: ni baja ni evento.
      expect(await optedOut(otherClinicSelf)).toBeNull();
      expect(await optedOut(otherClinicMinor)).toBeNull();
      expect(
        await owner.auditEvent.count({
          where: {
            tenantId: b.tenantId,
            metadata: { path: ['reason'], equals: 'REMINDER_OPT_OUT' },
          },
        }),
      ).toBe(0);
    });

    it('idempotente: el mismo wamid o otro «BAJA» no audita de nuevo', async () => {
      await baja(a, MOM, 'wamid.ter.baja.1');
      await baja(a, MOM, 'wamid.ter.baja.2');
      expect(await optOutAudits(a.tenantId, sofia)).toBe(1);
      expect(await optOutAudits(a.tenantId, luis)).toBe(1);
    });

    it('en la clínica B, el mismo móvil da de baja a los suyos (cada webhook en su clínica)', async () => {
      await baja(b, MOM, 'wamid.ter.baja.b');
      expect(await optedOut(otherClinicSelf)).toBe('MESSAGE');
      expect(await optedOut(otherClinicMinor)).toBe('MESSAGE');
      expect(await optOutAudits(b.tenantId, otherClinicMinor)).toBe(1);
      expect(await optedOut(pedro)).toBeNull();
    });

    it('un responsable que es paciente: su baja y la de su menor (la regla se lee antes)', async () => {
      const carmen = await patient(a, 'Carmen', '1980-03-03', CARMEN);
      const diego = await patient(a, 'Diego', '2019-06-06', null);
      await responsible(a, diego, { responsiblePatientId: carmen });
      await baja(a, CARMEN, 'wamid.ter.baja.carmen');
      expect(await optedOut(carmen)).toBe('MESSAGE');
      expect(await optedOut(diego)).toBe('MESSAGE');
      expect(await optOutAudits(a.tenantId, diego)).toBe(1);
    });
  });

  describe('móvil del enlace wa.me', () => {
    const contact = (clinic: Clinic, appointmentId: string) =>
      tenantContext.run(clinic.tenantId, () =>
        moduleRef.get(GetWhatsappReplyContactUseCase).execute(appointmentId),
      );

    it('menor con responsable: el móvil del responsable', async () => {
      const minor = await patient(
        a,
        'Valentina',
        '2015-01-01',
        '+584141110009',
      );
      await responsible(a, minor, { fullName: 'Rosa Díaz', phone: MOM });
      expect(await contact(a, await appointment(a, minor))).toEqual({
        recipientKind: 'RESPONSIBLE',
        name: 'Rosa',
        mobileE164: MOM,
        missing: null,
      });
    });

    it('responsable sin móvil válido: sin móvil y el motivo', async () => {
      const minor = await patient(a, 'Mateo', '2015-01-01', '+584141110008');
      await responsible(a, minor, { fullName: 'Rosa Díaz' });
      expect(await contact(a, await appointment(a, minor))).toMatchObject({
        mobileE164: null,
        missing: 'RESPONSIBLE_NO_MOBILE',
      });
    });

    it('adulto con su móvil: el suyo; la cita de otra clínica no se ve (null)', async () => {
      const id = await appointment(
        a,
        await patient(a, 'Elena', '1990-01-01', PEDRO),
      );
      expect(await contact(a, id)).toMatchObject({
        recipientKind: 'PATIENT',
        mobileE164: PEDRO,
      });
      expect(await contact(b, id)).toBeNull();
    });
  });
});
