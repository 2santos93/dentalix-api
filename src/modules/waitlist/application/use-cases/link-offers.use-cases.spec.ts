import type { MessageTemplateReader } from '../../../message-templates/application/message-templates.use-cases';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CreateWaitlistOfferUseCase } from './opening-candidates.use-cases';
import { CreateLinkOfferUseCase } from './link-offers.use-cases';
import { InMemoryOpeningCandidatesRepository } from '../__fixtures__/in-memory-opening-candidates';
import {
  InMemorySlotOfferSettingsRepository,
  inMemorySlotOfferSettings,
} from '../__fixtures__/in-memory-slot-offer-settings';
import type { LocationRepository } from '../../../locations/domain/ports/location-repository.port';
import type { StaffRepository } from '../../../staff/domain/ports/staff-repository.port';
import type { RecordAuditEventUseCase } from '../../../audit/application/record-audit-event.use-case';
import type { AuditEventDraft } from '../../../audit/domain/audit-event';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type { SlotOfferEmailSender } from '../slot-offer-email';
import type { SlotOfferRepository } from '../../domain/ports/slot-offer-repository.port';
import type { SlotOfferEmailVars } from '../../../notifications/email/domain/email-message';
import {
  LINK_OFFER_EMAIL_FAILED_MESSAGE,
  LINK_OFFER_SLOT_TAKEN_MESSAGE,
  LINK_OFFER_TOO_LATE_MESSAGE,
  OFFER_EMAIL_BLOCKED_MESSAGE,
  OFFER_EMAIL_MISSING_MESSAGE,
  hashSlotOfferToken,
  linkOfferTooLateMessage,
} from '../../domain/slot-offer-link';

const local = (day: string, hhmm: string) =>
  new Date(`${day}T${hhmm}:00-04:00`);
let now = local('2026-10-19', '08:00');
const clock = () => now;

const locations = {
  findById: (id: string) =>
    Promise.resolve(
      id === 'loc1'
        ? {
            id,
            name: 'Sede Centro',
            isActive: true,
            country: 'VE',
            defaultPhoneRegion: 'VE',
            timeZone: 'America/Caracas',
            locale: 'es-VE',
            hourCycle: 'h12',
          }
        : null,
    ),
} as unknown as LocationRepository;
const staff = {
  findById: (userId: string) =>
    Promise.resolve(
      userId === 'drx' ? { userId, fullName: 'Dra. Ximena Ruiz' } : null,
    ),
} as unknown as StaffRepository;
const slotOffers = {
  findClinicBranding: () =>
    Promise.resolve({ name: 'Sonrisas', primaryColor: null, logoUrl: null }),
} as unknown as SlotOfferRepository;

const CTX: AuditRequestContext = {
  tenantId: 't1',
  locationId: 'loc1',
  actor: { userId: 'u-rec', role: 'RECEPTION' },
  requestId: 'req-1',
  ip: null,
  userAgent: null,
};
const LINK = { protocol: 'https' as const, host: 'demo.dentalix.app' };

