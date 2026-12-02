import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import {
  GetReceivablesAgingUseCase,
  RECEIVABLES_CLOCK,
} from './application/use-cases/get-receivables-aging.use-case';
import { ListCreditBalancesUseCase } from './application/use-cases/list-credit-balances.use-case';
import {
  GetBalanceRemindersUseCase,
  UpdateBalanceReminderPolicyUseCase,
} from './application/use-cases/balance-reminders.use-cases';
import { BALANCE_REMINDERS_REPOSITORY } from './domain/ports/balance-reminders-repository.port';
import { PrismaBalanceRemindersRepository } from './infrastructure/prisma-balance-reminders.repository';
import { CREDIT_BALANCES_REPOSITORY } from './domain/ports/credit-balances-repository.port';
import { RECEIVABLES_REPOSITORY } from './domain/ports/receivables-repository.port';
import { PrismaReceivablesRepository } from './infrastructure/prisma-receivables.repository';
import { ReceivablesController } from './presentation/receivables.controller';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { PlanBalanceModule } from '../payments/plan-balance.module';

// Cartera por antigüedad (DX-145). Solo lectura, con su propio repositorio de
// consultas agregadas (sin N+1). El saldo NO se recalcula aquí: usa la función
// pura `computeBalances` del estado de cuenta (DX-011), igual que este reutiliza
// `deriveStatuses` de payment-plans, sin depender de su DI. Lo abonado en otra
// moneda lo convierte `PlanBalanceCalculator`, la cuenta de `/balance`
// (DX-472-bis).
@Module({
  // JwtAuthModule: JwtAuthGuard -> TokenService -> JwtService, igual
  // que AccountStatementModule.
  imports: [JwtAuthModule, PlanBalanceModule],
  controllers: [ReceivablesController],
  providers: [
    GetReceivablesAgingUseCase,
    ListCreditBalancesUseCase,
    // DX-146: «Por avisar hoy» y su política.
    GetBalanceRemindersUseCase,
    UpdateBalanceReminderPolicyUseCase,
    {
      provide: BALANCE_REMINDERS_REPOSITORY,
      useClass: PrismaBalanceRemindersRepository,
    },
    TokenService,
    TenantContextInterceptor,
    {
      provide: RECEIVABLES_REPOSITORY,
      useClass: PrismaReceivablesRepository,
    },
    // DX-430: la misma clase lee las dos listas.
    {
      provide: CREDIT_BALANCES_REPOSITORY,
      useExisting: RECEIVABLES_REPOSITORY,
    },
    { provide: RECEIVABLES_CLOCK, useValue: () => new Date() },
  ],
  // DX-503: «Mi día» cuenta la cartera con el mismo caso de uso.
  exports: [GetReceivablesAgingUseCase],
})
export class ReceivablesModule {}
