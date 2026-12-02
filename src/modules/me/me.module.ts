import { MySessionsController } from './presentation/my-sessions.controller';
import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { MeController } from './presentation/me.controller';
import { MyMfaController } from './presentation/my-mfa.controller';
import { GetMyProfileUseCase } from './application/use-cases/get-my-profile.use-case';
import { UpdateMyNameUseCase } from './application/use-cases/update-my-name.use-case';
import { ChangeMyPasswordUseCase } from './application/use-cases/change-my-password.use-case';
import { SetMyAvatarUseCase } from './application/use-cases/set-my-avatar.use-case';
import { RemoveMyAvatarUseCase } from './application/use-cases/remove-my-avatar.use-case';
import { USER_PROFILE_REPOSITORY } from './domain/ports/user-profile-repository.port';
import { PrismaUserProfileRepository } from './infrastructure/repositories/prisma-user-profile.repository';
import { PasswordService } from '../../shared/crypto/password.service';
import { TokenService } from '../../shared/crypto/token.service';
import { StorageModule } from '../../shared/storage/storage.module';
import { AuthModule } from '../auth/auth.module';
import { GetDeviceDraftKeyUseCase } from './application/use-cases/get-device-draft-key.use-case';
import { DRAFT_KEY_GATE } from './domain/ports/draft-key-gate.port';
import { PrismaDraftKeyGate } from './infrastructure/repositories/prisma-draft-key-gate';
import { LOGO_IMAGE_CODEC } from '../clinic-settings/domain/ports/logo-image-codec.port';
import { SharpLogoImageCodec } from '../clinic-settings/infrastructure/sharp-logo-image-codec';

// JwtAuthModule + TokenService: JwtAuthGuard depende de TokenService
// (patrón de patients.module). StorageModule aporta FILE_STORAGE. AuthModule
// aporta SessionClaimsService (el cambio de contraseña re-emite la sesión).
@Module({
  imports: [JwtAuthModule, StorageModule, AuthModule],
  // DX-137: «Mi perfil › Sesiones».
  controllers: [MeController, MyMfaController, MySessionsController],
  providers: [
    GetMyProfileUseCase,
    UpdateMyNameUseCase,
    ChangeMyPasswordUseCase,
    SetMyAvatarUseCase,
    RemoveMyAvatarUseCase,
    PasswordService,
    TokenService,
    { provide: USER_PROFILE_REPOSITORY, useClass: PrismaUserProfileRepository },
    // DX-574: clave de los borradores cifrados en el dispositivo.
    GetDeviceDraftKeyUseCase,
    { provide: DRAFT_KEY_GATE, useClass: PrismaDraftKeyGate },
    // SEC-012: el avatar se re-codifica con el mismo códec que el logo.
    { provide: LOGO_IMAGE_CODEC, useClass: SharpLogoImageCodec },
  ],
})
export class MeModule {}
