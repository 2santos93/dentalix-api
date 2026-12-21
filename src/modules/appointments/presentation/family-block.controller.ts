import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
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
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { AuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';
import { RateLimit } from '../../../shared/security/rate-limit.decorator';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { requireAuditRequestContext } from '../../audit/presentation/audit-request-context';
import { APPOINTMENT_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { Roles } from '../../auth/presentation/guards/roles.decorator';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import {
  FamilyBlockUseCase,
  type CreatedFamilyBlock,
  type FamilyBlockSearchView,
} from '../application/use-cases/family-block.use-case';
import type { FamilyMember } from '../domain/ports/family-block-repository.port';
import {
  ConfirmFamilyBlockDto,
  CreatedFamilyBlockDto,
  FamilyBlockConflictDto,
  FamilyBlockOpeningsDto,
  FamilyMemberDto,
  FamilyMembersQueryDto,
  SearchFamilyBlockDto,
} from './dto/family-block.dto';

const INVALID_DESCRIPTION =
  'Datos inválidos, menos de 2 o más de 6 citas, un paciente repetido, alguno fuera del grupo familiar o un tipo de cita desactivado';
const NOT_FOUND_DESCRIPTION =
  'Cita de partida, paciente, profesional o sillón de otra clínica';

/**
 * DX-563: citas del grupo familiar en un paso. Quien agenda. Buscar y crear
 * comparten balde con las series: el mismo coste por petición.
 */
@ApiTags('appointments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...APPOINTMENT_ROLES)
@Controller('appointments/family-block')
export class FamilyBlockController {
  constructor(
    private readonly blocks: FamilyBlockUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get('members')
  @ApiOkResponse({
    type: [FamilyMemberDto],
    description:
      '«Agendar también a…»: los demás miembros vivos del grupo familiar del paciente (sus responsables con ficha y los pacientes a cargo), con su próxima cita o su recall vencido. Vacío si no tiene.',
  })
  @ApiNotFoundResponse({ description: 'Paciente de otra clínica' })
  members(@Query() query: FamilyMembersQueryDto): Promise<FamilyMember[]> {
    return this.blocks.members(query.patientId);
  }

  @Post()
  @RateLimit('appointment-series')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    type: FamilyBlockOpeningsDto,
    description:
      'Huecos del mismo día para toda la familia, con el motor de «Buscar hueco»: seguidos con un profesional, o a la vez con varios. No escribe nada. Sede: la de la cita de partida o la de X-Location-Id.',
  })
  @ApiBadRequestResponse({ description: INVALID_DESCRIPTION })
  @ApiForbiddenResponse({ description: 'Sede no permitida al usuario' })
  @ApiNotFoundResponse({ description: NOT_FOUND_DESCRIPTION })
  @ApiConflictResponse({ description: 'La cita de partida no está pendiente' })
  search(@Body() dto: SearchFamilyBlockDto): Promise<FamilyBlockSearchView> {
    return this.blocks.search(dto);
  }

  @Post('confirm')
  @RateLimit('appointment-series')
  @ApiCreatedResponse({
    type: CreatedFamilyBlockDto,
    description:
      'Crea las citas en UNA transacción, con las reglas de agendar cada una suelta: todas o ninguna, con el mismo `familyBlockId` (también la cita de partida). Después son independientes: cancelar o mover una no toca las demás. Un `audit_event` por cita (`APPOINTMENT_FAMILY_BLOCK_CREATED`, y `APPOINTMENT_FAMILY_BLOCK_JOINED` en la de partida).',
  })
  @ApiBadRequestResponse({
    description: `${INVALID_DESCRIPTION}, o citas en días distintos`,
  })
  @ApiForbiddenResponse({ description: 'Sede no permitida al usuario' })
  @ApiNotFoundResponse({ description: NOT_FOUND_DESCRIPTION })
  @ApiConflictResponse({
    type: FamilyBlockConflictDto,
    description:
      '`APPOINTMENT_FAMILY_BLOCK_CONFLICT` con las citas que no caben, `APPOINTMENT_FAMILY_BLOCK_STALE` si la cita de partida cambió mientras tanto, o sin código si no está pendiente. No se creó nada.',
  })
  confirm(
    @Body() dto: ConfirmFamilyBlockDto,
    @Req() req: AuthenticatedHttpRequest,
  ): Promise<CreatedFamilyBlock> {
    return this.blocks.confirm(
      {
        anchorAppointmentId: dto.anchorAppointmentId,
        members: dto.members.map((m) => ({ ...m, start: new Date(m.start) })),
      },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}
