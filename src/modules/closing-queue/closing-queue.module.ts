import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { ClosingQueueUseCases } from './application/closing-queue.use-cases';
import {
  CLOSING_QUEUE_NOW,
  CLOSING_QUEUE_REPOSITORY,
} from './domain/ports/closing-queue-repository.port';
import { PrismaClosingQueueRepository } from './infrastructure/prisma-closing-queue.repository';
import { ClosingQueueController } from './presentation/closing-queue.controller';

// «Pendiente de cerrar» (DX-439): citas pasadas sin desenlace, atendidas sin
// evolución y tratamiento de la cita sin marcar como hecho.
@Module({
  imports: [JwtAuthModule],
  controllers: [ClosingQueueController],
  providers: [
    ClosingQueueUseCases,
    TokenService,
    TenantContextInterceptor,
    {
      provide: CLOSING_QUEUE_REPOSITORY,
      useClass: PrismaClosingQueueRepository,
    },
    { provide: CLOSING_QUEUE_NOW, useValue: () => new Date() },
  ],
  // DX-503: «Mi día» cuenta la lista con el mismo caso de uso.
  exports: [ClosingQueueUseCases],
})
export class ClosingQueueModule {}
