import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP_TABLE_PRIVILEGES,
  APP_UPDATE_COLUMNS,
  expectedAppTablePrivileges,
} from '../../prisma/app-role-privileges';

// DX-477 (DB-072): los recortes de privilegios de dentalix_app tienen una
// sola fuente de verdad (prisma/app-role-privileges.ts y
// prisma/append-only-tables.ts). Aquí, sin base de datos:
//   - el bloque DX-477 de docker/prod/create-app-role.sql repite la misma
//     lista (si no, repetir el bootstrap devolvería lo que la migración quitó);
//   - todo `REVOKE … FROM dentalix_app` literal de una migración (salvo solo
//     TRUNCATE, que la app nunca recibe) cae en una tabla declarada.
// La comparación con la base migrada de verdad está en
// test/app-role-rerun.int-spec.ts.

const ROOT = join(__dirname, '..', '..');
const SCRIPT = join(ROOT, 'docker/prod/create-app-role.sql');
const MIGRATIONS = join(ROOT, 'prisma/migrations');

/** Líneas `tabla=privilegios=columnas` del bloque DX-477 del script. */
function scriptEntries(sql: string): string[] {
  const start = sql.indexOf('-- DX-477');
  if (start < 0) return [];
  const block = /FOREACH entry IN ARRAY ARRAY\[([\s\S]*?)\]/.exec(
    sql.slice(start),
  );
  if (!block) return [];
  return [...block[1].matchAll(/'([^']*)'/g)].map((m) => m[1]).sort();
}

/** Las mismas líneas, construidas desde la fuente de verdad. */
function declaredEntries(): string[] {
  return Object.entries(APP_TABLE_PRIVILEGES)
    .map(([table, privileges]) => {
      const columns = APP_UPDATE_COLUMNS[table];
      return `${table}=${privileges.join(',')}${columns ? `=${columns.join(',')}` : ''}`;
    })
    .sort();
}

const REVOKE =
  /REVOKE\s+([A-Z, ]+?)\s+ON\s+(?:TABLE\s+)?(?:public\.)?"?([a-z0-9_]+)"?\s+FROM\s+"?dentalix_app"?/g;

/**
 * Tablas a las que un SQL de migración quita a dentalix_app algo más que
 * TRUNCATE (o REFERENCES/TRIGGER, que tampoco recibe nunca) y que no están en
 * `declared`.
 */
function undeclaredRevokes(
  sql: string,
  declared: ReadonlySet<string>,
): string[] {
  const found = new Set<string>();
  for (const [, privileges, table] of sql.matchAll(REVOKE)) {
    const meaningful = privileges
      .split(',')
      .map((p) => p.trim())
      .filter((p) => !['TRUNCATE', 'REFERENCES', 'TRIGGER'].includes(p));
    if (meaningful.length > 0 && !declared.has(table)) found.add(table);
  }
  return [...found].sort();
}

describe('DX-477 · recortes de dentalix_app: script y migraciones con la misma lista', () => {
  const declared = new Set(expectedAppTablePrivileges().keys());

  it('el bloque DX-477 de create-app-role.sql es exactamente APP_TABLE_PRIVILEGES', () => {
    expect(scriptEntries(readFileSync(SCRIPT, 'utf8'))).toEqual(
      declaredEntries(),
    );
  });

  it('APP_UPDATE_COLUMNS solo cubre tablas sin UPDATE de tabla', () => {
    for (const table of Object.keys(APP_UPDATE_COLUMNS)) {
      expect(APP_TABLE_PRIVILEGES[table]).toBeDefined();
      expect(APP_TABLE_PRIVILEGES[table]).not.toContain('UPDATE');
    }
  });

  it('todo REVOKE … FROM dentalix_app de las migraciones cae en una tabla declarada', () => {
    const offenders = readdirSync(MIGRATIONS, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .flatMap((e) =>
        undeclaredRevokes(
          readFileSync(join(MIGRATIONS, e.name, 'migration.sql'), 'utf8'),
          declared,
        ).map((table) => `${e.name}: ${table}`),
      );
    expect(offenders).toEqual([]);
  });

  it('caso inventado: una migración que recorta una tabla sin declararla falla', () => {
    const sql = [
      'REVOKE UPDATE, DELETE, TRUNCATE ON "tabla_inventada" FROM dentalix_app;',
      'REVOKE ALL ON public.otra_inventada FROM "dentalix_app";',
      'REVOKE TRUNCATE ON "solo_truncate" FROM dentalix_app;',
      'REVOKE DELETE ON "exchange_provider_budget" FROM dentalix_app;',
    ].join('\n');
    expect(undeclaredRevokes(sql, declared)).toEqual([
      'otra_inventada',
      'tabla_inventada',
    ]);
  });

  it('caso inventado: un script sin la línea de una tabla no coincide', () => {
    const sql = readFileSync(SCRIPT, 'utf8').replace(
      "    'exchange_provider_budget=',\n",
      '',
    );
    expect(scriptEntries(sql)).not.toEqual(declaredEntries());
    expect(scriptEntries(sql)).not.toContain('exchange_provider_budget=');
  });
});
