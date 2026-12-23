import { INestApplication } from '@nestjs/common';
import { CatalogKind, ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import { createE2eApp } from './support/create-e2e-app';
import { CapturingMailer } from './support/capture-mailer';
import { pinCatalogCurrency } from './support/catalog-currency';
import {
  type Clinic,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';
import { MAILER } from '../src/modules/notifications/email/domain/ports/mailer.port';
import {
  MAIL_CONFIG,
  loadMailConfig,
} from '../src/modules/notifications/email/infrastructure/mail-config';
import { EmailDispatcher } from '../src/modules/notifications/email/application/email-dispatcher.service';
import {
  CONSENT_PROFESSIONAL_NOT_ELIGIBLE_CODE,
  CONSENT_PROFESSIONAL_NOT_ELIGIBLE_MESSAGE,
} from '../src/modules/consents/domain/consent-professional';
import { SIGNATURE_PROFESSIONAL_INVALID_MESSAGE } from '../src/modules/signature-requests/application/use-cases/signature-requests.use-cases';

// DX-421 en HTTP real: UNA regla de quién figura como «Profesional que
// firmará» (odontólogo y ADMIN; ni asistente ni recepción), igual en la firma
// en la clínica (quien firma en la pantalla) y en la firma a distancia (el
// profesional elegido al enviar); la etiqueta del plan del selector (primeros
// procedimientos y total en la moneda del plan); y el texto en nombre del
// responsable cuando firma por un menor. DIRECT_URL (superusuario, sin RLS)
// solo siembra miembros y lee para comprobar.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const PNG_A =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PNG_B =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const TEMPLATE_BODY =
  'Yo, {{paciente}}, identificado(a) con {{documento}}, autorizo a {{profesional}}, de {{clinica}}, a realizar: {{tratamiento}}.';

interface PlanOption {
  id: string;
  status: string;
  optionLabel: string | null;
  createdAt: string;
  procedures: string[];
  procedureCount: number;
  total: number;
  currency: string;
}

describe('DX-421 · consentimientos: profesional, etiqueta del plan y responsable (e2e)', () => {
  let app: INestApplication<App>;
  let dispatcher: EmailDispatcher;
  const mailer = new CapturingMailer();
  let clinic: Clinic;
  const tokens: Partial<Record<ClinicRole, string>> = {};
  const userIds: Partial<Record<ClinicRole, string>> = {};
  let templateId: string;
  let patientId: string;
  let minorId: string;
  let planId: string;

  const server = () => request(app.getHttpServer());
  const as = (token: string) => {
    const set = (req: request.Test) =>
      req
        .set('X-Tenant-Host', clinic.host)
        .set('Authorization', `Bearer ${token}`);
    return {
      get: (path: string) => set(server().get(`/api/v1${path}`)),
      post: (path: string, body: object = {}) =>
        set(server().post(`/api/v1${path}`)).send(body),
    };
  };

  async function newPatient(body: object): Promise<string> {
    const res = await as(clinic.adminToken)
      .post('/patients', { docType: 'NATIONAL_ID', sex: 'F', ...body })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  async function catalogItem(code: string, labelEs: string): Promise<string> {
    const res = await as(clinic.adminToken)
      .post('/catalog/items', {
        code,
        kind: CatalogKind.PROCEDURE,
        labelEs,
        color: '#2A2B3C',
        defaultPrice: 1,
      })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  function signBody(extra: object = {}): object {
    return {
      templateId,
      templateVersion: 1,
      signerType: 'PATIENT',
      patientSignature: `data:image/png;base64,${PNG_A}`,
      professionalSignature: `data:image/png;base64,${PNG_B}`,
      ...extra,
    };
  }

  function sendBody(extra: object = {}): object {
    return {
      type: 'CONSENT',
      channel: 'EMAIL',
      templateId,
      ...extra,
    };
  }

  beforeAll(async () => {
    await resetDatabase(raw);
    app = await createE2eApp({
      override: (builder) => {
        builder.overrideProvider(MAILER).useValue(mailer);
        builder.overrideProvider(MAIL_CONFIG).useValue({
          ...loadMailConfig((key) => process.env[key]),
          quotas: {
            recipientCooldownSeconds: 0,
            recipientDaily: 1000,
            tenantDaily: 1000,
          },
        });
      },
    });
    dispatcher = app.get(EmailDispatcher);
    clinic = await registerClinic(app, 'dx421-consent');
    tokens.ADMIN = clinic.adminToken;
    userIds.ADMIN = clinic.adminUserId;
    for (const role of [
      ClinicRole.DENTIST,
      ClinicRole.ASSISTANT,
      ClinicRole.RECEPTION,
    ]) {
      const member = await seedMember(raw, clinic, role);
      tokens[role] = await loginAs(app, clinic.host, member.email);
      userIds[role] = member.userId;
    }

    const template = await as(clinic.adminToken)
      .post('/consent-templates', {
        title: 'Consentimiento informado — Endodoncia',
        body: TEMPLATE_BODY,
      })
      .expect(201);
    templateId = (template.body as { id: string }).id;
    patientId = await newPatient({
      firstName: 'Laura',
      lastName: 'Castro',
      docNumber: 'DX421-1',
      email: 'laura.castro@example.com',
      birthDate: '1992-03-14',
    });
    minorId = await newPatient({
      firstName: 'Sofía',
      lastName: 'Ortiz',
      docNumber: 'DX421-2',
      email: 'familia.ortiz@example.com',
      birthDate: '2015-02-11',
    });
    await as(clinic.adminToken)
      .post(`/patients/${minorId}/responsible-parties`, {
        fullName: 'Claudia Navarro',
        email: 'claudia.navarro@example.com',
        relationship: 'MOTHER',
        isPayer: false,
        docType: 'NATIONAL_ID',
        docNumber: 'V-20111222',
      })
      .expect(201);

    // El catálogo en USD, como el plan: sin tasa del día que pedir.
    await pinCatalogCurrency(raw, clinic.tenantId, 'USD');
    // Un plan USD con cinco procedimientos: el selector nombra los tres
    // primeros, dice cuántos son y el total (Σ precio − descuento).
    const endo = await catalogItem('DX421-ENDO', 'Endodoncia');
    const corona = await catalogItem('DX421-COR', 'Corona en zirconio');
    const resina = await catalogItem('DX421-RES', 'Resina');
    const plan = await as(clinic.adminToken)
      .post(`/patients/${patientId}/treatment-plans`, { currency: 'USD' })
      .expect(201);
    planId = (plan.body as { id: string }).id;
    for (const [toothNumber, catalogItemId, price] of [
      ['36', endo, 180],
      ['36', corona, 450.5],
      ['16', resina, 60],
      ['17', resina, 60],
      ['26', resina, 59.99],
    ] as const) {
      const item = await as(clinic.adminToken).post(
        `/treatment-plans/${planId}/items`,
        { toothNumber, catalogItemId, price },
      );
      expect(item.status).toBe(201);
    }
  });

  afterAll(async () => {
    await dispatcher.whenIdle();
    await app.close();
    await resetDatabase(raw);
    await raw.$disconnect();
  });

  describe('firma en la clínica', () => {
    it.each([ClinicRole.DENTIST, ClinicRole.ADMIN])(
      '%s firma como profesional y el texto lo nombra',
      async (role) => {
        const res = await as(tokens[role]!)
          .post(
            `/patients/${patientId}/consents`,
            signBody({ treatmentPlanId: planId }),
          )
          .expect(201);
        const body = res.body as { recordedById: string; body: string };
        expect(body.recordedById).toBe(userIds[role]);
        expect(body.body).toContain('Yo, Laura Castro, identificado(a) con');
        expect(body.body).toContain('Endodoncia (diente 36)');
      },
    );

    it('la asistente: 400 con código y mensaje en español en la vista previa y en la firma; nada se guarda', async () => {
      const before = await raw.patientConsent.count();
      const previewed = await as(tokens.ASSISTANT!)
        .get(`/patients/${patientId}/consents/preview?templateId=${templateId}`)
        .expect(400);
      expect(previewed.body).toMatchObject({
        code: CONSENT_PROFESSIONAL_NOT_ELIGIBLE_CODE,
        message: CONSENT_PROFESSIONAL_NOT_ELIGIBLE_MESSAGE,
      });
      const signed = await as(tokens.ASSISTANT!)
        .post(`/patients/${patientId}/consents`, signBody())
        .expect(400);
      expect(signed.body).toMatchObject({
        code: CONSENT_PROFESSIONAL_NOT_ELIGIBLE_CODE,
        message: CONSENT_PROFESSIONAL_NOT_ELIGIBLE_MESSAGE,
      });
      expect(await raw.patientConsent.count()).toBe(before);
    });

    it('recepción no entra a la firma en la clínica (403, CLINICAL_ROLES)', async () => {
      await as(tokens.RECEPTION!)
        .post(`/patients/${patientId}/consents`, signBody())
        .expect(403);
    });

    it('con el responsable de un menor, el texto va en su nombre y en representación del menor', async () => {
      const res = await as(tokens.DENTIST!)
        .post(
          `/patients/${minorId}/consents`,
          signBody({
            signerType: 'GUARDIAN',
            guardianName: 'Claudia Navarro',
            guardianDocument: 'V-20111222',
            guardianRelationship: 'MOTHER',
          }),
        )
        .expect(201);
      const body = (res.body as { body: string }).body;
      expect(body).toContain(
        'Yo, Claudia Navarro, en representación de Sofía Ortiz, identificado(a) con',
      );
      expect(body).not.toContain('Yo, Sofía Ortiz');
    });
  });

  describe('firma a distancia', () => {
    it('las opciones solo ofrecen odontólogos y ADMIN; el por defecto, quien envía si es uno de ellos', async () => {
      const options = await as(tokens.RECEPTION!)
        .get(`/patients/${patientId}/signature-requests/options`)
        .expect(200);
      const body = options.body as {
        professionals: { id: string; role: string }[];
        defaultProfessionalId: string | null;
      };
      expect(body.professionals.map((p) => p.role).sort()).toEqual([
        'ADMIN',
        'DENTIST',
      ]);
      expect(body.professionals.map((p) => p.id)).not.toContain(
        userIds.ASSISTANT,
      );
      expect(body.defaultProfessionalId).toBeNull();
      for (const [role, expected] of [
        [ClinicRole.DENTIST, userIds.DENTIST],
        [ClinicRole.ADMIN, userIds.ADMIN],
        [ClinicRole.ASSISTANT, null],
      ] as const) {
        const own = await as(tokens[role]!)
          .get(`/patients/${patientId}/signature-requests/options`)
          .expect(200);
        expect(
          (own.body as { defaultProfessionalId: string | null })
            .defaultProfessionalId,
        ).toBe(expected);
      }
    });

    it.each([ClinicRole.DENTIST, ClinicRole.ADMIN])(
      'se envía con %s como profesional',
      async (role) => {
        const res = await as(tokens.RECEPTION!)
          .post(
            `/patients/${patientId}/signature-requests`,
            sendBody({ professionalId: userIds[role] }),
          )
          .expect(201);
        expect(
          (res.body as { professionalUserId: string }).professionalUserId,
        ).toBe(userIds[role]);
      },
    );

    it.each([ClinicRole.ASSISTANT, ClinicRole.RECEPTION])(
      '%s como profesional: 400 con código y mensaje en español; nada se crea',
      async (role) => {
        const before = await raw.signatureRequest.count();
        const res = await as(tokens.DENTIST!)
          .post(
            `/patients/${patientId}/signature-requests`,
            sendBody({ professionalId: userIds[role] }),
          )
          .expect(400);
        expect(res.body).toMatchObject({
          code: CONSENT_PROFESSIONAL_NOT_ELIGIBLE_CODE,
          message: SIGNATURE_PROFESSIONAL_INVALID_MESSAGE,
        });
        expect(await raw.signatureRequest.count()).toBe(before);
      },
    );

    it('la asistente que envía sin elegir profesional no queda como tal: 400 «elige el profesional»', async () => {
      const res = await as(tokens.ASSISTANT!)
        .post(`/patients/${patientId}/signature-requests`, sendBody())
        .expect(400);
      expect((res.body as { message: string }).message).toMatch(
        /Elige el profesional/,
      );
    });

    it('al menor: el texto congelado va en nombre del responsable', async () => {
      const res = await as(tokens.RECEPTION!)
        .post(
          `/patients/${minorId}/signature-requests`,
          sendBody({ professionalId: userIds.DENTIST }),
        )
        .expect(201);
      const row = await raw.signatureRequest.findUniqueOrThrow({
        where: { id: (res.body as { id: string }).id },
      });
      expect(row.body).toContain(
        '\n\nYo, Claudia Navarro, en representación de Sofía Ortiz, identificado(a) con',
      );
      expect(row.signerName).toBe('Claudia Navarro');
    });
  });

  it('la etiqueta del plan en las opciones: estado, fecha, primeros procedimientos, cuántos y total en la moneda del plan', async () => {
    const options = await as(tokens.RECEPTION!)
      .get(`/patients/${patientId}/signature-requests/options`)
      .expect(200);
    const plans = (options.body as { plans: PlanOption[] }).plans;
    expect(plans).toHaveLength(1);
    expect(plans[0]).toEqual({
      id: planId,
      status: 'DRAFT',
      optionLabel: null,
      createdAt: expect.any(String) as string,
      procedures: ['Endodoncia', 'Corona en zirconio', 'Resina'],
      procedureCount: 5,
      total: 810.49,
      currency: 'USD',
      // DX-421-bis: ninguna plantilla espera procedimientos.
      mismatchedTemplateIds: [],
    });
  });
});
