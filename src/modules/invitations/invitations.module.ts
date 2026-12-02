import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { StaffInvitationsController } from './presentation/staff-invitations.controller';
import { PublicInvitationsController } from './presentation/public-invitations.controller';
import { ConfigService } from '@nestjs/config';
import {
  CreateInvitationUseCase,
  DEFAULT_INVITATION_TENANT_DAILY,
  INVITATION_LIMITS,
  InvitationLimits,
} from './application/use-cases/create-invitation.use-case';
import { ListInvitationsUseCase } from './application/use-cases/list-invitations.use-case';
import { RevokeInvitationUseCase } from './application/use-cases/revoke-invitation.use-case';
import { GetInvitationUseCase } from './application/use-cases/get-invitation.use-case';
import { AcceptInvitationUseCase } from './application/use-cases/accept-invitation.use-case';
import { INVITATION_REPOSITORY } from './domain/ports/invitation-repository.port';
import { PrismaInvitationRepository } from './infrastructure/repositories/prisma-invitation.repository';
import { TokenService } from '../../shared/crypto/token.service';
import { PasswordService } from '../../shared/crypto/password.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { PublicTenantContextInterceptor } from '../../shared/tenancy/public-tenant-context.interceptor';
import { AuthModule } from '../auth/auth.module';
import { EmailModule } from '../notifications/email/email.module';
import { ResendInvitationUseCase } from './application/use-cases/resend-invitation.use-case';
import { INVITATION_NOTIFIER } from './domain/ports/invitation-notifier.port';
import { EmailInvitationNotifier } from './infrastructure/email-invitation-notifier';

@Module({
  // JwtAuthModule mirrors StaffModule: JwtAuthGuard (applied on
  // StaffInvitationsController) depends on TokenService, which depends on
  // JwtService — must be available here. AuthModule aporta
  // SessionCookieService: aceptar una invitación abre sesión (DX-062).
  // EmailModule: el email con el enlace de aceptación (DX-088).
  imports: [JwtAuthModule, AuthModule, EmailModule],
  controllers: [StaffInvitationsController, PublicInvitationsController],
  providers: [
    CreateInvitationUseCase,
    ListInvitationsUseCase,
    RevokeInvitationUseCase,
    ResendInvitationUseCase,
    GetInvitationUseCase,
    AcceptInvitationUseCase,
    PasswordService,
    TokenService,
    // Both interceptors only depend on the @Global TenantContextService;
    // listing them here makes them resolvable for @UseInterceptors on their
    // respective controllers (same convention as StaffModule/
    // PublicBrandingModule).
    TenantContextInterceptor,
    PublicTenantContextInterceptor,
    { provide: INVITATION_REPOSITORY, useClass: PrismaInvitationRepository },
    { provide: INVITATION_NOTIFIER, useClass: EmailInvitationNotifier },
    {
      provide: INVITATION_LIMITS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): InvitationLimits => {
        const raw = config.get<string>('INVITATION_TENANT_DAILY_LIMIT')?.trim();
        return {
          tenantDaily:
            raw && /^\d+$/.test(raw)
              ? Number(raw)
              : DEFAULT_INVITATION_TENANT_DAILY,
        };
      },
    },
  ],
})
export class InvitationsModule {}
