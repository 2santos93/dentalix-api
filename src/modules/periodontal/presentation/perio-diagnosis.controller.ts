import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import { Roles } from '../../../shared/auth/roles.decorator';
import { CLINICAL_ROLES } from '../../../shared/auth/clinic-role-sets';
import { CurrentUser } from '../../../shared/auth/current-user.decorator';
import type { JwtPayload } from '../../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { Audit } from '../../audit';
import {
  ConfirmPerioDiagnosisUseCase,
  GetPerioDiagnosisUseCase,
} from '../application/use-cases/perio-diagnosis.use-cases';
import type { PerioDiagnosisView } from '../domain/entities/perio-diagnosis.entity';
import {
  ConfirmPerioDiagnosisDto,
  PerioDiagnosisDto,
  PerioDiagnosisSuggestionQueryDto,
} from './dto/perio-diagnosis.dto';

const NOT_FOUND = 'Paciente o examen no encontrado en esta clínica';
const DRAFT = 'El examen sigue en borrador';

/**
 * DX-573: diagnóstico periodontal asistido (clasificación de 2018) de un
 * examen FINAL. Lo sugerido es una ayuda: solo se guarda lo que el profesional
 * confirma, y cambiarlo es una adenda.
 */
@ApiTags('perio-exams')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...CLINICAL_ROLES)
@ApiParam({ name: 'patientId', format: 'uuid' })
@ApiForbiddenResponse({ description: 'Rol sin acceso clínico (recepción)' })
@Controller('patients/:patientId/perio-exams/:id/diagnosis')
export class PerioDiagnosisController {
  constructor(
    private readonly getDiagnosis: GetPerioDiagnosisUseCase,
    private readonly confirmDiagnosis: ConfirmPerioDiagnosisUseCase,
  ) {}

  @Audit({
    action: 'VIEW',
    resource: 'PERIO_EXAM',
    resourceId: { param: 'id' },
    patient: { param: 'patientId' },
    reason: 'PERIO_DIAGNOSIS',
  })
  @Get()
  @ApiOperation({
    summary: 'Diagnóstico confirmado del examen y sugerencia (DX-573)',
  })
  @ApiOkResponse({ type: PerioDiagnosisDto })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiConflictResponse({ description: DRAFT })
  get(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PerioDiagnosisView> {
    return this.getDiagnosis.execute(patientId, id);
  }

  // POST y no GET: las respuestas son datos de salud y no van en la URL.
  @Audit({
    action: 'VIEW',
    resource: 'PERIO_EXAM',
    resourceId: { param: 'id' },
    patient: { param: 'patientId' },
    reason: 'PERIO_DIAGNOSIS',
  })
  @Post('suggestion')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Recalcula la sugerencia con esos datos, sin guardar (DX-573)',
  })
  @ApiOkResponse({ type: PerioDiagnosisDto })
  @ApiBadRequestResponse({ description: 'Datos de entrada no válidos' })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiConflictResponse({ description: DRAFT })
  suggestion(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PerioDiagnosisSuggestionQueryDto,
  ): Promise<PerioDiagnosisView> {
    return this.getDiagnosis.execute(patientId, id, { ...dto.inputs });
  }

  @Audit({
    action: 'UPDATE',
    resource: 'PERIO_EXAM',
    resourceId: { param: 'id' },
    patient: { param: 'patientId' },
    reason: 'PERIO_DIAGNOSIS',
  })
  @Post()
  @ApiOperation({
    summary: 'Confirma el diagnóstico o lo cambia con una adenda (DX-573)',
  })
  @ApiCreatedResponse({ type: PerioDiagnosisDto })
  @ApiBadRequestResponse({
    description: 'Datos no válidos o falta el motivo de la adenda',
  })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiConflictResponse({
    description: `${DRAFT}, u otra persona guardó antes otra versión`,
  })
  confirm(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmPerioDiagnosisDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<PerioDiagnosisView> {
    return this.confirmDiagnosis.execute(
      patientId,
      id,
      {
        condition: dto.condition,
        stage: dto.stage,
        extent: dto.extent,
        grade: dto.grade,
        inputs: { ...dto.inputs },
        expectedVersion: dto.expectedVersion,
        reason: dto.reason ?? null,
      },
      user.sub,
    );
  }
}
