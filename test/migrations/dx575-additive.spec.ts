import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-575: asistente de WhatsApp. Dos tablas nuevas (RLS FORCE con NULLIF, sin
// DELETE para la app), columnas anulables y CHECK que solo se amplían: nacen
// NOT VALID y se validan en su propio fichero.

const raw = (migration: string): string =>
  readFileSync(
    join(__dirname, '../../prisma/migrations', migration, 'migration.sql'),
    'utf8',
  );
const code = (migration: string): string =>
  raw(migration)
    .replace(/--[^\n]*/g, '')
    .trim();
const flat = (sql: string): string => sql.replace(/\s+/g, ' ');

const MAIN = '20270224090700_dx575_whatsapp_assistant';
const VALIDATE = '20270224090800_dx575_validate';
const MOVE = '20270224090900_dx575_assistant_move_audit';
const MOVE_VALIDATE = '20270224091000_dx575_move_audit_validate';
const BOOK = '20270224091100_dx575_assistant_booking';
const BOOK_VALIDATE = '20270224091200_dx575_booking_validate';
const PREVIOUS_ACTOR_CHECK = '20270224090400_dx391_recall_booking_links';

const ALL = [MAIN, VALIDATE, MOVE, MOVE_VALIDATE, BOOK, BOOK_VALIDATE];

function actorCheck(migration: string): string {
  const sql = code(migration);
  const start = sql.indexOf('ADD CONSTRAINT "audit_events_actor_check"');
  return flat(sql.slice(start, sql.indexOf(') NOT VALID;', start))).trim();
}

describe('DX-575: migraciones aditivas', () => {
  it.each(ALL)('%s fija lock_timeout antes de la primera sentencia', (m) => {
    expect(code(m)).toMatch(/^SET LOCAL lock_timeout = '5s';/);
  });

  it('ninguna borra, renombra ni recorre filas', () => {
    for (const m of ALL) {
      expect(code(m)).not.toMatch(
        /\bDROP\s+(TABLE|COLUMN|TYPE|INDEX)\b|\bRENAME\b|SET\s+NOT\s+NULL|^\s*TRUNCATE\b|^\s*UPDATE\b|^\s*DELETE\b|DISABLE\s+TRIGGER/im,
      );
    }
  });

  it.each([
    'location_whatsapp_assistant_settings',
    'whatsapp_assistant_sessions',
  ])('%s: RLS FORCE y sin DELETE para la app', (table) => {
    const sql = flat(code(MAIN));
    expect(sql).toContain(`CREATE TABLE "${table}"`);
    expect(sql).toContain(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
    expect(sql).toContain(
      `CREATE POLICY tenant_isolation ON "${table}" USING ("tenantId" = NULLIF(`,
    );
    expect(sql).toContain(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
    expect(sql).toContain(
      `REVOKE DELETE, TRUNCATE ON "${table}" FROM dentalix_app;`,
    );
  });

  it('cada CHECK sustituido nace NOT VALID y se valida en el otro fichero', () => {
    const added = [
      ...code(MAIN).matchAll(/ADD CONSTRAINT "([a-z_]+_check)"[\s\S]*?;/g),
    ];
    expect(added.map((m) => m[1]).sort()).toEqual([
      'audit_events_actor_check',
      'outbound_messages_whatsapp_check',
      'staff_tasks_contact_check',
      'staff_tasks_origin_check',
      'whatsapp_inbound_messages_kind_check',
    ]);
    for (const [statement, name] of added) {
      expect(statement).toMatch(/NOT VALID;$/);
      expect(code(VALIDATE)).toContain(`VALIDATE CONSTRAINT "${name}";`);
    }
  });

  it('el CHECK de actor conserva entero el anterior y solo añade ramas', () => {
    const before = actorCheck(PREVIOUS_ACTOR_CHECK);
    const after = actorCheck(MAIN);
    expect(before.length).toBeGreaterThan(1000);
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length)).toContain("'ASSISTANT'");
  });

  it('mover la cita desde el asistente solo añade su rama, validada aparte', () => {
    const before = actorCheck(MAIN);
    const after = actorCheck(MOVE);
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length)).toContain("= 'APPOINTMENT_MOVED'");
    expect(code(MOVE)).toMatch(/\) NOT VALID;$/);
    expect(code(MOVE_VALIDATE)).toContain(
      'VALIDATE CONSTRAINT "audit_events_actor_check";',
    );
  });

  it('pedir cita: el autor solo falta en los prospectos del asistente y todo se valida aparte', () => {
    const before = actorCheck(MOVE);
    const after = actorCheck(BOOK);
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length)).toContain("'LEAD_CREATED'");
    expect(flat(code(BOOK))).toContain(
      'CHECK (("createdById" IS NULL) = "fromAssistant") NOT VALID;',
    );
    const added = [
      ...code(BOOK).matchAll(/ADD CONSTRAINT "([a-z_]+_check)"[\s\S]*?;/g),
    ];
    expect(added).toHaveLength(3);
    for (const [statement, name] of added) {
      expect(statement).toMatch(/NOT VALID;$/);
      expect(code(BOOK_VALIDATE)).toContain(`VALIDATE CONSTRAINT "${name}";`);
    }
  });
});
