import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { FixedDocumentTypeNamesReader } from '../../../document-type-names/__fixtures__/fixed-document-type-names.reader';
import { InMemoryConsentTemplateRepository } from '../../../consents/application/__fixtures__/in-memory-consent-templates';
import { InMemoryPatientConsentRepository } from '../../../consents/application/__fixtures__/in-memory-patient-consents';
import {
  ConsentDocumentRenderer,
  GUARDIAN_REQUIRED_MESSAGE,
} from '../../../consents/application/use-cases/patient-consents.use-cases';
import { computeRemoteConsentHash } from '../../../consents/domain/consent-hash';
import type {
  SignatureBudgetAcceptedEmailVars,
  SignatureCodeEmailVars,
  SignatureRequestEmailVars,
} from '../../../notifications/email/domain/email-message';
import { quoteSource } from '../../../treatment-plans/application/use-cases/__fixtures__/in-memory-plan-quote.repository';
import {
  computeQuoteHash,
  parseQuoteContent,
  type QuoteComposition,
} from '../../../treatment-plans/domain/plan-quote';
import { composeQuoteContent } from '../../../treatment-plans/application/use-cases/plan-quote.use-cases';
import { RemoteBudgetCheck, budgetStillMatches } from '../remote-budget';
import type { BudgetSecondCurrencySource } from '../budget-presentation';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type { SignatureRecipientContext } from '../../domain/ports/signature-request-repository.port';
import { deriveSignatureCodeKey } from '../../domain/signature-code';
import { hashSignatureToken } from '../../domain/signature-token';
import { InMemorySignatureRequestRepository } from '../__fixtures__/in-memory-signature-requests';
import type { SignatureEmailSender } from '../signature-email';
import {
  GetPublicSignatureDocumentUseCase,
  GetPublicSignatureUseCase,
  RequestSignatureCodeUseCase,
  SIGNATURE_LINK_INVALID_MESSAGE,
  SignPublicSignatureUseCase,
  VerifySignatureCodeUseCase,
} from './public-signature.use-cases';
import {
  CreateSignatureRequestUseCase,
  GetSignatureRequestOptionsUseCase,
  ListPatientSignatureRequestsUseCase,
  RevokeSignatureRequestUseCase,
  SIGNATURE_BUDGET_PLAN_REQUIRED_MESSAGE,
  SIGNATURE_BUDGET_ROLE_MESSAGE,
  SIGNATURE_PROFESSIONAL_INVALID_MESSAGE,
  SIGNATURE_PROFESSIONAL_REQUIRED_MESSAGE,
} from './signature-requests.use-cases';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const SENT_AT = new Date('2026-10-30T14:00:00.000Z');
const EVIDENCE = {
  ipAddress: '203.0.113.7',
  userAgent: 'Mobile',
  requestId: null,
};
const DENTIST = {
  userId: 'dentist-1',
  consentProfessional: true,
  decidesPlans: true,
};
const RECEPTION = {
  userId: 'reception-1',
  consentProfessional: false,
  decidesPlans: false,
};
// DX-421: la asistente no figura como profesional del consentimiento.
const ASSISTANT = {
  userId: 'assistant-1',
  consentProfessional: false,
  decidesPlans: false,
};
const LINK = { protocol: 'https', host: 'demo.dentalix.app' };

function recipient(
  partial: Partial<SignatureRecipientContext['patient']> = {},
  responsibles: SignatureRecipientContext['responsibles'] = [],
): SignatureRecipientContext {
  return {
    patient: {
      firstName: 'Ana',
      lastName: 'Pérez',
      birthDate: new Date('1990-01-01T00:00:00.000Z'),
      email: 'ana.perez@example.com',
      emergencyContactName: null,
      reminderOptOutAt: null,
      contactChannel: 'EMAIL',
      ...partial,
    },
    responsibles,
    majorityReview: null,
    majorityAge: 18,
    timeZone: 'America/Caracas',
  };
}

function setup(
  composition?: QuoteComposition,
  secondCurrency?: BudgetSecondCurrencySource,
) {
  let now = SENT_AT;
  const clock = () => now;
  const templates = new InMemoryConsentTemplateRepository();
  const consents = new InMemoryPatientConsentRepository();
  consents.location = { id: 'loc-1', locale: 'es-VE', hourCycle: 'h12' };
  consents.timeZone = 'America/Caracas';
  const template = templates.seed({
    title: 'Consentimiento de exodoncia',
    body: 'Yo, {{paciente}} ({{documento}}), autorizo a {{profesional}}.',
  });
  const names = new FixedDocumentTypeNamesReader();
  const renderer = new ConsentDocumentRenderer(templates, consents, names);
  const repo = new InMemorySignatureRequestRepository({ p1: recipient() });
  repo.dbClock = clock;
  const links: {
    to: string;
    vars: SignatureRequestEmailVars;
    locale?: string;
  }[] = [];
  const codes: { to: string; vars: SignatureCodeEmailVars }[] = [];
  const cancelled: string[] = [];
  // DX-149-ter: el email del enlace se encola DENTRO de la transacción que
  // guarda la solicitud; `throttleLink` simula el tope contado bajo candado.
  const linkState = { throttle: false, kicks: 0 };
  const confirmations: {
    to: string;
    vars: SignatureBudgetAcceptedEmailVars;
  }[] = [];
  const email: SignatureEmailSender = {
    sendBudgetAccepted: (input) => {
      confirmations.push(input);
      return Promise.resolve();
    },
    assertCanSend: () => Promise.resolve(),
    prepareLink: (input) =>
      Promise.resolve({
        insert: (_tx, supersededIds) => {
          if (linkState.throttle) {
            return Promise.reject(
              new HttpException(
                {
                  statusCode: 429,
                  error: 'Too Many Requests',
                  message:
                    'Ya enviamos un correo a esta persona hace un momento. Espera 60 segundos antes de volver a enviarlo.',
                  retryAfterSeconds: 60,
                },
                429,
              ),
            );
          }
          cancelled.push(...supersededIds);
          links.push(input);
          return Promise.resolve();
        },
        kick: () => {
          linkState.kicks += 1;
        },
      }),
    sendCode: (input) => {
      codes.push(input);
      return Promise.resolve();
    },
    cancelPendingLink: (id) => {
      cancelled.push(id);
      return Promise.resolve();
    },
    cancelPendingFollowUp: (id) => {
      cancelled.push(`follow-up:${id}`);
      return Promise.resolve();
    },
  };
  const tenantContext = new TenantContextService();
  const key = deriveSignatureCodeKey(
    'secreto-de-prueba-con-mas-de-32-caracteres',
  );
  const inTenant = <T>(fn: () => Promise<T>) => tenantContext.run('t1', fn);
  const budgets = new RemoteBudgetCheck(repo, names);
  return {
    confirmations,
    repo,
    consents,
    templates,
    template,
    tenantContext,
    links,
    codes,
    cancelled,
    linkState,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    options: new GetSignatureRequestOptionsUseCase(
      repo,
      templates,
      names,
      clock,
    ),
    create: new CreateSignatureRequestUseCase(
      repo,
      renderer,
      names,
      email,
      tenantContext,
      clock,
      composition,
      secondCurrency,
    ),
    list: new ListPatientSignatureRequestsUseCase(repo, clock),
    revoke: new RevokeSignatureRequestUseCase(
      repo,
      email,
      tenantContext,
      clock,
    ),
    view: new GetPublicSignatureUseCase(tenantContext, repo, budgets, clock),
    code: new RequestSignatureCodeUseCase(
      tenantContext,
      repo,
      budgets,
      email,
      key,
      clock,
    ),
    verify: new VerifySignatureCodeUseCase(
      tenantContext,
      repo,
      budgets,
      key,
      clock,
    ),
    document: new GetPublicSignatureDocumentUseCase(
      tenantContext,
      repo,
      budgets,
      clock,
    ),
    sign: new SignPublicSignatureUseCase(
      tenantContext,
      repo,
      budgets,
      email,
      clock,
    ),
    inTenant,
  };
}

type Ctx = ReturnType<typeof setup>;

function tokenOf(ctx: Ctx, index = -1): string {
  const url = ctx.links.at(index)?.vars.url ?? '';
  const match = /\/firmar\/([A-Za-z0-9_-]{43})$/.exec(url);
  if (!match) throw new Error(`URL sin token: ${url}`);
  return match[1];
}

/** DX-060-bis: Ana, menor, con su madre Claudia como responsable. */
function minorWithResponsible(
  document: SignatureRecipientContext['responsibles'][number]['document'] = {
    docType: 'NATIONAL_ID',
    docTypeLabel: null,
    docNumber: 'V-20111222',
  },
): SignatureRecipientContext {
  return recipient(
    {
      birthDate: new Date('2015-02-11T00:00:00.000Z'),
      email: 'familia@example.com',
    },
    [
      {
        id: 'r1',
        name: 'Claudia Navarro',
        email: 'claudia@example.com',
        isPayer: false,
        receivesNotices: true,
        optedOut: false,
        createdAt: new Date('2026-10-01T12:00:00.000Z'),
        document,
        relationship: 'MOTHER',
      },
    ],
  );
}

