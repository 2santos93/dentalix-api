import { Inject, Injectable } from '@nestjs/common';
import { INVENTORY_REPOSITORY } from '../../domain/ports/inventory-repository.port';
import type { InventoryRepository } from '../../domain/ports/inventory-repository.port';
import { INVENTORY_AUDITED_WRITES } from '../../domain/ports/inventory-audited-writes.port';
import type { InventoryAuditedWrites } from '../../domain/ports/inventory-audited-writes.port';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import type { InventorySupplier } from '../../domain/entities/inventory-supplier.entity';
import {
  SUPPLIER_NAME_REQUIRED,
  badRequest,
  toSupplierNameConflict,
} from '../inventory-errors';

export interface SupplierInput {
  name?: string;
  contact?: string | null;
  notes?: string | null;
}

/** Texto opcional: vacío o solo espacios → `null`. */
function optionalText(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined || value === null) return value;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** DX-078: proveedores de la clínica (lista, alta, edición y baja). */
@Injectable()
export class InventorySuppliersUseCase {
  constructor(
    @Inject(INVENTORY_REPOSITORY) private readonly repo: InventoryRepository,
    @Inject(INVENTORY_AUDITED_WRITES)
    private readonly writes: InventoryAuditedWrites,
  ) {}

  list(): Promise<InventorySupplier[]> {
    return this.repo.listSuppliers();
  }

  async create(
    input: SupplierInput & { name: string },
    audit: AuditRequestContext,
  ): Promise<InventorySupplier> {
    const name = input.name.trim();
    if (!name) throw badRequest(SUPPLIER_NAME_REQUIRED);
    try {
      return await this.writes.createSupplier(
        {
          name,
          contact: optionalText(input.contact) ?? undefined,
          notes: optionalText(input.notes) ?? undefined,
        },
        audit,
      );
    } catch (error) {
      throw toSupplierNameConflict(error);
    }
  }

  async update(
    id: string,
    input: SupplierInput,
    audit: AuditRequestContext,
  ): Promise<InventorySupplier> {
    let name: string | undefined;
    if (input.name !== undefined) {
      name = input.name.trim();
      if (!name) throw badRequest(SUPPLIER_NAME_REQUIRED);
    }
    try {
      return await this.writes.updateSupplier(
        id,
        {
          name,
          contact: optionalText(input.contact),
          notes: optionalText(input.notes),
        },
        audit,
      );
    } catch (error) {
      throw toSupplierNameConflict(error);
    }
  }

  remove(id: string, audit: AuditRequestContext): Promise<void> {
    return this.writes.softDeleteSupplier(id, audit);
  }
}
