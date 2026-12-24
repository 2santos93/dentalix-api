import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { DentalCatalogModule } from '../dental-catalog/dental-catalog.module';
import { SalePriceRules } from './application/sale-price-rules';
import { InventoryController } from './presentation/inventory.controller';
import { InventoryReportsController } from './presentation/inventory-reports.controller';
import { InventorySuppliersController } from './presentation/inventory-suppliers.controller';
import {
  GetStockValuationUseCase,
  GetToOrderUseCase,
  ListExpiringLotsUseCase,
  ListInventoryLotsUseCase,
} from './application/use-cases/inventory-reports.use-cases';
import { InventorySuppliersUseCase } from './application/use-cases/inventory-suppliers.use-cases';
import { CreateInventoryItemUseCase } from './application/use-cases/create-inventory-item.use-case';
import { ListInventoryItemsUseCase } from './application/use-cases/list-inventory-items.use-case';
import { GetInventoryItemUseCase } from './application/use-cases/get-inventory-item.use-case';
import { UpdateInventoryItemUseCase } from './application/use-cases/update-inventory-item.use-case';
import { DeleteInventoryItemUseCase } from './application/use-cases/delete-inventory-item.use-case';
import { RecordInventoryMovementUseCase } from './application/use-cases/record-inventory-movement.use-case';
import { INVENTORY_REPOSITORY } from './domain/ports/inventory-repository.port';
import { PrismaInventoryRepository } from './infrastructure/repositories/prisma-inventory.repository';
import { INVENTORY_AUDITED_WRITES } from './domain/ports/inventory-audited-writes.port';
import { PrismaInventoryAuditedWritesRepository } from './infrastructure/repositories/prisma-inventory-audited-writes.repository';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';

@Module({
  // JwtAuthModule mirrors SalesModule/TreatmentPlansModule:
  // JwtAuthGuard depends on TokenService, which depends on JwtService --
  // must be available here since the guard is applied on this module's
  // controller. PrismaService/TenantContextService are @Global (see
  // PrismaModule/TenantContextModule in app.module.ts), so PrismaInventoryRepository
  // resolves them without an explicit import here.
  // DentalCatalogModule (DX-579): la moneda del precio de venta.
  imports: [JwtAuthModule, DentalCatalogModule],
  // DX-078: informes (/inventory/expiring, to-order, valuation) y proveedores.
  controllers: [
    InventoryController,
    InventoryReportsController,
    InventorySuppliersController,
  ],
  providers: [
    SalePriceRules,
    CreateInventoryItemUseCase,
    ListInventoryItemsUseCase,
    GetInventoryItemUseCase,
    UpdateInventoryItemUseCase,
    DeleteInventoryItemUseCase,
    RecordInventoryMovementUseCase,
    // DX-078
    ListInventoryLotsUseCase,
    ListExpiringLotsUseCase,
    GetToOrderUseCase,
    GetStockValuationUseCase,
    InventorySuppliersUseCase,
    // TenantContextInterceptor only depends on the @Global TenantContextService;
    // listing it here makes it resolvable for @UseInterceptors on InventoryController.
    TenantContextInterceptor,
    {
      provide: INVENTORY_REPOSITORY,
      useClass: PrismaInventoryRepository,
    },
    // DX-360: las escrituras, con su auditoría en la misma transacción.
    {
      provide: INVENTORY_AUDITED_WRITES,
      useClass: PrismaInventoryAuditedWritesRepository,
    },
  ],
  // Exported (additive) so DashboardModule can inject
  // ListInventoryItemsUseCase by class for the low-stock aggregation.
  exports: [ListInventoryItemsUseCase],
})
export class InventoryModule {}
