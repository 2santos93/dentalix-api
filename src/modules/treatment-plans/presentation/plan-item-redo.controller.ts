import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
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
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { ClinicRole } from '@prisma/client';
import type { AuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';
import { isTenantPayload } from '../../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import {
  CLINICAL_IDEMPOTENCY_HEADER,
  CLINICAL_IDEMPOTENCY_REUSED_DESCRIPTION,
  type IdempotencySignals,
} from '../../../shared/validation/idempotent-create';
import { Audit } from '../../audit/presentation/audit.decorator';
import { CLINICAL_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { Roles } from '../../auth/presentation/guards/roles.decorator';
import {
  ROLES_DENIED_DEFAULT_MESSAGE,
  RolesGuard,
} from '../../auth/presentation/guards/roles.guard';
import { DrainAllocationRebalancesInterceptor } from '../../payments/presentation/drain-allocation-rebalances.interceptor';
import {
  GetPlanWarrantiesUseCase,
  RegisterPlanItemRedoUseCase,
  type PlanWarranties,
} from '../application/use-cases/plan-item-redo.use-cases';
import type { TreatmentPlanItem } from '../domain/entities/treatment-plan-item.entity';
import { PlanWarrantiesDto, RegisterRedoDto } from './dto/plan-item-redo.dto';
import { TreatmentPlanItemDto } from './dto/treatment-plan-item.dto';

function actorOf(req: AuthenticatedHttpRequest) {
  if (!isTenantPayload(req.user)) {
    throw new ForbiddenException(ROLES_DENIED_DEFAULT_MESSAGE);
  }
  return { role: req.user.role, userId: req.user.sub };
}

/** DX-217: garantías y retratamientos de los ítems de un plan. */
@ApiTags('treatment-plans')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor, DrainAllocationRebalancesInterceptor)
@Roles(...CLINICAL_ROLES)
@Controller('treatment-plans')
export class PlanItemRedoController {
  constructor(
    private readonly registerRedo: RegisterPlanItemRedoUseCase,
    private readonly planWarranties: GetPlanWarrantiesUseCase,
  ) {}

  @Get(':id/warranties')
  @Roles(
    ClinicRole.ADMIN,
    ClinicRole.DENTIST,
    ClinicRole.ASSISTANT,
    ClinicRole.RECEPTION,
  )
  @Audit({
    action: 'VIEW',
    resource: 'TREATMENT_PLAN',
    resourceId: { param: 'id' },
    patient: { lookup: 'treatmentPlan', param: 'id' },
  })
  @ApiOperation({
    summary: 'Garantía de los ítems realizados y origen de los retratamientos',
  })
  @ApiOkResponse({ type: PlanWarrantiesDto })
  @ApiNotFoundResponse({ description: 'Plan no encontrado en esta clínica' })
  warranties(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedHttpRequest,
  ): Promise<PlanWarranties> {
    return this.planWarranties.execute(id, actorOf(req).role);
  }

  // El `reason` de la auditoría lo pone el handler: REDO_COURTESY si un ADMIN
  // lo dejó sin cobro sin garantía. Ni el motivo ni la nota se auditan.
  @Audit({
    action: 'CREATE',
    resource: 'TREATMENT_PLAN_ITEM',
    resourceId: { response: 'id' },
    patient: { lookup: 'treatmentPlan', param: 'id' },
  })
  @Post(':id/items/:itemId/redo')
  @ApiHeader(CLINICAL_IDEMPOTENCY_HEADER)
  @ApiOperation({
    summary: 'Registrar el retratamiento de un ítem realizado',
    description:
      'Crea un ítem con el mismo procedimiento, diente y superficies. Con la garantía vigente, sin cobro; si no, al precio de hoy (convenio → lista → catálogo). Va al mismo plan o, si sus ítems están congelados, al plan abierto más reciente del paciente en la misma moneda o a uno nuevo en borrador: `planId` dice cuál.',
  })
  @ApiCreatedResponse({ type: TreatmentPlanItemDto })
  @ApiBadRequestResponse({
    description: 'Ítem no realizado, sin nota donde hace falta o sin precio',
  })
  @ApiForbiddenResponse({
    description: 'Rol sin permiso, o `waive` sin garantía y sin ser ADMIN',
  })
  @ApiNotFoundResponse({ description: 'El ítem no es de este plan' })
  @ApiConflictResponse({
    description:
      'Ya tiene un retratamiento, el plan cambió a la vez o la sede no tiene una zona horaria válida',
  })
  @ApiUnprocessableEntityResponse({
    description: `DISCOUNT_REFERENCE_RATE_MISSING: se cobra y el catálogo está en otra moneda sin tasa de hoy. ${CLINICAL_IDEMPOTENCY_REUSED_DESCRIPTION}`,
  })
  async redo(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: RegisterRedoDto,
    @Req() req: AuthenticatedHttpRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<TreatmentPlanItem> {
    const signals: IdempotencySignals = {};
    const { item, courtesy } = await this.registerRedo.execute(
      id,
      itemId,
      { reason: dto.reason, reasonNote: dto.reasonNote, waive: dto.waive },
      actorOf(req),
      { idempotencyKey, signals },
    );
    if (signals.replayed) req.skipAudit = true;
    req.auditMetadata = { reason: courtesy ? 'REDO_COURTESY' : 'REDO' };
    return item;
  }
}
