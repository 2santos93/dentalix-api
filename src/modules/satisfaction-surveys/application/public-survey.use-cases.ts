import {
  BadRequestException,
  ConflictException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { requireLocationFormat } from '../../../shared/locations/location-regional';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { uuidV7 } from '../../weekly-digest/domain/uuid-v7';
import {
  SURVEY_CLOCK,
  SURVEY_REPOSITORY,
  SURVEY_TOKEN_KEY,
  type PublicSurveyView,
  type SurveyClock,
  type SurveyRepository,
} from '../domain/ports/survey-repository.port';
import { isDetractor, SURVEY_COMMENT_MAX } from '../domain/survey-rules';
import {
  hashSurveyToken,
  isWellFormedSurveyToken,
  surveyTokenMatches,
} from '../domain/survey-token';

export const SURVEY_LINK_NOT_FOUND_MESSAGE = 'Enlace no encontrado';
export const SURVEY_LINK_EXPIRED_MESSAGE =
  'Este enlace ya no es válido: las encuestas se pueden responder durante 7 días.';
export const SURVEY_ALREADY_ANSWERED_MESSAGE =
  'Esta encuesta ya se respondió. ¡Gracias!';
export const SURVEY_SCORE_MESSAGE = 'La nota va de 0 a 10.';
export const SURVEY_COMMENT_MESSAGE = `El comentario admite como mucho ${SURVEY_COMMENT_MAX} caracteres.`;

/**
 * Título fijo de la tarea «Detractor» (DX-171 + DX-201): la nota, nunca el
 * comentario (ni en el asunto ni en los registros).
 */
export function detractorTaskTitle(score: number): string {
  return `Paciente detractor (nota ${score}/10): llamar para conocer su experiencia`;
}

/** Lo que ve el paciente: solo la clínica y el día de la visita. */
export interface PublicSurvey {
  clinicName: string;
  visitDateLabel: string;
  language: 'es' | 'en';
  expiresAt: Date;
  answered: boolean;
  /** Solo tras responder (y a todos, sea cual sea la nota). */
  reviewUrl: string | null;
}

export interface PublicSurveyAnswer {
  /**
   * El enlace de reseña de la sede, el MISMO para cualquier nota (sin
   * «gating»: no se pide reseña solo a quien puntúa alto).
   */
  reviewUrl: string | null;
}

/**
 * Búsqueda común de GET y POST. El tenant sale SOLO del host; sin clínica, un
 * token mal formado o uno de otra clínica (invisible por la RLS) dan el mismo
 * 404. El token es la firma del envío: se comprueba además del hash. Caducado
 * → 410; un paciente archivado → 404.
 */
async function findLive(
  tenantContext: TenantContextService,
  repo: SurveyRepository,
  tokenKey: Buffer,
  now: Date,
  token: string,
): Promise<PublicSurveyView & { expiresAt: Date }> {
  if (!tenantContext.getTenantId() || !isWellFormedSurveyToken(token)) {
    throw new NotFoundException(SURVEY_LINK_NOT_FOUND_MESSAGE);
  }
  const view = await repo.findByTokenHash(hashSurveyToken(token));
  if (
    !view ||
    view.status !== 'SENT' ||
    !view.expiresAt ||
    view.patientArchived ||
    !surveyTokenMatches(tokenKey, view.dispatchId, token)
  ) {
    throw new NotFoundException(SURVEY_LINK_NOT_FOUND_MESSAGE);
  }
  if (view.expiresAt.getTime() <= now.getTime()) {
    throw new GoneException(SURVEY_LINK_EXPIRED_MESSAGE);
  }
  return { ...view, expiresAt: view.expiresAt };
}

/** PÚBLICO: leer la encuesta no cambia nada (los previsualizadores la abren). */
@Injectable()
export class GetPublicSurveyUseCase {
  constructor(
    private readonly tenantContext: TenantContextService,
    @Inject(SURVEY_REPOSITORY) private readonly repo: SurveyRepository,
    @Inject(SURVEY_CLOCK) private readonly clock: SurveyClock,
    @Inject(SURVEY_TOKEN_KEY) private readonly tokenKey: Buffer,
  ) {}

  async execute(token: string): Promise<PublicSurvey> {
    const view = await findLive(
      this.tenantContext,
      this.repo,
      this.tokenKey,
      await this.clock(),
      token,
    );
    const fmt = requireLocationFormat({
      id: view.locationId,
      locale: view.locale,
      hourCycle: view.hourCycle,
    });
    return {
      clinicName: view.clinicName,
      visitDateLabel: fmt.longDate(view.appointmentStart, view.timeZone),
      language: view.language ?? 'es',
      expiresAt: view.expiresAt,
      answered: view.answered,
      reviewUrl: view.answered ? view.reviewUrl : null,
    };
  }
}

/**
 * PÚBLICO: la respuesta (nota 0–10 y un comentario opcional). Un solo uso: la
 * segunda da 409. Una nota de 0 a 6 abre la tarea «Detractor» para la
 * administración de la sede, en la misma transacción. Después, el enlace de
 * reseña de la sede a TODOS, sea cual sea la nota.
 */
@Injectable()
export class AnswerPublicSurveyUseCase {
  constructor(
    private readonly tenantContext: TenantContextService,
    @Inject(SURVEY_REPOSITORY) private readonly repo: SurveyRepository,
    @Inject(SURVEY_CLOCK) private readonly clock: SurveyClock,
    @Inject(SURVEY_TOKEN_KEY) private readonly tokenKey: Buffer,
  ) {}

  async execute(
    token: string,
    input: { score: number; comment?: string | null },
  ): Promise<PublicSurveyAnswer> {
    const { score } = input;
    if (!Number.isInteger(score) || score < 0 || score > 10) {
      throw new BadRequestException(SURVEY_SCORE_MESSAGE);
    }
    const comment = input.comment?.trim() || null;
    if (comment && comment.length > SURVEY_COMMENT_MAX) {
      throw new BadRequestException(SURVEY_COMMENT_MESSAGE);
    }
    const now = await this.clock();
    const view = await findLive(
      this.tenantContext,
      this.repo,
      this.tokenKey,
      now,
      token,
    );
    if (view.answered) {
      throw new ConflictException(SURVEY_ALREADY_ANSWERED_MESSAGE);
    }
    const result = await this.repo.respond({
      dispatchId: view.dispatchId,
      responseId: uuidV7(now.getTime()),
      taskId: uuidV7(now.getTime()),
      score,
      comment,
      detractorTitle: isDetractor(score) ? detractorTaskTitle(score) : null,
    });
    if (!result.ok) {
      if (result.reason === 'ALREADY_ANSWERED') {
        throw new ConflictException(SURVEY_ALREADY_ANSWERED_MESSAGE);
      }
      throw new NotFoundException(SURVEY_LINK_NOT_FOUND_MESSAGE);
    }
    return { reviewUrl: view.reviewUrl };
  }
}
