import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  analyzeTables,
  quotedTables,
  vacuumAnalyzeTables,
} from '../support/analyze-tables';

// DX-495-ter: las suites que siembran en bloque y luego comprueban un plan o
// un tiempo analizan las tablas con test/support/analyze-tables. Aquí: el
// helper no interpola nada sin validar, y ningún spec lanza su propio
// ANALYZE (así el patrón y su explicación viven en un solo sitio).

describe('analyzeTables (DX-495-ter)', () => {
  it('una sentencia con todas las tablas, entrecomilladas y sin repetir', async () => {
    const sent: string[] = [];
    await analyzeTables(
      (sql) => {
        sent.push(sql);
        return Promise.resolve();
      },
      'patients',
      'treatment_plans',
      'patients',
    );
    expect(sent).toEqual(['ANALYZE "patients", "treatment_plans"']);
  });

  it('acepta un cliente o transacción de Prisma ($executeRawUnsafe)', async () => {
    const sent: string[] = [];
    const client = {
      $executeRawUnsafe: (sql: string) => {
        sent.push(sql);
        return Promise.resolve(0);
      },
    };
    await analyzeTables(client, 'appointments');
    await vacuumAnalyzeTables(client, 'appointments', 'patients');
    expect(sent).toEqual([
      'ANALYZE "appointments"',
      'VACUUM (ANALYZE) "appointments", "patients"',
    ]);
  });

  it.each([
    '',
    'patients"; DROP TABLE "patients',
    'public.patients',
    '"patients"',
    'pacientes con espacio',
    '1patients',
    'a'.repeat(64),
  ])('rechaza el nombre %j sin ejecutar nada', async (bad) => {
    const run = jest.fn();
    await expect(analyzeTables(run, 'patients', bad)).rejects.toThrow(
      /nombre de tabla no válido/,
    );
    await expect(vacuumAnalyzeTables(run, bad)).rejects.toThrow(
      /nombre de tabla no válido/,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it('sin tablas falla (ANALYZE a secas analizaría la base entera)', async () => {
    const run = jest.fn();
    await expect(analyzeTables(run)).rejects.toThrow(/al menos una tabla/);
    expect(run).not.toHaveBeenCalled();
    expect(() => quotedTables([])).toThrow(/al menos una tabla/);
  });

  it('acepta los nombres de tabla del esquema (minúsculas, mayúsculas, dígitos y _)', () => {
    expect(quotedTables(['patient_recalls', 'Tenant', 'dx2_x'])).toBe(
      '"patient_recalls", "Tenant", "dx2_x"',
    );
  });
});

// Un ANALYZE (o VACUUM ... ANALYZE) que el spec manda por su cuenta. No
// cuenta EXPLAIN (ANALYZE ...), que empieza por EXPLAIN.
const OWN_ANALYZE =
  /\$(?:executeRaw|executeRawUnsafe|queryRaw|queryRawUnsafe)\s*\(?\s*[`'"]\s*(?:VACUUM\b[^`'"]*?)?\bANALYZE\b/;

// Excepciones con su porqué:
// - patient-imports-undo-10k: reproduce lo que deja el autovacuum en TODA la
//   base (`ANALYZE` sin tablas) y un `VACUUM (ANALYZE, TRUNCATE off)` que no
//   recorta la tabla; ninguno de los dos es «analizar lo sembrado».
const EXEMPT = new Set(['patient-imports-undo-10k.int-spec.ts']);

const TEST = join(__dirname, '..');
const SPECS = readdirSync(TEST).filter((f) => /\.(int|e2e)-spec\.ts$/.test(f));

describe('ningún spec lanza su propio ANALYZE (DX-495-ter)', () => {
  it('el patrón ve las formas que había antes del helper', () => {
    for (const sample of [
      'await raw.$executeRawUnsafe(\'ANALYZE "patients"\');',
      'await raw.$executeRaw`ANALYZE "payments"`;',
      'await raw.$executeRawUnsafe(`VACUUM ANALYZE "${table}"`);',
      'await raw.$executeRawUnsafe(\'VACUUM (ANALYZE) "appointments"\');',
      'await tx.$executeRawUnsafe(\'ANALYZE "payments"\');',
    ]) {
      expect(sample).toMatch(OWN_ANALYZE);
    }
    expect('tx.$queryRaw`EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1`').not.toMatch(
      OWN_ANALYZE,
    );
  });

  it('usan analyzeTables / vacuumAnalyzeTables', () => {
    expect(SPECS.length).toBeGreaterThan(300);
    expect(
      SPECS.filter(
        (f) =>
          !EXEMPT.has(f) &&
          OWN_ANALYZE.test(readFileSync(join(TEST, f), 'utf8')),
      ),
    ).toEqual([]);
  });

  it('las excepciones siguen teniendo su ANALYZE propio (si no, sobran)', () => {
    for (const f of EXEMPT) {
      expect(readFileSync(join(TEST, f), 'utf8')).toMatch(OWN_ANALYZE);
    }
  });
});
