import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { GetLocationsComparisonUseCase } from './application/use-cases/get-locations-comparison.use-case';
import { LOCATIONS_COMPARISON_REPOSITORY } from './domain/ports/locations-comparison-repository.port';
import { PrismaLocationsComparisonRepository } from './infrastructure/prisma-locations-comparison.repository';
import { LocationsComparisonController } from './presentation/locations-comparison.controller';
import { GetProductionByProcedureUseCase } from './application/use-cases/get-production-by-procedure.use-case';
import { PRODUCTION_BY_PROCEDURE_REPOSITORY } from './domain/ports/production-by-procedure-repository.port';
import { PrismaProductionByProcedureRepository } from './infrastructure/prisma-production-by-procedure.repository';
import { ProductionByProcedureController } from './presentation/production-by-procedure.controller';
import { GetRedosUseCase } from './application/use-cases/get-redos.use-case';
import { REDOS_REPOSITORY } from './domain/ports/redos-repository.port';
import { PrismaRedosRepository } from './infrastructure/prisma-redos.repository';
import { RedosController } from './presentation/redos.controller';
import { GetUnallocatedPaymentsUseCase } from './application/use-cases/get-unallocated-payments.use-case';
import { UNALLOCATED_PAYMENTS_REPOSITORY } from './domain/ports/unallocated-payments-repository.port';
import { PrismaUnallocatedPaymentsRepository } from './infrastructure/prisma-unallocated-payments.repository';
import { UnallocatedPaymentsController } from './presentation/unallocated-payments.controller';
import { GetRecoveredSlotsUseCase } from './application/use-cases/get-recovered-slots.use-case';
import { RECOVERED_SLOTS_REPOSITORY } from './domain/ports/recovered-slots-repository.port';
import { PrismaRecoveredSlotsRepository } from './infrastructure/prisma-recovered-slots.repository';
import { RecoveredSlotsController } from './presentation/recovered-slots.controller';
import { GetChairOccupancyUseCase } from './application/use-cases/get-chair-occupancy.use-case';
import { CHAIR_OCCUPANCY_REPOSITORY } from './domain/ports/chair-occupancy-repository.port';
import { PrismaChairOccupancyRepository } from './infrastructure/prisma-chair-occupancy.repository';
import { ChairOccupancyController } from './presentation/chair-occupancy.controller';
import {
  GetPatientLinksUseCase,
  PATIENT_LINKS_CLOCK,
} from './application/use-cases/get-patient-links.use-case';
import { PATIENT_LINKS_REPOSITORY } from './domain/ports/patient-links-repository.port';
import { PrismaPatientLinksRepository } from './infrastructure/prisma-patient-links.repository';
import { PatientLinksController } from './presentation/patient-links.controller';
import { GetProfitabilityUseCase } from './application/use-cases/get-profitability.use-case';
import { PROFITABILITY_REPOSITORY } from './domain/ports/profitability-repository.port';
import { PrismaProfitabilityRepository } from './infrastructure/prisma-profitability.repository';
import { ProfitabilityController } from './presentation/profitability.controller';
import { GetQuoteFunnelUseCase } from './application/use-cases/get-quote-funnel.use-case';
import { QUOTE_FUNNEL_REPOSITORY } from './domain/ports/quote-funnel-repository.port';
import { PrismaQuoteFunnelRepository } from './infrastructure/prisma-quote-funnel.repository';
import { QuoteFunnelController } from './presentation/quote-funnel.controller';
import {
  GetScheduledProductionUseCase,
  SCHEDULED_PRODUCTION_CLOCK,
} from './application/use-cases/get-scheduled-production.use-case';
import { SCHEDULED_PRODUCTION_REPOSITORY } from './domain/ports/scheduled-production-repository.port';
import { PrismaScheduledProductionRepository } from './infrastructure/prisma-scheduled-production.repository';
import { ScheduledProductionController } from './presentation/scheduled-production.controller';
import { GetAcquisitionUseCase } from './application/use-cases/get-acquisition.use-case';
import { ACQUISITION_REPOSITORY } from './domain/ports/acquisition-repository.port';
import { PrismaAcquisitionRepository } from './infrastructure/prisma-acquisition.repository';
import { AcquisitionController } from './presentation/acquisition.controller';
import {
  ACQUISITION_RETURN_CLOCK,
  GetAcquisitionReturnUseCase,
} from './application/use-cases/get-acquisition-return.use-case';
import { ACQUISITION_RETURN_REPOSITORY } from './domain/ports/acquisition-return-repository.port';
import { PrismaAcquisitionReturnRepository } from './infrastructure/prisma-acquisition-return.repository';
import { AcquisitionReturnController } from './presentation/acquisition-return.controller';
import { CurrencyWhitelistModule } from '../treatment-plans/currency-whitelist.module';
import { GetProfessionalProductivityUseCase } from './application/use-cases/get-professional-productivity.use-case';
import { GetNoShowsUseCase } from './application/use-cases/get-no-shows.use-case';
import { PROFESSIONAL_REPORTS_REPOSITORY } from './domain/ports/professional-reports-repository.port';
import { PrismaProfessionalReportsRepository } from './infrastructure/prisma-professional-reports.repository';
import { ProfessionalReportsController } from './presentation/professional-reports.controller';
import {
  GetRetentionUseCase,
  RETENTION_CLOCK,
} from './application/use-cases/get-retention.use-case';
import { RETENTION_REPOSITORY } from './domain/ports/retention-repository.port';
import { PrismaRetentionRepository } from './infrastructure/prisma-retention.repository';
import { RetentionController } from './presentation/retention.controller';
import { GetTimingUseCase } from './application/use-cases/get-timing.use-case';
import { TIMING_REPOSITORY } from './domain/ports/timing-repository.port';
import { PrismaTimingRepository } from './infrastructure/prisma-timing.repository';
import { TimingController } from './presentation/timing.controller';
import {
  GetUrgenciesUseCase,
  URGENCIES_CLOCK,
} from './application/use-cases/get-urgencies.use-case';
import { URGENCIES_REPOSITORY } from './domain/ports/urgencies-repository.port';
import { PrismaUrgenciesRepository } from './infrastructure/prisma-urgencies.repository';
import { UrgenciesController } from './presentation/urgencies.controller';
import { ExchangeModule } from '../exchange/exchange.module';
import { CATALOG_CURRENCY_READER } from '../dental-catalog/domain/ports/catalog-currency-reader.port';
import { PrismaCatalogCurrencyReader } from '../dental-catalog/infrastructure/prisma-catalog-currency-reader';

