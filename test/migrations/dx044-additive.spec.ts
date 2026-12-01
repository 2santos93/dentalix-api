import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-044: stock materializado del insumo. La de esquema solo AÑADE una
// columna con DEFAULT constante y amplía la función del trigger de DX-078
// (CREATE OR REPLACE, mismos triggers); el backfill va aparte, absoluto,
// bajo bloqueo de escritura y verificado en la misma transacción.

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

const ADD = '20270211140000_dx044_inventory_item_stock';
const BACKFILL = '20270211140100_dx044_inventory_item_stock_backfill';

describe('DX-044: migraciones del stock materializado', () => {
  it.each([ADD, BACKFILL])(
    '%s fija lock_timeout antes de la primera sentencia',
    (m) => {
      expect(code(m)).toMatch(/^SET LOCAL lock_timeout = '5s';/);
    },
  );

  it('la de esquema solo añade: la columna con DEFAULT constante y la función ampliada', () => {
    expect(ddl(ADD)).not.toMatch(
      /\bDROP\b|\bRENAME\b|ALTER\s+COLUMN|SET\s+NOT\s+NULL|^\s*TRUNCATE\b|DELETE\s+FROM|^\s*UPDATE\b|VALIDATE|DISABLE\s+TRIGGER|CREATE\s+TRIGGER/im,
    );
    expect(ddl(ADD)).toContain(
      'ADD COLUMN "stock" DECIMAL(14,3) NOT NULL DEFAULT 0;',
    );
    expect(code(ADD)).toContain(
      'CREATE OR REPLACE FUNCTION public.dx_inventory_lot_quantity_refresh()',
    );
  });

  it('la función sigue por conjuntos: sentencia con tablas de transición, sin bucles ni búsquedas por fila', () => {
    const body = code(ADD).slice(code(ADD).indexOf('AS $$'));
    expect(body).not.toMatch(/\bFOR\b|\bLOOP\b|\bEXECUTE\b|NEW\.|OLD\./);
    // Lotes (DX-078) e ítems (DX-044), en las tres ramas.
    expect(body.match(/UPDATE public\.inventory_lots/g)).toHaveLength(3);
    expect(body.match(/UPDATE public\.inventory_items/g)).toHaveLength(3);
    expect(code(ADD)).toContain('SET search_path = pg_catalog, pg_temp');
  });

  it('el backfill bloquea las escrituras, es absoluto y se verifica antes del COMMIT', () => {
    const sql = code(BACKFILL);
    expect(
      sql.indexOf('LOCK TABLE "inventory_items" IN EXCLUSIVE MODE'),
    ).toBeLessThan(
      sql.indexOf('LOCK TABLE "inventory_movements" IN SHARE MODE'),
    );
    expect(sql).toContain('SET "stock" = s.total');
    expect(sql).toMatch(
      /RAISE EXCEPTION 'DX-044: % insumos con stock distinto/,
    );
    // DX-134: NO FORCE durante el backfill y FORCE de vuelta.
    for (const table of ['inventory_items', 'inventory_movements']) {
      expect(sql).toContain(
        `ALTER TABLE "${table}" NO FORCE ROW LEVEL SECURITY;`,
      );
      expect(
        sql.lastIndexOf(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`),
      ).toBeGreaterThan(sql.indexOf('RAISE EXCEPTION'));
    }
  });
});
