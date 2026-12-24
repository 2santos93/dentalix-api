import type { InventoryMovementType } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { requireLocationTimeZone } from '../../../shared/locations/location-time-zone';
import { civilDateIn } from '../../../shared/time/civil-day';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { configAuditEvent } from '../../audit/domain/config-audit';
import { writeAuditEvent } from '../../audit';
import type { InventoryMovement } from '../domain/entities/inventory-movement.entity';
import {
  isLotQuantityCheck,
  lotWouldGoNegative,
} from '../application/inventory-errors';
import {
  MOVEMENT_INCLUDE,
  mapMovementToEntity,
} from './repositories/prisma-inventory.repository';

/*
 * Lo que comparten el movimiento a mano (DX-078) y la venta de productos
 * (DX-579): lotes bloqueados, el día de la sede y el movimiento auditado.
 * Todo corre en la transacción de quien llama.
 */

/** Un lote leído con su fila bloqueada (FOR UPDATE). */
export interface LockedLot {
  id: string;
  lotNumber: string;
  expiresOn: Date;
  createdAt: Date;
  unitCost: Prisma.Decimal | null;
  quantity: Prisma.Decimal;
}

/** Un movimiento a crear: cantidad positiva (o con signo en un ajuste). */
export interface PlannedMovement {
  lotId: string | null;
  quantity: Prisma.Decimal;
  unitCost: Prisma.Decimal | null;
  lotNumber: string | null;
  expiresOn: string | null;
}

/** Los lotes con existencias del ítem, bloqueados, para el reparto FEFO. */
export function lockLotsWithStock(
  tx: Prisma.TransactionClient,
  itemId: string,
): Promise<LockedLot[]> {
  return tx.$queryRaw<LockedLot[]>`
    SELECT "id", "lotNumber", "expiresOn", "createdAt", "unitCost", "quantity"
      FROM "inventory_lots"
     WHERE "itemId" = ${itemId}::uuid AND "quantity" > 0
     ORDER BY "expiresOn", "createdAt", "id"
       FOR UPDATE`;
}

/** Día civil de hoy en la zona de la sede (409 si no tiene una válida). */
export async function sedeToday(
  tx: Prisma.TransactionClient,
  locationId: string,
): Promise<string> {
  const location = await tx.location.findFirst({
    where: { id: locationId },
    select: { id: true, timeZone: true },
  });
  const zone = requireLocationTimeZone(
    location ?? { id: locationId, timeZone: null },
  );
  return civilDateIn(new Date(), zone);
}

/** Crea el movimiento y su evento de auditoría (DX-360). */
export async function writeStockMovement(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    locationId: string;
    itemId: string;
    type: InventoryMovementType;
    reason?: string;
    /** DX-579: la línea de la venta que lo causa. */
    productSaleLineId?: string;
    step: PlannedMovement;
  },
  audit: AuditRequestContext,
): Promise<InventoryMovement> {
  const { step } = input;
  let row;
  try {
    row = await tx.inventoryMovement.create({
      data: {
        locationId: input.locationId,
        tenantId: input.tenantId,
        itemId: input.itemId,
        type: input.type,
        quantity: step.quantity,
        reason: input.reason,
        lotId: step.lotId,
        unitCost: step.unitCost,
        productSaleLineId: input.productSaleLineId,
        createdById: audit.actor.userId,
      },
      include: MOVEMENT_INCLUDE,
    });
  } catch (error) {
    if (isLotQuantityCheck(error)) throw lotWouldGoNegative();
    throw error;
  }
  const movement = mapMovementToEntity(row);
  // El motivo es texto libre: no entra en el evento (DX-360).
  await writeAuditEvent(
    tx,
    configAuditEvent(audit, {
      action: 'CREATE',
      resourceType: 'INVENTORY_MOVEMENT',
      resourceId: movement.id,
      locationId: row.locationId,
      reason: 'INVENTORY_MOVEMENT_RECORDED',
      after: {
        type: movement.type,
        quantity: movement.quantity,
        ...(step.lotNumber !== null
          ? { lotNumber: step.lotNumber, expiresOn: step.expiresOn }
          : {}),
        ...(movement.unitCost !== null ? { unitCost: movement.unitCost } : {}),
      },
      extra: {
        params: {
          itemId: movement.itemId,
          ...(movement.lotId ? { lotId: movement.lotId } : {}),
        },
      },
    }),
  );
  return movement;
}
