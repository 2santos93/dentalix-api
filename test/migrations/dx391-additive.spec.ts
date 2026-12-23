import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-391: avisos automáticos de recall. Cuatro migraciones: los dos valores de
// enum, cada uno en su fichero; las dos tablas nuevas (RLS FORCE con NULLIF,
// sin DELETE para la app); y la validación del CHECK aparte. Única relajación:
// recall_contacts."authorId" admite NULL (el aviso automático no tiene autor);
// el código anterior siempre lo rellena.

const code = (migration: string): string =>
  readFileSync(
    join(__dirname, '../../prisma/migrations', migration, 'migration.sql'),
    'utf8',
  )
    .replace(/--[^\n]*/g, '')
    .trim();

const TEMPLATE = '20270224090000_dx391_email_template';
const OUTCOME = '20270224090100_dx391_recall_contact_outcome';
const TABLES = '20270224090200_dx391_recall_notices';
const VALIDATE = '20270224090300_dx391_validate';
const ALL = [TEMPLATE, OUTCOME, TABLES, VALIDATE];
const PREVIOUS_MERGE_LIST = '20270221140200_dx444_photo_series';

function mergeList(migration: string): string[] {
  const sql = code(migration);
  const body = sql.slice(
    sql.indexOf('CREATE OR REPLACE FUNCTION public.dx_patient_merge_tables()'),
  );
  return [...body.matchAll(/'([a-z_]+\.[A-Za-z]+)'/g)].map((m) => m[1]);
}

