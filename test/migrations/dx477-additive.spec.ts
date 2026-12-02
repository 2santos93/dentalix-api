import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// DX-477 (DB-074): índice parcial por procedimiento para el detalle de
// «Producción por procedimiento» (listItems). Aditivo: una sola sentencia
// CONCURRENTLY, sin datos ni lock_timeout, y en schema.prisma documentado como
// los demás parciales (Prisma no los modela).

const ROOT = join(__dirname, '../..');
const DIR = join(ROOT, 'prisma/migrations');
const MIGRATION = '20270212100000_dx477_plan_items_done_catalog_idx';
const INDEX = 'treatment_plan_items_tenant_done_catalog_completed_idx';

const code = (migration: string): string =>
  readFileSync(join(DIR, migration, 'migration.sql'), 'utf8')
    .replace(/--[^\n]*/g, '')
    .trim();

describe('DX-477: índice del detalle de producción por procedimiento', () => {
  it('una sola sentencia CONCURRENTLY, con el predicado y el orden de la consulta', () => {
    const sql = code(MIGRATION);
    expect(sql.split(';').filter((st) => st.trim())).toHaveLength(1);
    expect(sql).toBe(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${INDEX}" ON "treatment_plan_items" ("tenantId", "catalogItemId", "completedAt" DESC, "id") INCLUDE ("performedLocationId", "planId") WHERE "status" = 'DONE' AND "deletedAt" IS NULL;`,
    );
  });

  it('sin lock_timeout (DB-078), sin cambios de datos y con la receta de recuperación', () => {
    const raw = readFileSync(join(DIR, MIGRATION, 'migration.sql'), 'utf8');
    expect(code(MIGRATION)).not.toMatch(
      /lock_timeout|ALTER\s+TABLE|^\s*UPDATE\b|DELETE\s+FROM|TRUNCATE/im,
    );
    const flat = raw.replace(/\n--\s*/g, ' ');
    expect(flat).toContain(
      `npx prisma migrate resolve --rolled-back ${MIGRATION}`,
    );
    expect(flat).toContain(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX}"`);
  });

  it('la consulta usa el mismo predicado que el índice', () => {
    const repo = readFileSync(
      join(
        ROOT,
        'src/modules/reports/infrastructure/prisma-production-by-procedure.repository.ts',
      ),
      'utf8',
    );
    expect(repo).toContain(`i."status" = 'DONE'`);
    expect(repo).toContain(`AND i."deletedAt" IS NULL`);
    expect(repo).toContain(
      'AND i."catalogItemId" = ${scope.catalogItemId}::uuid',
    );
    expect(repo).toContain('ORDER BY i."completedAt" DESC, i."id"');
  });

  it('va después de la última migración anterior y está en schema.prisma', () => {
    const all = readdirSync(DIR)
      .filter((d) => /^\d{14}_/.test(d))
      .sort();
    expect(all).toContain(MIGRATION);
    expect(
      MIGRATION > '20270211140100_dx044_inventory_item_stock_backfill',
    ).toBe(true);
    expect(readFileSync(join(ROOT, 'prisma/schema.prisma'), 'utf8')).toContain(
      INDEX,
    );
  });
});
