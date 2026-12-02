import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  APP_TABLE_PRIVILEGES,
  DEFAULT_APP_TABLE_PRIVILEGES,
  expectedAppColumnUpdates,
  expectedAppTablePrivileges,
} from '../prisma/app-role-privileges';
import {
  NO_APP_DELETE,
  NO_APP_UPDATE_DELETE,
} from '../prisma/append-only-tables';

// DX-477 (DB-072): repetir docker/prod/create-app-role.sql sobre una base ya
// migrada no puede devolver a dentalix_app nada que una migración le quitó.
// 1. Lo que deja `migrate deploy` (la base de test) es lo que declaran
//    prisma/app-role-privileges.ts y prisma/append-only-tables.ts, tabla a
//    tabla y columna a columna: una migración que recorte sin declararlo
//    falla aquí.
// 2. El script, ejecutado DOS veces con psql dentro de una transacción que
//    se deshace al final, deja exactamente los mismos privilegios efectivos
//    (tablas, columnas, secuencias, funciones, esquema y base).

const ROOT = join(__dirname, '..');
const SCRIPT = join(ROOT, 'docker/prod/create-app-role.sql');
const PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
];

const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

/** psql no acepta el `?schema=public` de las URL de Prisma. */
const psqlUrl = (url: string): string => {
  const u = new URL(url);
  u.search = '';
  return u.toString();
};

/** Privilegios efectivos de dentalix_app, una fila de texto por privilegio. */
const SNAPSHOT = `
  SELECT 'table:' || c.relname || ':' || p AS line
    FROM pg_catalog.pg_class c
    CROSS JOIN pg_catalog.unnest(ARRAY['${PRIVILEGES.join("','")}']) AS p
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
     AND pg_catalog.has_table_privilege('dentalix_app', c.oid, p)
  UNION ALL
  SELECT 'column:' || c.relname || '.' || a.attname || ':' || x.privilege_type
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid,
         pg_catalog.aclexplode(a.attacl) x
   WHERE c.relnamespace = 'public'::regnamespace
     AND x.grantee = 'dentalix_app'::regrole
  UNION ALL
  SELECT 'sequence:' || c.relname || ':' || p
    FROM pg_catalog.pg_class c
    CROSS JOIN pg_catalog.unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) AS p
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'S'
     AND pg_catalog.has_sequence_privilege('dentalix_app', c.oid, p)
  UNION ALL
  SELECT 'function:' || f.oid::regprocedure::text
    FROM pg_catalog.pg_proc f
   WHERE f.pronamespace = 'public'::regnamespace
     AND pg_catalog.has_function_privilege('dentalix_app', f.oid, 'EXECUTE')
  UNION ALL
  SELECT 'schema:public:' || p
    FROM pg_catalog.unnest(ARRAY['USAGE', 'CREATE']) AS p
   WHERE pg_catalog.has_schema_privilege('dentalix_app', 'public', p)
  UNION ALL
  SELECT 'database:' || p
    FROM pg_catalog.unnest(ARRAY['CONNECT', 'CREATE', 'TEMPORARY']) AS p
   WHERE pg_catalog.has_database_privilege('dentalix_app', pg_catalog.current_database(), p)`;

interface Rerun {
  status: number | null;
  out: string;
  before: number;
  changed: string[];
  checks: string[];
}

/**
 * Foto, script dos veces, foto otra vez y ROLLBACK: la base de test queda
 * como estaba aunque el script devolviera privilegios.
 */