// Reportes de gestión (DX-014). Pestañas: «Comparar sedes» (indicadores en
// `domain/kpi-definitions.ts`), «Producción por procedimiento» (DX-423) y
// «Cobrado sin imputar» (DX-399, ADMIN y recepción) y «Huecos recuperados»
// (DX-436), «Ocupación por sillón» (DX-481), «Enlaces del paciente»
// (DX-424), «Rentabilidad por sede» (DX-410) y «Embudo de presupuestos»
// (DX-558, con la moneda del catálogo de DX-502-ter) y «Producción agendada
// y previsión del mes» (DX-567, con la tasa GUARDADA del día de
// ExchangeModule: `GetRatesForDateUseCase.stored`); las siguientes se añaden
// como controladores bajo el mismo prefijo `reports`.
@Module({
  imports: [JwtAuthModule, ExchangeModule, CurrencyWhitelistModule],
  controllers: [
    LocationsComparisonController,
    ProductionByProcedureController,
    UnallocatedPaymentsController,
    RecoveredSlotsController,
    ChairOccupancyController,
    PatientLinksController,
    ProfitabilityController,
    QuoteFunnelController,
    ScheduledProductionController,
    // DX-172: «Captación» (pacientes nuevos y lo cobrado por fuente).
    AcquisitionController,
    // DX-557: lo invertido en cada fuente y su retorno.
    AcquisitionReturnController,
    // DX-304: «Profesionales» e «Inasistencias».
    ProfessionalReportsController,
    // DX-260: «Retención» por sede y profesional.
    RetentionController,
    // DX-275: «Tiempos» (espera, duración real y ocupación).
    TimingController,
    // DX-217: «Retratamientos».
    RedosController,
    // DX-471-bis: «Urgencias».
    UrgenciesController,
  ],
  providers: [
    GetLocationsComparisonUseCase,
    GetProductionByProcedureUseCase,
    GetUnallocatedPaymentsUseCase,
    GetRecoveredSlotsUseCase,
    GetChairOccupancyUseCase,
    GetPatientLinksUseCase,
    GetProfitabilityUseCase,
    GetQuoteFunnelUseCase,
    GetScheduledProductionUseCase,
    GetAcquisitionUseCase,
    GetAcquisitionReturnUseCase,
    {
      provide: ACQUISITION_RETURN_REPOSITORY,
      useClass: PrismaAcquisitionReturnRepository,
    },
    { provide: ACQUISITION_RETURN_CLOCK, useValue: () => new Date() },
    GetProfessionalProductivityUseCase,
    GetNoShowsUseCase,
    GetRetentionUseCase,
    GetTimingUseCase,
    GetRedosUseCase,
    GetUrgenciesUseCase,
    { provide: URGENCIES_REPOSITORY, useClass: PrismaUrgenciesRepository },
    { provide: URGENCIES_CLOCK, useValue: () => new Date() },
    { provide: REDOS_REPOSITORY, useClass: PrismaRedosRepository },
    TenantContextInterceptor,
    {
      provide: LOCATIONS_COMPARISON_REPOSITORY,
      useClass: PrismaLocationsComparisonRepository,
    },
    {
      provide: PRODUCTION_BY_PROCEDURE_REPOSITORY,
      useClass: PrismaProductionByProcedureRepository,
    },
    {
      provide: UNALLOCATED_PAYMENTS_REPOSITORY,
      useClass: PrismaUnallocatedPaymentsRepository,
    },
    {
      provide: RECOVERED_SLOTS_REPOSITORY,
      useClass: PrismaRecoveredSlotsRepository,
    },
    {
      provide: CHAIR_OCCUPANCY_REPOSITORY,
      useClass: PrismaChairOccupancyRepository,
    },
    {
      provide: PATIENT_LINKS_REPOSITORY,
      useClass: PrismaPatientLinksRepository,
    },
    { provide: PATIENT_LINKS_CLOCK, useValue: () => new Date() },
    {
      provide: PROFITABILITY_REPOSITORY,
      useClass: PrismaProfitabilityRepository,
    },
    {
      provide: QUOTE_FUNNEL_REPOSITORY,
      useClass: PrismaQuoteFunnelRepository,
    },
    {
      provide: SCHEDULED_PRODUCTION_REPOSITORY,
      useClass: PrismaScheduledProductionRepository,
    },
    { provide: SCHEDULED_PRODUCTION_CLOCK, useValue: () => new Date() },
    { provide: ACQUISITION_REPOSITORY, useClass: PrismaAcquisitionRepository },
    {
      provide: PROFESSIONAL_REPORTS_REPOSITORY,
      useClass: PrismaProfessionalReportsRepository,
    },
    { provide: RETENTION_REPOSITORY, useClass: PrismaRetentionRepository },
    { provide: TIMING_REPOSITORY, useClass: PrismaTimingRepository },
    { provide: RETENTION_CLOCK, useValue: () => new Date() },
    {
      provide: CATALOG_CURRENCY_READER,
      useClass: PrismaCatalogCurrencyReader,
    },
  ],
  // DX-568: el resumen semanal reutiliza Comparar sedes y el embudo de
  // presupuestos para que sus cifras sean las del informe.
  exports: [GetLocationsComparisonUseCase, GetQuoteFunnelUseCase],
})
export class ReportsModule {}
