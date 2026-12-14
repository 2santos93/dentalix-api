import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-283-bis: duración opcional por procedimiento. Una migración aditiva: una
// columna NULL sin DEFAULT y su CHECK (NULL o múltiplo de 5 entre 5 y 480).
// Nada se borra, renombra ni recorre; lock_timeout antes de la primera
// sentencia.

const MIGRATION = '20270218140000_dx283bis_catalog_duration';

const code = (): string =>
  readFileSync(
    join(__dirname, '../../prisma/migrations', MIGRATION, 'migration.sql'),
    'utf8',
  )
    .replace(/--[^\n]*/g, '')
    .trim();

describe('DX-283-bis: migración aditiva', () => {
  it('fija lock_timeout antes de la primera sentencia', () => {
    expect(code()).toMatch(/^SET LOCAL lock_timeout = '5s';/);
  });

  it('no borra, renombra, recorre ni toca columnas existentes', () => {
    expect(code()).not.toMatch(
      /\bDROP\b|\bRENAME\b|ALTER\s+COLUMN|SET\s+NOT\s+NULL|^\s*TRUNCATE\b|DELETE\s+FROM|^\s*UPDATE\b|DISABLE\s+TRIGGER|NO\s+FORCE|NOT\s+VALID|\bDEFAULT\b/im,
    );
  });

  it('una columna NULL y su CHECK con el rango de los tipos de cita', () => {
    const sql = code().replace(/\s+/g, ' ');
    expect(sql).toContain(
      'ALTER TABLE "dental_catalog_items" ADD COLUMN "durationMinutes" INTEGER, ADD CONSTRAINT "dental_catalog_items_duration_check" CHECK ( "durationMinutes" IS NULL OR ("durationMinutes" BETWEEN 5 AND 480 AND "durationMinutes" % 5 = 0) );',
    );
  });
});
