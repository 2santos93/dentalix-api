import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InventoryMovementType } from '@prisma/client';
import { INVENTORY_REPOSITORY } from '../../domain/ports/inventory-repository.port';
import type { InventoryRepository } from '../../domain/ports/inventory-repository.port';
import { INVENTORY_AUDITED_WRITES } from '../../domain/ports/inventory-audited-writes.port';
import type { InventoryAuditedWrites } from '../../domain/ports/inventory-audited-writes.port';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { InventoryMovement } from '../../domain/entities/inventory-movement.entity';
import { parseCivilDate } from '../../../../shared/time/civil-day';
import { INVENTORY_MESSAGES, badRequest } from '../inventory-errors';
import { assertCanWriteCost } from '../item-rules';

// NOTE: deliberately NO `tenantId`/`id`/`occurredAt` field — tenant from
// context, `occurredAt` defaults to `now()` at the schema level.
export interface RecordInventoryMovementInput {
  itemId: string;
  type: InventoryMovementType;
  quantity: number;
  reason?: string;
  // DX-078
  lotId?: string;
  lotNumber?: string;
  expiresOn?: string;
  unitCost?: number;
}

@Injectable()
export class RecordInventoryMovementUseCase {
  constructor(
    @Inject(INVENTORY_REPOSITORY)
    private readonly repo: InventoryRepository,
    @Inject(INVENTORY_AUDITED_WRITES)
    private readonly writes: InventoryAuditedWrites,
  ) {}

  /**
   * Un insumo SIN lotes sigue como en v1: el stock puede quedar en negativo
   * (una salida mayor que lo registrado anota una merma) — ver
   * `signedQuantity`. DX-078: en un insumo CON lotes, ningún lote queda en
   * negativo (409, lo decide el repositorio con las filas bloqueadas); la
   * entrada exige nº de lote y caducidad, el ajuste exige el lote y la
   * salida sin lote se reparte por FEFO (puede dar varios movimientos).
   * Aquí solo se valida la FORMA del movimiento.
   */
  async execute(
    input: RecordInventoryMovementInput,
    audit: AuditRequestContext,
  ): Promise<InventoryMovement[]> {
    const item = await this.repo.findItemById(input.itemId);
    if (!item) {
      throw new NotFoundException('Insumo no encontrado');
    }

    if (
      (input.type === InventoryMovementType.IN ||
        input.type === InventoryMovementType.OUT) &&
      !(input.quantity > 0)
    ) {
      throw new BadRequestException(
        'La cantidad debe ser mayor que 0 en entradas y salidas.',
      );
    }

    if (
      input.type === InventoryMovementType.ADJUSTMENT &&
      input.quantity === 0
    ) {
      throw new BadRequestException('La cantidad de un ajuste no puede ser 0.');
    }

    if (input.unitCost !== undefined) {
      if (input.type !== InventoryMovementType.IN) {
        throw badRequest(INVENTORY_MESSAGES.unitCostOnlyIn);
      }
      assertCanWriteCost(audit, input.unitCost);
    }

    const lotNumber = input.lotNumber?.trim() || undefined;
    const lotFields =
      lotNumber !== undefined ||
      input.expiresOn !== undefined ||
      input.lotId !== undefined;
    if (!item.tracksLots) {
      if (lotFields) throw badRequest(INVENTORY_MESSAGES.noLotsOnItem);
    } else if (input.type === InventoryMovementType.IN) {
      if (input.lotId !== undefined) {
        throw badRequest(INVENTORY_MESSAGES.lotIdNotForIn);
      }
      if (lotNumber === undefined || input.expiresOn === undefined) {
        throw badRequest(INVENTORY_MESSAGES.lotRequiredIn);
      }
      if (parseCivilDate(input.expiresOn) === null) {
        throw badRequest(INVENTORY_MESSAGES.invalidExpiry);
      }
    } else {
      if (lotNumber !== undefined || input.expiresOn !== undefined) {
        throw badRequest(INVENTORY_MESSAGES.lotNumberNotForOut);
      }
      if (
        input.type === InventoryMovementType.ADJUSTMENT &&
        input.lotId === undefined
      ) {
        throw badRequest(INVENTORY_MESSAGES.lotRequiredAdjustment);
      }
    }

    return this.writes.createMovement(
      {
        itemId: input.itemId,
        type: input.type,
        quantity: input.quantity,
        reason: input.reason,
        lotId: input.lotId,
        lotNumber,
        expiresOn: input.expiresOn,
        unitCost: input.unitCost,
      },
      audit,
    );
  }
}
