import { Injectable, NotFoundException } from '@nestjs/common';
import { InventoryMovementType, Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { lockRow } from '../../../../shared/prisma/lock-row';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { requireLocationTimeZone } from '../../../../shared/locations/location-time-zone';
import { civilDateIn } from '../../../../shared/time/civil-day';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { configAuditEvent } from '../../../audit/domain/config-audit';
import { writeAuditEvent } from '../../../audit/infrastructure/prisma-audit-event.repository';
import type { InventoryAuditedWrites } from '../../domain/ports/inventory-audited-writes.port';
import type {
  CreateInventoryItemRepoInput,
  CreateInventoryMovementRepoInput,
  CreateInventorySupplierRepoInput,
  UpdateInventoryItemRepoInput,
  UpdateInventorySupplierRepoInput,
} from '../../domain/ports/inventory-repository.port';
import type { InventoryItem } from '../../domain/entities/inventory-item.entity';
import type { InventoryMovement } from '../../domain/entities/inventory-movement.entity';
import type { InventorySupplier } from '../../domain/entities/inventory-supplier.entity';
import {
  INVENTORY_ITEM_HIDDEN_FIELDS,
  INVENTORY_SUPPLIER_HIDDEN_FIELDS,
  inventoryItemSnapshot,
  inventorySupplierSnapshot,
} from '../../domain/inventory-audit';
import { allocateFefo } from '../../domain/fefo';
import {
  INVENTORY_MESSAGES,
  isLotQuantityCheck,
  lotCostMismatch,
  lotExpiryMismatch,
  lotInsufficient,
  lotWouldGoNegative,
  lotsInsufficient,
  supplierInUse,
  supplierNotFound,
  tracksLotsNeedsZeroStock,
} from '../../application/inventory-errors';
import {
  ITEM_INCLUDE,
  MOVEMENT_INCLUDE,
  type PrismaInventoryItem,
  civilDateOf,
  dateColumn,
  mapMovementToEntity,
  mapSupplierToEntity,
  mapToEntity,
} from './prisma-inventory.repository';

type SupplierRow = Prisma.InventorySupplierGetPayload<Record<string, never>>;

const decimalOrNull = (value: Prisma.Decimal | null): number | null =>
  value === null ? null : value.toNumber();

const snapshotOf = (row: PrismaInventoryItem) =>
  inventoryItemSnapshot({
    ...row,
    minStock: row.minStock.toNumber(),
    unitCost: decimalOrNull(row.unitCost),
    maxStock: decimalOrNull(row.maxStock),
  });

/** Un lote leído con su fila bloqueada (FOR UPDATE). */
interface LockedLot {
  id: string;
  lotNumber: string;
  expiresOn: Date;
  createdAt: Date;
  unitCost: Prisma.Decimal | null;
  quantity: Prisma.Decimal;
}

/** Un movimiento a crear: cantidad positiva (o con signo en un ajuste). */
interface PlannedMovement {
  lotId: string | null;
  quantity: Prisma.Decimal;
  unitCost: Prisma.Decimal | null;
  lotNumber: string | null;
  expiresOn: string | null;
}

/**
 * DX-360: escrituras del inventario con su evento de auditoría en la misma
 * transacción, en la sede del artículo. Mismas reglas de escritura que tenía
 * `PrismaInventoryRepository` (tenant y sede del contexto, nunca del cliente;
 * borrado blando; movimientos inmutables). DX-078: lotes (FEFO con las filas
 * bloqueadas) y proveedores (INVENTORY_SUPPLIER).
 */
@Injectable()
export class PrismaInventoryAuditedWritesRepository implements InventoryAuditedWrites {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /** El INSERT necesita el tenant explícito; sale del contexto del request. */
  private requireTenantId(): string {
    const tenantId = this.tenantContext.getTenantId();
    if (!tenantId) throw new Error('No tenant in context');
    return tenantId;
  }

  private async liveItem(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<PrismaInventoryItem> {
    // DX-360: el antes, con la fila bloqueada hasta el final de la edición.
    await lockRow(tx, 'inventory_items', id);
    const row = await tx.inventoryItem.findFirst({
      where: { id, deletedAt: null },
      include: ITEM_INCLUDE,
    });
    if (!row) throw new NotFoundException('Insumo no encontrado');
    return row;
  }

  /** DX-078: el proveedor habitual tiene que estar vivo (y ser de la clínica: RLS). */
  private async assertLiveSupplier(
    tx: Prisma.TransactionClient,
    supplierId: string | null | undefined,
  ): Promise<void> {
    if (!supplierId) return;
    const found = await tx.inventorySupplier.findFirst({
      where: { id: supplierId, deletedAt: null },
      select: { id: true },
    });
    if (!found) throw supplierNotFound();
  }

  /** Stock del ítem (Σ con signo de sus movimientos), en Decimal. */
  private async itemStock(
    tx: Prisma.TransactionClient,
    itemId: string,
  ): Promise<Prisma.Decimal> {
    const groups = await tx.inventoryMovement.groupBy({
      by: ['type'],
      where: { itemId },
      _sum: { quantity: true },
    });
    return groups.reduce((total, g) => {
      const sum = g._sum.quantity ?? new Prisma.Decimal(0);
      return total.add(g.type === 'OUT' ? sum.neg() : sum);
    }, new Prisma.Decimal(0));
  }

  createItem(
    input: Omit<CreateInventoryItemRepoInput, 'createdById'>,
    audit: AuditRequestContext,
  ): Promise<InventoryItem> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      await this.assertLiveSupplier(tx, input.supplierId);
      const row = await tx.inventoryItem.create({
        data: {
          // Sede del request si el cliente la fijó (X-Location-Id, ya validada
          // contra esta clínica); si no, la de escritura de la sesión (DX-089).
          locationId: await this.tenantContext.writeLocationId(tx),
          tenantId,
          name: input.name,
          sku: input.sku,
          unit: input.unit,
          minStock: input.minStock,
          notes: input.notes,
          unitCost: input.unitCost ?? null,
          supplierId: input.supplierId ?? null,
          maxStock: input.maxStock ?? null,
          tracksLots: input.tracksLots ?? false,
          createdById: audit.actor.userId,
        },
        include: ITEM_INCLUDE,
      });
      await writeAuditEvent(
        tx,
        configAuditEvent(audit, {
          action: 'CREATE',
          resourceType: 'INVENTORY_ITEM',
          resourceId: row.id,
          locationId: row.locationId,
          reason: 'INVENTORY_ITEM_CREATED',
          after: snapshotOf(row),
          hiddenFields: INVENTORY_ITEM_HIDDEN_FIELDS,
        }),
      );
      return mapToEntity(row);
    });
  }

  updateItem(
    id: string,
    patch: UpdateInventoryItemRepoInput,
    audit: AuditRequestContext,
  ): Promise<InventoryItem> {
    return this.prisma.runWithTenant(async (tx) => {
      const before = await this.liveItem(tx, id);
      await this.assertLiveSupplier(tx, patch.supplierId);
      // DX-078: cambiar el control por lotes con existencias separaría el
      // stock del ítem del de sus lotes. Con la fila bloqueada, ninguna
      // salida concurrente cambia el stock mientras se comprueba.
      if (
        patch.tracksLots !== undefined &&
        patch.tracksLots !== before.tracksLots &&
        !(await this.itemStock(tx, id)).isZero()
      ) {
        throw tracksLotsNeedsZeroStock();
      }
      const after = await tx.inventoryItem.update({
        where: { id },
        data: patch,
        include: ITEM_INCLUDE,
      });
      const event = configAuditEvent(audit, {
        action: 'UPDATE',
        resourceType: 'INVENTORY_ITEM',
        resourceId: id,
        locationId: after.locationId,
        reason: 'INVENTORY_ITEM_UPDATED',
        before: snapshotOf(before),
        after: snapshotOf(after),
        hiddenFields: INVENTORY_ITEM_HIDDEN_FIELDS,
      });
      if (event) await writeAuditEvent(tx, event);
      return mapToEntity(after);
    });
  }

  async softDeleteItem(id: string, audit: AuditRequestContext): Promise<void> {
    await this.prisma.runWithTenant(async (tx) => {
      const before = await this.liveItem(tx, id);
      await tx.inventoryItem.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
      await writeAuditEvent(
        tx,
        configAuditEvent(audit, {
          action: 'DELETE',
          resourceType: 'INVENTORY_ITEM',
          resourceId: id,
          locationId: before.locationId,
          reason: 'INVENTORY_ITEM_DELETED',
          before: snapshotOf(before),
          hiddenFields: INVENTORY_ITEM_HIDDEN_FIELDS,
        }),
      );
    });
  }

  /**
   * DX-078: todo el movimiento en UNA transacción con la fila del insumo
   * bloqueada (FOR UPDATE): dos salidas del mismo insumo se ponen en cola y
   * la segunda lee lo que dejó la primera. Además, los lotes que toca se leen
   * FOR UPDATE y el CHECK `inventory_lots_quantity_nonneg` es el último
   * respaldo: ningún lote queda en negativo.
   */
  createMovement(
    input: Omit<CreateInventoryMovementRepoInput, 'createdById'>,
    audit: AuditRequestContext,
  ): Promise<InventoryMovement[]> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      await lockRow(tx, 'inventory_items', input.itemId);
      const item = await tx.inventoryItem.findFirst({
        where: { id: input.itemId, deletedAt: null },
        select: {
          locationId: true,
          tracksLots: true,
          unit: true,
          unitCost: true,
        },
      });
      if (!item) throw new NotFoundException('Insumo no encontrado');
      this.tenantContext.assertLocationAllowed(item.locationId);

      const quantity = new Prisma.Decimal(input.quantity);
      const inputCost =
        input.unitCost === undefined
          ? null
          : new Prisma.Decimal(input.unitCost);

      let plan: PlannedMovement[];
      if (!item.tracksLots) {
        plan = [
          {
            lotId: null,
            quantity,
            unitCost:
              input.type === InventoryMovementType.IN
                ? (inputCost ?? item.unitCost)
                : null,
            lotNumber: null,
            expiresOn: null,
          },
        ];
      } else if (input.type === InventoryMovementType.IN) {
        plan = [
          await this.planLotEntry(tx, tenantId, input, inputCost, item, audit),
        ];
      } else if (input.lotId) {
        const lot = await this.lockLot(tx, input.itemId, input.lotId);
        const remaining =
          input.type === InventoryMovementType.OUT
            ? lot.quantity.sub(quantity)
            : lot.quantity.add(quantity);
        if (remaining.lt(0)) {
          throw lotInsufficient(lot.lotNumber, lot.quantity, item.unit);
        }
        plan = [
          {
            lotId: lot.id,
            quantity,
            unitCost: null,
            lotNumber: lot.lotNumber,
            expiresOn: civilDateOf(lot.expiresOn),
          },
        ];
      } else {
        // Salida sin lote elegido: FEFO sobre los lotes vigentes en el día
        // civil de la sede (el ajuste sin lote ya lo rechazó el caso de uso).
        const lots = await this.lockLotsWithStock(tx, input.itemId);
        const today = await this.sedeToday(tx, item.locationId);
        const result = allocateFefo(
          lots.map((l) => ({ ...l, expiresOn: civilDateOf(l.expiresOn) })),
          quantity,
          today,
        );
        if (!result.ok) throw lotsInsufficient(result.available, item.unit);
        plan = result.allocations.map((a) => ({
          lotId: a.lotId,
          quantity: a.quantity,
          unitCost: null,
          lotNumber: a.lotNumber,
          expiresOn: a.expiresOn,
        }));
      }

      const created: InventoryMovement[] = [];
      for (const step of plan) {
        let row;
        try {
          row = await tx.inventoryMovement.create({
            data: {
              // El movimiento pertenece a la sede persistida del ítem, leída y
              // autorizada en esta misma transacción de escritura (DX-089-bis).
              locationId: item.locationId,
              tenantId,
              itemId: input.itemId,
              type: input.type,
              quantity: step.quantity,
              reason: input.reason,
              lotId: step.lotId,
              unitCost: step.unitCost,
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
              ...(movement.unitCost !== null
                ? { unitCost: movement.unitCost }
                : {}),
            },
            extra: {
              params: {
                itemId: movement.itemId,
                ...(movement.lotId ? { lotId: movement.lotId } : {}),
              },
            },
          }),
        );
        created.push(movement);
      }
      return created;
    });
  }

  /**
   * Entrada de un insumo con lotes: el lote del nº dado (bloqueado) o uno
   * nuevo. Un nº de lote ya registrado tiene que llegar con la misma
   * caducidad y, si trae coste, con el del lote (si el lote no tenía, lo toma).
   */
  private async planLotEntry(
    tx: Prisma.TransactionClient,
    tenantId: string,
    input: Omit<CreateInventoryMovementRepoInput, 'createdById'>,
    inputCost: Prisma.Decimal | null,
    item: { unitCost: Prisma.Decimal | null },
    audit: AuditRequestContext,
  ): Promise<PlannedMovement> {
    const lotNumber = input.lotNumber!;
    const expiresOn = input.expiresOn!;
    const [existing] = await tx.$queryRaw<LockedLot[]>`
      SELECT "id", "lotNumber", "expiresOn", "createdAt", "unitCost", "quantity"
        FROM "inventory_lots"
       WHERE "itemId" = ${input.itemId}::uuid AND "lotNumber" = ${lotNumber}
         FOR UPDATE`;
    if (existing) {
      const registered = civilDateOf(existing.expiresOn);
      if (registered !== expiresOn) {
        throw lotExpiryMismatch(existing.lotNumber, registered);
      }
      if (
        inputCost !== null &&
        existing.unitCost !== null &&
        !existing.unitCost.equals(inputCost)
      ) {
        throw lotCostMismatch(existing.lotNumber);
      }
      if (inputCost !== null && existing.unitCost === null) {
        await tx.inventoryLot.update({
          where: { id: existing.id },
          data: { unitCost: inputCost },
        });
      }
      return {
        lotId: existing.id,
        quantity: new Prisma.Decimal(input.quantity),
        unitCost: inputCost ?? existing.unitCost ?? item.unitCost,
        lotNumber: existing.lotNumber,
        expiresOn: registered,
      };
    }
    const unitCost = inputCost ?? item.unitCost;
    const lot = await tx.inventoryLot.create({
      data: {
        tenantId,
        itemId: input.itemId,
        lotNumber,
        expiresOn: dateColumn(expiresOn),
        unitCost,
        createdById: audit.actor.userId,
      },
    });
    return {
      lotId: lot.id,
      quantity: new Prisma.Decimal(input.quantity),
      unitCost,
      lotNumber,
      expiresOn,
    };
  }

  /** El lote elegido, del MISMO ítem, con su fila bloqueada. 404 si no. */
  private async lockLot(
    tx: Prisma.TransactionClient,
    itemId: string,
    lotId: string,
  ): Promise<LockedLot> {
    const [lot] = await tx.$queryRaw<LockedLot[]>`
      SELECT "id", "lotNumber", "expiresOn", "createdAt", "unitCost", "quantity"
        FROM "inventory_lots"
       WHERE "id" = ${lotId}::uuid AND "itemId" = ${itemId}::uuid
         FOR UPDATE`;
    if (!lot) throw new NotFoundException(INVENTORY_MESSAGES.lotNotFound);
    return lot;
  }

  /** Los lotes con existencias del ítem, bloqueados, para el reparto FEFO. */
  private lockLotsWithStock(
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
  private async sedeToday(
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

  // ---- DX-078: proveedores ---------------------------------------------

  private async liveSupplier(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<SupplierRow> {
    await lockRow(tx, 'inventory_suppliers', id);
    const row = await tx.inventorySupplier.findFirst({
      where: { id, deletedAt: null },
    });
    if (!row) throw supplierNotFound();
    return row;
  }

  createSupplier(
    input: CreateInventorySupplierRepoInput,
    audit: AuditRequestContext,
  ): Promise<InventorySupplier> {
    const tenantId = this.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.inventorySupplier.create({
        data: {
          tenantId,
          name: input.name,
          contact: input.contact,
          notes: input.notes,
          createdById: audit.actor.userId,
        },
      });
      await writeAuditEvent(
        tx,
        configAuditEvent(audit, {
          action: 'CREATE',
          resourceType: 'INVENTORY_SUPPLIER',
          resourceId: row.id,
          // Proveedor de toda la clínica: sin sede.
          locationId: null,
          reason: 'INVENTORY_SUPPLIER_CREATED',
          after: inventorySupplierSnapshot(row),
          hiddenFields: INVENTORY_SUPPLIER_HIDDEN_FIELDS,
        }),
      );
      return mapSupplierToEntity(row);
    });
  }

  updateSupplier(
    id: string,
    patch: UpdateInventorySupplierRepoInput,
    audit: AuditRequestContext,
  ): Promise<InventorySupplier> {
    return this.prisma.runWithTenant(async (tx) => {
      const before = await this.liveSupplier(tx, id);
      const after = await tx.inventorySupplier.update({
        where: { id },
        data: patch,
      });
      const event = configAuditEvent(audit, {
        action: 'UPDATE',
        resourceType: 'INVENTORY_SUPPLIER',
        resourceId: id,
        locationId: null,
        reason: 'INVENTORY_SUPPLIER_UPDATED',
        before: inventorySupplierSnapshot(before),
        after: inventorySupplierSnapshot(after),
        hiddenFields: INVENTORY_SUPPLIER_HIDDEN_FIELDS,
      });
      if (event) await writeAuditEvent(tx, event);
      return mapSupplierToEntity(after);
    });
  }

  async softDeleteSupplier(
    id: string,
    audit: AuditRequestContext,
  ): Promise<void> {
    await this.prisma.runWithTenant(async (tx) => {
      const before = await this.liveSupplier(tx, id);
      const inUse = await tx.inventoryItem.count({
        where: { supplierId: id, deletedAt: null },
      });
      if (inUse > 0) throw supplierInUse(inUse);
      await tx.inventorySupplier.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
      await writeAuditEvent(
        tx,
        configAuditEvent(audit, {
          action: 'DELETE',
          resourceType: 'INVENTORY_SUPPLIER',
          resourceId: id,
          locationId: null,
          reason: 'INVENTORY_SUPPLIER_DELETED',
          before: inventorySupplierSnapshot(before),
          hiddenFields: INVENTORY_SUPPLIER_HIDDEN_FIELDS,
        }),
      );
    });
  }
}

