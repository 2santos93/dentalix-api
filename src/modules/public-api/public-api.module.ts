import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { AppointmentsModule } from '../appointments/appointments.module';
import { JobsModule } from '../jobs/jobs.module';
import { IntegrationsUseCases } from './application/integrations.use-cases';
import { PublicReadUseCases } from './application/public-read.use-cases';
import { WebhookJobs } from './application/webhook-jobs';
import { PrismaIntegrationsRepository } from './infrastructure/prisma-integrations.repository';
import { PrismaPublicReadRepository } from './infrastructure/prisma-public-read.repository';
import { webhookSecretCipherProvider } from './infrastructure/webhook-secret-cipher';
import { WebhookNetwork, WebhookSender } from './infrastructure/webhook-sender';
import { ApiKeyInterceptor } from './presentation/api-key.interceptor';
import { IntegrationsController } from './presentation/integrations.controller';
import { PublicApiController } from './presentation/public-api.controller';

/** DX-578: API pública de la clínica (claves de lectura) y avisos (webhooks). */
@Module({
  imports: [JwtAuthModule, JobsModule, AppointmentsModule],
  controllers: [IntegrationsController, PublicApiController],
  providers: [
    IntegrationsUseCases,
    PublicReadUseCases,
    WebhookJobs,
    PrismaIntegrationsRepository,
    PrismaPublicReadRepository,
    WebhookNetwork,
    WebhookSender,
    webhookSecretCipherProvider,
    ApiKeyInterceptor,
    TenantContextInterceptor,
  ],
})
export class PublicApiModule {}
