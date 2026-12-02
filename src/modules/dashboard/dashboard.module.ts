import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { GetDoctorDashboardUseCase } from './application/use-cases/get-doctor-dashboard.use-case';
import { DashboardController } from './presentation/dashboard.controller';
import { PaymentsModule } from '../payments/payments.module';
import { InventoryModule } from '../inventory/inventory.module';
import { AppointmentsModule } from '../appointments/appointments.module';
import { PatientsModule } from '../patients/patients.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';

@Module({
  // JwtAuthModule mirrors PaymentsModule/InventoryModule/PatientsModule:
  // JwtAuthGuard depends on TokenService, which depends on JwtService --
  // must be available here since the guard is applied on DashboardController.
  // The 4 owner modules are imported (not their repositories) so
  // GetDoctorDashboardUseCase can inject their already-exported use cases by
  // class -- same cross-module DI pattern as PaymentsModule importing
  // ExchangeModule for ConvertAmountUseCase.
  imports: [
    JwtAuthModule,
    PaymentsModule,
    InventoryModule,
    AppointmentsModule,
    PatientsModule,
  ],
  controllers: [DashboardController],
  providers: [
    GetDoctorDashboardUseCase,
    TokenService,
    // TenantContextInterceptor only depends on the @Global TenantContextService;
    // listing it here makes it resolvable for @UseInterceptors on DashboardController.
    TenantContextInterceptor,
  ],
  exports: [GetDoctorDashboardUseCase],
})
export class DashboardModule {}
