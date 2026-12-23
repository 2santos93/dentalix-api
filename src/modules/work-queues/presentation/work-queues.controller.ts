import {
  Controller,
  Get,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import { Roles } from '../../../shared/auth/roles.decorator';
import { APPOINTMENT_ROLES } from '../../../shared/auth/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { GetWorkQueuesSummaryUseCase } from '../application/work-queues-summary.use-case';
import type { WorkQueuesSummary } from '../domain/work-queues';
import {
  WorkQueuesSummaryDto,
  WorkQueuesSummaryQueryDto,
} from './dto/work-queues.dto';
import { CurrentUser } from '../../../shared/auth/current-user.decorator';
import type { TenantJwtPayload } from '../../../shared/crypto/token.service';

/**
 * «Mi día» (DX-503): los recuentos de las listas de trabajo del rol. Abierto a
 * los cuatro roles (APPOINTMENT_ROLES: todos tienen al menos una lista); qué
 * listas entran lo decide `WORK_QUEUE_ROLES`, que nunca amplía el `@Roles` de
 * ninguna lista. Solo números: sin pacientes, sin teléfonos, sin @Audit (mismo
 * criterio que GET /closing-queue/count).
 */
@ApiTags('work-queues')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...APPOINTMENT_ROLES)
@Controller('work-queues')
export class WorkQueuesController {
  constructor(private readonly summary: GetWorkQueuesSummaryUseCase) {}

  @Get('summary')
  @ApiOperation({
    summary: 'Recuentos de las listas de trabajo del rol («Mi día»)',
    description:
      'Cada número es el de su lista (closing-queue/count, submissions/summary, pending-follow-up/count, unscheduled/count, waitlist, recall/due/count, receivables/aging/summary, inventory lowStockOnly) con sus filtros por defecto, en la sede activa. ' +
      'ADMIN: todas. DENTIST: pendiente de cerrar (lo suyo) y anamnesis. RECEPTION: pendiente de cerrar (desenlace), presupuestos por seguir, aceptados sin agendar, lista de espera, recall y cartera. ASSISTANT: anamnesis y bajo stock. ' +
      'Una lista que falla sale con `status: ERROR` y `count: null`; las demás llegan igual.',
  })
  @ApiHeader({
    name: 'X-Location-Id',
    required: false,
    description:
      'Sede activa; sin ella, las sedes permitidas al usuario (vista consolidada)',
  })
  @ApiOkResponse({ type: WorkQueuesSummaryDto })
  @ApiBadRequestResponse({ description: 'Una clave de lista desconocida' })
  get(
    @Query() query: WorkQueuesSummaryQueryDto,
    @CurrentUser() user: TenantJwtPayload,
  ): Promise<WorkQueuesSummary> {
    return this.summary.execute(
      { userId: user.sub, role: user.role },
      query.keys,
    );
  }
}