describe('DX-391: migraciones aditivas', () => {
  it.each(ALL)('%s fija lock_timeout antes de la primera sentencia', (m) => {
    expect(code(m)).toMatch(/^SET LOCAL lock_timeout = '5s';/);
  });

  it('ninguna borra, renombra ni recorre filas; solo authorId deja de ser NOT NULL', () => {
    for (const m of ALL) {
      expect(code(m)).not.toMatch(
        /\bDROP\s+(TABLE|COLUMN|TYPE|INDEX)\b|\bRENAME\b|SET\s+NOT\s+NULL|^\s*TRUNCATE\b|^\s*UPDATE\b|^\s*DELETE\b|DISABLE\s+TRIGGER/im,
      );
    }
    expect(code(TABLES).match(/DROP NOT NULL/g)).toEqual(['DROP NOT NULL']);
    expect(code(TABLES)).toContain(
      'ALTER TABLE "recall_contacts" ALTER COLUMN "authorId" DROP NOT NULL;',
    );
  });

  it.each([
    [
      TEMPLATE,
      `ALTER TYPE "EmailTemplate" ADD VALUE IF NOT EXISTS 'recall-notice';`,
    ],
    [
      OUTCOME,
      `ALTER TYPE "RecallContactOutcome" ADD VALUE IF NOT EXISTS 'NOTICE_SENT';`,
    ],
  ])('%s: el valor de enum va solo en su fichero', (m, statement) => {
    expect(
      code(m)
        .replace(/^SET LOCAL lock_timeout = '5s';/, '')
        .trim(),
    ).toBe(statement);
  });

  it('las tablas: RLS FORCE y lo que la app no puede hacer', () => {
    const sql = code(TABLES).replace(/\s+/g, ' ');
    for (const [table, revoked] of [
      ['location_recall_notice_settings', 'DELETE, TRUNCATE'],
      ['recall_notices', 'UPDATE, DELETE, TRUNCATE'],
    ]) {
      expect(sql).toContain(`CREATE TABLE "${table}"`);
      expect(sql).toContain(
        `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`,
      );
      expect(sql).toContain(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(
        `REVOKE ${revoked} ON "${table}" FROM dentalix_app;`,
      );
    }
  });

  it('el CHECK del autor nace NOT VALID y se valida en su propio fichero', () => {
    expect(code(TABLES)).toMatch(
      /"recall_contacts_author_check"[\s\S]*?NOT VALID;/,
    );
    expect(code(VALIDATE)).toMatch(
      /VALIDATE CONSTRAINT "recall_contacts_author_check";/,
    );
  });

  it('la lista de la fusión es la anterior + los avisos', () => {
    expect(mergeList(TABLES)).toEqual(
      [...mergeList(PREVIOUS_MERGE_LIST), 'recall_notices.patientId'].sort(),
    );
  });
});

describe('DX-391 (B): el enlace de autorreserva', () => {
  const LINKS = '20270224090400_dx391_recall_booking_links';
  const LINKS_VALIDATE = '20270224090500_dx391_recall_booking_links_validate';

  it('solo añade, con lock_timeout primero', () => {
    for (const m of [LINKS, LINKS_VALIDATE]) {
      expect(code(m)).toMatch(/^SET LOCAL lock_timeout = '5s';/);
      // Lo único que se sustituye: el CHECK de actor, por su unión.
      expect(
        code(m).replace('DROP CONSTRAINT "audit_events_actor_check"', ''),
      ).not.toMatch(
        /\bDROP\b|\bRENAME\b|SET\s+NOT\s+NULL|^\s*UPDATE\b|^\s*DELETE\b/im,
      );
    }
  });

  it('RLS FORCE, sin borrado para la app y la FK validada aparte', () => {
    const sql = code(LINKS);
    expect(sql).toContain(
      'ALTER TABLE "recall_booking_links" FORCE ROW LEVEL SECURITY;',
    );
    expect(sql).toContain(
      'REVOKE DELETE, TRUNCATE ON "recall_booking_links" FROM dentalix_app;',
    );
    expect(sql).toMatch(
      /"online_booking_verifications_recall_link_fkey"[\s\S]*?NOT VALID;/,
    );
    expect(code(LINKS_VALIDATE)).toContain(
      'VALIDATE CONSTRAINT "online_booking_verifications_recall_link_fkey";',
    );
  });

  it('el CHECK de actor es el de DX-126 + abrir el enlace, validado aparte', () => {
    const check = (m: string) =>
      /ADD CONSTRAINT "audit_events_actor_check"[\s\S]*?NOT VALID;/
        .exec(code(m))![0]
        .replace(/\s+/g, ' ');
    expect(
      check(LINKS).replace(", 'ONLINE_BOOKING_RECALL_LINK_OPENED'", ''),
    ).toBe(check('20270214100100_dx126_whatsapp_reminders'));
    expect(check(LINKS)).toContain('ONLINE_BOOKING_RECALL_LINK_OPENED');
    expect(code(LINKS_VALIDATE)).toContain(
      'VALIDATE CONSTRAINT "audit_events_actor_check";',
    );
  });

  it('la lista de la fusión es la anterior + el enlace', () => {
    expect(mergeList(LINKS)).toEqual(
      [...mergeList(TABLES), 'recall_booking_links.patientId'].sort(),
    );
  });
});

describe('DX-391 (C): la historia de vencimientos', () => {
  const HISTORY = '20270224090600_dx391_recall_due_history';

  it('solo añade, con lock_timeout primero; RLS FORCE e inmutable para la app', () => {
    const sql = code(HISTORY);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';/);
    expect(sql).not.toMatch(
      /\bDROP\b|\bRENAME\b|SET\s+NOT\s+NULL|^\s*UPDATE\b|^\s*DELETE\b/im,
    );
    expect(sql).toContain(
      'ALTER TABLE "recall_due_history" FORCE ROW LEVEL SECURITY;',
    );
    expect(sql).toContain(
      'REVOKE UPDATE, DELETE, TRUNCATE ON "recall_due_history" FROM dentalix_app;',
    );
  });

  it('la lista de la fusión es la anterior + la historia', () => {
    expect(mergeList(HISTORY)).toEqual(
      [
        ...mergeList('20270224090400_dx391_recall_booking_links'),
        'recall_due_history.patientId',
      ].sort(),
    );
  });
});
