import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import type { TenantAuthenticatedRequest } from '../../../shared/auth/authenticated-request';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { Audit } from '../../audit/presentation/audit.decorator';
import {
  PATIENT_DOCUMENT_ROLES,
  PHOTO_SERIES_WRITE_ROLES,
} from '../../../shared/auth/clinic-role-sets';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { Roles } from '../../../shared/auth/roles.decorator';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import {
  PhotoSeriesService,
  type PhotoSeriesView,
} from '../application/photo-series.service';
import {
  CreatePhotoSeriesDto,
  LinkPhotoDto,
  PhotoSeriesDto,
  VoidPhotoSeriesDto,
} from './dto/photo-series.dto';
import { CurrentUser } from '../../../shared/auth/current-user.decorator';
import type { TenantJwtPayload } from '../../../shared/crypto/token.service';

const P = { param: 'patientId' } as const;
const NOT_FOUND = 'Paciente, serie, toma o documento no encontrado';

@ApiTags('patient-photo-series')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@ApiParam({ name: 'patientId', format: 'uuid' })
@Controller('patients/:patientId/photo-series')
export class PhotoSeriesController {
  constructor(private readonly series: PhotoSeriesService) {}

  @Audit({
    action: 'VIEW',
    resource: 'PATIENT_PHOTO_SERIES',
    patient: P,
    reason: 'PHOTO_SERIES_LIST',
  })
  @Get()
  @Roles(...PATIENT_DOCUMENT_ROLES)
  @ApiOkResponse({
    type: [PhotoSeriesDto],
    description: 'Más reciente primero; incluye anuladas',
  })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  list(
    @Param('patientId', ParseUUIDPipe) patientId: string,
  ): Promise<PhotoSeriesView[]> {
    return this.series.list(patientId);
  }

  @Audit({
    action: 'CREATE',
    resource: 'PATIENT_PHOTO_SERIES',
    resourceId: { response: 'id' },
    patient: P,
  })
  @Post()
  @Roles(...PHOTO_SERIES_WRITE_ROLES)
  @ApiHeader({
    name: 'X-Location-Id',
    required: false,
    description: 'Sede activa. Sin ella, la sede principal.',
  })
  @ApiCreatedResponse({ type: PhotoSeriesDto })
  @ApiBadRequestResponse({ description: 'Plantilla, fecha o etiqueta' })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  create(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Body() dto: CreatePhotoSeriesDto,
    @CurrentUser() user: TenantJwtPayload,
  ): Promise<PhotoSeriesView> {
    return this.series.create(patientId, dto, user.sub);
  }

  @Audit({
    action: 'UPDATE',
    resource: 'PATIENT_PHOTO_SERIES',
    resourceId: { param: 'id' },
    patient: P,
    reason: 'PHOTO_SLOT_SET',
  })
  @Put(':id/slots/:position')
  @Roles(...PHOTO_SERIES_WRITE_ROLES)
  @ApiOperation({
    summary: 'Poner (o reemplazar) la foto de una toma',
    description:
      'La foto se sube antes como documento «Foto» del paciente (`/documents`). Reemplazar conserva el documento anterior y quién y cuándo lo sustituyó. Repetir la misma foto en la misma toma no cambia nada.',
  })
  @ApiParam({ name: 'position', type: Number, example: 1 })
  @ApiOkResponse({ type: PhotoSeriesDto })
  @ApiBadRequestResponse({ description: 'El documento no es una foto' })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiConflictResponse({
    description: 'Serie o foto anulada, o la foto ya ocupa otra toma',
  })
  async linkPhoto(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('position', ParseIntPipe) position: number,
    @Body() dto: LinkPhotoDto,
    @Req() req: TenantAuthenticatedRequest & { skipAudit?: boolean },
  ): Promise<PhotoSeriesView> {
    const { view, changed } = await this.series.linkPhoto(
      patientId,
      id,
      position,
      dto.documentId,
      req.user.sub,
    );
    if (!changed) req.skipAudit = true;
    return view;
  }

  @Audit({
    action: 'VOID',
    resource: 'PATIENT_PHOTO_SERIES',
    resourceId: { param: 'id' },
    patient: P,
  })
  @Post(':id/void')
  @HttpCode(200)
  @Roles(...PHOTO_SERIES_WRITE_ROLES)
  @ApiOperation({ summary: 'Anular la serie; sus fotos siguen en la ficha' })
  @ApiOkResponse({ type: PhotoSeriesDto })
  @ApiBadRequestResponse({ description: 'Motivo vacío o demasiado corto' })
  @ApiForbiddenResponse({ description: 'Ni quien la creó ni un ADMIN' })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiConflictResponse({ description: 'La serie ya está anulada' })
  void(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidPhotoSeriesDto,
    @CurrentUser() user: TenantJwtPayload,
  ): Promise<PhotoSeriesView> {
    return this.series.void(patientId, id, dto.reason, {
      userId: user.sub,
      role: user.role,
    });
  }
}
