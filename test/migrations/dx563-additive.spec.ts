import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-563: citas del grupo familiar. Dos migraciones aditivas: la columna NULL
// sin DEFAULT de appointments y su índice CONCURRENTLY, solo en su fichero.

const code = (migration: string): string =>
  readFileSync(
    join(__dirname, '../../prisma/migrations', migration, 'migration.sql'),
    'utf8',
  )
    .replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('DX-563: migraciones aditivas', () => {
  it('la columna: NULL, sin DEFAULT, con lock_timeout antes y nada más', () => {
    expect(code('20270220090000_dx563_appointments_family_block')).toBe(
      `SET LOCAL lock_timeout = '5s'; ALTER TABLE "appointments" ADD COLUMN "familyBlockId" UUID;`,
    );
  });

  it('el índice: CONCURRENTLY, parcial y solo en su fichero', () => {
    expect(code('20270220090100_dx563_appointments_family_block_idx')).toBe(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "appointments_tenant_family_block_idx" ON "appointments" ("tenantId", "familyBlockId") WHERE "familyBlockId" IS NOT NULL;',
    );
  });
});
