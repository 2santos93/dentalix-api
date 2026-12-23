import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { JobsModule } from '../jobs/jobs.module';
import { EmailModule } from '../notifications/email/email.module';
import { RecallNoticeJobs } from './application/recall-notice-jobs';
import { RecallNoticeSweep } from './application/recall-notice-sweep';
import { GetRecallFunnelUseCase } from './application/use-cases/get-recall-funnel.use-case';
import {
  ListRecallNoticeSettingsUseCase,
  UpdateRecallNoticeSettingsUseCase,
} from './application/use-cases/recall-notice-settings.use-cases';
import {
  ClearPhoneReviewUseCase,
  CreateDefaultRecallUseCase,
  CreateRecallContactUseCase,
  CreateRecallContactsBatchUseCase,
  GetPatientRecallsUseCase,
  ListRecallSettingsUseCase,
  UpdateRecallSettingsUseCase,
  ListDueRecallsUseCase,
  ListRecallTypesUseCase,
  ListUnconfiguredRecallsUseCase,
  RECALL_CLOCK,
  SetPatientRecallUseCase,
} from './application/use-cases/recall.use-cases';
import {
  CreateRecallTypeUseCase,
  RetireRecallTypeUseCase,
  SetRecallTypeTriggersUseCase,
  UpdateRecallTypeUseCase,
} from './application/use-cases/recall-types.use-cases';
import { RECALL_FUNNEL_REPOSITORY } from './domain/ports/recall-funnel-repository.port';
import {
  RECALL_NOTICE_CLOCK,
  RECALL_NOTICE_REPOSITORY,
  type RecallNoticeClock,
  type RecallNoticeRepository,
} from './domain/ports/recall-notice-repository.port';
import { RECALL_REPOSITORY } from './domain/ports/recall-repository.port';
import { PrismaRecallFunnelRepository } from './infrastructure/prisma-recall-funnel.repository';
import { PrismaRecallNoticeRepository } from './infrastructure/prisma-recall-notice.repository';
import { PrismaRecallRepository } from './infrastructure/prisma-recall.repository';
import {
  PatientPhoneReviewController,
  PatientRecallsController,
  RecallController,
  RecallSettingsController,
  RecallTypesController,
} from './presentation/recall.controller';
import { RecallFunnelController } from './presentation/recall-funnel.controller';
import { RecallNoticeSettingsController } from './presentation/recall-notice-settings.controller';

/**
 * Recall (DX-015): recall por paciente y tipo, lista de llamada de los
 * vencidos sin cita y registro de contactos. DX-015-bis: tipos por clínica con
 * sus procedimientos disparadores (`/recall-types`, CRUD solo ADMIN); el DONE
 * de uno mueve el reloj desde el repositorio de planes
 * (`recall-from-procedure.ts`) y aplica la exclusión entre tipos del mismo
 * grupo (`recall-exclusion.ts`). Exporta `ListDueRecallsUseCase`
 * para el recuento de «Mi día» (DX-503). DX-465: el contacto es el intento y
 * deja el estado del ciclo (ocultar N días, «Llamar luego», tope por sede,
 * lote, teléfono por revisar); los escritores de citas cierran el ciclo con
 * `recall-from-appointment.ts`. DX-391: los avisos
 * automáticos por sede (`/recall-notice-settings`), su barrido horario y el
 * embudo (`/recall/funnel`).
 */
@Module({
  imports: [JwtAuthModule, JobsModule, EmailModule],
  controllers: [
    RecallController,
    PatientRecallsController,
    RecallTypesController,
    RecallSettingsController,
    PatientPhoneReviewController,
    RecallNoticeSettingsController,
    RecallFunnelController,
  ],
  providers: [
    ListDueRecallsUseCase,
    ListUnconfiguredRecallsUseCase,
    ListRecallTypesUseCase,
    GetPatientRecallsUseCase,
    SetPatientRecallUseCase,
    CreateDefaultRecallUseCase,
    CreateRecallContactUseCase,
    CreateRecallContactsBatchUseCase,
    ListRecallSettingsUseCase,
    UpdateRecallSettingsUseCase,
    ClearPhoneReviewUseCase,
    CreateRecallTypeUseCase,
    UpdateRecallTypeUseCase,
    RetireRecallTypeUseCase,
    SetRecallTypeTriggersUseCase,
    ListRecallNoticeSettingsUseCase,
    UpdateRecallNoticeSettingsUseCase,
    GetRecallFunnelUseCase,
    RecallNoticeSweep,
    RecallNoticeJobs,
    TokenService,
    TenantContextInterceptor,
    { provide: RECALL_REPOSITORY, useClass: PrismaRecallRepository },
    { provide: RECALL_CLOCK, useValue: () => new Date() },
    {
      provide: RECALL_FUNNEL_REPOSITORY,
      useClass: PrismaRecallFunnelRepository,
    },
    {
      provide: RECALL_NOTICE_REPOSITORY,
      useClass: PrismaRecallNoticeRepository,
    },
    // La hora de los avisos es la de la BD (no la del proceso).
    {
      provide: RECALL_NOTICE_CLOCK,
      inject: [RECALL_NOTICE_REPOSITORY],
      useFactory:
        (repo: RecallNoticeRepository): RecallNoticeClock =>
        () =>
          repo.dbNow(),
    },
  ],
  exports: [ListDueRecallsUseCase],
})
export class RecallModule {}
