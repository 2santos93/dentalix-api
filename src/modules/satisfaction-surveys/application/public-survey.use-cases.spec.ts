import {
  BadRequestException,
  ConflictException,
  GoneException,
  NotFoundException,
} from '@nestjs/common';
import type { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type {
  PublicSurveyView,
  SurveyRepository,
} from '../domain/ports/survey-repository.port';
import { deriveSurveyTokenKey, surveyToken } from '../domain/survey-token';
import {
  AnswerPublicSurveyUseCase,
  detractorTaskTitle,
  GetPublicSurveyUseCase,
} from './public-survey.use-cases';

const KEY = deriveSurveyTokenKey('k'.repeat(48));
const DISPATCH = '0190f3c2-1234-7abc-8def-0123456789ab';
const TOKEN = surveyToken(KEY, DISPATCH);
const NOW = new Date('2026-10-21T15:00:00Z');
const REVIEW = 'https://g.page/r/clinica-altamira/review';

function view(over: Partial<PublicSurveyView> = {}): PublicSurveyView {
  return {
    dispatchId: DISPATCH,
    locationId: '0190f3c2-0000-7abc-8def-0123456789ab',
    status: 'SENT',
    expiresAt: new Date('2026-10-27T16:30:00Z'),
    clinicName: 'Clínica Dental Altamira',
    appointmentStart: new Date('2026-10-20T14:00:00Z'),
    timeZone: 'America/Caracas',
    locale: 'es-VE',
    hourCycle: 'h12',
    language: 'es',
    reviewUrl: REVIEW,
    answered: false,
    patientArchived: false,
    ...over,
  };
}

function setup(current: PublicSurveyView | null) {
  const respond = jest.fn<
    ReturnType<SurveyRepository['respond']>,
    Parameters<SurveyRepository['respond']>
  >(() => Promise.resolve({ ok: true, detractorTaskId: null }));
  const repo = {
    findByTokenHash: jest.fn(() => Promise.resolve(current)),
    respond,
  } as unknown as SurveyRepository;
  const tenant = {
    getTenantId: () => 'tenant-1',
  } as unknown as TenantContextService;
  const clock = () => Promise.resolve(NOW);
  return {
    respond,
    answer: new AnswerPublicSurveyUseCase(tenant, repo, clock, KEY),
    get: new GetPublicSurveyUseCase(tenant, repo, clock, KEY),
  };
}

describe('DX-171 · página pública de la encuesta', () => {
  it('sin «gating»: el enlace de reseña es el mismo con nota 2 y con nota 10', async () => {
    const low = setup(view());
    const high = setup(view());
    const a = await low.answer.execute(TOKEN, { score: 2 });
    const b = await high.answer.execute(TOKEN, { score: 10 });
    expect(a).toEqual({ reviewUrl: REVIEW });
    expect(b).toEqual(a);
  });

  it('una nota ≤ 6 abre la tarea «Detractor» sin el comentario en el título', async () => {
    const { answer, respond } = setup(view());
    await answer.execute(TOKEN, {
      score: 4,
      comment: '  Me hicieron esperar una hora y nadie me avisó  ',
    });
    const input = respond.mock.calls[0][0];
    expect(input.detractorTitle).toBe(detractorTaskTitle(4));
    expect(input.detractorTitle).not.toMatch(/esperar/);
    expect(input.comment).toBe('Me hicieron esperar una hora y nadie me avisó');
  });

  it('una nota de 7 o más no abre tarea', async () => {
    const { answer, respond } = setup(view());
    await answer.execute(TOKEN, { score: 7 });
    expect(respond.mock.calls[0][0].detractorTitle).toBeNull();
  });

  it('un solo uso: ya respondida da 409', async () => {
    const { answer } = setup(view({ answered: true }));
    await expect(answer.execute(TOKEN, { score: 9 })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('carrera: la BD dice que ya había respuesta → 409', async () => {
    const { answer, respond } = setup(view());
    respond.mockResolvedValueOnce({ ok: false, reason: 'ALREADY_ANSWERED' });
    await expect(answer.execute(TOKEN, { score: 9 })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('caducada (7 días) → 410', async () => {
    const { get } = setup(
      view({ expiresAt: new Date('2026-10-21T15:00:00Z') }),
    );
    await expect(get.execute(TOKEN)).rejects.toBeInstanceOf(GoneException);
  });

  it('token alterado, desconocido, pendiente de WhatsApp o de un paciente archivado → 404', async () => {
    const altered = `${TOKEN.slice(0, -1)}${TOKEN.endsWith('A') ? 'B' : 'A'}`;
    await expect(setup(view()).get.execute(altered)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(setup(null).get.execute(TOKEN)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      setup(view({ status: 'PENDING_WHATSAPP', expiresAt: null })).get.execute(
        TOKEN,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      setup(view({ patientArchived: true })).get.execute(TOKEN),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      setup(view()).get.execute('no-es-un-token'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('solo muestra la clínica y el día de la visita; el enlace de reseña, solo tras responder', async () => {
    const shown = await setup(view()).get.execute(TOKEN);
    expect(shown.visitDateLabel).toMatch(/20 de octubre de 2026/);
    expect({ ...shown, visitDateLabel: null }).toEqual({
      clinicName: 'Clínica Dental Altamira',
      visitDateLabel: null,
      language: 'es',
      expiresAt: new Date('2026-10-27T16:30:00Z'),
      answered: false,
      reviewUrl: null,
    });
    const after = await setup(view({ answered: true })).get.execute(TOKEN);
    expect(after.reviewUrl).toBe(REVIEW);
  });

  it('nota fuera de 0–10 o comentario de más de 500 → 400', async () => {
    const { answer } = setup(view());
    await expect(answer.execute(TOKEN, { score: 11 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      answer.execute(TOKEN, { score: 5, comment: 'x'.repeat(501) }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
