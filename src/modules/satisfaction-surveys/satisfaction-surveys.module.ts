import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { JobsModule } from '../jobs/jobs.module';
import { EmailModule } from '../notifications/email/email.module';
import {
  GetAppointmentSurveyUseCase,
  SendSurveyWhatsAppUseCase,
} from './application/appointment-survey.use-cases';
import {
  AnswerPublicSurveyUseCase,
  GetPublicSurveyUseCase,
} from './application/public-survey.use-cases';
import { SatisfactionSurveyJobs } from './application/survey-jobs';
import { GetSatisfactionReportUseCase } from './application/survey-report.use-case';
import {
  ListSurveySettingsUseCase,
  UpdateSurveySettingsUseCase,
} from './application/survey-settings.use-cases';
import { SatisfactionSurveySweep } from './application/survey-sweep';
import {
  SURVEY_CLOCK,
  SURVEY_REPOSITORY,
  SURVEY_TOKEN_KEY,
  type SurveyClock,
  type SurveyRepository,
} from './domain/ports/survey-repository.port';
import { deriveSurveyTokenKey } from './domain/survey-token';
import { PrismaSurveyRepository } from './infrastructure/prisma-survey.repository';
import { AppointmentSurveyController } from './presentation/appointment-survey.controller';
import { PublicSurveyController } from './presentation/public-survey.controller';
import { SatisfactionReportController } from './presentation/satisfaction-report.controller';
import { SurveySettingsController } from './presentation/survey-settings.controller';

/**
 * Encuesta de satisfacción tras la visita (DX-171): ajustes por sede, el
 * barrido que la envía (email) o la deja lista para WhatsApp (wa.me desde la
 * cita), la página pública `/s/:token` (NPS 0–10 y comentario; la tarea
 * «Detractor» para la administración) y el informe «Satisfacción».
 */
@Module({
  imports: [JwtAuthModule, JobsModule, EmailModule],
  controllers: [
    SurveySettingsController,
    AppointmentSurveyController,
    PublicSurveyController,
    SatisfactionReportController,
  ],
  providers: [
    ListSurveySettingsUseCase,
    UpdateSurveySettingsUseCase,
    GetAppointmentSurveyUseCase,
    SendSurveyWhatsAppUseCase,
    GetPublicSurveyUseCase,
    AnswerPublicSurveyUseCase,
    GetSatisfactionReportUseCase,
    SatisfactionSurveySweep,
    SatisfactionSurveyJobs,
    TenantContextInterceptor,
    TokenService,
    { provide: SURVEY_REPOSITORY, useClass: PrismaSurveyRepository },
    // La hora de las decisiones es la de la BD (no la del proceso).
    {
      provide: SURVEY_CLOCK,
      inject: [SURVEY_REPOSITORY],
      useFactory:
        (repo: SurveyRepository): SurveyClock =>
        () =>
          repo.dbNow(),
    },
    {
      provide: SURVEY_TOKEN_KEY,
      inject: [ConfigService],
      useFactory: (config: ConfigService): Buffer =>
        deriveSurveyTokenKey(config.getOrThrow<string>('JWT_ACCESS_SECRET')),
    },
  ],
})
export class SatisfactionSurveysModule {}
