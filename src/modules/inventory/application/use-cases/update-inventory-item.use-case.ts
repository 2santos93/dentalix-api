import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { INVENTORY_REPOSITORY } from '../../domain/ports/inventory-repository.port';
import type { InventoryRepository } from '../../domain/ports/inventory-repository.port';
import { InventoryItem } from '../../domain/entities/inventory-item.entity';
import { INVENTORY_AUDITED_WRITES } from '../../domain/ports/inventory-audited-writes.port';
import type { InventoryAuditedWrites } from '../../domain/ports/inventory-audited-writes.port';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { toInventoryNameConflict } from '../inventory-name-conflict';
import { SalePriceRules } from '../sale-price-rules';
import { assertCanWriteCost, assertMaxNotBelowMin } from '../item-rules';

export interface UpdateInventoryItemInput {
  name?: string;
  sku?: string | null;
  unit?: string;
  minStock?: number;
  notes?: string | null;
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
export class UpdateInventoryItemUseCase {
  constructor(
    @Inject(INVENTORY_REPOSITORY)
    private readonly repo: InventoryRepository,
    @Inject(INVENTORY_AUDITED_WRITES)
    private readonly writes: InventoryAuditedWrites,
    private readonly salePrices: SalePriceRules,
  ) {}

  async execute(
    id: string,
    input: UpdateInventoryItemInput,
    audit: AuditRequestContext,
  ): Promise<InventoryItem> {
    const existing = await this.repo.findItemById(id);
    if (!existing) {
      // Same rationale as UpdateTreatmentPlanUseCase: a missing row and a
      // row that belongs to another tenant are indistinguishable here (RLS
      // makes cross-tenant rows invisible), so both surface as NotFound.
      throw new NotFoundException('Insumo no encontrado');
    }

    let name: string | undefined;
    if (input.name !== undefined) {
      name = input.name.trim();
      if (!name) {
        throw new BadRequestException('El nombre es obligatorio.');
      }
    }

    let unit: string | undefined;
    if (input.unit !== undefined) {
      unit = input.unit.trim();
      if (!unit) {
        throw new BadRequestException('La unidad es obligatoria.');
      }
    }

    if (
      input.minStock !== undefined &&
      (!Number.isFinite(input.minStock) || input.minStock < 0)
    ) {
      throw new BadRequestException(
        'El stock mínimo debe ser un número mayor o igual a 0.',
      );
    }

    // DX-078: el máximo se compara con el mínimo que quedará (el nuevo o el
    // de ahora); el CHECK de la BD es el respaldo.
    assertMaxNotBelowMin(
      input.minStock ?? existing.minStock,
      input.maxStock === undefined ? existing.maxStock : input.maxStock,
    );
    assertCanWriteCost(audit, input.unitCost);
    const sale = await this.salePrices.resolve(audit, input, existing);

    try {
      return await this.writes.updateItem(
        id,
        {
          name,
          sku: input.sku,
          unit,
          minStock: input.minStock,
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
