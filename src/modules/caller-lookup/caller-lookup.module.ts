import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { CollectionsModule } from '../collections/collections.module';
import { MedicalHistoryModule } from '../medical-history/medical-history.module';
import { LeadsModule } from '../leads/leads.module';
import { CALLER_LOOKUP_CLOCK } from './application/caller-lookup-clock';
import { CallerLookupUseCase } from './application/caller-lookup.use-case';
import { CALLER_LOOKUP_REPOSITORY } from './domain/caller-lookup-repository.port';
import { PrismaCallerLookupRepository } from './infrastructure/prisma-caller-lookup.repository';
import { CallerLookupController } from './presentation/caller-lookup.controller';

/**
 * DX-224: «¿Quién llama?». Módulo propio y no dentro de PatientsModule:
 * MedicalHistoryModule ya importa PatientsModule, así que PatientsModule no
 * puede importar las banderas médicas (ciclo).
 */
@Module({
  // JwtAuthModule: JwtAuthGuard depende de TokenService (como PatientsModule).
  imports: [
    JwtAuthModule,
    CollectionsModule,
    MedicalHistoryModule,
    // DX-556: los prospectos con ese número.
    LeadsModule,
  ],
  controllers: [CallerLookupController],
  providers: [
    CallerLookupUseCase,
    TokenService,
    TenantContextInterceptor,
    { provide: CALLER_LOOKUP_CLOCK, useValue: () => new Date() },
    {
      provide: CALLER_LOOKUP_REPOSITORY,
      useClass: PrismaCallerLookupRepository,
    },
  ],
})
export class CallerLookupModule {}
