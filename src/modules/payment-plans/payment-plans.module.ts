import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { CreatePaymentPlanUseCase } from './application/use-cases/create-payment-plan.use-case';
import {
  GetPaymentPlanUseCase,
  CLOCK,
} from './application/use-cases/get-payment-plan.use-case';
import { CancelPaymentPlanUseCase } from './application/use-cases/cancel-payment-plan.use-case';
import { ListCancelledPaymentPlansUseCase } from './application/use-cases/list-cancelled-payment-plans.use-case';
import { SimulateInstallmentsUseCase } from './application/use-cases/simulate-installments.use-case';
import { InstallmentSimulationController } from './presentation/installment-simulation.controller';
import { PAYMENT_PLAN_REPOSITORY } from './domain/ports/payment-plan-repository.port';
import { PrismaPaymentPlanRepository } from './infrastructure/repositories/prisma-payment-plan.repository';
import { PaymentPlansController } from './presentation/payment-plans.controller';
import { PaymentsModule } from '../payments/payments.module';
import { TreatmentPlansModule } from '../treatment-plans/treatment-plans.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';

// Imports PaymentsModule (para GetPlanBalanceUseCase, ahora exportado) y
// TreatmentPlansModule (para GetTreatmentPlanUseCase) — mismo patrón de DI
// cross-módulo que PaymentsModule.
@Module({
  imports: [JwtAuthModule, PaymentsModule, TreatmentPlansModule],
  controllers: [PaymentPlansController, InstallmentSimulationController],
  providers: [
    CreatePaymentPlanUseCase,
    GetPaymentPlanUseCase,
    CancelPaymentPlanUseCase,
    ListCancelledPaymentPlansUseCase,
    SimulateInstallmentsUseCase,
    TokenService,
    TenantContextInterceptor,
    { provide: PAYMENT_PLAN_REPOSITORY, useClass: PrismaPaymentPlanRepository },
    // Real clock in production; specs inject a fixed one directly.
    { provide: CLOCK, useValue: () => new Date() },
  ],
})
export class PaymentPlansModule {}
