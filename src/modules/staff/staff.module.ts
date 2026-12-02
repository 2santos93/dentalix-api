import { ReplaceStaffPermissionsUseCase } from './application/use-cases/staff-permissions.use-cases';
import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { StaffController } from './presentation/staff.controller';
import { ListStaffUseCase } from './application/use-cases/list-staff.use-case';
import { ListStaffDirectoryUseCase } from './application/use-cases/list-staff-directory.use-case';
import { GetStaffDetailUseCase } from './application/use-cases/get-staff-detail.use-case';
import { ReactivateStaffUseCase } from './application/use-cases/reactivate-staff.use-case';
import { UpdateStaffUseCase } from './application/use-cases/update-staff.use-case';
import { DeactivateStaffUseCase } from './application/use-cases/deactivate-staff.use-case';
import { STAFF_REPOSITORY } from './domain/ports/staff-repository.port';
import { PrismaStaffRepository } from './infrastructure/repositories/prisma-staff.repository';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import {
  GetStaffLocationsUseCase,
  ReplaceStaffLocationsUseCase,
} from './application/use-cases/staff-locations.use-cases';
import { UnlockStaffLoginUseCase } from './application/use-cases/unlock-staff-login.use-case';
import { STAFF_LOGIN_LOCKS } from './domain/ports/staff-login-locks.port';
import { LoginLockoutModule } from '../auth/login-lockout.module';
import { LoginLockoutService } from '../auth/application/login-lockout.service';

@Module({
  // JwtAuthModule mirrors PatientsModule/AppointmentsModule:
  // JwtAuthGuard depends on TokenService, which depends on JwtService — must
  // be available here since the guard is applied on this module's controller.
  // LoginLockoutModule: estado y desbloqueo del inicio de sesión (DX-048).
  imports: [JwtAuthModule, LoginLockoutModule],
  controllers: [StaffController],
  providers: [
    ListStaffUseCase,
    ListStaffDirectoryUseCase,
    GetStaffDetailUseCase,
    UpdateStaffUseCase,
    ReactivateStaffUseCase,
    DeactivateStaffUseCase,
    UnlockStaffLoginUseCase,
    GetStaffLocationsUseCase,
    ReplaceStaffLocationsUseCase,
    ReplaceStaffPermissionsUseCase,
    { provide: STAFF_LOGIN_LOCKS, useExisting: LoginLockoutService },
    TokenService,
    // TenantContextInterceptor only depends on the @Global TenantContextService;
    // listing it here makes it resolvable for @UseInterceptors on StaffController.
    TenantContextInterceptor,
    { provide: STAFF_REPOSITORY, useClass: PrismaStaffRepository },
  ],
  // STAFF_REPOSITORY exportado (aditivo) para que CreateAppointmentUseCase
  // valide que el profesional sea staff activo de ESTA clínica.
  exports: [STAFF_REPOSITORY],
})
export class StaffModule {}
