import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import {
  Roles,
  RolesDeniedMessage,
} from '../../auth/presentation/guards/roles.decorator';
import {
  STERILIZATION_ADMIN_ROLES,
  STERILIZATION_ROLES,
} from '../../auth/presentation/guards/clinic-role-sets';
import { Audit } from '../../audit/presentation/audit.decorator';
import { requireAuditRequestContext } from '../../audit/presentation/audit-request-context';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { TenantAuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';
import { contentDispositionHeader } from '../../../shared/storage/file-storage.port';
import { requireLocationFormat } from '../../../shared/locations/location-regional';
import {
  SterilizationUseCases,
  type AffectedView,
  type LoadList,
  type LoadView,
  type PackageUseView,
  type SterilizerView,
} from '../application/sterilization.use-cases';
import {
  sterilizationCsv,
  sterilizationFileName,
  sterilizationPdfModel,
} from '../application/sterilization-export';
import {
  STERILIZATION_PDF_RENDERER,
  type SterilizationPdfRenderer,
} from '../infrastructure/sterilization-pdf.renderer';
import { STERILIZATION_MESSAGES } from '../domain/sterilization-rules';
import {
  AffectedDto,
  BiologicalResultDto,
  CreateLoadDto,
  CreateSterilizerDto,
  LoadDto,
  LoadExportQueryDto,
  LoadListDto,
  LoadListQueryDto,
  PackageUseDto,
  PackageUseListDto,
  PackageUsesQueryDto,
  RegisterPackageUseDto,
  RejectLoadDto,
  SterilizationSettingsDto,
  SterilizerDto,
  SterilizerListQueryDto,
  UpdateSterilizationSettingsDto,
  UpdateSterilizerDto,
} from './dto/sterilization.dto';

/** 403 en español para RECEPTION (la web lo enseña tal cual). */
export const STERILIZATION_FORBIDDEN_MESSAGE =
  'El libro de esterilización es del personal clínico.';
export const STERILIZATION_ADMIN_FORBIDDEN_MESSAGE =
  'Solo administración gestiona los autoclaves, la frecuencia del indicador biológico y la lista de afectados.';

const LOCATION_FORBIDDEN =
  'Rol sin acceso o sede fuera de las del usuario (DX-089, code LOCATION_NOT_ALLOWED)';
const LOAD_NOT_FOUND = `${STERILIZATION_MESSAGES.loadNotFound} (code LOAD_NOT_FOUND)`;
const PDF_SCHEMA = { type: 'string', format: 'binary' } as const;

/**
 * Libro de esterilización por autoclave (DX-192): autoclaves por sede,
 * cargas con sus controles (cuarentena → liberada / rechazada), indicador
 * biológico, paquetes usados en las citas, la lista de afectados por un
 * biológico positivo (solo ADMIN, auditada) y la exportación del libro.
 */
@ApiTags('sterilization')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...STERILIZATION_ROLES)
@RolesDeniedMessage(STERILIZATION_FORBIDDEN_MESSAGE)
@Controller('sterilization')
export class SterilizationController {
  constructor(
    private readonly sterilization: SterilizationUseCases,
    private readonly tenantContext: TenantContextService,
    @Inject(STERILIZATION_PDF_RENDERER)
    private readonly pdf: SterilizationPdfRenderer,
  ) {}

  // --- Ajuste ------------------------------------------------------------------

  @Get('settings')
  @ApiOperation({
    summary: 'Frecuencia mínima del indicador biológico',
    description:
      'Días (1–30, 7 de fábrica) que una sede puede pasar sin un biológico NEGATIVO antes del aviso del libro.',
  })
  @ApiOkResponse({ type: SterilizationSettingsDto })
  @ApiForbiddenResponse({ description: STERILIZATION_FORBIDDEN_MESSAGE })
  getSettings(): Promise<SterilizationSettingsDto> {
    return this.sterilization.getSettings();
  }

