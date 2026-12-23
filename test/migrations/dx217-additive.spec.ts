import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-217: garantía por procedimiento y retratamientos. Tres migraciones
// aditivas: columnas, CHECK y FK NOT VALID con su guarda; su validación; y el
// índice parcial CONCURRENTLY.
const code = (migration: string): string =>
  readFileSync(
    join(__dirname, '../../prisma/migrations', migration, 'migration.sql'),
    'utf8',
  )
    .replace(/--[^\n]*/g, '')
    .trim();

const BASE = '20270222090000_dx217_warranty_redo';
const VALIDATE = '20270222090100_dx217_redo_validate';
const INDEX = '20270222090200_dx217_redo_of_idx';

describe('DX-217: migraciones aditivas', () => {
  it('las dos con bloqueo fijan lock_timeout antes de nada', () => {
    for (const m of [BASE, VALIDATE]) {
      expect(code(m)).toMatch(/^SET LOCAL lock_timeout = '5s';/);
    }
  });

  it('no borran, renombran, recorren ni cambian columnas existentes', () => {
    for (const m of [BASE, VALIDATE, INDEX]) {
      expect(code(m)).not.toMatch(
        /\bDROP\b|\bRENAME\b|ALTER\s+COLUMN|SET\s+NOT\s+NULL|^\s*TRUNCATE\b|DELETE\s+FROM|^\s*UPDATE\b|DISABLE\s+TRIGGER/im,
      );
    }
  });

  it('en los ítems, la FK y el CHECK nacen NOT VALID y se validan aparte', () => {
    expect(code(BASE).match(/NOT VALID/g)).toHaveLength(2);
    for (const name of [
      'treatment_plan_items_redo_check',
      'treatment_plan_items_redo_of_fkey',
    ]) {
      expect(code(VALIDATE)).toContain(`VALIDATE CONSTRAINT "${name}"`);
    }
    expect(code(VALIDATE)).toMatch(/FORCE ROW LEVEL SECURITY;$/);
  });

  it('el índice va solo y CONCURRENTLY', () => {
    expect(code(INDEX)).toMatch(/^CREATE INDEX CONCURRENTLY [^;]+;$/);
  });
});
