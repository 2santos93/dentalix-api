import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { JobsModule } from '../jobs/jobs.module';
import { PlanBalanceModule } from '../payments/plan-balance.module';
import { COLLECTIONS_CLOCK } from './application/collections-clock';
import { CollectionsJobs } from './application/collections-jobs';
import { PatientBalanceFlags } from './application/patient-balance-flags';
import { SettlePaymentPromises } from './application/settle-payment-promises';
import {
  CreateCollectionNoteUseCase,
  CreatePaymentPromiseUseCase,
  GetPatientCollectionsUseCase,
  MarkBalanceReminderUseCase,
} from './application/use-cases/collections.use-cases';
import { COLLECTIONS_REPOSITORY } from './domain/ports/collections-repository.port';
import { PrismaCollectionsRepository } from './infrastructure/prisma-collections.repository';
import { CollectionsController } from './presentation/collections.controller';

/**
 * Cobranza (DX-150): gestiones y compromisos de pago, su cierre (barrido en la
 * cola de DX-085 y al registrar un abono) y la marca «Saldo vencido» por lote
 * que usan la agenda y la ficha. Exporta `PatientBalanceFlags` (agenda y
 * ficha) y `SettlePaymentPromises` (abonos).
 */
@Module({
  // DX-472-bis: el chip cuenta lo abonado en otra moneda como la cartera.
  imports: [JwtAuthModule, JobsModule, PlanBalanceModule],
  controllers: [CollectionsController],
  providers: [
    CreateCollectionNoteUseCase,
    CreatePaymentPromiseUseCase,
    GetPatientCollectionsUseCase,
    MarkBalanceReminderUseCase,
    SettlePaymentPromises,
    PatientBalanceFlags,
    CollectionsJobs,
    TokenService,
    TenantContextInterceptor,
    { provide: COLLECTIONS_REPOSITORY, useClass: PrismaCollectionsRepository },
    { provide: COLLECTIONS_CLOCK, useValue: () => new Date() },
  ],
  exports: [PatientBalanceFlags, SettlePaymentPromises],
})
export class CollectionsModule {}
