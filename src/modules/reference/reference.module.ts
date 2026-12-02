import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { REFERENCE_REPOSITORY } from './domain/ports/reference-repository.port';
import { PrismaReferenceRepository } from './infrastructure/repositories/prisma-reference.repository';
import { ListCurrenciesUseCase } from './application/use-cases/list-currencies.use-case';
import { ListCountriesUseCase } from './application/use-cases/list-countries.use-case';
import { SearchCitiesUseCase } from './application/use-cases/search-cities.use-case';
import { SearchIcd10UseCase } from './application/use-cases/search-icd10.use-case';
import {
  PublicReferenceController,
  ReferenceController,
} from './presentation/reference.controller';
import { TokenService } from '../../shared/crypto/token.service';

@Module({
  // JwtAuthModule mirrors ExchangeModule/PatientsModule/StaffModule:
  // JwtAuthGuard depends on TokenService, which depends on JwtService — must
  // be available here since the guard is applied on this module's controller.
  imports: [JwtAuthModule],
  controllers: [ReferenceController, PublicReferenceController],
  providers: [
    ListCurrenciesUseCase,
    ListCountriesUseCase,
    SearchCitiesUseCase,
    SearchIcd10UseCase,
    TokenService,
    { provide: REFERENCE_REPOSITORY, useClass: PrismaReferenceRepository },
  ],
})
export class ReferenceModule {}
