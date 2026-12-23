import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { CurrencyWhitelistModule } from '../treatment-plans/currency-whitelist.module';
import { AcquisitionSpendsUseCases } from './application/acquisition-spends.use-cases';
import { PatientSourcesUseCases } from './application/patient-sources.use-cases';
import { ACQUISITION_SPEND_REPOSITORY } from './domain/acquisition-spend';
import { PATIENT_SOURCE_REPOSITORY } from './domain/patient-source-repository.port';
import { PrismaAcquisitionSpendRepository } from './infrastructure/prisma-acquisition-spend.repository';
import { PrismaPatientSourceRepository } from './infrastructure/prisma-patient-source.repository';
import { AcquisitionSpendsController } from './presentation/acquisition-spends.controller';
import {
  PatientAcquisitionController,
  PatientSourcesController,
} from './presentation/patient-sources.controller';

/**
 * «¿Cómo nos conoció?» (DX-172): el catálogo de fuentes de captación de la
 * clínica y la captación de un paciente en su ficha. El alta y la edición del
 * paciente fijan la fuente desde el módulo de pacientes
 * (`patients/infrastructure/patient-acquisition-in-tx.ts`); el informe vive
 * en Reportes. DX-557: lo invertido cada mes en cada fuente.
 */
@Module({
  imports: [JwtAuthModule, CurrencyWhitelistModule],
  controllers: [
    PatientSourcesController,
    PatientAcquisitionController,
    AcquisitionSpendsController,
  ],
  providers: [
    PatientSourcesUseCases,
    AcquisitionSpendsUseCases,
    {
      provide: ACQUISITION_SPEND_REPOSITORY,
      useClass: PrismaAcquisitionSpendRepository,
    },
    TenantContextInterceptor,
    {
      provide: PATIENT_SOURCE_REPOSITORY,
      useClass: PrismaPatientSourceRepository,
    },
  ],
})
export class PatientSourcesModule {}
