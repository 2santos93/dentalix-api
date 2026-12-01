import {
  Controller,
  Get,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import { Roles } from '../../auth/presentation/guards/roles.decorator';
import {
  INVENTORY_COST_ROLES,
  INVENTORY_READ_ROLES,
} from '../../auth/presentation/guards/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import type { AuditableRequest } from '../../audit/presentation/audit-request-context';
import {
  EXPIRING_DEFAULT_DAYS,
  GetStockValuationUseCase,
  GetToOrderUseCase,
  ListExpiringLotsUseCase,
} from '../application/use-cases/inventory-reports.use-cases';
import type {
  ExpiringLotsReport,
  StockValuationReport,
  ToOrderReport,
} from '../domain/inventory-reports';
import {
  ExpiringLotsQueryDto,
  ExpiringLotsResponseDto,
  StockValuationResponseDto,
  ToOrderResponseDto,
} from './dto/inventory-lots.dto';
import { costFor } from './cost-visibility';

/**
 * DX-078: informes del inventario, por sede (cabecera X-Location-Id o las
 * sedes permitidas al usuario) y siempre de la propia clínica (RLS).
 * «Caducan pronto» y «Por pedir» los consulta también RECEPTION; la
 * valoración (dinero) solo el ADMIN.
 */
@ApiTags('inventory')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...INVENTORY_READ_ROLES)
@Controller('inventory')
export class InventoryReportsController {
  constructor(
    private readonly expiring: ListExpiringLotsUseCase,
    private readonly toOrder: GetToOrderUseCase,
    private readonly valuation: GetStockValuationUseCase,
  ) {}

  @Get('expiring')
  @ApiOkResponse({ type: ExpiringLotsResponseDto })
  listExpiring(
    @Query() query: ExpiringLotsQueryDto,
  ): Promise<ExpiringLotsReport> {
    return this.expiring.execute(query.days ?? EXPIRING_DEFAULT_DAYS);
  }

  @Get('to-order')
  @ApiOkResponse({ type: ToOrderResponseDto })
  async getToOrder(@Req() req: AuditableRequest): Promise<ToOrderReport> {
    return costFor(req, await this.toOrder.execute());
  }

  @Get('valuation')
  @Roles(...INVENTORY_COST_ROLES)
  @ApiOkResponse({ type: StockValuationResponseDto })
  getValuation(): Promise<StockValuationReport> {
    return this.valuation.execute();
  }
}
