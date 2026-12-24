import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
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
import { CreateInventoryItemDto } from './dto/create-inventory-item.dto';
import { UpdateInventoryItemDto } from './dto/update-inventory-item.dto';
import { RecordInventoryMovementDto } from './dto/record-inventory-movement.dto';
import { ListInventoryItemsQueryDto } from './dto/list-inventory-items-query.dto';
import { ListInventoryItemsResponseDto } from './dto/list-inventory-items-response.dto';
import { InventoryItemDto } from './dto/inventory-item.dto';
import {
  InventoryMovementDto,
  RecordedInventoryMovementDto,
} from './dto/inventory-movement.dto';
import {
  InventoryLotDto,
  ListInventoryLotsQueryDto,
} from './dto/inventory-lots.dto';
import { ListInventoryLotsUseCase } from '../application/use-cases/inventory-reports.use-cases';
import type { InventoryLot } from '../domain/entities/inventory-lot.entity';
import { costFor } from './cost-visibility';
import { CreateInventoryItemUseCase } from '../application/use-cases/create-inventory-item.use-case';
import {
  ListInventoryItemsUseCase,
  ListInventoryItemsOutput,
} from '../application/use-cases/list-inventory-items.use-case';
import { GetInventoryItemUseCase } from '../application/use-cases/get-inventory-item.use-case';
import { UpdateInventoryItemUseCase } from '../application/use-cases/update-inventory-item.use-case';
import { DeleteInventoryItemUseCase } from '../application/use-cases/delete-inventory-item.use-case';
import { RecordInventoryMovementUseCase } from '../application/use-cases/record-inventory-movement.use-case';
import {
  InventoryItem,
  InventoryItemDetail,
} from '../domain/entities/inventory-item.entity';
import { InventoryMovement } from '../domain/entities/inventory-movement.entity';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import { Roles } from '../../../shared/auth/roles.decorator';
import {
  INVENTORY_READ_ROLES,
  INVENTORY_ROLES,
} from '../../../shared/auth/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { requireAuditRequestContext, type AuditableRequest } from '../../audit';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';

