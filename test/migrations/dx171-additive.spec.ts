import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-171: encuesta de satisfacción. Cuatro migraciones: el valor de enum de
// la plantilla en su propio fichero; las tres tablas nuevas (RLS FORCE con
// NULLIF, FK directa a tenants, sin DELETE para la app, guardas con la puerta
// de la fusión) y la tarea «Detractor» en staff_tasks; la validación del
// CHECK aparte; y el índice de las citas completadas CONCURRENTLY y solo.
// Única relajación: staff_tasks."createdById" admite NULL (la tarea que abre
// la encuesta no tiene autor); el código anterior siempre lo rellena.

const code = (migration: string): string =>
  readFileSync(
    join(__dirname, '../../prisma/migrations', migration, 'migration.sql'),
    'utf8',
  )
    .replace(/--[^\n]*/g, '')
    .trim();

const ENUM = '20270219090000_dx171_email_template';
const TABLES = '20270219090100_dx171_satisfaction_surveys';
const VALIDATE = '20270219090200_dx171_validate';
const INDEX = '20270219090300_dx171_appointments_completed_idx';
const NEW_TABLES = [
  'location_satisfaction_survey_settings',
  'satisfaction_survey_dispatches',
  'satisfaction_survey_responses',
];
const PREVIOUS_MERGE_LIST = '20270218090200_dx201_staff_tasks';

function mergeList(migration: string): string[] {
  const sql = code(migration);
  const body = sql.slice(
    sql.indexOf('CREATE OR REPLACE FUNCTION public.dx_patient_merge_tables()'),
  );
  return [...body.matchAll(/'([a-z_]+\.[A-Za-z]+)'/g)].map((m) => m[1]);
}

describe('DX-171: migraciones aditivas', () => {
  it.each([ENUM, TABLES, VALIDATE])(
    '%s fija lock_timeout antes de la primera sentencia',
    (m) => {
      expect(code(m)).toMatch(/^SET LOCAL lock_timeout = '5s';/);
    },
  );

  it('ninguna borra, renombra ni recorre filas; solo createdById deja de ser NOT NULL', () => {
    for (const m of [ENUM, TABLES, VALIDATE, INDEX]) {
      expect(code(m)).not.toMatch(
        /\bDROP\s+(TABLE|COLUMN|TYPE|INDEX)\b|\bRENAME\b|SET\s+NOT\s+NULL|^\s*TRUNCATE\b|^\s*UPDATE\b|^\s*DELETE\b|DISABLE\s+TRIGGER/im,
      );
    }
    expect(code(TABLES).match(/DROP NOT NULL/g)).toEqual(['DROP NOT NULL']);
    expect(code(TABLES)).toContain(
      'ALTER TABLE "staff_tasks" ALTER COLUMN "createdById" DROP NOT NULL;',
    );
  });

  it('el valor de enum va solo en su fichero', () => {
    expect(
      code(ENUM)
        .replace(/^SET LOCAL lock_timeout = '5s';/, '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe(
      `ALTER TYPE "EmailTemplate" ADD VALUE IF NOT EXISTS 'satisfaction-survey';`,
    );
  });

  it('las tablas: FK a tenants, RLS FORCE con NULLIF y sin DELETE para la app', () => {
    const sql = code(TABLES).replace(/\s+/g, ' ');
    for (const table of NEW_TABLES) {
      expect(sql).toContain(`CREATE TABLE "${table}"`);
      expect(sql).toContain(
        `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`,
      );
      expect(sql).toContain(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(
        `REVOKE DELETE, TRUNCATE ON "${table}" FROM dentalix_app;`,
      );
    }
    // staff_tasks recupera FORCE justo después de su FK nueva.
    expect(sql.indexOf('ALTER TABLE "staff_tasks" NO FORCE')).toBeLessThan(
      sql.indexOf('ALTER TABLE "staff_tasks" FORCE ROW LEVEL SECURITY;'),
    );
  });

  it('el CHECK del origen de la tarea nace NOT VALID y se valida en su propio fichero', () => {
    expect(code(TABLES)).toMatch(/"staff_tasks_origin_check"[\s\S]*NOT VALID;/);
    expect(code(VALIDATE)).toMatch(
      /VALIDATE CONSTRAINT "staff_tasks_origin_check";/,
    );
  });

  it('el índice de citas completadas va CONCURRENTLY y solo en su fichero', () => {
    const statements = code(INDEX)
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(
      /^CREATE INDEX CONCURRENTLY IF NOT EXISTS "appointments_tenant_location_completed_idx"/,
    );
  });

  it('la lista de la fusión es la anterior + envíos y respuestas', () => {
    expect(mergeList(TABLES)).toEqual(
      [
        ...mergeList(PREVIOUS_MERGE_LIST),
        'satisfaction_survey_dispatches.patientId',
        'satisfaction_survey_responses.patientId',
      ].sort(),
    );
  });
});
