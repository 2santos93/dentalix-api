import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { OdontogramController } from './presentation/odontogram.controller';
import { AddToothRecordUseCase } from './application/use-cases/add-tooth-record.use-case';
import { GetOdontogramUseCase } from './application/use-cases/get-odontogram.use-case';
import { GetToothTimelineUseCase } from './application/use-cases/get-tooth-timeline.use-case';
import {
  GetDentitionUseCase,
  RecordDentitionEventsUseCase,
} from './application/use-cases/dentition.use-cases';
import { VoidToothRecordUseCase } from './application/use-cases/void-tooth-record.use-case';
import { ODONTOGRAM_CLOCK } from './application/odontogram-clock';
import { TOOTH_RECORD_REPOSITORY } from './domain/ports/tooth-record-repository.port';
import { DENTITION_EVENT_REPOSITORY } from './domain/ports/dentition-event-repository.port';
import { PrismaToothRecordRepository } from './infrastructure/repositories/prisma-tooth-record.repository';
import { PrismaDentitionEventRepository } from './infrastructure/repositories/prisma-dentition-event.repository';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { PatientsModule } from '../patients/patients.module';

@Module({
  // JwtAuthModule mirrors ClinicalEntriesModule/PatientsModule:
  // JwtAuthGuard depends on TokenService, which depends on JwtService — must
  // be available here since the guard is applied on this module's controller.
  // PatientsModule exporta PATIENT_REPOSITORY: el use-case de alta valida que el
  // paciente de la ruta sea de esta clínica antes de insertar (SEC-004).
  imports: [JwtAuthModule, PatientsModule],
  controllers: [OdontogramController],
  providers: [
    AddToothRecordUseCase,
    GetOdontogramUseCase,
    GetToothTimelineUseCase,
    GetDentitionUseCase,
    RecordDentitionEventsUseCase,
    VoidToothRecordUseCase,
    TokenService,
    // TenantContextInterceptor only depends on the @Global TenantContextService;
    // listing it here makes it resolvable for @UseInterceptors on OdontogramController.
    TenantContextInterceptor,
    {
      provide: TOOTH_RECORD_REPOSITORY,
      useClass: PrismaToothRecordRepository,
    },
    {
      provide: DENTITION_EVENT_REPOSITORY,
      useClass: PrismaDentitionEventRepository,
    },
    { provide: ODONTOGRAM_CLOCK, useValue: () => new Date() },
  ],
  // DX-456: la copia de la historia clínica proyecta la carta con los mismos
  // registros (y `activeRecords`) que la ficha.
  exports: [TOOTH_RECORD_REPOSITORY],
})
export class OdontogramModule {}
