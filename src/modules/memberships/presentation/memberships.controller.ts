import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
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
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  MEMBERSHIP_CHARGE_VOID_ROLES,
  MEMBERSHIP_ENROLL_ROLES,
  MEMBERSHIP_PLAN_WRITE_ROLES,
  MEMBERSHIP_READ_ROLES,
  MEMBERSHIP_REPORT_ROLES,
} from '../../../shared/auth/clinic-role-sets';
import type { TenantAuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { Roles } from '../../../shared/auth/roles.decorator';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import { CSV_RESPONSE, sendCsv } from '../../../shared/csv/csv-response';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { parseCivilDate } from '../../../shared/time/civil-day';
import { Audit } from '../../audit';
import { membershipReportCsv } from '../application/membership-report-csv';
import {
  MEMBERSHIP_REPOSITORY,
  type MembershipActor,
  type MembershipPlanView,
  type MembershipRepository,
  type PatientMembershipView,
} from '../domain/membership-repository.port';
import { MEMBERSHIP_MESSAGES } from '../domain/membership-rules';
import {
  EndPatientMembershipDto,
  EnrollPatientMembershipDto,
  ListMembershipPlansQueryDto,
  MembershipPlanDto,
  MembershipReportDto,
  MembershipReportQueryDto,
  PatientMembershipDto,
  SaveMembershipPlanDto,
  VoidMembershipChargeDto,
} from './dto/memberships.dto';

const actorOf = ({
  user,
}: TenantAuthenticatedHttpRequest): MembershipActor => ({
  userId: user.sub,
  role: user.role,
});

function assertDistinctBenefits(dto: SaveMembershipPlanDto): void {
  const ids = dto.benefits.map((b) => b.catalogItemId.toLowerCase());
  if (new Set(ids).size !== ids.length) {
    throw new BadRequestException(MEMBERSHIP_MESSAGES.benefitRepeated);
  }
}

/** Planes de la clínica para pacientes (DX-206). No son un seguro. */
@ApiTags('memberships')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...MEMBERSHIP_ENROLL_ROLES)
@Controller('membership-plans')
export class MembershipPlansController {
  constructor(
    @Inject(MEMBERSHIP_REPOSITORY)
    private readonly memberships: MembershipRepository,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Planes de la clínica, con sus socios de hoy' })
  @ApiOkResponse({ type: [MembershipPlanDto] })
  list(
    @Query() query: ListMembershipPlansQueryDto,
  ): Promise<MembershipPlanView[]> {
    return this.memberships.listPlans(query.includeInactive ?? false);
  }

  @Audit({
    action: 'CREATE',
    resource: 'MEMBERSHIP_PLAN',
    resourceId: { response: 'id' },
  })
  @Post()
  @Roles(...MEMBERSHIP_PLAN_WRITE_ROLES)
  @ApiOperation({ summary: 'Crear un plan' })
  @ApiCreatedResponse({ type: MembershipPlanDto })
  @ApiBadRequestResponse({
    description: 'Datos, moneda o prestaciones no válidos',
  })
  @ApiConflictResponse({ description: MEMBERSHIP_MESSAGES.planNameTaken })
  create(
    @Body() dto: SaveMembershipPlanDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<MembershipPlanView> {
    assertDistinctBenefits(dto);
    return this.memberships.createPlan(planInput(dto), req.user.sub);
  }

  @Audit({
    action: 'UPDATE',
    resource: 'MEMBERSHIP_PLAN',
    resourceId: { param: 'id' },
  })
  @Put(':id')
  @Roles(...MEMBERSHIP_PLAN_WRITE_ROLES)
  @ApiOperation({
    summary: 'Guardar un plan',
    description:
      'Solo afecta a las altas nuevas: cada socio conserva las condiciones con las que entró.',
  })
  @ApiOkResponse({ type: MembershipPlanDto })
  @ApiBadRequestResponse({
    description: 'Datos, moneda o prestaciones no válidos',
  })
  @ApiNotFoundResponse({ description: MEMBERSHIP_MESSAGES.planNotFound })
  @ApiConflictResponse({
    description: `${MEMBERSHIP_MESSAGES.planNameTaken} / ${MEMBERSHIP_MESSAGES.planTermsLocked}`,
  })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveMembershipPlanDto,
  ): Promise<MembershipPlanView> {
    assertDistinctBenefits(dto);
    return this.memberships.updatePlan(id, planInput(dto));
  }
}

/** El plan de un paciente: alta, baja, cuotas y lo que le queda incluido. */
@ApiTags('memberships')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...MEMBERSHIP_READ_ROLES)
@Controller('patients/:patientId/memberships')
export class PatientMembershipsController {
  constructor(
    @Inject(MEMBERSHIP_REPOSITORY)
    private readonly memberships: MembershipRepository,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Altas del paciente, la más reciente primero' })
  @ApiOkResponse({ type: [PatientMembershipDto] })
  @ApiNotFoundResponse({ description: MEMBERSHIP_MESSAGES.patientNotFound })
  list(
    @Param('patientId', ParseUUIDPipe) patientId: string,
  ): Promise<PatientMembershipView[]> {
    return this.memberships.ofPatient(patientId);
  }

  @Audit({
    action: 'CREATE',
    resource: 'PATIENT_MEMBERSHIP',
    resourceId: { response: 'id' },
    patient: { param: 'patientId' },
  })
  @Post()
  @Roles(...MEMBERSHIP_ENROLL_ROLES)
  @ApiOperation({
    summary: 'Dar de alta al paciente en un plan, desde hoy',
    description:
      'En la sede de escritura. Congela las condiciones del plan y crea la cuota de alta, si la hay, y la primera cuota: se cobran con el abono de siempre en `feePlanId`.',
  })
  @ApiCreatedResponse({ type: PatientMembershipDto })
  @ApiNotFoundResponse({ description: 'Paciente o plan no encontrado' })
  @ApiConflictResponse({
    description: `${MEMBERSHIP_MESSAGES.alreadyMember} / ${MEMBERSHIP_MESSAGES.planInactive}`,
  })
  enroll(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Body() dto: EnrollPatientMembershipDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<PatientMembershipView> {
    return this.memberships.enroll(patientId, dto.planId, actorOf(req));
  }

  @Audit({
    action: 'UPDATE',
    resource: 'PATIENT_MEMBERSHIP',
    resourceId: { param: 'membershipId' },
    patient: { param: 'patientId' },
    reason: 'MEMBERSHIP_ENDED',
  })
  @Post(':membershipId/end')
  @HttpCode(200)
  @Roles(...MEMBERSHIP_ENROLL_ROLES)
  @ApiOperation({
    summary: 'Dar de baja, hoy o en una fecha',
    description:
      'Desde ese día no hay cuotas nuevas, prestaciones incluidas ni descuento. Las cuotas ya creadas se siguen debiendo. Antes de la permanencia mínima, solo ADMIN y con motivo.',
  })
  @ApiOkResponse({ type: PatientMembershipDto })
  @ApiBadRequestResponse({
    description: `${MEMBERSHIP_MESSAGES.endPast} / ${MEMBERSHIP_MESSAGES.earlyReason}`,
  })
  @ApiForbiddenResponse({
    description:
      '`MEMBERSHIP_EARLY_END` (con `minimumTermEndsOn`): baja anticipada sin ser ADMIN',
  })
  @ApiNotFoundResponse({ description: MEMBERSHIP_MESSAGES.notFound })
  @ApiConflictResponse({ description: MEMBERSHIP_MESSAGES.ended })
  end(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Body() dto: EndPatientMembershipDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<PatientMembershipView> {
    if (dto.endsOn && !parseCivilDate(dto.endsOn)) {
      throw new BadRequestException('La fecha de baja no es válida.');
    }
    return this.memberships.end(
      patientId,
      membershipId,
      { endsOn: dto.endsOn, reason: dto.reason },
      actorOf(req),
    );
  }

  @Audit({
    action: 'DELETE',
    resource: 'PATIENT_MEMBERSHIP',
    resourceId: { param: 'membershipId' },
    patient: { param: 'patientId' },
    reason: 'MEMBERSHIP_CHARGE_VOIDED',
  })
  @Post(':membershipId/charges/:chargeId/void')
  @HttpCode(200)
  @Roles(...MEMBERSHIP_CHARGE_VOID_ROLES)
  @ApiOperation({ summary: 'Anular una cuota sin abonos, con motivo' })
  @ApiOkResponse({ type: PatientMembershipDto })
  @ApiNotFoundResponse({ description: MEMBERSHIP_MESSAGES.chargeNotFound })
  @ApiConflictResponse({
    description: `${MEMBERSHIP_MESSAGES.chargePaid} / ${MEMBERSHIP_MESSAGES.chargeVoided}`,
  })
  voidCharge(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Param('chargeId', ParseUUIDPipe) chargeId: string,
    @Body() dto: VoidMembershipChargeDto,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<PatientMembershipView> {
    return this.memberships.voidCharge(
      patientId,
      membershipId,
      chargeId,
      dto.reason,
      actorOf(req),
    );
  }
}

/** Informe «Socios», por sede y moneda. Solo cifras, sin pacientes. */
@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...MEMBERSHIP_REPORT_ROLES)
@Controller('reports')
export class MembershipReportController {
  constructor(
    @Inject(MEMBERSHIP_REPOSITORY)
    private readonly memberships: MembershipRepository,
  ) {}

  @Get('memberships')
  @ApiOperation({
    summary: 'Socios: activos, en mora, altas, bajas e ingreso recurrente',
  })
  @ApiOkResponse({ type: MembershipReportDto })
  get(@Query() query: MembershipReportQueryDto): Promise<MembershipReportDto> {
    return this.memberships.report(query.month ?? null);
  }

  @Get('memberships.csv')
  @ApiOperation({ summary: 'Socios en CSV (mismo mes)' })
  @ApiProduces('text/csv')
  @ApiOkResponse(CSV_RESPONSE)
  async csv(
    @Query() query: MembershipReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const report = await this.memberships.report(query.month ?? null);
    sendCsv(res, `socios-${report.month}.csv`);
    return membershipReportCsv(report);
  }
}

const planInput = (dto: SaveMembershipPlanDto) => ({
  name: dto.name,
  currency: dto.currency,
  interval: dto.interval,
  fee: dto.fee,
  signupFee: dto.signupFee,
  minimumTermMonths: dto.minimumTermMonths,
  discountPercent: dto.discountPercent,
  graceDays: dto.graceDays,
  active: dto.active,
  benefits: dto.benefits.map(({ catalogItemId, quantityPerYear }) => ({
    catalogItemId,
    quantityPerYear,
  })),
});
