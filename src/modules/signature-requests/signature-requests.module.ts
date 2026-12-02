import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PLAN_QUOTE_COMPOSITION } from '../treatment-plans/application/use-cases/plan-quote.use-cases';
import { loadPlanQuoteComposition } from '../treatment-plans/application/plan-quote-composition.config';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { PublicTenantContextInterceptor } from '../../shared/tenancy/public-tenant-context.interceptor';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { ConsentsModule } from '../consents/consents.module';
import { DocumentTypeNamesModule } from '../document-type-names/document-type-names.module';
import { EmailModule } from '../notifications/email/email.module';
import { ExchangeModule } from '../exchange/exchange.module';
import { BUDGET_SECOND_CURRENCY_SOURCE } from './application/budget-presentation';
import { PrismaBudgetSecondCurrency } from './infrastructure/prisma-budget-second-currency';
import {
  SIGNATURE_CLOCK,
  SIGNATURE_CODE_KEY,
} from './application/signature-clock';
import { RemoteBudgetCheck } from './application/remote-budget';
import { FollowUpBudgetLinks } from './application/follow-up-budget-links';
import {
  OutboxSignatureEmailSender,
  SIGNATURE_EMAIL_SENDER,
} from './application/signature-email';
import {
  GetPublicSignatureDocumentUseCase,
  GetPublicSignatureUseCase,
  RequestSignatureCodeUseCase,
  SignPublicSignatureUseCase,
  VerifySignatureCodeUseCase,
} from './application/use-cases/public-signature.use-cases';
import {
  CreateSignatureRequestUseCase,
  GetSignatureRequestOptionsUseCase,
  ListPatientSignatureRequestsUseCase,
  RevokeSignatureRequestUseCase,
} from './application/use-cases/signature-requests.use-cases';
import { deriveSignatureCodeKey } from './domain/signature-code';
import { SIGNATURE_REQUEST_REPOSITORY } from './domain/ports/signature-request-repository.port';
import { PrismaSignatureRequestRepository } from './infrastructure/prisma-signature-request.repository';
import { PatientSignatureRequestsController } from './presentation/patient-signature-requests.controller';
import { PublicSignatureController } from './presentation/public-signature.controller';

/**
 * DX-243: firma a distancia por enlace con código de verificación. Rutas del
 * personal (opciones del modal, enviar, listar, anular) y públicas del
 * paciente (estado, código, verificación, documento y firma). La firma del
 * profesional que completa el consentimiento vive en ConsentsModule. DX-415:
 * también presupuestos (BUDGET), que al firmarse aceptan el plan.
 */
@Module({
  imports: [
    JwtAuthModule,
    ConsentsModule,
    DocumentTypeNamesModule,
    EmailModule,
    // DX-560: tasas ya guardadas (`stored()`) para la segunda moneda.
    ExchangeModule,
  ],
  controllers: [PatientSignatureRequestsController, PublicSignatureController],
  providers: [
    GetSignatureRequestOptionsUseCase,
    CreateSignatureRequestUseCase,
    ListPatientSignatureRequestsUseCase,
    RevokeSignatureRequestUseCase,
    GetPublicSignatureUseCase,
    RequestSignatureCodeUseCase,
    VerifySignatureCodeUseCase,
    GetPublicSignatureDocumentUseCase,
    SignPublicSignatureUseCase,
    RemoteBudgetCheck,
    FollowUpBudgetLinks,
    {
      provide: BUDGET_SECOND_CURRENCY_SOURCE,
      useClass: PrismaBudgetSecondCurrency,
    },
    { provide: SIGNATURE_CLOCK, useValue: () => new Date() },
    // DX-502: v4 o, con PLAN_QUOTE_COMPOSE_V4=false, como antes (v2/v3).
    {
      provide: PLAN_QUOTE_COMPOSITION,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        loadPlanQuoteComposition((key) => config.get<string>(key)),
    },
    {
      // HMAC del código con una clave derivada de un secreto del servidor
      // (JWT_ACCESS_SECRET, validado al arrancar): nunca vive en la base.
      provide: SIGNATURE_CODE_KEY,
      inject: [ConfigService],
      useFactory: (config: ConfigService): Buffer =>
        deriveSignatureCodeKey(config.getOrThrow<string>('JWT_ACCESS_SECRET')),
    },
    {
      provide: SIGNATURE_REQUEST_REPOSITORY,
      useClass: PrismaSignatureRequestRepository,
    },
    { provide: SIGNATURE_EMAIL_SENDER, useClass: OutboxSignatureEmailSender },
    TokenService,
    TenantContextInterceptor,
    PublicTenantContextInterceptor,
  ],
  // DX-561: el seguimiento automático de presupuestos compone sus enlaces.
  exports: [FollowUpBudgetLinks],
})
export class SignatureRequestsModule {}