describe('«Enviar oferta con enlace» (DX-435)', () => {
  let repo: InMemoryOpeningCandidatesRepository;
  let drafts: AuditEventDraft[];
  let sent: {
    to: string;
    referenceId: string;
    vars: SlotOfferEmailVars;
    locale?: string;
  }[];
  let useCase: CreateLinkOfferUseCase;
  /** El valor de la instalación (WAITLIST_LINK_OFFER_EXPIRY_LEAD_MINUTES). */
  let leadMinutes: number;
  /** DX-448: lo que guardó la clínica. */
  let settingsRepo: InMemorySlotOfferSettingsRepository;
  let sendFails: boolean;
  let sendCapped: boolean;

  const base = {
    locationId: 'loc1',
    slotStart: local('2026-10-20', '10:00'),
    slotEnd: local('2026-10-20', '10:30'),
    providerId: 'drx',
    patientId: 'p1',
  };

  beforeEach(() => {
    now = local('2026-10-19', '08:00');
    leadMinutes = 0;
    sendFails = false;
    sendCapped = false;
    repo = new InMemoryOpeningCandidatesRepository();
    repo.addPatient({ id: 'p1', firstName: 'Ana María', lastName: 'Pérez' });
    drafts = [];
    sent = [];
    const email: SlotOfferEmailSender = {
      assertCanSend: () => Promise.resolve(),
      send: (input) => {
        if (sendFails) return Promise.reject(new Error('outbox caído'));
        // DX-149-ter: el tope contado bajo candado al encolar (el adaptador
        // ya lo da como el 429 en español).
        if (sendCapped) {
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
        sent.push(input);
        return Promise.resolve();
      },
    };
    const audit = {
      record: (d: AuditEventDraft) => {
        drafts.push(d);
        return Promise.resolve();
      },
    } as unknown as RecordAuditEventUseCase;
    settingsRepo = new InMemorySlotOfferSettingsRepository();
    const settings = inMemorySlotOfferSettings(settingsRepo, {
      get expiryLeadMinutes() {
        return leadMinutes;
      },
    });
    const create = new CreateWaitlistOfferUseCase(
      repo,
      locations,
      staff,
      audit,
      { offersPerPatientPerDay: 2 },
      clock,
      new TenantContextService(),
      settings,
    );
    useCase = new CreateLinkOfferUseCase(
      create,
      repo,
      locations,
      staff,
      slotOffers,
      email,
      audit,
      settings,
      clock,
    );
  });

  it('por email: guarda solo el hash del token, caduca al empezar el hueco y encola el email sin datos clínicos', async () => {
    const view = await useCase.execute(
      { ...base, channel: 'LINK_EMAIL' },
      LINK,
      CTX,
    );
    expect(view.outcome).toBe('PENDING');
    expect(view.expiresAt).toEqual(base.slotStart);
    // Por email el enlace no vuelve al panel.
    expect(view.url).toBeNull();
    expect(sent).toHaveLength(1);
    const url = sent[0].vars.url;
    expect(url).toMatch(
      /^https:\/\/demo\.dentalix\.app\/hueco\/[A-Za-z0-9_-]{43}$/,
    );
    const token = url.split('/').pop()!;
    expect(repo.tokenHashes.get(view.id)).toBe(hashSlotOfferToken(token));
    expect(sent[0].to).toBe('p1@example.com');
    expect(sent[0].vars.patientFirstName).toBe('Ana');
    expect(sent[0].vars.providerName).toBe('Dra. Ximena Ruiz');
    expect(sent[0].vars.locationName).toBe('Sede Centro');
    expect(JSON.stringify(sent[0].vars)).not.toContain('Pérez');
    expect(drafts.map((d) => d.metadata)).toEqual([
      { reason: 'OFFER_LINK_EMAIL' },
    ]);
  });

  it('por WhatsApp: devuelve el enlace para el texto prellenado de wa.me', async () => {
    const view = await useCase.execute(
      { ...base, channel: 'LINK_WA_ME' },
      LINK,
      CTX,
    );
    expect(view.url).toMatch(/\/hueco\/[A-Za-z0-9_-]{43}$/);
    expect(view.whatsappPhone).toBe('584141234567');
    expect(sent).toHaveLength(0);
  });

  it('DX-565 (H6): por WhatsApp, si falla leer el texto de la clínica, no queda ninguna oferta creada', async () => {
    // El lector que falla, inyectado en el caso de uso de siempre.
    (useCase as unknown as { templates: MessageTemplateReader }).templates = {
      find: () => Promise.reject(new Error('BD caída')),
    } as unknown as MessageTemplateReader;
    await expect(
      useCase.execute({ ...base, channel: 'LINK_WA_ME' }, LINK, CTX),
    ).rejects.toThrow('BD caída');
    expect(repo.offers).toHaveLength(0);
    expect(drafts).toHaveLength(0);
  });

  it('DX-565-bis: por email, en el idioma del paciente (sin catálogo para el suyo, el de la clínica)', async () => {
    repo.addPatient({
      id: 'p-en',
      firstName: 'John',
      preferredLanguage: 'en-GB',
    });
    repo.addPatient({
      id: 'p-pt',
      firstName: 'João',
      preferredLanguage: 'pt-BR',
    });
    await useCase.execute({ ...base, channel: 'LINK_EMAIL' }, LINK, CTX);
    await useCase.execute(
      { ...base, patientId: 'p-en', channel: 'LINK_EMAIL' },
      LINK,
      CTX,
    );
    await useCase.execute(
      { ...base, patientId: 'p-pt', channel: 'LINK_EMAIL' },
      LINK,
      CTX,
    );
    expect(sent.map((s) => s.locale)).toEqual(['es', 'en', 'es']);
  });

  it('DX-565-bis: por WhatsApp, el texto en el idioma del paciente con el texto de la clínica de ese idioma', async () => {
    repo.addPatient({ id: 'p-en', firstName: 'John', preferredLanguage: 'en' });
    const asked: string[] = [];
    (useCase as unknown as { templates: MessageTemplateReader }).templates = {
      find: (id: { language: string }) => {
        asked.push(id.language);
        return Promise.resolve(
          id.language === 'en'
            ? {
                subject: null,
                body: 'Hi {paciente}, slot on {fecha}: {enlace}',
              }
            : null,
        );
      },
    } as unknown as MessageTemplateReader;
    const view = await useCase.execute(
      { ...base, patientId: 'p-en', channel: 'LINK_WA_ME' },
      LINK,
      CTX,
    );
    expect(asked).toEqual(['en']);
    expect(view.whatsappText).toBe(
      `Hi John, slot on martes, 20 de octubre: ${view.url}`,
    );
  });

  it('con antelación configurada, caduca antes del hueco', async () => {
    leadMinutes = 60;
    const view = await useCase.execute(
      { ...base, channel: 'LINK_EMAIL' },
      LINK,
      CTX,
    );
    expect(view.expiresAt).toEqual(local('2026-10-20', '09:00'));
  });

  it('DX-448: la caducidad de la clínica manda sobre la de la instalación y queda fijada en la oferta', async () => {
    leadMinutes = 30;
    settingsRepo.stored = { expiryLeadMinutes: 90, minLeadMinutes: 20 };
    const first = await useCase.execute(
      { ...base, channel: 'LINK_WA_ME' },
      LINK,
      CTX,
    );
    expect(first.expiresAt).toEqual(local('2026-10-20', '08:30'));
    // Cambiar el ajuste después no mueve la oferta ya enviada.
    settingsRepo.stored = { expiryLeadMinutes: 0, minLeadMinutes: 20 };
    const second = await useCase.execute(
      { ...base, patientId: 'p1', channel: 'LINK_EMAIL' },
      LINK,
      CTX,
    );
    expect(second.expiresAt).toEqual(base.slotStart);
    expect(repo.offers.find((o) => o.id === first.id)?.expiresAt).toEqual(
      local('2026-10-20', '08:30'),
    );
  });

  it('DX-448: sin caducidad elegida, la de la instalación', async () => {
    leadMinutes = 30;
    const view = await useCase.execute(
      { ...base, channel: 'LINK_WA_ME' },
      LINK,
      CTX,
    );
    expect(view.expiresAt).toEqual(local('2026-10-20', '09:30'));
  });

  it('DX-448: la antelación mínima de la clínica, contada sobre la caducidad', async () => {
    settingsRepo.stored = { expiryLeadMinutes: 60, minLeadMinutes: 45 };
    // El hueco a las 10:00 caduca a las 9:00; a las 8:20 le quedan 40 min.
    now = local('2026-10-20', '08:20');
    const settings = { expiryLeadMinutes: 60, minLeadMinutes: 45 };
    await expect(
      useCase.execute({ ...base, channel: 'LINK_WA_ME' }, LINK, CTX),
    ).rejects.toThrow(new ConflictException(linkOfferTooLateMessage(settings)));
    expect(repo.offers).toHaveLength(0);
    // A las 8:15 le quedan 45: entra.
    now = local('2026-10-20', '08:15');
    await expect(
      useCase.execute({ ...base, channel: 'LINK_WA_ME' }, LINK, CTX),
    ).resolves.toMatchObject({ expiresAt: local('2026-10-20', '09:00') });
  });

  it('con menos de 20 minutos para el hueco no se crea la oferta', async () => {
    now = new Date(base.slotStart.getTime() - 19 * 60_000);
    await expect(
      useCase.execute({ ...base, channel: 'LINK_EMAIL' }, LINK, CTX),
    ).rejects.toThrow(new ConflictException(LINK_OFFER_TOO_LATE_MESSAGE));
    expect(repo.offers).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('respeta la baja y el canal de DX-128 y exige email', async () => {
    repo.addPatient({ id: 'p2', reminderOptOutAt: new Date() });
    repo.addPatient({ id: 'p3', email: null });
    await expect(
      useCase.execute(
        { ...base, patientId: 'p2', channel: 'LINK_EMAIL' },
        LINK,
        CTX,
      ),
    ).rejects.toThrow(new ConflictException(OFFER_EMAIL_BLOCKED_MESSAGE));
    await expect(
      useCase.execute(
        { ...base, patientId: 'p3', channel: 'LINK_EMAIL' },
        LINK,
        CTX,
      ),
    ).rejects.toThrow(new ConflictException(OFFER_EMAIL_MISSING_MESSAGE));
    expect(repo.offers).toHaveLength(0);
  });

  it('mantiene el tope diario por paciente de DX-210', async () => {
    await useCase.execute({ ...base, channel: 'LINK_EMAIL' }, LINK, CTX);
    await useCase.execute({ ...base, channel: 'LINK_WA_ME' }, LINK, CTX);
    await expect(
      useCase.execute({ ...base, channel: 'LINK_EMAIL' }, LINK, CTX),
    ).rejects.toThrow(
      new ConflictException('Ya se le ofrecieron 2 huecos hoy'),
    );
  });

  it('la oferta con enlace no se crea por la ruta de anotar (sin token)', async () => {
    const create = new CreateWaitlistOfferUseCase(
      repo,
      locations,
      staff,
      { record: () => Promise.resolve() } as unknown as RecordAuditEventUseCase,
      { offersPerPatientPerDay: 2 },
      clock,
      new TenantContextService(),
      inMemorySlotOfferSettings(),
    );
    await expect(
      create.execute({ ...base, channel: 'LINK_EMAIL' }, CTX),
    ).rejects.toThrow(BadRequestException);
  });

  it('si no se puede encolar el email, la oferta queda sin efecto (EXPIRED, auditada) y recepción ve el error', async () => {
    sendFails = true;
    await expect(
      useCase.execute({ ...base, channel: 'LINK_EMAIL' }, LINK, CTX),
    ).rejects.toThrow(
      new ServiceUnavailableException(LINK_OFFER_EMAIL_FAILED_MESSAGE),
    );
    expect(repo.offers).toHaveLength(1);
    expect(repo.offers[0]).toMatchObject({
      outcome: 'EXPIRED',
      outcomeById: 'u-rec',
    });
    expect(drafts.map((d) => d.metadata)).toEqual([
      { reason: 'OFFER_LINK_EMAIL' },
      { reason: 'OFFER_LINK_EMAIL_FAILED' },
    ]);
  });

  it('DX-149-ter: si el tope salta al encolar (otra oferta al mismo paciente ganó la carrera), 429 en español —no 503— y la oferta queda sin efecto', async () => {
    sendCapped = true;
    const error = await useCase
      .execute({ ...base, channel: 'LINK_EMAIL' }, LINK, CTX)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    expect((error as HttpException).getResponse()).toMatchObject({
      message: expect.stringMatching(/^Ya enviamos un correo/) as string,
      retryAfterSeconds: 60,
    });
    expect(repo.offers[0]).toMatchObject({ outcome: 'EXPIRED' });
    expect(drafts.map((d) => d.metadata)).toEqual([
      { reason: 'OFFER_LINK_EMAIL' },
      { reason: 'OFFER_LINK_EMAIL_FAILED' },
    ]);
  });

  it('sobre un hueco ya ocupado no se crea la oferta con enlace (409) ni gasta el tope', async () => {
    repo.busy.push({
      providerId: 'drx',
      start: local('2026-10-20', '10:15'),
      end: local('2026-10-20', '10:45'),
    });
    await expect(
      useCase.execute({ ...base, channel: 'LINK_WA_ME' }, LINK, CTX),
    ).rejects.toThrow(new ConflictException(LINK_OFFER_SLOT_TAKEN_MESSAGE));
    expect(repo.offers).toHaveLength(0);
    // Otro profesional u otra hora: sí.
    repo.busy[0].end = local('2026-10-20', '10:00');
    repo.busy[0].start = local('2026-10-20', '09:30');
    await expect(
      useCase.execute({ ...base, channel: 'LINK_WA_ME' }, LINK, CTX),
    ).resolves.toMatchObject({ outcome: 'PENDING' });
  });
});