async function send(ctx: Ctx, actor = DENTIST, extra = {}) {
  return ctx.create.execute(
    'p1',
    {
      type: 'CONSENT',
      channel: 'EMAIL',
      templateId: ctx.template.id,
      ...extra,
    },
    actor,
    LINK,
  );
}

async function verified(ctx: Ctx) {
  await send(ctx);
  const token = tokenOf(ctx);
  await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
  const code = ctx.codes.at(-1)!.vars.code;
  const session = await ctx.inTenant(() =>
    ctx.verify.execute(token, code, EVIDENCE),
  );
  return { token, session: session.sessionToken };
}

describe('enviar a firmar a distancia (DX-243)', () => {
  it('congela el texto, guarda solo el hash del token y envía el enlace por email sin nada clínico', async () => {
    const ctx = setup();
    const created = await send(ctx);
    const [row] = ctx.repo.rows;
    expect(row.body).toBe(
      'Yo, Ana Pérez (Documento nacional 1020304050), autorizo a Dra. Laura Gómez.',
    );
    expect(row.templateVersion).toBe(1);
    expect(row.expiresAt).toEqual(new Date('2026-11-02T14:00:00.000Z'));
    expect(row.destinationMasked).toBe('an***@example.com');
    expect(row.signerType).toBe('PATIENT');
    expect(row.tokenHash).toBe(hashSignatureToken(tokenOf(ctx)));
    expect(JSON.stringify(row)).not.toContain(tokenOf(ctx));
    expect(created).toMatchObject({ status: 'SENT', emailQueued: true });
    const mail = ctx.links[0];
    expect(mail.to).toBe('ana.perez@example.com');
    expect(mail.vars).toMatchObject({
      recipientFirstName: 'Ana',
      patientFirstName: null,
    });
    expect(JSON.stringify(mail.vars)).not.toMatch(/exodoncia/i);
  });

  it('recepción tiene que elegir el profesional que firmará; uno que no es clínico es 400', async () => {
    const ctx = setup();
    await expect(send(ctx, RECEPTION)).rejects.toThrow(
      SIGNATURE_PROFESSIONAL_REQUIRED_MESSAGE,
    );
    await expect(
      send(ctx, RECEPTION, { professionalId: 'reception-1' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await send(ctx, RECEPTION, { professionalId: 'dentist-1' });
    expect(ctx.repo.rows[0]).toMatchObject({
      professionalUserId: 'dentist-1',
      createdById: 'reception-1',
    });
  });

  it('SEC-045: un miembro restringido a otra sede no envía (la solicitud iría a una sede que no es suya)', async () => {
    const ctx = setup();
    await expect(
      ctx.tenantContext.run('t1', undefined, () => send(ctx), ['loc-2']),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(ctx.repo.rows).toHaveLength(0);
    expect(ctx.links).toHaveLength(0);
    await ctx.tenantContext.run('t1', undefined, () => send(ctx), ['loc-1']);
    expect(ctx.repo.rows[0].locationId).toBe('loc-1');
  });

  it('DX-565: el email del enlace sale en el idioma del paciente si hay catálogo (es/en); si no, en español', async () => {
    for (const [preferredLanguage, locale] of [
      ['en-GB', 'en'],
      ['ca', 'es'],
      [null, 'es'],
    ] as const) {
      const ctx = setup();
      ctx.repo.recipients.p1 = {
        ...ctx.repo.recipients.p1,
        patient: { ...ctx.repo.recipients.p1.patient, preferredLanguage },
      };
      await send(ctx);
      expect(ctx.links[0].locale).toBe(locale);
    }
  });

  it('un menor: va al responsable, que firma como GUARDIAN con su nombre', async () => {
    const ctx = setup();
    ctx.repo.recipients.p1 = recipient(
      {
        birthDate: new Date('2015-02-11T00:00:00.000Z'),
        email: 'familia@example.com',
      },
      [
        {
          id: 'r1',
          name: 'Claudia Navarro',
          email: 'claudia@example.com',
          isPayer: false,
          receivesNotices: true,
          optedOut: false,
          createdAt: new Date('2026-10-01T12:00:00.000Z'),
          document: {
            docType: 'NATIONAL_ID',
            docTypeLabel: null,
            docNumber: 'C01',
          },
        },
      ],
    );
    await send(ctx);
    expect(ctx.repo.rows[0]).toMatchObject({
      signerType: 'GUARDIAN',
      signerName: 'Claudia Navarro',
      signerDocument: 'Documento nacional C01',
      destination: 'claudia@example.com',
      destinationMasked: 'cl***@example.com',
    });
    expect(ctx.links[0].vars).toMatchObject({
      recipientFirstName: 'Claudia',
      patientFirstName: 'Ana',
    });
  });

  describe('DX-060-bis: firma a distancia con tutor', () => {
    const clause = (tutor: string, doc: string, relation: string) =>
      `Firma en representación del paciente: ${tutor}, identificado(a) con ${doc}, ` +
      `otorga este consentimiento en nombre de Ana Pérez, como su ${relation}. Lo que este documento ` +
      `dice en primera persona lo declara ${tutor} en representación de Ana Pérez.`;
    // DX-421: el «Yo» del texto va en nombre del responsable.
    const rendered = (tutor: string) =>
      `Yo, ${tutor}, en representación de Ana Pérez (Documento nacional 1020304050), autorizo a Dra. Laura Gómez.`;

    it('sin datos en la petición: el texto congelado abre con la cláusula, con los datos del responsable en la ficha', async () => {
      const ctx = setup();
      ctx.repo.recipients.p1 = minorWithResponsible();
      await send(ctx);
      const [row] = ctx.repo.rows;
      expect(row.body).toBe(
        `${clause('Claudia Navarro', 'Documento nacional V-20111222', 'madre')}\n\n${rendered('Claudia Navarro')}`,
      );
      expect(row).toMatchObject({
        signerType: 'GUARDIAN',
        signerName: 'Claudia Navarro',
        signerDocument: 'Documento nacional V-20111222',
        destination: 'claudia@example.com',
      });
    });

    it('con nombre, documento y relación en la petición: el texto y el firmante sellado los usan (recortados)', async () => {
      const ctx = setup();
      ctx.repo.recipients.p1 = minorWithResponsible();
      await send(ctx, DENTIST, {
        guardianName: '  Claudia Navarro de Pérez ',
        guardianDocument: ' V-20.111.222 ',
        guardianRelationship: 'LEGAL_GUARDIAN',
      });
      const [row] = ctx.repo.rows;
      expect(row.body).toBe(
        `${clause('Claudia Navarro de Pérez', 'V-20.111.222', 'tutor legal')}\n\n${rendered('Claudia Navarro de Pérez')}`,
      );
      expect(row).toMatchObject({
        signerName: 'Claudia Navarro de Pérez',
        signerDocument: 'V-20.111.222',
        // El enlace sigue yendo al email del responsable.
        destination: 'claudia@example.com',
      });
    });

    it('es el mismo texto que la firma en la clínica con el mismo tutor', async () => {
      const ctx = setup();
      ctx.repo.recipients.p1 = minorWithResponsible();
      await send(ctx, DENTIST, { guardianRelationship: 'FATHER' });
      const inClinic = await new ConsentDocumentRenderer(
        ctx.templates,
        ctx.consents,
        new FixedDocumentTypeNamesReader(),
      ).render(
        'p1',
        {
          templateId: ctx.template.id,
          signerType: 'GUARDIAN',
          guardianName: 'Claudia Navarro',
          guardianDocument: 'Documento nacional V-20111222',
          guardianRelationship: 'FATHER',
        },
        'dentist-1',
        SENT_AT,
      );
      expect(ctx.repo.rows[0].body).toBe(inClinic.body);
    });

    it('sin documento del tutor (ni en la ficha ni en la petición) o con el nombre en blanco: 400 y no se crea ni se envía nada', async () => {
      const ctx = setup();
      ctx.repo.recipients.p1 = minorWithResponsible({
        docType: null,
        docTypeLabel: null,
        docNumber: null,
      });
      await expect(send(ctx)).rejects.toThrow(GUARDIAN_REQUIRED_MESSAGE);
      await expect(
        send(ctx, DENTIST, { guardianName: '   ', guardianDocument: 'V-1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(ctx.repo.rows).toHaveLength(0);
      expect(ctx.links).toHaveLength(0);
    });

    it('un adulto firma por sí mismo: los datos de tutor se ignoran y el texto no lleva cláusula', async () => {
      const ctx = setup();
      await send(ctx, DENTIST, {
        guardianName: 'Claudia Navarro',
        guardianDocument: 'V-1',
        guardianRelationship: 'MOTHER',
      });
      expect(ctx.repo.rows[0]).toMatchObject({
        body: 'Yo, Ana Pérez (Documento nacional 1020304050), autorizo a Dra. Laura Gómez.',
        signerType: 'PATIENT',
        signerName: 'Ana Pérez',
      });
    });

    it('las opciones del modal traen el documento y la relación del responsable para precargarlos', async () => {
      const ctx = setup();
      ctx.repo.recipients.p1 = minorWithResponsible();
      expect((await ctx.options.execute('p1', RECEPTION)).recipient).toEqual({
        allowed: true,
        reason: null,
        destinationMasked: 'cl***@example.com',
        signerType: 'GUARDIAN',
        signerName: 'Claudia Navarro',
        signerDocument: 'Documento nacional V-20111222',
        signerRelationship: 'MOTHER',
        minor: true,
      });
      const adult = setup();
      expect(
        (await adult.options.execute('p1', DENTIST)).recipient,
      ).toMatchObject({
        signerType: 'PATIENT',
        signerDocument: null,
        signerRelationship: null,
      });
    });

    it('la página del enlace: el texto con la cláusula y por quién firma; la copia firmada también', async () => {
      const ctx = setup();
      ctx.repo.recipients.p1 = minorWithResponsible();
      const { token, session } = await verified(ctx);
      const doc = await ctx.inTenant(() =>
        ctx.document.execute(token, session),
      );
      expect(
        doc.body.startsWith(
          clause('Claudia Navarro', 'Documento nacional V-20111222', 'madre'),
        ),
      ).toBe(true);
      expect(doc).toMatchObject({
        signerType: 'GUARDIAN',
        signerDocumentRequired: false,
        representedPatientName: 'Ana Pérez',
      });
      const copy = await ctx.inTenant(() =>
        ctx.sign.execute(
          token,
          session,
          { signature: PNG, accepted: true },
          EVIDENCE,
        ),
      );
      expect(copy).toMatchObject({
        representedPatientName: 'Ana Pérez',
        signerDocument: 'Documento nacional V-20111222',
      });
      expect(ctx.repo.consents[0]).toMatchObject({
        body: doc.body,
        signerName: 'Claudia Navarro',
        signerDocument: 'Documento nacional V-20111222',
      });
    });

    it('si firma el paciente, la página no dice «en representación de»', async () => {
      const ctx = setup();
      const { token, session } = await verified(ctx);
      const doc = await ctx.inTenant(() =>
        ctx.document.execute(token, session),
      );
      expect(doc.representedPatientName).toBeNull();
    });
  });

  it('sin email del paciente: 422 y no se crea nada', async () => {
    const ctx = setup();
    ctx.repo.recipients.p1 = recipient({ email: null });
    await expect(send(ctx)).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(ctx.repo.rows).toHaveLength(0);
  });

  it('DX-476: si el paciente se archiva antes de guardar la solicitud, 409 «El paciente está archivado» y no sale ningún email', async () => {
    const ctx = setup();
    jest
      .spyOn(ctx.repo, 'create')
      .mockRejectedValue(new ConflictException('El paciente está archivado'));
    await expect(send(ctx)).rejects.toThrow('El paciente está archivado');
    expect(ctx.links).toHaveLength(0);
    expect(ctx.codes).toHaveLength(0);
  });

  it('DX-149-ter: si el tope salta al encolar (otro envío al mismo paciente ganó la carrera), 429 en español y no queda nada: ni solicitud nueva, ni la anterior anulada, ni su email cancelado', async () => {
    const ctx = setup();
    const first = await send(ctx);
    expect(ctx.linkState.kicks).toBe(1);
    ctx.linkState.throttle = true;

    const error = await send(ctx).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    expect((error as HttpException).getResponse()).toMatchObject({
      message: expect.stringMatching(/^Ya enviamos un correo/) as string,
    });
    expect(ctx.repo.rows).toHaveLength(1);
    expect(ctx.repo.rows[0]).toMatchObject({ id: first.id, revokedAt: null });
    expect(ctx.cancelled).toEqual([]);
    expect(ctx.links).toHaveLength(1);
    expect(ctx.linkState.kicks).toBe(1);
  });

  it('DX-149-ter: la solicitud y su email se guardan en la MISMA transacción; el despachador se despierta tras el COMMIT', async () => {
    const ctx = setup();
    const created = await send(ctx);
    expect(ctx.repo.createdWithEmail).toEqual([created.id]);
    // El email lleva el id de la solicitud (su estado de envío en el outbox).
    expect(ctx.links).toHaveLength(1);
    expect(ctx.linkState.kicks).toBe(1);
  });

  it('un segundo envío del mismo documento anula el anterior y cancela su email pendiente', async () => {
    const ctx = setup();
    const first = await send(ctx);
    await send(ctx);
    const list = await ctx.list.execute('p1');
    expect(list.map((r) => r.status)).toEqual(['SENT', 'REVOKED']);
    expect(ctx.cancelled).toEqual([first.id]);
  });

  it('las opciones del modal dicen a quién iría (enmascarado) y el profesional por defecto', async () => {
    const ctx = setup();
    expect(await ctx.options.execute('p1', DENTIST)).toMatchObject({
      templates: [
        {
          id: ctx.template.id,
          title: 'Consentimiento de exodoncia',
          version: 1,
        },
      ],
      defaultProfessionalId: 'dentist-1',
      recipient: {
        allowed: true,
        destinationMasked: 'an***@example.com',
        signerType: 'PATIENT',
      },
    });
    expect(
      (await ctx.options.execute('p1', RECEPTION)).defaultProfessionalId,
    ).toBeNull();
    await expect(ctx.options.execute('p2', DENTIST)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('opciones del modal «Enviar a firmar» (QA DX-243)', () => {
  it('solo ofrece profesionales que firman como en la clínica (DX-421: odontólogo y ADMIN, con su rol); el por defecto es quien envía solo si es uno de ellos', async () => {
    const ctx = setup();
    ctx.repo.professionals = [
      { id: 'dentist-1', fullName: 'Dra. Laura Gómez', role: 'DENTIST' },
      { id: 'assistant-1', fullName: 'Ana Ruiz', role: 'ASSISTANT' },
      { id: 'admin-1', fullName: 'Dr. Pedro Rojas', role: 'ADMIN' },
      { id: 'reception-1', fullName: 'Rosa Díaz', role: 'RECEPTION' },
    ];
    const asReception = await ctx.options.execute('p1', RECEPTION);
    expect(asReception.professionals.map((p) => p.id)).toEqual([
      'dentist-1',
      'admin-1',
    ]);
    expect(
      (await ctx.options.execute('p1', ASSISTANT)).defaultProfessionalId,
    ).toBeNull();
    expect(asReception.professionals[0]).toMatchObject({ role: 'DENTIST' });
    expect(asReception.defaultProfessionalId).toBeNull();
    // Un clínico que ya no es miembro vivo (no está en la lista) no queda por defecto.
    expect(
      (
        await ctx.options.execute('p1', {
          userId: 'gone-1',
          consentProfessional: true,
          decidesPlans: true,
        })
      ).defaultProfessionalId,
    ).toBeNull();
    expect(
      (await ctx.options.execute('p1', DENTIST)).defaultProfessionalId,
    ).toBe('dentist-1');
  });

  it('DX-421: la asistente o recepción no figuran como profesional (400 con código); el ADMIN sí; sin elegir, la asistente debe elegir', async () => {
    const ctx = setup();
    ctx.repo.professionals = [
      { id: 'dentist-1', fullName: 'Dra. Laura Gómez', role: 'DENTIST' },
      { id: 'assistant-1', fullName: 'Ana Ruiz', role: 'ASSISTANT' },
      { id: 'reception-1', fullName: 'Rosa Díaz', role: 'RECEPTION' },
      { id: 'admin-1', fullName: 'Dr. Pedro Rojas', role: 'ADMIN' },
    ];
    ctx.consents.users['admin-1'] = 'Dr. Pedro Rojas';
    ctx.consents.roles.set('admin-1', 'ADMIN');
    for (const professionalId of ['assistant-1', 'reception-1']) {
      await expect(
        send(ctx, RECEPTION, { professionalId }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          statusCode: 400,
          code: 'CONSENT_PROFESSIONAL_NOT_ELIGIBLE',
          message: SIGNATURE_PROFESSIONAL_INVALID_MESSAGE,
        }) as unknown,
      });
    }
    await expect(send(ctx, ASSISTANT)).rejects.toThrow(
      SIGNATURE_PROFESSIONAL_REQUIRED_MESSAGE,
    );
    expect(ctx.repo.rows).toHaveLength(0);
    await send(ctx, ASSISTANT, { professionalId: 'admin-1' });
    expect(ctx.repo.rows[0]).toMatchObject({
      professionalUserId: 'admin-1',
      professionalName: 'Dr. Pedro Rojas',
    });
  });

  it('enviar con un profesional no elegible es 400 en español y no crea nada', async () => {
    const ctx = setup();
    await expect(
      send(ctx, DENTIST, { professionalId: 'reception-1' }),
    ).rejects.toThrow(
      new BadRequestException(SIGNATURE_PROFESSIONAL_INVALID_MESSAGE),
    );
    // Un clínico que ya no está en la clínica tampoco se usa por defecto.
    await expect(
      send(ctx, {
        userId: 'gone-1',
        consentProfessional: true,
        decidesPlans: true,
      }),
    ).rejects.toThrow(SIGNATURE_PROFESSIONAL_INVALID_MESSAGE);
    expect(ctx.repo.rows).toHaveLength(0);
  });

  it('ofrece los planes vivos del paciente (sin cancelados) a cualquier rol que envía, y si la plantilla usa {{tratamiento}}', async () => {
    const ctx = setup();
    ctx.repo.plans = [
      {
        id: 'plan-1',
        status: 'PRESENTED',
        optionLabel: 'Opción A: implante',
        createdAt: new Date('2026-10-20T15:00:00.000Z'),
        currency: 'USD',
        procedures: ['Implante dental', 'Corona', 'Endodoncia'],
        procedureCount: 4,
        total: 1250,
        catalogItemIds: ['implante', 'corona', 'endodoncia', 'limpieza'],
      },
    ];
    const options = await ctx.options.execute('p1', RECEPTION);
    expect(options.plans).toEqual([
      {
        id: 'plan-1',
        status: 'PRESENTED',
        optionLabel: 'Opción A: implante',
        createdAt: new Date('2026-10-20T15:00:00.000Z'),
        // DX-421: la etiqueta del selector, tal cual la da el repositorio.
        currency: 'USD',
        procedures: ['Implante dental', 'Corona', 'Endodoncia'],
        procedureCount: 4,
        total: 1250,
        mismatchedTemplateIds: [],
      },
    ]);
    expect(options.templates[0]).toMatchObject({ usesTreatment: false });
  });

  it('DX-421-bis: cada plan dice qué plantillas esperan procedimientos que no trae; basta con uno', async () => {
    const ctx = setup();
    const procedure = (id: string) => ({
      catalogItemId: id,
      code: id,
      name: id,
    });
    ctx.template.procedures = [procedure('endo-1'), procedure('endo-2')];
    const plan = (id: string, catalogItemIds: string[]) => ({
      id,
      status: 'PRESENTED' as const,
      optionLabel: null,
      createdAt: new Date('2026-10-20T15:00:00.000Z'),
      currency: 'USD',
      procedures: [],
      procedureCount: catalogItemIds.length,
      total: 0,
      catalogItemIds,
    });
    ctx.repo.plans = [
      plan('con-endodoncia', ['corona', 'endo-2']),
      plan('sin-endodoncia', ['implante', 'corona']),
      plan('vacio', []),
    ];
    const options = await ctx.options.execute('p1', RECEPTION);
    expect(options.plans.map((p) => [p.id, p.mismatchedTemplateIds])).toEqual([
      ['con-endodoncia', []],
      ['sin-endodoncia', [ctx.template.id]],
      ['vacio', [ctx.template.id]],
    ]);
    expect(options.templates[0].expectedProcedures).toEqual([
      'endo-1',
      'endo-2',
    ]);
  });

  it('dice cuándo el paciente ya completó cada plantilla (la última vez)', async () => {
    const ctx = setup();
    const signedAt = new Date('2026-10-01T16:00:00.000Z');
    ctx.repo.completed = [{ templateId: ctx.template.id, signedAt }];
    const options = await ctx.options.execute('p1', RECEPTION);
    expect(options.templates[0]).toMatchObject({
      id: ctx.template.id,
      lastCompletedAt: signedAt,
    });
  });

  it('recepción puede asociar un plan del paciente; uno de otro paciente es 404', async () => {
    const ctx = setup();
    ctx.consents.plans['plan-1'] = { patientId: 'p1', items: [] };
    await send(ctx, RECEPTION, {
      professionalId: 'dentist-1',
      treatmentPlanId: 'plan-1',
    });
    expect(ctx.repo.rows[0].treatmentPlanId).toBe('plan-1');
    await expect(
      send(ctx, RECEPTION, {
        professionalId: 'dentist-1',
        treatmentPlanId: 'plan-de-otro',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('enlace público, código y firma (DX-243)', () => {
  it('estado mínimo sin documento; pedir el código marca la apertura, lo audita y lo envía al destino', async () => {
    const ctx = setup();
    await send(ctx);
    const token = tokenOf(ctx);
    const view = await ctx.inTenant(() => ctx.view.execute(token));
    expect(view).toMatchObject({
      destinationMasked: 'an***@example.com',
      codeSent: false,
    });
    expect(JSON.stringify(view)).not.toMatch(/Ana|exodoncia/i);
    expect(ctx.repo.rows[0].openedAt).toBeNull();

    await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
    expect(ctx.repo.rows[0].openedAt).toEqual(SENT_AT);
    expect(ctx.codes[0].to).toBe('ana.perez@example.com');
    expect(ctx.codes[0].vars.code).toMatch(/^\d{6}$/);
    expect(ctx.repo.rows[0].codeHash).not.toContain(ctx.codes[0].vars.code);
    expect(ctx.repo.audits.map((a) => a.reason)).toEqual([
      'SIGNATURE_LINK_OPENED',
      'SIGNATURE_CODE_SENT',
    ]);
  });

  it('reenviar exige 60 s y como mucho 5 envíos', async () => {
    const ctx = setup();
    await send(ctx);
    const token = tokenOf(ctx);
    await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
    await expect(
      ctx.inTenant(() => ctx.code.execute(token, EVIDENCE)),
    ).rejects.toMatchObject({ status: 429 });
    for (let i = 0; i < 4; i++) {
      ctx.advance(61_000);
      await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
    }
    ctx.advance(61_000);
    const error = await ctx
      .inTenant(() => ctx.code.execute(token, EVIDENCE))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    expect(ctx.codes).toHaveLength(5);
  });

  it('5 códigos incorrectos bloquean el enlace (aunque se pida otro) y la ficha lo ve', async () => {
    const ctx = setup();
    await send(ctx);
    const token = tokenOf(ctx);
    await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
    const wrong = ctx.codes[0].vars.code === '000000' ? '111111' : '000000';
    for (const left of [4, 3]) {
      await expect(
        ctx.inTenant(() => ctx.verify.execute(token, wrong, EVIDENCE)),
      ).rejects.toMatchObject({
        response: { code: 'SIGNATURE_CODE_INVALID', attemptsLeft: left },
      });
    }
    ctx.advance(61_000);
    await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
    const fresh = ctx.codes[1].vars.code === '000000' ? '111111' : '000000';
    for (const left of [2, 1]) {
      await expect(
        ctx.inTenant(() => ctx.verify.execute(token, fresh, EVIDENCE)),
      ).rejects.toMatchObject({ response: { attemptsLeft: left } });
    }
    await expect(
      ctx.inTenant(() => ctx.verify.execute(token, fresh, EVIDENCE)),
    ).rejects.toMatchObject({ response: { code: 'SIGNATURE_LINK_LOCKED' } });
    // Bloqueado: ni el código bueno ni la vista; misma respuesta que uno inventado.
    await expect(
      ctx.inTenant(() =>
        ctx.verify.execute(token, ctx.codes[1].vars.code, EVIDENCE),
      ),
    ).rejects.toThrow(new NotFoundException(SIGNATURE_LINK_INVALID_MESSAGE));
    await expect(ctx.inTenant(() => ctx.view.execute(token))).rejects.toThrow(
      SIGNATURE_LINK_INVALID_MESSAGE,
    );
    expect((await ctx.list.execute('p1'))[0]).toMatchObject({
      status: 'LOCKED',
      failedAttempts: 5,
    });
    expect(ctx.repo.audits.at(-1)?.reason).toBe('SIGNATURE_LINK_LOCKED');
  });

  it('el código caduca a los 10 minutos', async () => {
    const ctx = setup();
    await send(ctx);
    const token = tokenOf(ctx);
    await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
    ctx.advance(10 * 60_000);
    await expect(
      ctx.inTenant(() =>
        ctx.verify.execute(token, ctx.codes[0].vars.code, EVIDENCE),
      ),
    ).rejects.toMatchObject({ response: { code: 'SIGNATURE_CODE_EXPIRED' } });
  });

  it('el documento solo se ve con la sesión del código verificado', async () => {
    const ctx = setup();
    const { token, session } = await verified(ctx);
    await expect(
      ctx.inTenant(() => ctx.document.execute(token, undefined)),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      ctx.inTenant(() =>
        ctx.document.execute(token, `${session.slice(0, -1)}x`),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const doc = await ctx.inTenant(() => ctx.document.execute(token, session));
    expect(doc).toMatchObject({
      title: 'Consentimiento de exodoncia',
      body: 'Yo, Ana Pérez (Documento nacional 1020304050), autorizo a Dra. Laura Gómez.',
      signerName: 'Ana Pérez',
      signerDocumentRequired: false,
    });
    ctx.advance(30 * 60_000);
    await expect(
      ctx.inTenant(() => ctx.document.execute(token, session)),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('firmar guarda el consentimiento con hash y evidencias; el enlace queda usado y falta el profesional', async () => {
    const ctx = setup();
    const { token, session } = await verified(ctx);
    ctx.advance(5 * 60_000);
    const copy = await ctx.inTenant(() =>
      ctx.sign.execute(
        token,
        session,
        { signature: `data:image/png;base64,${PNG}`, accepted: true },
        EVIDENCE,
      ),
    );
    const [consent] = ctx.repo.consents;
    const row = ctx.repo.rows[0];
    expect(consent).toMatchObject({
      patientSignature: PNG,
      signerType: 'PATIENT',
      remoteChannel: 'EMAIL',
      remoteDestinationMasked: 'an***@example.com',
      remoteSentAt: SENT_AT,
      ipAddress: '203.0.113.7',
      userAgent: 'Mobile',
      signedAt: new Date('2026-10-30T14:05:00.000Z'),
    });
    expect(consent.contentHash).toBe(
      computeRemoteConsentHash({
        title: row.title,
        body: row.body,
        templateVersion: 1,
        signerType: 'PATIENT',
        signerName: 'Ana Pérez',
        signerDocument: 'Documento nacional 1020304050',
        professionalName: 'Dra. Laura Gómez',
        patientSignature: PNG,
        signedAt: consent.signedAt,
        channel: 'EMAIL',
        destinationMasked: 'an***@example.com',
        sentAt: SENT_AT,
        openedAt: row.openedAt!,
        verifiedAt: row.verifiedAt!,
        ipAddress: '203.0.113.7',
        userAgent: 'Mobile',
      }),
    );
    expect(copy.contentHash).toBe(consent.contentHash);
    expect((await ctx.list.execute('p1'))[0]).toMatchObject({
      status: 'SIGNED_BY_PATIENT',
      signedIpAddress: '203.0.113.7',
      // DX-422: sin la firma del profesional no hay PDF firmado.
      signedPdfStatus: null,
      signedPdfDocumentId: null,
      signedPdfCopySentAt: null,
    });
    // DX-422: completo ⇒ la ficha ve el estado del PDF y, listo, su documento.
    ctx.repo.countersigned.add(consent.id);
    ctx.repo.signedPdfs.set(consent.id, {
      status: 'READY',
      documentId: 'doc-pdf-1',
      copySentAt: new Date('2026-10-31T10:00:00.000Z'),
    });
    expect((await ctx.list.execute('p1'))[0]).toMatchObject({
      status: 'COMPLETE',
      signedPdfStatus: 'READY',
      signedPdfDocumentId: 'doc-pdf-1',
      // DX-443: «Copia enviada al paciente el …».
      signedPdfCopySentAt: new Date('2026-10-31T10:00:00.000Z'),
    });
    ctx.repo.signedPdfs.set(consent.id, {
      status: 'FAILED',
      documentId: null,
      copySentAt: null,
    });
    expect((await ctx.list.execute('p1'))[0]).toMatchObject({
      signedPdfStatus: 'FAILED',
      signedPdfDocumentId: null,
    });
    // Usado: la misma respuesta que un enlace inventado.
    await expect(
      ctx.inTenant(() =>
        ctx.sign.execute(
          token,
          session,
          { signature: PNG, accepted: true },
          EVIDENCE,
        ),
      ),
    ).rejects.toThrow(SIGNATURE_LINK_INVALID_MESSAGE);
    expect(ctx.repo.consents).toHaveLength(1);
  });

  it('sin confirmar la lectura, con una firma en blanco o sin el documento del responsable: 400 y nada se guarda', async () => {
    const ctx = setup();
    ctx.repo.recipients.p1 = minorWithResponsible();
    await send(ctx);
    // Un enlace anterior a DX-060-bis, enviado sin el documento del
    // responsable: lo escribe al firmar.
    ctx.repo.rows[0].signerDocument = null;
    const token = tokenOf(ctx);
    await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
    const { sessionToken: session } = await ctx.inTenant(() =>
      ctx.verify.execute(token, ctx.codes.at(-1)!.vars.code, EVIDENCE),
    );
    const doc = await ctx.inTenant(() => ctx.document.execute(token, session));
    expect(doc.signerDocumentRequired).toBe(true);
    for (const input of [
      { signature: PNG, accepted: false, signerDocument: 'C01' },
      { signature: PNG, accepted: true },
      { signature: 'no-es-png', accepted: true, signerDocument: 'C01' },
    ]) {
      await expect(
        ctx.inTenant(() => ctx.sign.execute(token, session, input, EVIDENCE)),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(ctx.repo.consents).toHaveLength(0);
    await ctx.inTenant(() =>
      ctx.sign.execute(
        token,
        session,
        { signature: PNG, accepted: true, signerDocument: ' C01 ' },
        EVIDENCE,
      ),
    );
    expect(ctx.repo.consents[0]).toMatchObject({
      signerType: 'GUARDIAN',
      signerName: 'Claudia Navarro',
      signerDocument: 'C01',
    });
  });

  it('DX-425: si la hora de la BD ya pasó la caducidad, firmar es «Enlace no válido» (no un error del CHECK); en el instante exacto, firma', async () => {
    const signWith = async (dbOffsetMs: number) => {
      const ctx = setup();
      const { token, session } = await verified(ctx);
      ctx.advance(5 * 60_000);
      const expiresAt = ctx.repo.rows[0].expiresAt;
      ctx.repo.dbClock = () => new Date(expiresAt.getTime() + dbOffsetMs);
      return {
        ctx,
        result: ctx.inTenant(() =>
          ctx.sign.execute(
            token,
            session,
            { signature: `data:image/png;base64,${PNG}`, accepted: true },
            EVIDENCE,
          ),
        ),
      };
    };
    const late = await signWith(1);
    await expect(late.result).rejects.toThrow(SIGNATURE_LINK_INVALID_MESSAGE);
    expect(late.ctx.repo.consents).toHaveLength(0);
    const exact = await signWith(0);
    await expect(exact.result).resolves.toMatchObject({
      signedAt: exact.ctx.repo.rows[0].expiresAt,
    });
  });

  it('caducado (72 h), anulado o con un token inventado: «Enlace no válido» sin datos', async () => {
    const ctx = setup();
    const created = await send(ctx);
    const token = tokenOf(ctx);
    await expect(
      ctx.inTenant(() => ctx.view.execute('x'.repeat(43))),
    ).rejects.toThrow(SIGNATURE_LINK_INVALID_MESSAGE);
    // Sin clínica en el host.
    await expect(ctx.view.execute(token)).rejects.toThrow(
      SIGNATURE_LINK_INVALID_MESSAGE,
    );
    await ctx.revoke.execute('p1', created.id, 'reception-1');
    await expect(ctx.inTenant(() => ctx.view.execute(token))).rejects.toThrow(
      SIGNATURE_LINK_INVALID_MESSAGE,
    );
    await send(ctx);
    ctx.advance(72 * 60 * 60_000);
    await expect(
      ctx.inTenant(() => ctx.view.execute(tokenOf(ctx))),
    ).rejects.toThrow(SIGNATURE_LINK_INVALID_MESSAGE);
    expect((await ctx.list.execute('p1')).map((r) => r.status)).toEqual([
      'EXPIRED',
      'REVOKED',
    ]);
  });

  it('anular una ya firmada es 409; de otro paciente, 404', async () => {
    const ctx = setup();
    await verified(ctx);
    const id = ctx.repo.rows[0].id;
    await expect(ctx.revoke.execute('p2', id, 'r')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    ctx.repo.rows[0].signedAt = SENT_AT;
    await expect(ctx.revoke.execute('p1', id, 'r')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});

/** Un plan «Presentado» del paciente p1 con su presupuesto (DX-415). */
function presentedBudget(ctx: Ctx, planId = 'plan-1') {
  const budget = {
    quote: quoteSource({
      plan: {
        id: planId,
        patientId: 'p1',
        status: 'PRESENTED',
        currency: 'USD',
        quoteIssuedOn: null,
        quoteValidUntil: null,
        presentedLocationId: null,
        quoteRegional: {
          locationId: 'loc-1',
          timeZone: 'America/Caracas',
          locale: 'es-VE',
          hourCycle: 'h12',
        },
      },
    }),
    location: { id: 'loc-1', locale: 'es-VE', hourCycle: 'h12' },
  };
  ctx.repo.budgets.set(planId, budget);
  return budget;
}

async function sendBudget(ctx: Ctx, planId = 'plan-1', actor = DENTIST) {
  return ctx.create.execute(
    'p1',
    { type: 'BUDGET', channel: 'EMAIL', treatmentPlanId: planId },
    actor,
    LINK,
  );
}

async function verifiedBudget(ctx: Ctx) {
  await sendBudget(ctx);
  const token = tokenOf(ctx);
  await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
  const code = ctx.codes.at(-1)!.vars.code;
  const session = await ctx.inTenant(() =>
    ctx.verify.execute(token, code, EVIDENCE),
  );
  return { token, session: session.sessionToken };
}

describe('presupuesto a distancia (DX-415)', () => {
  it('congela la foto del presupuesto presentado y su hash; el email no lleva importes ni procedimientos', async () => {
    const ctx = setup();
    presentedBudget(ctx);
    const created = await sendBudget(ctx);
    const [row] = ctx.repo.rows;
    expect(row).toMatchObject({
      type: 'BUDGET',
      treatmentPlanId: 'plan-1',
      templateId: null,
      templateVersion: null,
      professionalUserId: 'dentist-1',
      professionalName: 'Dra. Gómez',
    });
    const content = row.budgetContent as { issuedOn: string; items: unknown[] };
    expect(content.issuedOn).toBe('2026-10-30');
    expect(content.items).toHaveLength(2);
    expect(row.budgetContentHash).toBe(
      computeQuoteHash(row.budgetContent as never),
    );
    expect(created).toMatchObject({
      type: 'BUDGET',
      status: 'SENT',
      treatmentPlanId: 'plan-1',
      emailQueued: true,
    });
    expect(JSON.stringify(ctx.links[0].vars)).not.toMatch(
      /implante|resina|3500000|presupuesto/i,
    );
  });

  it('DX-379: la foto enviada lleva la validez guardada en el plan, no hoy + días', async () => {
    const ctx = setup();
    const budget = presentedBudget(ctx);
    budget.quote = {
      ...budget.quote,
      plan: {
        ...budget.quote.plan,
        quoteIssuedOn: '2026-10-20',
        quoteValidUntil: '2026-11-04',
      },
    };
    await sendBudget(ctx);
    expect(ctx.repo.rows[0].budgetContent).toMatchObject({
      issuedOn: '2026-10-20',
      validUntil: '2026-11-04',
      validityDays: 15,
    });
  });

  it('DX-379 (M-3): enviar un plan sin validez guardada la fija en el plan con las mismas fechas que la foto', async () => {
    const ctx = setup();
    const budget = presentedBudget(ctx);
    budget.quote = {
      ...budget.quote,
      clinic: { ...budget.quote.clinic, quoteValidityDays: 10 },
    };
    await sendBudget(ctx);
    expect(ctx.repo.rows[0].budgetContent).toMatchObject({
      issuedOn: '2026-10-30',
      validUntil: '2026-11-09',
      validityDays: 10,
    });
    expect(ctx.repo.budgets.get('plan-1')?.quote.plan).toMatchObject({
      quoteIssuedOn: '2026-10-30',
      quoteValidUntil: '2026-11-09',
    });
  });

  it('DX-379 (M-3): con validez guardada no la toca', async () => {
    const ctx = setup();
    const budget = presentedBudget(ctx);
    budget.quote = {
      ...budget.quote,
      plan: {
        ...budget.quote.plan,
        quoteIssuedOn: '2026-10-20',
        quoteValidUntil: '2026-11-04',
      },
    };
    await sendBudget(ctx);
    expect(ctx.repo.budgets.get('plan-1')?.quote.plan).toMatchObject({
      quoteIssuedOn: '2026-10-20',
      quoteValidUntil: '2026-11-04',
    });
  });

  it('DX-379 (G.5): un enlace enviado sin validez guardada sigue valiendo aunque luego cambie el ajuste o se guarden fechas', async () => {
    const ctx = setup();
    const budget = presentedBudget(ctx);
    const { token } = await verifiedBudget(ctx);
    expect(ctx.repo.rows[0].budgetContent).toMatchObject({
      issuedOn: '2026-10-30',
      validUntil: '2026-11-29',
    });
    budget.quote = {
      ...budget.quote,
      clinic: { ...budget.quote.clinic, quoteValidityDays: 10 },
      plan: {
        ...budget.quote.plan,
        quoteIssuedOn: '2026-10-31',
        quoteValidUntil: '2026-11-10',
      },
    };
    await expect(
      ctx.inTenant(() => ctx.view.execute(token)),
    ).resolves.toBeDefined();
  });

  it('DX-379 (C): un presupuesto vencido no se envía a firmar a distancia: 409 QUOTE_EXPIRED en español; nada se crea', async () => {
    const ctx = setup();
    const budget = presentedBudget(ctx);
    // Hoy es el 30/10 en Caracas: venció el 29/10.
    budget.quote = {
      ...budget.quote,
      plan: {
        ...budget.quote.plan,
        quoteIssuedOn: '2026-09-29',
        quoteValidUntil: '2026-10-29',
        presentedLocationId: 'loc-1',
      },
    };
    let error: unknown;
    try {
      await sendBudget(ctx);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual({
      statusCode: 409,
      error: 'Conflict',
      code: 'QUOTE_EXPIRED',
      message:
        'El presupuesto venció el 29/10/2026: actualiza sus precios antes de enviarlo a firmar a distancia.',
      quoteValidUntil: '2026-10-29',
    });
    expect(ctx.repo.rows).toHaveLength(0);
    expect(ctx.links).toHaveLength(0);
  });

  it('DX-379 (C): si vence entre el envío y la firma, el enlace deja de valer («Enlace no válido»)', async () => {
    const ctx = setup();
    const budget = presentedBudget(ctx);
    budget.quote = {
      ...budget.quote,
      plan: {
        ...budget.quote.plan,
        quoteIssuedOn: '2026-10-01',
        quoteValidUntil: '2026-10-31',
        presentedLocationId: 'loc-1',
      },
    };
    const { token, session } = await verifiedBudget(ctx);
    const [row] = ctx.repo.rows;
    // El 31/10 23:30 en Caracas todavía vale.
    expect(
      budgetStillMatches(
        row,
        budget.quote,
        {},
        new Date('2026-11-01T03:30:00.000Z'),
      ),
    ).toBe(true);
    // 1/11 02:00 en Caracas: venció (el enlace de 72 h seguiría vivo).
    expect(
      budgetStillMatches(
        row,
        budget.quote,
        {},
        new Date('2026-11-01T06:00:00.000Z'),
      ),
    ).toBe(false);
    ctx.advance(40 * 3600_000);
    await expect(ctx.inTenant(() => ctx.view.execute(token))).rejects.toThrow(
      new NotFoundException(SIGNATURE_LINK_INVALID_MESSAGE),
    );
    await expect(
      ctx.inTenant(() => ctx.document.execute(token, session)),
    ).rejects.toThrow(SIGNATURE_LINK_INVALID_MESSAGE);
  });

  it('solo quien decide el plan (odontólogo o ADMIN) lo envía: recepción y asistente, 403 en español; nada se crea', async () => {
    const ctx = setup();
    presentedBudget(ctx);
    for (const actor of [RECEPTION, ASSISTANT]) {
      await expect(sendBudget(ctx, 'plan-1', actor)).rejects.toThrow(
        new ForbiddenException(SIGNATURE_BUDGET_ROLE_MESSAGE),
      );
    }
    expect(ctx.repo.rows).toHaveLength(0);
    expect(ctx.links).toHaveLength(0);
  });

  it('sin plan es 400; de otro paciente, 404; aceptado, rechazado o borrador, 409 en español; nada se crea', async () => {
    const ctx = setup();
    await expect(
      ctx.create.execute(
        'p1',
        { type: 'BUDGET', channel: 'EMAIL' },
        DENTIST,
        LINK,
      ),
    ).rejects.toThrow(
      new BadRequestException(SIGNATURE_BUDGET_PLAN_REQUIRED_MESSAGE),
    );
    await expect(sendBudget(ctx, 'plan-x')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const budget = presentedBudget(ctx);
    for (const [status, label] of [
      ['ACCEPTED', 'Aceptado'],
      ['REJECTED', 'Rechazado'],
      ['DRAFT', 'Borrador'],
    ] as const) {
      budget.quote = {
        ...budget.quote,
        plan: { ...budget.quote.plan, status },
      };
      await expect(sendBudget(ctx)).rejects.toThrow(
        new ConflictException(
          `Solo se envía a aceptar un presupuesto «Presentado»: este está «${label}».`,
        ),
      );
    }
    expect(ctx.repo.rows).toHaveLength(0);
  });

  it('enviarlo otra vez anula el enlace anterior del mismo plan', async () => {
    const ctx = setup();
    presentedBudget(ctx);
    await sendBudget(ctx);
    await sendBudget(ctx);
    expect(ctx.repo.rows[0].revokedAt).not.toBeNull();
    expect(ctx.cancelled).toEqual([ctx.repo.rows[0].id]);
  });

  it('DX-561: anular un enlace del seguimiento cancela también el email pendiente de su aviso', async () => {
    const ctx = setup();
    presentedBudget(ctx);
    await sendBudget(ctx);
    const row = ctx.repo.rows[0];
    row.origin = 'FOLLOW_UP';
    row.createdById = null;
    ctx.repo.followUpMessages.set(row.id, 'aviso-1');
    ctx.cancelled.length = 0;
    await ctx.revoke.execute(row.patientId, row.id, 'u-recepcion');
    expect(ctx.cancelled).toEqual([row.id, 'follow-up:aviso-1']);
  });

  it('tras verificar el código el paciente ve ítems, totales y condiciones del presupuesto enviado', async () => {
    const ctx = setup();
    presentedBudget(ctx);
    const { token, session } = await verifiedBudget(ctx);
    const doc = await ctx.inTenant(() => ctx.document.execute(token, session));
    expect(doc.type).toBe('BUDGET');
    expect(doc.body).toMatch(/Al firmar aceptas este presupuesto/);
    expect(doc.signerDocumentRequired).toBe(false);
    expect(doc.budget).toMatchObject({
      currency: 'USD',
      issuedOn: '2026-10-30',
      validUntil: '2026-11-29',
      totals: [{ gross: 3680000, discount: 350000, net: 3330000 }],
    });
    expect(doc.budget?.items[0]).toEqual(
      expect.objectContaining({ procedure: 'Implante', subtotal: 3150000 }),
    );
    expect(doc.budget?.items[0]).not.toHaveProperty('id');
  });

  it('si el plan cambia tras el envío (precio, ítem o estado), el enlace es «Enlace no válido»', async () => {
    for (const change of [
      (q: ReturnType<typeof presentedBudget>['quote']) => ({
        ...q,
        items: q.items.map((i, n) => (n === 0 ? { ...i, price: 3600000 } : i)),
      }),
      (q: ReturnType<typeof presentedBudget>['quote']) => ({
        ...q,
        items: q.items.slice(1),
      }),
      (q: ReturnType<typeof presentedBudget>['quote']) => ({
        ...q,
        plan: { ...q.plan, status: 'CANCELLED' as const },
      }),
    ]) {
      const ctx = setup();
      const budget = presentedBudget(ctx);
      const { token, session } = await verifiedBudget(ctx);
      budget.quote = change(budget.quote);
      await expect(ctx.inTenant(() => ctx.view.execute(token))).rejects.toThrow(
        new NotFoundException(SIGNATURE_LINK_INVALID_MESSAGE),
      );
      await expect(
        ctx.inTenant(() => ctx.document.execute(token, session)),
      ).rejects.toThrow(SIGNATURE_LINK_INVALID_MESSAGE);
    }
  });

  describe('DX-502: plan en EUR con el catálogo en VES', () => {
    function eurBudget(ctx: Ctx) {
      const budget = presentedBudget(ctx);
      budget.quote = {
        ...budget.quote,
        plan: { ...budget.quote.plan, currency: 'EUR' },
        items: [
          {
            ...budget.quote.items[0],
            price: 100.55,
            discount: 0,
            basePrice: 80000,
            referencePrice: 100.55,
            agreementName: 'Lista Euro',
            agreementPayerName: 'Aseguradora',
            listPriceCurrency: 'VES',
          },
        ],
      };
      return budget;
    }

    it('la foto enviada lleva el precio de lista en VES y el paciente lo ve así, sin ahorro', async () => {
      const ctx = setup();
      eurBudget(ctx);
      const { token, session } = await verifiedBudget(ctx);
      const doc = await ctx.inTenant(() =>
        ctx.document.execute(token, session),
      );
      expect(doc.budget?.currency).toBe('EUR');
      expect(doc.budget?.items[0]).toMatchObject({
        unitPrice: 100.55,
        listPrice: 80000,
        listPriceCurrency: 'VES',
      });
      expect(doc.budget?.totals[0]).toMatchObject({
        currency: 'EUR',
        agreementSaving: 0,
      });
    });

    it('un enlace v2 enviado antes de DX-502 sigue valiendo (se recompone como v2)', async () => {
      const ctx = setup();
      const budget = eurBudget(ctx);
      await sendBudget(ctx);
      const [row] = ctx.repo.rows;
      const sent = row.budgetContent as {
        issuedOn: string;
        validUntil: string;
      };
      const v2 = composeQuoteContent(budget.quote, sent, {}, 'legacy');
      row.budgetContent = JSON.parse(JSON.stringify(v2)) as never;
      row.budgetContentHash = computeQuoteHash(v2);
      const token = tokenOf(ctx);
      await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
      const code = ctx.codes.at(-1)!.vars.code;
      const { sessionToken } = await ctx.inTenant(() =>
        ctx.verify.execute(token, code, EVIDENCE),
      );
      const doc = await ctx.inTenant(() =>
        ctx.document.execute(token, sessionToken),
      );
      // L2: la foto v2 no guardó la moneda; para mostrarla se completa con
      // la congelada en el ítem vivo (el enlace vale: el plan es la foto),
      // sin tocar lo sellado.
      expect(doc.budget?.items[0].listPriceCurrency).toBe('VES');
      expect(doc.budget?.totals).toEqual(v2.totals);
      expect(row.budgetContentHash).toBe(computeQuoteHash(v2));
      expect(computeQuoteHash(parseQuoteContent(row.budgetContent))).toBe(
        row.budgetContentHash,
      );
    });

    it('L2: un enlace v2 de una clínica con una sola moneda enseña el precio de lista en ella', async () => {
      const ctx = setup();
      const budget = presentedBudget(ctx);
      budget.quote = {
        ...budget.quote,
        items: [
          {
            ...budget.quote.items[0],
            price: 850,
            discount: 0,
            basePrice: 1000,
            referencePrice: 850,
            agreementName: 'Surco Salud',
            agreementPayerName: 'Surco Salud',
            listPriceCurrency: 'USD',
          },
        ],
      };
      await sendBudget(ctx);
      const [row] = ctx.repo.rows;
      const sent = row.budgetContent as {
        issuedOn: string;
        validUntil: string;
      };
      const v2 = composeQuoteContent(budget.quote, sent, {}, 'legacy');
      row.budgetContent = JSON.parse(JSON.stringify(v2)) as never;
      row.budgetContentHash = computeQuoteHash(v2);
      const token = tokenOf(ctx);
      await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
      const code = ctx.codes.at(-1)!.vars.code;
      const { sessionToken } = await ctx.inTenant(() =>
        ctx.verify.execute(token, code, EVIDENCE),
      );
      const doc = await ctx.inTenant(() =>
        ctx.document.execute(token, sessionToken),
      );
      expect(doc.budget?.items[0]).toMatchObject({
        listPrice: 1000,
        listPriceCurrency: 'USD',
      });
      expect(doc.budget?.totals[0].agreementSaving).toBe(150);
      expect(row.budgetContentHash).toBe(computeQuoteHash(v2));
    });

    it('con PLAN_QUOTE_COMPOSE_V4=false el enlace se envía como antes (v2) y sigue valiendo', async () => {
      const ctx = setup('legacy');
      const budget = eurBudget(ctx);
      await sendBudget(ctx);
      const [row] = ctx.repo.rows;
      const sent = parseQuoteContent(row.budgetContent);
      expect(sent.version).toBe(2);
      expect(row.budgetContentHash).toBe(
        computeQuoteHash(composeQuoteContent(budget.quote, sent, {}, 'legacy')),
      );
      const token = tokenOf(ctx);
      await expect(
        ctx.inTenant(() => ctx.view.execute(token)),
      ).resolves.toBeDefined();
    });

    it('con el flag en false, un enlace v4 ya enviado se sigue verificando y leyendo', async () => {
      const ctx = setup('legacy');
      const budget = eurBudget(ctx);
      await sendBudget(ctx);
      const [row] = ctx.repo.rows;
      const sent = row.budgetContent as {
        issuedOn: string;
        validUntil: string;
      };
      // La foto que envió una réplica con el flag en true.
      const v4 = composeQuoteContent(budget.quote, sent, {});
      expect(v4.version).toBe(4);
      row.budgetContent = JSON.parse(JSON.stringify(v4)) as never;
      row.budgetContentHash = computeQuoteHash(v4);
      const token = tokenOf(ctx);
      await ctx.inTenant(() => ctx.code.execute(token, EVIDENCE));
      const code = ctx.codes.at(-1)!.vars.code;
      const { sessionToken } = await ctx.inTenant(() =>
        ctx.verify.execute(token, code, EVIDENCE),
      );
      const doc = await ctx.inTenant(() =>
        ctx.document.execute(token, sessionToken),
      );
      expect(doc.budget?.items[0].listPriceCurrency).toBe('VES');
      expect(doc.budget?.totals[0].agreementSaving).toBe(0);
    });
  });

  it('el día siguiente el mismo presupuesto sigue valiendo (la emisión es la de la foto)', async () => {
    const ctx = setup();
    presentedBudget(ctx);
    const { token } = await verifiedBudget(ctx);
    ctx.advance(30 * 3600_000);
    await expect(
      ctx.inTenant(() => ctx.view.execute(token)),
    ).resolves.toMatchObject({ type: 'BUDGET' });
  });

  it('al firmar registra la aceptación con evidencias, el plan pasa a ACCEPTED, la ficha lo ve completo y llega la confirmación', async () => {
    const ctx = setup();
    const budget = presentedBudget(ctx);
    const { token, session } = await verifiedBudget(ctx);
    ctx.advance(60_000);
    const copy = await ctx.inTenant(() =>
      ctx.sign.execute(
        token,
        session,
        { signature: PNG, accepted: true },
        EVIDENCE,
      ),
    );
    const [row] = ctx.repo.rows;
    expect(ctx.repo.acceptances).toHaveLength(1);
    const [acceptance] = ctx.repo.acceptances;
    expect(acceptance).toMatchObject({
      planId: 'plan-1',
      signatureRequestId: row.id,
      signerName: 'Ana Pérez',
      contentHash: row.budgetContentHash,
      acceptedById: 'dentist-1',
      ipAddress: '203.0.113.7',
      userAgent: 'Mobile',
      remoteChannel: 'EMAIL',
      remoteDestinationMasked: 'an***@example.com',
      remoteSentAt: SENT_AT,
      remoteOpenedAt: SENT_AT,
      remoteVerifiedAt: SENT_AT,
    });
    expect(acceptance.content).toEqual(row.budgetContent);
    expect(copy.contentHash).toBe(acceptance.acceptanceHash);
    expect(budget.quote.plan.status).toBe('ACCEPTED');
    expect(ctx.repo.consents).toHaveLength(0);
    const [summary] = await ctx.list.execute('p1');
    expect(summary).toMatchObject({
      status: 'COMPLETE',
      budgetAcceptanceId: acceptance.id,
      signedIpAddress: '203.0.113.7',
    });
    expect(ctx.confirmations).toHaveLength(1);
    expect(ctx.confirmations[0].to).toBe('ana.perez@example.com');
    expect(JSON.stringify(ctx.confirmations[0].vars)).not.toMatch(
      /implante|resina|3330000/i,
    );
    // DX-514: ni el token ni la página de firma.
    expect(JSON.stringify(ctx.confirmations[0].vars)).not.toContain(token);
    // El enlace ya está usado.
    await expect(ctx.inTenant(() => ctx.view.execute(token))).rejects.toThrow(
      SIGNATURE_LINK_INVALID_MESSAGE,
    );
  });

  it('si el plan cambia entre ver y firmar, no se acepta nada', async () => {
    const ctx = setup();
    const budget = presentedBudget(ctx);
    const { token, session } = await verifiedBudget(ctx);
    const sign = ctx.inTenant(() =>
      ctx.sign.execute(
        token,
        session,
        { signature: PNG, accepted: true },
        EVIDENCE,
      ),
    );
    budget.quote = {
      ...budget.quote,
      items: budget.quote.items.map((i) => ({ ...i, discount: 0 })),
    };
    await expect(sign).rejects.toThrow(SIGNATURE_LINK_INVALID_MESSAGE);
    expect(ctx.repo.acceptances).toHaveLength(0);
    expect(ctx.repo.rows[0].signedAt).toBeNull();
    expect(ctx.confirmations).toHaveLength(0);
  });
});

describe('DX-560: presentación congelada del enlace', () => {
  function withVes(rates: Record<string, number> | null) {
    const calls: { date: string; currencies: readonly string[] }[] = [];
    const source: BudgetSecondCurrencySource = {
      currencyExists: (code) => Promise.resolve(code !== 'XXX'),
      stored: (date, currencies) => {
        calls.push({ date, currencies });
        return Promise.resolve(
          rates ? { source: 'MANUAL', rates, rateDate: date } : null,
        );
      },
    };
    return { source, calls };
  }

  /** Envía el presupuesto con la segunda moneda elegida. */
  function sendWith(ctx: Ctx, secondCurrency?: string) {
    return ctx.create.execute(
      'p1',
      {
        type: 'BUDGET',
        channel: 'EMAIL',
        treatmentPlanId: 'plan-1',
        secondCurrency,
      },
      DENTIST,
      LINK,
    );
  }

  it('congela textos y visitas sin tocar la foto ni su hash; sin segunda moneda por defecto', async () => {
    const ctx = setup();
    const budget = presentedBudget(ctx);
    budget.quote = {
      ...budget.quote,
      presentation: {
        language: 'en',
        items: budget.quote.items.map((i, n) => ({
          itemId: i.id,
          visit: n + 1,
          label: `Patient text ${n + 1}`,
          language: n === 0 ? 'en' : 'es',
        })),
      },
      visitOrganization: budget.quote.items.map((i, n) => ({
        itemId: i.id,
        visit: n + 1,
        label: n === 0 ? 'Urgencia' : null,
        minDaysAfterPrevious: n === 0 ? 0 : 15,
      })),
    };
    await sendBudget(ctx);
    const [row] = ctx.repo.rows;
    expect(row.budgetPresentation).toEqual({
      language: 'en',
      items: [
        { index: 0, visit: 1, label: 'Patient text 1', language: 'en' },
        { index: 1, visit: 2, label: 'Patient text 2', language: 'es' },
      ],
      visitOrganization: [
        { visit: 1, label: 'Urgencia', minDaysAfterPrevious: 0 },
        { visit: 2, label: null, minDaysAfterPrevious: 15 },
      ],
    });
    expect(JSON.stringify(row.budgetContent)).not.toContain('Patient text');
    expect(row.budgetContentHash).toBe(
      computeQuoteHash(row.budgetContent as never),
    );
  });

  it('elegida VES en un plan USD con tasa guardada: bloque VES con la tasa del día de la sede', async () => {
    const ves = withVes({ VES: 40.5 });
    const ctx = setup(undefined, ves.source);
    presentedBudget(ctx);
    await sendWith(ctx, 'VES');
    expect(ves.calls).toEqual([
      { date: '2026-10-30', currencies: ['USD', 'VES'] },
    ]);
    expect(ctx.repo.rows[0].budgetPresentation).toMatchObject({
      secondCurrency: {
        currency: 'VES',
        fromPerBase: 1,
        toPerBase: 40.5,
        source: 'MANUAL',
        date: '2026-10-30',
      },
    });
  });

  it('sin elegir: la de la sede si es distinta del plan; sede en USD → sin bloque', async () => {
    const ves = withVes({ VES: 40.5 });
    const ctx = setup(undefined, ves.source);
    const budget = presentedBudget(ctx);
    budget.quote = {
      ...budget.quote,
      location: { ...budget.quote.location, currency: 'VES' },
    };
    await sendWith(ctx);
    expect(ctx.repo.rows[0].budgetPresentation).toMatchObject({
      secondCurrency: { currency: 'VES' },
    });

    const usd = setup(undefined, withVes({ VES: 40.5 }).source);
    const other = presentedBudget(usd);
    other.quote = {
      ...other.quote,
      location: { ...other.quote.location, currency: 'USD' },
    };
    await sendWith(usd);
    expect(usd.repo.rows[0].budgetPresentation).not.toHaveProperty(
      'secondCurrency',
    );
  });

  it('elegida igual a la del plan o fuera del catálogo: 400 y no se crea nada; en CONSENT, 400', async () => {
    const ctx = setup(undefined, withVes({ VES: 40.5 }).source);
    presentedBudget(ctx);
    await expect(sendWith(ctx, 'USD')).rejects.toThrow(
      'La segunda moneda debe ser distinta de la del presupuesto.',
    );
    await expect(sendWith(ctx, 'XXX')).rejects.toThrow(
      'La segunda moneda no está en el catálogo de monedas.',
    );
    expect(ctx.repo.rows).toHaveLength(0);
    await expect(
      ctx.create.execute(
        'p1',
        { type: 'CONSENT', channel: 'EMAIL', secondCurrency: 'VES' },
        DENTIST,
        LINK,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('sin tasa guardada ese día, sin bloque de segunda moneda', async () => {
    const ctx = setup(undefined, withVes(null).source);
    presentedBudget(ctx);
    await sendWith(ctx, 'VES');
    expect(ctx.repo.rows[0].budgetPresentation).not.toHaveProperty(
      'secondCurrency',
    );
    expect(ctx.repo.rows[0].budgetPresentation).toHaveProperty('items');
  });

  it('el documento público la expone; un enlace anterior a DX-560 da null', async () => {
    const ctx = setup(undefined, withVes({ VES: 40.5 }).source);
    presentedBudget(ctx);
    ctx.repo.budgets.get('plan-1')!.quote.location.currency = 'VES';
    const { token, session } = await verifiedBudget(ctx);
    const doc = await ctx.inTenant(() => ctx.document.execute(token, session));
    expect(doc.presentation).toMatchObject({
      language: 'es',
      items: [
        { index: 0, visit: 1 },
        { index: 1, visit: 1 },
      ],
      visitOrganization: [{ visit: 1, label: null, minDaysAfterPrevious: 0 }],
      secondCurrency: { currency: 'VES', toPerBase: 40.5 },
    });
    expect(doc.presentation?.items.map((i) => i.label)).toEqual(
      doc.budget?.items.map((i) => i.procedure),
    );

    ctx.repo.rows[0].budgetPresentation = null;
    const old = await ctx.inTenant(() => ctx.document.execute(token, session));
    expect(old.presentation).toBeNull();
    expect(old.budget).toEqual(doc.budget);
  });
});
