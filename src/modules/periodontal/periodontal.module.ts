import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { PatientsModule } from '../patients/patients.module';
import { MedicalHistoryModule } from '../medical-history/medical-history.module';
import {
  ComparePerioExamsUseCase,
  CreatePerioExamUseCase,
  DeletePerioExamUseCase,
  FinalizePerioExamUseCase,
  GetPerioExamUseCase,
  GetPerioSettingsUseCase,
  ListPerioExamsUseCase,
  PERIO_CLOCK,
  SavePerioMeasuresUseCase,
  UpdatePerioNotesUseCase,
  UpdatePerioSettingsUseCase,
} from './application/use-cases/perio-exams.use-cases';
import {
  ConfirmPerioDiagnosisUseCase,
  GetPerioDiagnosisUseCase,
  PerioDiagnosisReader,
} from './application/use-cases/perio-diagnosis.use-cases';
import { PERIO_DIAGNOSIS_REPOSITORY } from './domain/ports/perio-diagnosis-repository.port';
import { PrismaPerioDiagnosisRepository } from './infrastructure/repositories/prisma-perio-diagnosis.repository';
import { PerioDiagnosisController } from './presentation/perio-diagnosis.controller';
import { PERIO_EXAM_REPOSITORY } from './domain/ports/perio-exam-repository.port';
import { PrismaPerioExamRepository } from './infrastructure/repositories/prisma-perio-exam.repository';
import {
  PerioExamsController,
  PerioSettingsController,
} from './presentation/perio-exams.controller';

/**
 * Periodontograma con histórico (DX-007). PatientsModule exporta
 * PATIENT_REPOSITORY para el 404 de "paciente de otra clínica"; de
 * MedicalHistoryModule sale la anamnesis para el diagnóstico (DX-573).
 */
@Module({
  imports: [JwtAuthModule, PatientsModule, MedicalHistoryModule],
  controllers: [
    PerioExamsController,
    PerioSettingsController,
    PerioDiagnosisController,
  ],
  providers: [
    ListPerioExamsUseCase,
    CreatePerioExamUseCase,
    GetPerioExamUseCase,
    SavePerioMeasuresUseCase,
    FinalizePerioExamUseCase,
    DeletePerioExamUseCase,
    UpdatePerioNotesUseCase,
    ComparePerioExamsUseCase,
    GetPerioSettingsUseCase,
    UpdatePerioSettingsUseCase,
    PerioDiagnosisReader,
    GetPerioDiagnosisUseCase,
    ConfirmPerioDiagnosisUseCase,
    TenantContextInterceptor,
    { provide: PERIO_CLOCK, useValue: () => new Date() },
    { provide: PERIO_EXAM_REPOSITORY, useClass: PrismaPerioExamRepository },
    {
      provide: PERIO_DIAGNOSIS_REPOSITORY,
      useClass: PrismaPerioDiagnosisRepository,
    },
  ],
})
export class PeriodontalModule {}
