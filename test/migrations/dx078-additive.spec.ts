import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-078: inventario con lotes, caducidad, proveedores y «Por pedir».
// Aditivas: el valor de enum (solo), su índice parcial de audit_events, dos
// tablas nuevas (vacías: FK y CHECK válidos desde el CREATE) y columnas NULL
// o con DEFAULT constante en inventory_items / inventory_movements, con sus
// CHECK y FK NOT VALID que valida la última migración (con NO FORCE en las
// tablas de las FK, DX-134). Nada se borra, renombra ni recorre.

const code = (migration: string): string =>
  readFileSync(
    join(__dirname, '../../prisma/migrations', migration, 'migration.sql'),
    'utf8',
  )
    .replace(/--[^\n]*/g, '')
    .trim();

/** Sin los cuerpos `$$ … $$` (funciones y DO), que no son DDL de tablas. */
const ddl = (migration: string): string =>
  code(migration).replace(/\$\$[\s\S]*?\$\$/g, '$$$$');

const ENUM = '20270209140000_dx078_audit_enum';
const IDX = '20270209140100_dx078_audit_events_idx';
const ADD = '20270209140200_dx078_inventory_lots';
const VALIDATE = '20270209140300_dx078_inventory_lots_validate';

describe('DX-078: migraciones aditivas', () => {
  it('el valor de enum va solo, idempotente', () => {
    expect(code(ENUM)).toBe(
      `ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'INVENTORY_SUPPLIER';`,
    );
  });

  it.each([IDX, ADD, VALIDATE])(
    '%s fija lock_timeout antes de la primera sentencia',
    (m) => {
      expect(code(m)).toMatch(/^SET LOCAL lock_timeout = '5s';/);
    },
  );

  it('el índice de audit_events es ON ONLY + particiones + ATTACH', () => {
    expect(code(IDX)).toContain(
      'CREATE INDEX IF NOT EXISTS "audit_events_resource_inventory_supplier_idx"\n  ON ONLY "audit_events"',
    );
    expect(code(IDX)).toContain('ATTACH PARTITION');
  });

  it('la de esquema solo añade: no borra, renombra, cambia tipos, recorre filas ni valida', () => {
    expect(ddl(ADD)).not.toMatch(
      /\bDROP\b|\bRENAME\b|ALTER\s+COLUMN|SET\s+NOT\s+NULL|^\s*TRUNCATE\b|DELETE\s+FROM|^\s*UPDATE\b|VALIDATE|DISABLE\s+TRIGGER/im,
    );
    expect(ddl(ADD)).toContain('ADD COLUMN "unitCost" DECIMAL(14,2),');
    expect(ddl(ADD)).toContain('ADD COLUMN "supplierId" UUID,');
    expect(ddl(ADD)).toContain('ADD COLUMN "maxStock" DECIMAL(14,3),');
    expect(ddl(ADD)).toContain(
      'ADD COLUMN "tracksLots" BOOLEAN NOT NULL DEFAULT false;',
    );
    expect(ddl(ADD)).toContain('ADD COLUMN "lotId" UUID,');
  });

  it('las tablas nuevas llevan RLS FORCE, FK a tenants y el CHECK de cantidad ≥ 0 por lote', () => {
    for (const table of ['inventory_suppliers', 'inventory_lots']) {
      expect(ddl(ADD)).toContain(
        `ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`,
      );
      expect(ddl(ADD)).toContain(`CONSTRAINT "${table}_tenantId_fkey"`);
    }
    expect(ddl(ADD)).toContain(
      'CONSTRAINT "inventory_lots_quantity_nonneg" CHECK ("quantity" >= 0)',
    );
  });

  it('lo añadido a tablas existentes va NOT VALID y la última valida exactamente eso', () => {
    const added = [
      ...ddl(ADD).matchAll(
        /ALTER TABLE "(\w+)" ADD CONSTRAINT "(\w+)"[\s\S]*?NOT VALID;/g,
      ),
    ].map((m) => `${m[1]}.${m[2]}`);
    expect(added).toEqual([
      'inventory_items.inventory_items_unit_cost_nonneg',
      'inventory_items.inventory_items_max_stock_check',
      'inventory_items.inventory_items_supplier_fkey',
      'inventory_movements.inventory_movements_unit_cost_check',
      'inventory_movements.inventory_movements_lot_fkey',
    ]);
    const validated = [
      ...code(VALIDATE).matchAll(
        /ALTER TABLE "(\w+)" VALIDATE CONSTRAINT "(\w+)";/g,
      ),
    ].map((m) => `${m[1]}.${m[2]}`);
    expect(validated).toEqual(added);
  });
});
