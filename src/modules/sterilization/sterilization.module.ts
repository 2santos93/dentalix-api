import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import {
  STERILIZATION_CLOCK,
  SterilizationUseCases,
} from './application/sterilization.use-cases';
import { STERILIZATION_REPOSITORY } from './domain/sterilization-repository.port';
import { PrismaSterilizationRepository } from './infrastructure/prisma-sterilization.repository';
import {
  PdfkitSterilizationRenderer,
  STERILIZATION_PDF_RENDERER,
} from './infrastructure/sterilization-pdf.renderer';
import { SterilizationController } from './presentation/sterilization.controller';

/**
 * Libro de esterilización por autoclave (DX-192): autoclaves, cargas con sus
 * indicadores, paquetes usados en las citas, afectados por un biológico
 * positivo y exportación para una inspección.
 */
@Module({
  imports: [JwtAuthModule],
  controllers: [SterilizationController],
  providers: [
    SterilizationUseCases,
    TokenService,
    TenantContextInterceptor,
    {
      provide: STERILIZATION_REPOSITORY,
      useClass: PrismaSterilizationRepository,
    },
    { provide: STERILIZATION_CLOCK, useValue: () => new Date() },
    {
      provide: STERILIZATION_PDF_RENDERER,
      useFactory: () => new PdfkitSterilizationRenderer(),
    },
  ],
})
export class SterilizationModule {}
