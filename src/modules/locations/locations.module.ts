import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { LocationsController } from './presentation/locations.controller';
import {
  CreateLocationUseCase,
  ListLocationsUseCase,
  UpdateLocationUseCase,
} from './application/use-cases/manage-locations.use-cases';
import { LOCATION_REPOSITORY } from './domain/ports/location-repository.port';
import { PrismaLocationRepository } from './infrastructure/repositories/prisma-location.repository';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { COUNTRY_WHITELIST } from './domain/ports/country-whitelist.port';
import { PrismaCountryWhitelist } from './infrastructure/adapters/prisma-country-whitelist.adapter';
import { CurrencyWhitelistModule } from '../treatment-plans/currency-whitelist.module';
import { JobsModule } from '../jobs/jobs.module';
import { LocationRegionalBackfillJob } from './infrastructure/jobs/location-regional-backfill.job';

@Module({
  // JobsModule: barrido de sedes sin configurar de fase 1 (GLOBAL-G1 §2.3).
  imports: [
    // G1: la moneda de la sede tiene que estar en `currencies` (spec §3.1) (CURRENCY_WHITELIST).
    CurrencyWhitelistModule,
    JwtAuthModule,
    JobsModule,
  ],
  controllers: [LocationsController],
  providers: [
    ListLocationsUseCase,
    CreateLocationUseCase,
    UpdateLocationUseCase,
    TokenService,
    TenantContextInterceptor,
    { provide: LOCATION_REPOSITORY, useClass: PrismaLocationRepository },
    // El país de la sede tiene que estar en `countries`.
    { provide: COUNTRY_WHITELIST, useClass: PrismaCountryWhitelist },
    LocationRegionalBackfillJob,
  ],
  // DX-122: bloqueos, pendientes y «Buscar hueco» validan que la sede del
  // cliente es de esta clínica (y leen su zona horaria).
  exports: [LOCATION_REPOSITORY],
})
export class LocationsModule {}
