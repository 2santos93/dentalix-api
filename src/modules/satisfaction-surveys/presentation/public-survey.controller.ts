import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiGoneResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { NoStoreHeadersInterceptor } from '../../../shared/http/no-store-headers.interceptor';
import { RateLimit } from '../../../shared/security/rate-limit.decorator';
import { PublicTenantContextInterceptor } from '../../../shared/tenancy/public-tenant-context.interceptor';
import {
  AnswerPublicSurveyUseCase,
  GetPublicSurveyUseCase,
  SURVEY_ALREADY_ANSWERED_MESSAGE,
  SURVEY_LINK_EXPIRED_MESSAGE,
} from '../application/public-survey.use-cases';
import {
  AnswerSurveyDto,
  PublicSurveyAnswerDto,
  PublicSurveyDto,
} from './dto/survey.dto';

const NOT_FOUND =
  'Token malformado, desconocido, de otra clínica o de un paciente archivado.';

// PÚBLICO (DX-171) — sin JwtAuthGuard: quien abre el enlace es el paciente.
// El tenant sale SOLO del host (PublicTenantContextInterceptor); la RLS hace
// invisible un token de otra clínica (→ 404). Sin @Audit: la respuesta queda
// en satisfaction_survey_responses (inalterable, hora de la BD).
@ApiTags('public')
@UseInterceptors(NoStoreHeadersInterceptor, PublicTenantContextInterceptor)
// Por IP: frena la enumeración de tokens (un balde por ruta).
@RateLimit('confirmation')
@Controller('public/satisfaction-surveys')
export class PublicSurveyController {
  constructor(
    private readonly getSurvey: GetPublicSurveyUseCase,
    private readonly answer: AnswerPublicSurveyUseCase,
  ) {}

  // SOLO LECTURA: los previsualizadores de enlaces la abren solos.
  @Get(':token')
  @ApiOperation({
    summary: 'La encuesta: clínica y día de la visita (nada clínico)',
  })
  @ApiOkResponse({ type: PublicSurveyDto })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiGoneResponse({ description: SURVEY_LINK_EXPIRED_MESSAGE })
  get(@Param('token') token: string): Promise<PublicSurveyDto> {
    return this.getSurvey.execute(token);
  }

  @Post(':token')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Responde la encuesta (una sola vez)',
    description:
      'Nota 0–10 y un comentario opcional (≤ 500). Devuelve el enlace de reseña de la sede, el mismo para cualquier nota. Una nota de 0 a 6 abre una tarea para la administración de la sede, sin el comentario.',
  })
  @ApiOkResponse({ type: PublicSurveyAnswerDto })
  @ApiBadRequestResponse({ description: 'Nota o comentario no válidos' })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiGoneResponse({ description: SURVEY_LINK_EXPIRED_MESSAGE })
  @ApiConflictResponse({ description: SURVEY_ALREADY_ANSWERED_MESSAGE })
  respond(
    @Param('token') token: string,
    @Body() dto: AnswerSurveyDto,
  ): Promise<PublicSurveyAnswerDto> {
    return this.answer.execute(token, {
      score: dto.score,
      comment: dto.comment ?? null,
    });
  }
}
