import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { INVENTORY_AUDITED_WRITES } from '../../domain/ports/inventory-audited-writes.port';
import type { InventoryAuditedWrites } from '../../domain/ports/inventory-audited-writes.port';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { InventoryItem } from '../../domain/entities/inventory-item.entity';
import { toInventoryNameConflict } from '../inventory-name-conflict';
import { SalePriceRules } from '../sale-price-rules';
import { assertCanWriteCost, assertMaxNotBelowMin } from '../item-rules';

// NOTE: deliberately NO `tenantId`/`id` field — tenant comes from the
// guarded request context (the repository reads it, never this input),
// same convention as CreateTreatmentPlanInput/CreateSaleUseCase input.
export interface CreateInventoryItemInput {
  name: string;
  sku?: string;
  unit: string;
  minStock?: number;
  notes?: string;
  // DX-078
  unitCost?: number | null;
  supplierId?: string | null;
  maxStock?: number | null;
  tracksLots?: boolean;
  // DX-579
  sellable?: boolean;
  salePrice?: number | null;
}

@Injectable()
export class CreateInventoryItemUseCase {
  constructor(
    @Inject(INVENTORY_AUDITED_WRITES)
    private readonly writes: InventoryAuditedWrites,
    private readonly salePrices: SalePriceRules,
  ) {}

  async execute(
    input: CreateInventoryItemInput,
    audit: AuditRequestContext,
  ): Promise<InventoryItem> {
    const name = input.name.trim();
    if (!name) {
      throw new BadRequestException('El nombre es obligatorio.');
    }

    const unit = input.unit.trim();
    if (!unit) {
      throw new BadRequestException('La unidad es obligatoria.');
    }

    // Omitted → default 0, same "resolve the default before it reaches the
    // repository" convention as AddTreatmentPlanItemUseCase resolving price.
    const minStock = input.minStock ?? 0;
    if (!Number.isFinite(minStock) || minStock < 0) {
      throw new BadRequestException(
        'El stock mínimo debe ser un número mayor o igual a 0.',
      );
    }

    assertMaxNotBelowMin(minStock, input.maxStock);
    assertCanWriteCost(audit, input.unitCost);
    const sale = await this.salePrices.resolve(audit, input);

    const sku = input.sku?.trim();

    try {
      return await this.writes.createItem(
        {
          name,
          sku: sku ? sku : undefined,
          unit,
          minStock,
          notes: input.notes,
          unitCost: input.unitCost,
          supplierId: input.supplierId,
          maxStock: input.maxStock,
          tracksLots: input.tracksLots,
          ...sale,
        },
        audit,
      );
    } catch (error) {
      throw toInventoryNameConflict(error);
    }
  }
}
