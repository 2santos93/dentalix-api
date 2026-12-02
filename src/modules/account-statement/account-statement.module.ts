import { FinancialLockModule } from '../financial-lock/financial-lock.module';
import { Module } from '@nestjs/common';
import { DocumentTypeNamesModule } from '../document-type-names/document-type-names.module';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import {
  ACCOUNT_STATEMENT_CLOCK,
  GetAccountStatementUseCase,
} from './application/use-cases/get-account-statement.use-case';
import { ListBillablePlansUseCase } from './application/use-cases/list-billable-plans.use-case';
import { GetFamilyAccountStatementUseCase } from './application/use-cases/get-family-account-statement.use-case';
import { STATEMENT_FAMILY_REPOSITORY } from './domain/ports/statement-family-repository.port';
import { PrismaStatementFamilyRepository } from './infrastructure/repositories/prisma-statement-family.repository';
import { ACCOUNT_STATEMENT_REPOSITORY } from './domain/ports/account-statement-repository.port';
import { PrismaAccountStatementRepository } from './infrastructure/repositories/prisma-account-statement.repository';
import { AccountStatementController } from './presentation/account-statement.controller';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { PaymentsModule } from '../payments/payments.module';

// Estado de cuenta del paciente (DX-011). Módulo de solo lectura con su propio
// repositorio: lee planes, abonos y cuotas en pocas consultas agregadas en vez
// de componer los casos de uso por plan (que harían una ronda por plan). El
// saldo de cada plan lo calcula GetPlanBalanceUseCase sobre esa lectura
// (DX-472). Reutiliza la lógica pura de estados de cuota (deriveStatuses) del
// módulo payment-plans, sin depender de su DI.
@Module({
  // JwtAuthModule: JwtAuthGuard -> TokenService -> JwtService, igual
  // que PaymentsModule.
  imports: [
    JwtAuthModule,
    DocumentTypeNamesModule,
    PaymentsModule,
    // DX-091: el cierre contable en el `canVoid` de cada movimiento.
    FinancialLockModule,
  ],
  controllers: [AccountStatementController],
  providers: [
    GetAccountStatementUseCase,
    ListBillablePlansUseCase,
    // DX-203: destinatario del estado de cuenta y estado de cuenta familiar.
    GetFamilyAccountStatementUseCase,
    {
      provide: STATEMENT_FAMILY_REPOSITORY,
      useClass: PrismaStatementFamilyRepository,
    },
    TokenService,
    TenantContextInterceptor,
    {
      provide: ACCOUNT_STATEMENT_REPOSITORY,
      useClass: PrismaAccountStatementRepository,
    },
    { provide: ACCOUNT_STATEMENT_CLOCK, useValue: () => new Date() },
  ],
  // DX-101: el estado de cuenta en el portal del paciente.
  exports: [GetAccountStatementUseCase],
})
export class AccountStatementModule {}
