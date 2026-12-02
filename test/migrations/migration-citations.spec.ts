import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// DX-477 (DB-073): las pistas de rollback de las migraciones
// (`npx prisma migrate resolve --rolled-back <migración>`) y cualquier otro
// nombre de migración citado en ellas tienen que existir. Si se renumera una
// migración y su comentario no, en un incidente se marca como deshecha OTRA
// (20261109100000 pasó de dx461 a dx339).
//
// Las migraciones ya aplicadas no se editan (cambiaría su checksum): sus citas
// rotas están en prisma/migration-errata.json con la correcta. Esta guarda
// falla si aparece una cita rota que no está ahí, si una errata apunta a una
// migración que no existe o si una errata ya no hace falta.

const MIGRATIONS = join(__dirname, '..', '..', 'prisma', 'migrations');
const ERRATA_FILE = join(
  __dirname,
  '..',
  '..',
  'prisma',
  'migration-errata.json',
);

interface Erratum {
  migracion: string;
  cita: string;
  correcta: string;
  uso: string;
}

const CITATION = /\b(\d{14}_[a-z0-9_]*)/g;

/**
 * Problemas de las citas de `files` (nombre de migración → SQL) frente a los
 * directorios que existen y las erratas. Una cita cortada que acaba en `_`
 * (salto de línea o `…`) vale si algún directorio empieza por ella.
 */
function citationProblems(
  files: ReadonlyMap<string, string>,
  errata: readonly Erratum[],
): string[] {
  const names = new Set(files.keys());
  const known = (cita: string): boolean =>
    names.has(cita) ||
    (cita.endsWith('_') && [...names].some((n) => n.startsWith(cita)));
  const problems: string[] = [];
  const used = new Set<Erratum>();
  for (const [migration, sql] of files) {
    for (const [, cita] of sql.matchAll(CITATION)) {
      if (known(cita)) continue;
      const erratum = errata.find(
        (e) => e.migracion === migration && e.cita === cita,
      );
      if (erratum) {
        used.add(erratum);
        continue;
      }
      problems.push(`${migration} cita ${cita}, que no existe`);
    }
  }
  for (const e of errata) {
    if (!names.has(e.correcta)) {
      problems.push(`errata de ${e.migracion}: ${e.correcta} no existe`);
    }
    if (!used.has(e)) {
      problems.push(
        `errata de ${e.migracion}: ya no cita ${e.cita} (o la cita existe); quítala`,
      );
    }
  }
  return [...new Set(problems)].sort();
}

function migrationFiles(): Map<string, string> {
  return new Map(
    readdirSync(MIGRATIONS, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => [
        e.name,
        readFileSync(join(MIGRATIONS, e.name, 'migration.sql'), 'utf8'),
      ]),
  );
}

const errata = (
  JSON.parse(readFileSync(ERRATA_FILE, 'utf8')) as { erratas: Erratum[] }
).erratas;

describe('DX-477 · nombres de migración citados en las migraciones', () => {
  it('toda cita existe o tiene su errata, y toda errata hace falta', () => {
    expect(citationProblems(migrationFiles(), errata)).toEqual([]);
  });

  it('las erratas de pistas de rollback corrigen a una migración que sí existe', () => {
    const files = migrationFiles();
    const rollbacks = errata.filter((e) => e.uso.includes('rolled-back'));
    expect(rollbacks.length).toBeGreaterThan(0);
    for (const e of rollbacks) {
      expect(files.has(e.correcta)).toBe(true);
      // La pista rota es de la propia migración: se deshace a sí misma.
      expect(e.correcta).toBe(e.migracion);
    }
  });

  describe('casos inventados', () => {
    const base = new Map([
      ['20270101090000_dx1_a', '-- nada'],
      ['20270101090100_dx1_b', '-- usa 20270101090000_dx1_a'],
    ]);

    it('una pista de rollback a una migración inexistente falla', () => {
      const files = new Map(base).set(
        '20270101090200_dx1_c',
        '-- Si falla: `npx prisma migrate resolve --rolled-back\n-- 20270101080200_dx1_c` y repetir.',
      );
      expect(citationProblems(files, [])).toEqual([
        '20270101090200_dx1_c cita 20270101080200_dx1_c, que no existe',
      ]);
    });

    it('con su errata pasa; una errata sobrante o con la correcta inexistente falla', () => {
      const files = new Map(base).set(
        '20270101090200_dx1_c',
        '-- --rolled-back 20270101080200_dx1_c',
      );
      const ok: Erratum = {
        migracion: '20270101090200_dx1_c',
        cita: '20270101080200_dx1_c',
        correcta: '20270101090200_dx1_c',
        uso: 'pista de rollback (migrate resolve --rolled-back)',
      };
      expect(citationProblems(files, [ok])).toEqual([]);
      expect(
        citationProblems(files, [
          ok,
          { ...ok, migracion: '20270101090100_dx1_b', correcta: 'x' },
        ]),
      ).toEqual([
        'errata de 20270101090100_dx1_b: x no existe',
        'errata de 20270101090100_dx1_b: ya no cita 20270101080200_dx1_c (o la cita existe); quítala',
      ]);
    });

    it('una cita cortada por un salto de línea vale si hay una migración con ese prefijo', () => {
      const files = new Map(base).set(
        '20270101090200_dx1_c',
        '-- como 20270101090000_dx1_\n-- a; no como 20270101090000_dx9_',
      );
      expect(citationProblems(files, [])).toEqual([
        '20270101090200_dx1_c cita 20270101090000_dx9_, que no existe',
      ]);
    });
  });
});
