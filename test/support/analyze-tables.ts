/**
 * Estadísticas al día tras sembrar en bloque (DX-495-ter).
 *
 * Postgres planifica con las estadísticas de `pg_statistic` y `pg_class`
 * (`reltuples`, `relpages`, `relallvisible`). Tras un `createMany` o un
 * `INSERT ... SELECT` grande, esas estadísticas son las que dejó la suite
 * anterior (TRUNCATE y DELETE no las borran) o las de la tabla vacía, hasta
 * que pase el autovacuum, y su ritmo depende de la carga del runner. Una suite
 * que siembra y luego comprueba un plan (EXPLAIN), mide un tiempo o encadena
 * otro INSERT ... SELECT que une lo sembrado tiene que analizar las tablas
 * que siembra: si no, su resultado depende del orden de las suites (DX-547:
 * empate de índices con la tabla casi vacía) o del autovacuum (DX-172: bucle
 * anidado de 12 000 × 12 000 por estimar 1 fila).
 *
 * - `analyzeTables`: `ANALYZE` de las tablas.
 * - `vacuumAnalyzeTables`: `VACUUM (ANALYZE)`, que además deja el mapa de
 *   visibilidad como el autovacuum en producción (los recorridos solo de
 *   índice cuentan con él). No vale dentro de una transacción.
 *
 * Una sola sentencia para todas las tablas. Los nombres se comprueban contra
 * un patrón de identificador simple antes de entrecomillarlos: nada de lo que
 * llegue aquí se interpola sin validar.
 */

/** Ejecuta SQL en crudo: un cliente o transacción de Prisma, o una función. */
export type RawSqlExecutor =
  | { $executeRawUnsafe(query: string): PromiseLike<unknown> }
  | ((query: string) => PromiseLike<unknown>);

/** Nombre de tabla sin esquema: letras, dígitos y `_`, hasta 63 bytes. */
const SAFE_TABLE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** `"t1", "t2"` validados; falla si no hay tablas o alguna no es segura. */
export function quotedTables(tables: readonly string[]): string {
  if (tables.length === 0) {
    // Sin tablas, ANALYZE analizaría la base entera: nunca por descuido.
    throw new Error('analyzeTables: indica al menos una tabla');
  }
  for (const table of tables) {
    if (!SAFE_TABLE.test(table)) {
      throw new Error(
        `analyzeTables: nombre de tabla no válido: ${JSON.stringify(table)}`,
      );
    }
  }
  return [...new Set(tables)].map((t) => `"${t}"`).join(', ');
}

function run(raw: RawSqlExecutor, sql: string): PromiseLike<unknown> {
  return typeof raw === 'function' ? raw(sql) : raw.$executeRawUnsafe(sql);
}

/** `ANALYZE` de las tablas sembradas, en una sentencia. */
export async function analyzeTables(
  raw: RawSqlExecutor,
  ...tables: string[]
): Promise<void> {
  await run(raw, `ANALYZE ${quotedTables(tables)}`);
}

/** `VACUUM (ANALYZE)` de las tablas: estadísticas y mapa de visibilidad. */
export async function vacuumAnalyzeTables(
  raw: RawSqlExecutor,
  ...tables: string[]
): Promise<void> {
  await run(raw, `VACUUM (ANALYZE) ${quotedTables(tables)}`);
}