function rerunScriptTwice(): Rerun {
  const restricted = [
    ...NO_APP_UPDATE_DELETE,
    ...NO_APP_DELETE,
    ...Object.entries(APP_TABLE_PRIVILEGES)
      .filter(([, privileges]) => !privileges.includes('DELETE'))
      .map(([table]) => table),
  ];
  const input = [
    'BEGIN;',
    `CREATE TEMP TABLE dx477_before AS ${SNAPSHOT};`,
    `\\i ${SCRIPT}`,
    `\\i ${SCRIPT}`,
    `CREATE TEMP TABLE dx477_after AS ${SNAPSHOT};`,
    "SELECT 'BEFORE|' || count(*) FROM dx477_before;",
    `SELECT 'CHANGED|+' || line FROM (SELECT line FROM dx477_after EXCEPT SELECT line FROM dx477_before) s
     UNION ALL
     SELECT 'CHANGED|-' || line FROM (SELECT line FROM dx477_before EXCEPT SELECT line FROM dx477_after) s
     ORDER BY 1;`,
    `SELECT 'CHECK|' || line FROM dx477_after
      WHERE line LIKE 'table:exchange\\_provider\\_budget:%'
         OR (line LIKE 'table:%:DELETE'
             AND split_part(line, ':', 2) = ANY(ARRAY['${restricted.join("','")}']))
      ORDER BY 1;`,
    'ROLLBACK;',
  ].join('\n');
  const r = spawnSync(
    'psql',
    [
      psqlUrl(process.env.DIRECT_URL ?? ''),
      '-X',
      '-q',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { input, encoding: 'utf8' },
  );
  const lines = (r.stdout ?? '').split('\n');
  const tagged = (tag: string) =>
    lines
      .filter((l) => l.startsWith(`${tag}|`))
      .map((l) => l.slice(tag.length + 1));
  return {
    status: r.status,
    out: `${r.stdout}${r.stderr}`,
    before: Number(tagged('BEFORE')[0] ?? 0),
    changed: tagged('CHANGED'),
    checks: tagged('CHECK'),
  };
}

describe('DX-477 · create-app-role.sql repetido no reabre privilegios (int)', () => {
  afterAll(async () => {
    await owner.$disconnect();
  });

  it('tras migrate deploy, cada tabla tiene los privilegios declarados', async () => {
    const rows = await owner.$queryRaw<
      { relname: string; privileges: string[] }[]
    >`
      SELECT c.relname,
             ARRAY(SELECT p FROM unnest(${PRIVILEGES}::text[]) WITH ORDINALITY AS u(p, n)
                    WHERE has_table_privilege('dentalix_app', c.oid, p) ORDER BY n) AS privileges
        FROM pg_class c
       WHERE c.relnamespace = 'public'::regnamespace
         AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       ORDER BY 1`;
    const expected = expectedAppTablePrivileges();
    const found = new Map(rows.map((r) => [r.relname, r.privileges]));
    // Toda tabla declarada existe (una lista con una tabla que ya no está es
    // una lista que nadie revisa).
    expect([...expected.keys()].filter((t) => !found.has(t))).toEqual([]);
    const mismatches = rows
      .map((r) => ({
        table: r.relname,
        found: r.privileges.join(','),
        expected: (
          expected.get(r.relname) ?? DEFAULT_APP_TABLE_PRIVILEGES
        ).join(','),
      }))
      .filter((m) => m.found !== m.expected);
    expect(mismatches).toEqual([]);
  });

  it('tras migrate deploy, el UPDATE por columnas es el declarado', async () => {
    const rows = await owner.$queryRaw<{ name: string }[]>`
      SELECT c.relname || '.' || a.attname AS name
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid,
             aclexplode(a.attacl) x
       WHERE c.relnamespace = 'public'::regnamespace
         AND x.grantee = 'dentalix_app'::regrole
         AND x.privilege_type = 'UPDATE'
       ORDER BY 1`;
    expect(rows.map((r) => r.name)).toEqual(expectedAppColumnUpdates());
    const others = await owner.$queryRaw<{ name: string }[]>`
      SELECT c.relname || '.' || a.attname || ':' || x.privilege_type AS name
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid,
             aclexplode(a.attacl) x
       WHERE c.relnamespace = 'public'::regnamespace
         AND x.grantee = 'dentalix_app'::regrole
         AND x.privilege_type <> 'UPDATE'`;
    expect(others).toEqual([]);
  });

  it('dos ejecuciones seguidas dejan los mismos privilegios efectivos que migrate deploy', () => {
    const r = rerunScriptTwice();
    expect({ status: r.status, out: r.status === 0 ? '' : r.out }).toEqual({
      status: 0,
      out: '',
    });
    // La foto no está vacía (si lo estuviera, la comparación no probaría nada).
    expect(r.before).toBeGreaterThan(500);
    expect(r.changed).toEqual([]);
    // Ni rastro de privilegios sobre el tope global del proveedor (SEC-058)
    // ni DELETE en las tablas que no se borran.
    expect(r.checks).toEqual([]);
  }, 60_000);
});
