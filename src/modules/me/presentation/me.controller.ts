import { UserSessionsService } from '../../auth/application/user-sessions.service';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Patch,
  Post,
  Req,
  Res,
  UploadedFile,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { UPLOAD_TEMP_DIR } from '../../../shared/storage/local-file';
import { STORAGE_UNAVAILABLE_MESSAGE } from '../../../shared/storage/storage-errors';
import {
  UPLOAD_BUSY_MESSAGE,
  UploadSlotGuard,
  UploadSlotInterceptor,
} from '../../../shared/storage/upload-slots';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import {
  type JwtPayload,
  type TenantJwtPayload,
  isTenantPayload,
} from '../../../shared/crypto/token.service';
import { GetMyProfileUseCase } from '../application/use-cases/get-my-profile.use-case';
import { UpdateMyNameUseCase } from '../application/use-cases/update-my-name.use-case';
import { ChangeMyPasswordUseCase } from '../application/use-cases/change-my-password.use-case';
import { SetMyAvatarUseCase } from '../application/use-cases/set-my-avatar.use-case';
import { RemoveMyAvatarUseCase } from '../application/use-cases/remove-my-avatar.use-case';
import { UpdateNameDto } from './dto/update-name.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { MyProfileDto } from './dto/my-profile.dto';
import { AvatarResponseDto } from './dto/avatar-response.dto';
import { AuthTokensDto } from '../../auth/presentation/dto/auth-tokens.dto';
import { MyProfile } from '../domain/entities/my-profile.entity';
import type { AuditRequestMeta } from '../../audit/domain/audit-request-context';
import { currentRequestId } from '../../../shared/observability/request-context';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { resolveActiveLocationId } from '../../../shared/tenancy/active-location';
import { RateLimit } from '../../../shared/security/rate-limit.decorator';
import {
  DeliveredSession,
  SessionCookieService,
} from '../../auth/presentation/session-cookie.service';
import { GetDeviceDraftKeyUseCase } from '../application/use-cases/get-device-draft-key.use-case';
import { DraftKeyDto } from './dto/draft-key.dto';
import type { AuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';
import { CurrentUser } from '../../../shared/auth/current-user.decorator';

/**
 * `/me` describe el perfil DENTRO de una clínica (tenant + rol), y este
 * controlador solo pasa por `JwtAuthGuard` — no por `TenantContextInterceptor`,
 * que es quien normalmente descarta un token de plataforma. Así que aquí se
 * descarta a mano: un superadmin con token de plataforma no tiene clínica
 * activa y no puede resolver este endpoint.
 */
function tenantUserOrThrow(user: JwtPayload): TenantJwtPayload {
  if (!isTenantPayload(user)) {
    throw new UnauthorizedException(
      'Esta acción requiere una sesión de clínica.',
    );
  }
  return user;
}

/** DX-359: desde dónde llega la petición, para su evento de auditoría. */
function requestMeta(req: AuthenticatedHttpRequest): AuditRequestMeta {
  const userAgent = req.headers['user-agent'];
  return {
    requestId: currentRequestId() ?? null,
    ip: req.ip ?? null,
    userAgent: (Array.isArray(userAgent) ? userAgent[0] : userAgent) ?? null,
  };
}

const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // 2 MB

@ApiTags('me')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('me')
export class MeController {
  constructor(
    private readonly getMyProfile: GetMyProfileUseCase,
    private readonly updateMyName: UpdateMyNameUseCase,
    private readonly changeMyPassword: ChangeMyPasswordUseCase,
    private readonly setMyAvatar: SetMyAvatarUseCase,
    private readonly removeMyAvatar: RemoveMyAvatarUseCase,
    private readonly cookie: SessionCookieService,
    private readonly userSessions: UserSessionsService,
    private readonly prisma: PrismaService,
    private readonly getDeviceDraftKey: GetDeviceDraftKeyUseCase,
  ) {}

  /**
   * DX-574: la clave con la que la web cifra en el dispositivo los borradores
   * de los formularios clínicos. Exige la sesión VIVA en la BD (familia de
   * refresh sin revocar, `tokenVersion` vigente, membresía y clínica activas):
   * ver `GetDeviceDraftKeyUseCase`. Vive solo en la memoria de la pestaña.
   */
  @Get('draft-key')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Clave de los borradores cifrados en el dispositivo (DX-574)',
  })
  @ApiOkResponse({ type: DraftKeyDto })
  @ApiUnauthorizedResponse({
    description:
      'Sin sesión de clínica, o la sesión ya no está viva: revocada o caducada, `tokenVersion` cambiada (contraseña o MFA), membresía retirada o clínica dada de baja',
  })
  @ApiForbiddenResponse({
    description: 'Acceso de soporte (break-glass): sin borradores locales',
  })
  @ApiServiceUnavailableResponse({
    description:
      'El servidor no tiene DEVICE_DRAFT_KEY_SECRET (fuera de producción)',
  })
  draftKey(@CurrentUser() user: JwtPayload): Promise<DraftKeyDto> {
    return this.getDeviceDraftKey.execute(tenantUserOrThrow(user));
  }

  /**
   * DX-359: sede activa del actor para su evento de auditoría, con las mismas
   * reglas que `TenantContextInterceptor` (que `/me` no usa: también sirve a
   * tokens de plataforma). `null` = toda la clínica o sesión de plataforma.
   */
  private async activeLocationId(
    req: AuthenticatedHttpRequest,
  ): Promise<string | null> {
    if (!isTenantPayload(req.user)) return null;
    return (
      (await resolveActiveLocationId(
        this.prisma,
        req.headers,
        req.user.tenantId,
        req.user.loc,
      )) ?? null
    );
  }

  @Get()
  @ApiOkResponse({ type: MyProfileDto })
  async me(
    @Req() req: AuthenticatedHttpRequest,
  ): Promise<MyProfile & { sessionIdleMinutes: number }> {
    const user = tenantUserOrThrow(req.user);
    const profile = await this.getMyProfile.execute({
      userId: user.sub,
      tenantId: user.tenantId,
      role: user.role,
    });
    // DX-137: la web cierra la sesión tras estos minutos sin actividad.
    return {
      ...profile,
      sessionIdleMinutes: await this.userSessions.idleMinutes(user.tenantId),
    };
  }

  // DX-359: la sesión se comprueba ANTES de escribir (un token de plataforma
  // no tiene clínica donde auditar el cambio) y el cambio queda auditado en
  // la clínica de la sesión (OWN_NAME_CHANGED, sin el nombre).
  @Patch()
  @ApiOperation({
    summary: 'Cambia tu nombre',
    description:
      'Solo con sesión de clínica. Queda en su auditoría (OWN_NAME_CHANGED) sin el valor del nombre; sin evento si no cambia.',
  })
  @ApiOkResponse({ type: MyProfileDto })
  @ApiUnauthorizedResponse({ description: 'Sin sesión de clínica' })
  async updateName(
    @Req() req: AuthenticatedHttpRequest,
    @Body() dto: UpdateNameDto,
  ): Promise<MyProfile> {
    const user = tenantUserOrThrow(req.user);
    await this.updateMyName.execute(
      { userId: user.sub, fullName: dto.fullName },
      {
        tenantId: user.tenantId,
        locationId: await this.activeLocationId(req),
        actor: { userId: user.sub, role: user.role },
        ...requestMeta(req),
      },
    );
    return this.getMyProfile.execute({
      userId: user.sub,
      tenantId: user.tenantId,
      role: user.role,
    });
  }

  // Cambiar la contraseña cierra TODAS las sesiones previas (los refresh
  // tokens anteriores dejan de renovar) y devuelve un par nuevo para el
  // cliente que la cambió, que debe sustituir el que tenía (en modo cookie, el
  // refresh nuevo llega en la cookie de sesión — DX-062).
  @Post('password')
  @RateLimit('password')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Cambia tu contraseña y cierra tus demás sesiones',
    description:
      'Queda auditado (PASSWORD_CHANGE): en la clínica de la sesión o, con sesión de plataforma, en platform_audit_events. Solo el hecho: ni la contraseña ni su hash.',
  })
  @ApiOkResponse({ type: AuthTokensDto })
  async changePassword(
    @Req() req: AuthenticatedHttpRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: ChangePasswordDto,
  ): Promise<DeliveredSession> {
    const pair = await this.changeMyPassword.execute(
      {
        session: req.user,
        currentPassword: dto.currentPassword,
        newPassword: dto.newPassword,
        locationId: await this.activeLocationId(req),
      },
      requestMeta(req),
    );
    return this.cookie.deliver(res, pair, this.cookie.wantsCookie(req));
  }

  @Post('avatar')
  @HttpCode(200)
  @ApiOkResponse({ type: AvatarResponseDto })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'PNG, JPEG o WebP de hasta 2 MB',
        },
      },
    },
  })
  @ApiBadRequestResponse({
    description:
      'Falta el fichero, tipo no admitido o el contenido no es la imagen declarada',
  })
  @ApiServiceUnavailableResponse({
    description: `${UPLOAD_BUSY_MESSAGE} / ${STORAGE_UNAVAILABLE_MESSAGE} (con Retry-After)`,
  })
  // DX-259 (OPS-038): semáforo de subidas por réplica y multer a un temporal
  // en disco (lo borra UploadSlotInterceptor al terminar el handler), no a
  // memoria.
  @UseGuards(UploadSlotGuard)
  @UseInterceptors(
    UploadSlotInterceptor,
    FileInterceptor('file', {
      dest: UPLOAD_TEMP_DIR,
      limits: { fileSize: MAX_AVATAR_BYTES, files: 1 },
    }),
  )
  uploadAvatar(
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file: Express.Multer.File | undefined,
  ): Promise<{ avatarUrl: string }> {
    if (!file) {
      throw new BadRequestException('Falta el archivo.');
    }
    return this.setMyAvatar.execute({
      userId: user.sub,
      filePath: file.path,
      contentType: file.mimetype,
    });
  }

  @Delete('avatar')
  @HttpCode(204)
  removeAvatar(@CurrentUser() user: JwtPayload): Promise<void> {
    return this.removeMyAvatar.execute({ userId: user.sub });
  }
}
