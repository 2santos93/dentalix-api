import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import {
  STAFF_TASKS_CLOCK,
  StaffTasksUseCases,
} from './application/staff-tasks.use-cases';
import { STAFF_TASK_REPOSITORY } from './domain/staff-task-repository.port';
import { PrismaStaffTaskRepository } from './infrastructure/prisma-staff-task.repository';
import { StaffTasksController } from './presentation/staff-tasks.controller';

/**
 * Tareas internas (DX-201): encargos entre el personal con responsable,
 * vencimiento, prioridad, paciente o cita opcionales y un hilo de notas.
 */
@Module({
  imports: [JwtAuthModule],
  controllers: [StaffTasksController],
  providers: [
    StaffTasksUseCases,
    TokenService,
    TenantContextInterceptor,
    { provide: STAFF_TASK_REPOSITORY, useClass: PrismaStaffTaskRepository },
    { provide: STAFF_TASKS_CLOCK, useValue: () => new Date() },
  ],
  // «Mi día» cuenta «Mis tareas» con el mismo caso de uso.
  exports: [StaffTasksUseCases],
})
export class StaffTasksModule {}