// Inventario es gestión de insumos + admin -> @Roles(...INVENTORY_ROLES)
// (ADMIN/ASSISTANT; RECEPTION/DENTIST NO -- ver
// docs/plans/2026-07-24-inventory.md "Global Constraints"). DX-078: las
// LECTURAS (@Roles(...INVENTORY_READ_ROLES) en cada GET) también para
// RECEPTION, que consulta sin ajustar; el coste solo sale para el ADMIN
// (`costFor`). Single
// `@Controller('inventory/items')` prefix covers every route below (unlike
// TreatmentPlansController, which mixes two different prefixes) --
// `:id`/`:id/movements` never collide since Express matches by segment
// count, so route registration order does not matter here.
@ApiTags('inventory')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...INVENTORY_ROLES)
@Controller('inventory/items')
export class InventoryController {
  constructor(
    private readonly createInventoryItem: CreateInventoryItemUseCase,
    private readonly listInventoryItems: ListInventoryItemsUseCase,
    private readonly getInventoryItem: GetInventoryItemUseCase,
    private readonly updateInventoryItem: UpdateInventoryItemUseCase,
    private readonly deleteInventoryItem: DeleteInventoryItemUseCase,
    private readonly recordInventoryMovement: RecordInventoryMovementUseCase,
    private readonly listInventoryLots: ListInventoryLotsUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Post()
  @ApiCreatedResponse({ type: InventoryItemDto })
  async create(
    @Body() dto: CreateInventoryItemDto,
    @Req() req: AuditableRequest,
  ): Promise<InventoryItem> {
    // `createdById` comes from the authenticated user (the audit context),
    // never from the client body -- same convention as
    // SalesController.create / TreatmentPlansController.create.
    const item = await this.createInventoryItem.execute(
      {
        name: dto.name,
        sku: dto.sku,
        unit: dto.unit,
        minStock: dto.minStock,
        notes: dto.notes,
        unitCost: dto.unitCost,
        supplierId: dto.supplierId,
        maxStock: dto.maxStock,
        tracksLots: dto.tracksLots,
        sellable: dto.sellable,
        salePrice: dto.salePrice,
      },
      this.audit(req),
    );
    return costFor(req, item);
  }

  @Get()
  @Roles(...INVENTORY_READ_ROLES)
  @ApiOkResponse({ type: ListInventoryItemsResponseDto })
  async list(
    @Query() query: ListInventoryItemsQueryDto,
    @Req() req: AuditableRequest,
  ): Promise<ListInventoryItemsOutput> {
    const page = await this.listInventoryItems.execute({
      query: query.query,
      page: query.page,
      pageSize: query.pageSize,
      lowStockOnly: query.lowStockOnly,
    });
    return costFor(req, page);
  }

  @Get(':id')
  @Roles(...INVENTORY_READ_ROLES)
  @ApiOkResponse({ type: InventoryItemDto })
  @ApiBadRequestResponse({ description: 'Id que no es UUID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuditableRequest,
  ): Promise<InventoryItemDetail> {
    return costFor(req, await this.getInventoryItem.execute(id));
  }

  /** DX-078: lotes del insumo por caducidad (con `includeEmpty`, también los agotados). */
  @Get(':id/lots')
  @Roles(...INVENTORY_READ_ROLES)
  @ApiOkResponse({ type: [InventoryLotDto] })
  @ApiBadRequestResponse({ description: 'Id que no es UUID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async listLots(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListInventoryLotsQueryDto,
    @Req() req: AuditableRequest,
  ): Promise<InventoryLot[]> {
    return costFor(
      req,
      await this.listInventoryLots.execute(id, query.includeEmpty ?? false),
    );
  }

  @Patch(':id')
  @ApiOkResponse({ type: InventoryItemDto })
  @ApiBadRequestResponse({ description: 'Id que no es UUID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateInventoryItemDto,
    @Req() req: AuditableRequest,
  ): Promise<InventoryItem> {
    const item = await this.updateInventoryItem.execute(
      id,
      {
        name: dto.name,
        sku: dto.sku,
        unit: dto.unit,
        minStock: dto.minStock,
        notes: dto.notes,
        unitCost: dto.unitCost,
        supplierId: dto.supplierId,
        maxStock: dto.maxStock,
        tracksLots: dto.tracksLots,
        sellable: dto.sellable,
        salePrice: dto.salePrice,
      },
      this.audit(req),
    );
    return costFor(req, item);
  }

  @Delete(':id')
  @ApiOkResponse({ description: 'Item soft-deleted (deletedAt set)' })
  @ApiBadRequestResponse({ description: 'Id que no es UUID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuditableRequest,
  ): Promise<void> {
    return this.deleteInventoryItem.execute(id, this.audit(req));
  }

  @Post(':id/movements')
  @ApiCreatedResponse({ type: RecordedInventoryMovementDto })
  @ApiBadRequestResponse({ description: 'Id que no es UUID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async createMovement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordInventoryMovementDto,
    @Req() req: AuditableRequest,
  ): Promise<InventoryMovement & { movements: InventoryMovement[] }> {
    // `itemId` comes from the route param (never duplicated in the body);
    // `createdById` from the authenticated user -- same convention as
    // `create` above.
    const movements = await this.recordInventoryMovement.execute(
      {
        itemId: id,
        type: dto.type,
        quantity: dto.quantity,
        reason: dto.reason,
        lotId: dto.lotId,
        lotNumber: dto.lotNumber,
        expiresOn: dto.expiresOn,
        unitCost: dto.unitCost,
      },
      this.audit(req),
    );
    // DX-078: arriba el primero (la forma de siempre); todos en `movements`.
    return costFor(req, { ...movements[0], movements });
  }

  @Get(':id/movements')
  @Roles(...INVENTORY_READ_ROLES)
  @ApiOkResponse({ type: [InventoryMovementDto] })
  @ApiBadRequestResponse({ description: 'Id que no es UUID' })
  @ApiParam({ name: 'id', format: 'uuid' })
  async listMovements(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuditableRequest,
  ): Promise<InventoryMovement[]> {
    // Reuses GetInventoryItemUseCase (the only use case that already loads
    // an item's movements) instead of reaching into the repository
    // directly from the controller -- keeps the DTO -> Resolver/Controller
    // -> Service -> Repository flow intact and gets the same NotFound (item
    // missing/soft-deleted/cross-tenant) handling for free, same rationale
    // as GetSaleUseCase/GetTreatmentPlanUseCase.
    const detail = await this.getInventoryItem.execute(id);
    return costFor(req, detail.movements);
  }

  /** Quién escribe, para el evento que el repositorio guarda (DX-360). */
  private audit(req: AuditableRequest): AuditRequestContext {
    return requireAuditRequestContext(req, this.tenantContext);
  }
}
