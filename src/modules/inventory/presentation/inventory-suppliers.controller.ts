import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import { Roles } from '../../auth/presentation/guards/roles.decorator';
import {
  INVENTORY_READ_ROLES,
  INVENTORY_ROLES,
} from '../../auth/presentation/guards/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  requireAuditRequestContext,
  type AuditableRequest,
} from '../../audit/presentation/audit-request-context';
import { InventorySuppliersUseCase } from '../application/use-cases/inventory-suppliers.use-cases';
import type { InventorySupplier } from '../domain/entities/inventory-supplier.entity';
import {
  CreateInventorySupplierDto,
  InventorySupplierDto,
  UpdateInventorySupplierDto,
} from './dto/inventory-supplier.dto';

/**
 * DX-078: proveedores de la clínica. Los gestiona quien gestiona el stock
 * (ADMIN/ASSISTANT); RECEPTION los consulta. Cada escritura deja su evento
 * INVENTORY_SUPPLIER (sin el contacto ni las notas, que van solo por nombre).
 */
@ApiTags('inventory')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...INVENTORY_ROLES)
@Controller('inventory/suppliers')
export class InventorySuppliersController {
  constructor(
    private readonly suppliers: InventorySuppliersUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get()
  @Roles(...INVENTORY_READ_ROLES)
  @ApiOkResponse({ type: [InventorySupplierDto] })
  list(): Promise<InventorySupplier[]> {
    return this.suppliers.list();
  }

  @Post()
  @ApiCreatedResponse({ type: InventorySupplierDto })
  create(
    @Body() dto: CreateInventorySupplierDto,
    @Req() req: AuditableRequest,
  ): Promise<InventorySupplier> {
    return this.suppliers.create(
      { name: dto.name, contact: dto.contact, notes: dto.notes },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Patch(':id')
  @ApiOkResponse({ type: InventorySupplierDto })
  @ApiBadRequestResponse({ description: 'Id que no es UUID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateInventorySupplierDto,
    @Req() req: AuditableRequest,
  ): Promise<InventorySupplier> {
    return this.suppliers.update(
      id,
      { name: dto.name, contact: dto.contact, notes: dto.notes },
      requireAuditRequestContext(req, this.tenantContext),
    );
  }

  @Delete(':id')
  @ApiOkResponse({ description: 'Proveedor dado de baja (borrado blando)' })
  @ApiBadRequestResponse({ description: 'Id que no es UUID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuditableRequest,
  ): Promise<void> {
    return this.suppliers.remove(
      id,
      requireAuditRequestContext(req, this.tenantContext),
    );
  }
}