  @Put('settings')
  @Roles(...STERILIZATION_ADMIN_ROLES)
  @RolesDeniedMessage(STERILIZATION_ADMIN_FORBIDDEN_MESSAGE)
  @ApiOperation({
    summary: 'Cambiar la frecuencia mínima del indicador biológico (ADMIN)',
    description:
      'Deja un `audit_event` UPDATE CLINIC_SETTINGS (STERILIZATION_SETTINGS, antes y después).',
  })
  @ApiOkResponse({ type: SterilizationSettingsDto })
  @ApiBadRequestResponse({ description: STERILIZATION_MESSAGES.biMaxDays })
  @ApiForbiddenResponse({ description: STERILIZATION_ADMIN_FORBIDDEN_MESSAGE })
  updateSettings(
    @Body() dto: UpdateSterilizationSettingsDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<SterilizationSettingsDto> {
    return this.sterilization.updateSettings(
      dto.biologicalIndicatorMaxDays,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  // --- Autoclaves ------------------------------------------------------------

  @Get('sterilizers')
  @ApiOperation({
    summary: 'Autoclaves de las sedes',
    description:
      'Por sede y número (A1, A2…). Solo los activos salvo `includeInactive`.',
  })
  @ApiOkResponse({ type: [SterilizerDto] })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  listSterilizers(
    @Query() query: SterilizerListQueryDto,
  ): Promise<SterilizerView[]> {
    return this.sterilization.listSterilizers(query);
  }

  @Post('sterilizers')
  @Roles(...STERILIZATION_ADMIN_ROLES)
  @RolesDeniedMessage(STERILIZATION_ADMIN_FORBIDDEN_MESSAGE)
  @ApiOperation({
    summary: 'Nuevo autoclave (ADMIN)',
    description:
      'Toma el siguiente número de la sede (A<n>, fijo). `nextLoadNumber` continúa la numeración del papel. Deja un `audit_event` CREATE STERILIZER (STERILIZER_CREATED).',
  })
  @ApiCreatedResponse({ type: SterilizerDto })
  @ApiBadRequestResponse({
    description:
      'Nombre vacío o largo, textos con saltos de línea o número inválido',
  })
  @ApiForbiddenResponse({ description: STERILIZATION_ADMIN_FORBIDDEN_MESSAGE })
  @ApiConflictResponse({
    description: `${STERILIZATION_MESSAGES.sterilizerLimit} (code STERILIZER_LIMIT)`,
  })
  createSterilizer(
    @Body() dto: CreateSterilizerDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<SterilizerView> {
    return this.sterilization.createSterilizer(
      dto,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Patch('sterilizers/:id')
  @Roles(...STERILIZATION_ADMIN_ROLES)
  @RolesDeniedMessage(STERILIZATION_ADMIN_FORBIDDEN_MESSAGE)
  @ApiOperation({
    summary: 'Editar, desactivar o reactivar un autoclave (ADMIN)',
    description:
      'La sede y el número no cambian. `nextLoadNumber` solo sube. Deja un `audit_event` UPDATE STERILIZER (STERILIZER_UPDATED / _DEACTIVATED / _REACTIVATED, antes y después).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SterilizerDto })
  @ApiBadRequestResponse({
    description: 'Nada que cambiar o valores inválidos',
  })
  @ApiForbiddenResponse({ description: STERILIZATION_ADMIN_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({
    description: `${STERILIZATION_MESSAGES.sterilizerNotFound} (code STERILIZER_NOT_FOUND)`,
  })
  updateSterilizer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSterilizerDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<SterilizerView> {
    return this.sterilization.updateSterilizer(
      id,
      dto,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  // --- Cargas ----------------------------------------------------------------

  @Get('loads')
  @ApiOperation({
    summary: 'Libro de esterilización',
    description:
      'Cargas de la sede (o de las sedes del usuario), lo último primero, con filtros por día del ciclo (zona de la sede), autoclave y estado. `biWarnings`: el aviso de frecuencia del biológico por sede. Sin datos de pacientes (sin auditoría de lectura).',
  })
  @ApiOkResponse({ type: LoadListDto })
  @ApiBadRequestResponse({
    description: 'Filtros, fechas o paginación inválidos',
  })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  listLoads(@Query() query: LoadListQueryDto): Promise<LoadList> {
    return this.sterilization.listLoads(query);
  }

  // Antes de `loads/:id`: si no, «export» llegaría como id (400 del UUID).
  @Audit({
    action: 'EXPORT',
    resource: 'STERILIZATION_LOAD',
    reason: 'STERILIZATION_LOG_EXPORTED',
  })
  @Get('loads/export')
  @ApiOperation({
    summary: 'Exportar el libro (CSV o PDF) para una inspección',
    description:
      'Una sede (`locationId` o la sede activa) y un rango de días (como mucho 400), en orden cronológico, con TODOS los campos de cada carga. CSV: UTF-8 con BOM, celdas protegidas contra fórmulas. PDF: A4 apaisado con el formato regional de la sede y el aviso de frecuencia. Deja un `audit_event` EXPORT STERILIZATION_LOAD (STERILIZATION_LOG_EXPORTED).',
  })
  @ApiProduces('text/csv', 'application/pdf')
  @ApiOkResponse({
    description: 'El fichero (attachment).',
    content: {
      'text/csv': { schema: { type: 'string' } },
      'application/pdf': { schema: PDF_SCHEMA },
    },
  })
  @ApiBadRequestResponse({
    description:
      'Formato o fechas inválidos, sin sede (code LOCATION_REQUIRED) o más de 5000 cargas',
  })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiConflictResponse({
    description:
      'PDF: la sede no tiene formato regional y reloj (LOCATION_LOCALE_REQUIRED)',
  })
  async exportLoads(
    @Query() query: LoadExportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const data = await this.sterilization.exportRows(query);
    res.set('Cache-Control', 'private, no-store');
    if (query.format === 'csv') {
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set(
        'Content-Disposition',
        contentDispositionHeader({
          disposition: 'attachment',
          filename: sterilizationFileName(data, 'csv'),
        }),
      );
      return new StreamableFile(Buffer.from(sterilizationCsv(data), 'utf8'));
    }
    const fmt = requireLocationFormat(data.location);
    const pdf = await this.pdf.render(sterilizationPdfModel(data, fmt));
    res.set('Content-Type', 'application/pdf');
    res.set(
      'Content-Disposition',
      contentDispositionHeader({
        disposition: 'attachment',
        filename: sterilizationFileName(data, 'pdf'),
      }),
    );
    return new StreamableFile(pdf);
  }

  @Get('loads/by-code/:code')
  @ApiOperation({
    summary: 'Buscar una carga por el código de su etiqueta',
    description:
      'Código escrito o escaneado (`S1-A1-125`, sin distinguir mayúsculas). Solo en las sedes que ve la petición (la activa o las permitidas): un código de otra sede o de otra clínica es 404, como uno que no existe.',
  })
  @ApiParam({ name: 'code', example: 'S1-A1-125' })
  @ApiOkResponse({ type: LoadDto })
  @ApiBadRequestResponse({
    description: `${STERILIZATION_MESSAGES.codeInvalid} (code STERILIZATION_CODE_INVALID)`,
  })
  @ApiNotFoundResponse({
    description: `${STERILIZATION_MESSAGES.codeNotFound} (code LOAD_NOT_FOUND)`,
  })
  @ApiForbiddenResponse({ description: STERILIZATION_FORBIDDEN_MESSAGE })
  byCode(@Param('code') code: string): Promise<LoadView> {
    return this.sterilization.getLoadByCode(code);
  }

  @Post('loads')
  @ApiOperation({
    summary: 'Registrar una carga',
    description:
      'Numera sola (siguiente del autoclave, sin carreras). Nace en QUARANTINE; con parámetros físicos o indicador químico FAIL queda REJECTED con el motivo. Vencimiento por defecto: día del ciclo + 30. Deja un `audit_event` CREATE STERILIZATION_LOAD (STERILIZATION_LOAD_CREATED).',
  })
  @ApiCreatedResponse({ type: LoadDto })
  @ApiBadRequestResponse({
    description:
      'Campos inválidos, hora en el futuro o vencimiento fuera de rango',
  })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({
    description: `${STERILIZATION_MESSAGES.sterilizerNotFound} (code STERILIZER_NOT_FOUND)`,
  })
  @ApiConflictResponse({
    description: `${STERILIZATION_MESSAGES.sterilizerInactive} (code STERILIZER_INACTIVE)`,
  })
  createLoad(
    @Body() dto: CreateLoadDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<LoadView> {
    return this.sterilization.createLoad(
      dto,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Get('loads/:id')
  @ApiOperation({ summary: 'Una carga del libro' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: LoadDto })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: LOAD_NOT_FOUND })
  getLoad(@Param('id', ParseUUIDPipe) id: string): Promise<LoadView> {
    return this.sterilization.getLoad(id);
  }

  @Post('loads/:id/release')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Liberar una carga',
    description:
      'Solo en QUARANTINE, con físico y químico OK y, con implantables, con biológico NEGATIVE. Deja un `audit_event` UPDATE STERILIZATION_LOAD (STERILIZATION_LOAD_RELEASED).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: LoadDto })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: LOAD_NOT_FOUND })
  @ApiConflictResponse({
    description:
      'LOAD_ALREADY_DECIDED, LOAD_PHYSICAL_FAILED, LOAD_CHEMICAL_FAILED, LOAD_BI_POSITIVE o LOAD_IMPLANTS_NEED_NEGATIVE_BI (con su mensaje)',
  })
  release(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<LoadView> {
    return this.sterilization.release(
      id,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Post('loads/:id/reject')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Rechazar una carga en cuarentena',
    description:
      'Con motivo. Deja un `audit_event` UPDATE STERILIZATION_LOAD (STERILIZATION_LOAD_REJECTED).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: LoadDto })
  @ApiBadRequestResponse({
    description: STERILIZATION_MESSAGES.rejectionReason,
  })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: LOAD_NOT_FOUND })
  @ApiConflictResponse({
    description: `${STERILIZATION_MESSAGES.alreadyDecided} (code LOAD_ALREADY_DECIDED)`,
  })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectLoadDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<LoadView> {
    return this.sterilization.reject(
      id,
      dto.reason,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Post('loads/:id/biological-result')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Anotar (o corregir) la lectura del indicador biológico',
    description:
      'También en una carga liberada o rechazada: es un evento nuevo, no una edición. POSITIVE rechaza la carga (también la liberada). Corregir una lectura exige `correctionReason`. Deja un `audit_event` UPDATE STERILIZATION_LOAD (STERILIZATION_BI_RECORDED o STERILIZATION_BI_CORRECTED, con el antes y el después).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: LoadDto })
  @ApiBadRequestResponse({
    description: `${STERILIZATION_MESSAGES.correctionReasonRequired} (code LOAD_BI_CORRECTION_REASON_REQUIRED)`,
  })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({ description: LOAD_NOT_FOUND })
  @ApiConflictResponse({
    description: `${STERILIZATION_MESSAGES.biSame} (code LOAD_BI_ALREADY_RECORDED)`,
  })
  biologicalResult(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BiologicalResultDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<LoadView> {
    return this.sterilization.recordBiologicalResult(
      id,
      dto,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Get('loads/:id/affected')
  @Roles(...STERILIZATION_ADMIN_ROLES)
  @RolesDeniedMessage(STERILIZATION_ADMIN_FORBIDDEN_MESSAGE)
  @ApiOperation({
    summary: 'Afectados por un biológico positivo (ADMIN)',
    description:
      'Citas y pacientes con paquetes de esta carga y de las del mismo autoclave desde el último biológico NEGATIVO hasta el siguiente (sin él, hasta hoy). Incluye pacientes archivados. Cada lectura deja un `audit_event` VIEW STERILIZATION_LOAD (STERILIZATION_AFFECTED_LIST) por paciente.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: AffectedDto })
  @ApiForbiddenResponse({ description: STERILIZATION_ADMIN_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({ description: LOAD_NOT_FOUND })
  @ApiConflictResponse({
    description: `${STERILIZATION_MESSAGES.notPositive} (code LOAD_BI_NOT_POSITIVE)`,
  })
  affected(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<AffectedView> {
    return this.sterilization.affected(
      id,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  // --- Paquetes usados ---------------------------------------------------------

  @Post('uses')
  @ApiOperation({
    summary: 'Anotar un paquete usado en una cita',
    description:
      'Por el código de la etiqueta (escrito o escaneado), de una carga LIBERADA y sin vencer de la sede de la cita. Queda en la historia clínica de la visita (no se edita ni se borra). Deja un `audit_event` CREATE STERILIZATION_LOAD (STERILIZATION_PACKAGE_USED, con el paciente).',
  })
  @ApiCreatedResponse({ type: PackageUseDto })
  @ApiBadRequestResponse({
    description: `${STERILIZATION_MESSAGES.codeInvalid} (code STERILIZATION_CODE_INVALID)`,
  })
  @ApiForbiddenResponse({ description: LOCATION_FORBIDDEN })
  @ApiNotFoundResponse({
    description:
      'La cita no existe (APPOINTMENT_NOT_FOUND) o el código no es de una carga de la sede de la cita (LOAD_NOT_FOUND)',
  })
  @ApiConflictResponse({
    description:
      'LOAD_IN_QUARANTINE, LOAD_REJECTED, LOAD_EXPIRED o APPOINTMENT_NOT_USABLE (cita cancelada o no asistida)',
  })
  registerUse(
    @Body() dto: RegisterPackageUseDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<PackageUseView> {
    return this.sterilization.registerUse(
      dto,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Get('uses')
  @ApiOperation({
    summary: 'Paquetes usados en una cita o en un paciente',
    description:
      'Para «Paquetes usados» de la cita y la ficha («Paquete de la carga 125 (dd/mm, liberada)»): nº y fecha de la carga y su estado ACTUAL. `appointmentId` o `patientId`. Deja un `audit_event` VIEW STERILIZATION_LOAD (STERILIZATION_PACKAGES_VIEWED, con el paciente).',
  })
  @ApiOkResponse({ type: PackageUseListDto })
  @ApiBadRequestResponse({ description: 'Sin cita ni paciente' })
  @ApiForbiddenResponse({ description: STERILIZATION_FORBIDDEN_MESSAGE })
  @ApiNotFoundResponse({
    description: 'Cita o paciente no encontrados en esta clínica',
  })
  listUses(
    @Query() query: PackageUsesQueryDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<{ items: PackageUseView[] }> {
    return this.sterilization.listUses(
      query,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}
