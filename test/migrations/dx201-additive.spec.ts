import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-201: tareas internas. Tres migraciones aditivas: el valor de enum en su
// propio fichero, el índice parcial de audit_events con ON ONLY + ATTACH y
// lo demás (dos tipos y dos tablas nuevas con FK directa a tenants, FK
// compuestas, RLS FORCE con NULLIF, guardas con la puerta de la fusión, sin
// DELETE para la app en la tarea y la lista de la fusión ampliada). Nada se
// borra, renombra ni recorre; lock_timeout antes de la primera sentencia.

const code = (migration: string): string =>
  readFileSync(
    join(__dirname, '../../prisma/migrations', migration, 'migration.sql'),
    'utf8',
  )
    .replace(/--[^\n]*/g, '')
    .trim();

const ENUM = '20270218090000_dx201_audit_enum';
const INDEX = '20270218090100_dx201_audit_events_idx';
const TABLES = '20270218090200_dx201_staff_tasks';
const ALL = [ENUM, INDEX, TABLES];
const NEW_TABLES = ['staff_tasks', 'staff_task_notes'];
const PREVIOUS_MERGE_LIST = '20270114090200_dx556_leads';

/** Las entradas de `dx_patient_merge_tables()` de una migración. */
function mergeList(migration: string): string[] {
  const sql = code(migration);
  const body = sql.slice(
    sql.indexOf('CREATE OR REPLACE FUNCTION public.dx_patient_merge_tables()'),
  );
  return [...body.matchAll(/'([a-z_]+\.[A-Za-z]+)'/g)].map((m) => m[1]);
}

describe('DX-201: migraciones aditivas', () => {
  it.each(ALL)('%s fija lock_timeout antes de la primera sentencia', (m) => {
    expect(code(m)).toMatch(/^SET LOCAL lock_timeout = '5s';/);
  });

  it('ninguna borra, renombra, recorre ni toca columnas existentes', () => {
    for (const m of ALL) {
      expect(code(m)).not.toMatch(
        /\bDROP\b|\bRENAME\b|ALTER\s+COLUMN|SET\s+NOT\s+NULL|^\s*TRUNCATE\b|^\s*UPDATE\b|DISABLE\s+TRIGGER|NO\s+FORCE|NOT\s+VALID/im,
      );
    }
  });

  it('el valor de enum va solo en su fichero', () => {
    expect(
      code(ENUM)
        .replace(/^SET LOCAL lock_timeout = '5s';/, '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe(
      `ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'STAFF_TASK';`,
    );
  });

  it('el índice parcial de audit_events va por partición, ON ONLY y ATTACH', () => {
    const sql = code(INDEX);
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS "audit_events_resource_staff_task_idx"\s+ON ONLY "audit_events" \("tenantId", "occurredAt" DESC, "id" DESC\)\s+WHERE "resourceType" = 'STAFF_TASK';/,
    );
    expect(sql.match(/ATTACH PARTITION/g)).toHaveLength(1);
    expect(sql).not.toMatch(/CONCURRENTLY/);
  });

  it('las tablas: FK directa a tenants con RESTRICT, RLS FORCE con NULLIF; la tarea sin DELETE para la app', () => {
    const sql = code(TABLES).replace(/\s+/g, ' ');
    for (const table of NEW_TABLES) {
      expect(sql).toContain(`CREATE TABLE "${table}"`);
      expect(sql).toContain(
        `CONSTRAINT "${table}_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT`,
      );
      expect(sql).toContain(
        `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`,
      );
      expect(sql).toContain(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
    }
    expect(sql).toContain(
      'REVOKE DELETE, TRUNCATE ON "staff_tasks" FROM dentalix_app;',
    );
    expect(
      sql.match(
        /NULLIF\(current_setting\('app\.current_tenant', true\), ''\)::uuid/g,
      )!.length,
    ).toBe(4);
  });

  it('FK compuestas por clínica: sede, paciente, cita del MISMO paciente y la tarea de cada nota', () => {
    const sql = code(TABLES).replace(/\s+/g, ' ');
    expect(sql).toContain(
      'FOREIGN KEY ("tenantId", "locationId") REFERENCES "locations"("tenantId", "id")',
    );
    expect(sql).toContain(
      'FOREIGN KEY ("tenantId", "patientId") REFERENCES "patients"("tenantId", "id")',
    );
    expect(sql).toContain(
      'FOREIGN KEY ("tenantId", "patientId", "appointmentId") REFERENCES "appointments"("tenantId", "patientId", "id")',
    );
    expect(sql).toContain(
      'CHECK ( "appointmentId" IS NULL OR "patientId" IS NOT NULL )',
    );
    expect(sql).toContain(
      'FOREIGN KEY ("tenantId", "taskId") REFERENCES "staff_tasks"("tenantId", "id")',
    );
    expect(sql).toContain(
      'pg_catalog.num_nonnulls("assigneeUserId", "assigneeRole") = 1',
    );
  });

  it('la guarda abre la puerta de la fusión y la lista es la anterior + staff_tasks.patientId', () => {
    const sql = code(TABLES);
    expect(
      sql.match(/public\.dx_patient_merge_gate\(TG_TABLE_NAME/g),
    ).toHaveLength(1);
    expect(mergeList(TABLES)).toEqual(
      [...mergeList(PREVIOUS_MERGE_LIST), 'staff_tasks.patientId'].sort(),
    );
    expect(sql).not.toContain("'staff_task_notes.");
    expect(sql.match(/SET search_path = pg_catalog, pg_temp/g)!.length).toBe(5);
  });
});
