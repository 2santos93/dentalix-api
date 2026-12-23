import { Prisma, PrismaClient } from '@prisma/client';

// DX-391-bis y DX-391-ter · ningún trigger por sentencia que compara las filas
// de antes y de después se vuelve cuadrático en una escritura masiva cuando la
// conexión ya lo usó con pocas filas (PL/pgSQL reutiliza el plan del primer
// uso, y un cruce de old_rows y new_rows queda como bucle anidado). La lista
// sale del catálogo: un trigger nuevo entra solo.
//
// Cada función REAL se engancha a una tabla temporal con las columnas de la
// suya; las filas solo llevan id y nada relevante cambia, así que no escribe.
// Todo en una transacción que se deshace.
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

/** Con el plan malo, de 10 s para arriba; con el bueno, décimas. */
const ROWS = 16_000;
const TIMEOUT_MS = 6_000;

class Rollback extends Error {}

interface TransitionTrigger {
  table: string;
  fn: string;
}

const q = (name: string) => Prisma.raw(`"${name.replaceAll('"', '""')}"`);

async function bulkUpdateAfterEmptyOne({
  table,
  fn,
}: TransitionTrigger): Promise<number> {
  let updated = 0;
  await owner
    .$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(TIMEOUT_MS)}, true)`;
        await tx.$executeRaw`CREATE TEMP TABLE transition_probe AS SELECT * FROM public.${q(table)} LIMIT 0`;
        await tx.$executeRaw`ALTER TABLE transition_probe ADD COLUMN touched integer`;
        await tx.$executeRaw`
          INSERT INTO transition_probe ("id")
          SELECT gen_random_uuid() FROM generate_series(1, ${ROWS}::int)`;
        await tx.$executeRaw`
          CREATE TRIGGER transition_probe AFTER UPDATE ON transition_probe
          REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
          FOR EACH STATEMENT EXECUTE FUNCTION public.${q(fn)}()`;
        await tx.$executeRaw`UPDATE transition_probe SET touched = 1 WHERE FALSE`;
        updated = await tx.$executeRaw`UPDATE transition_probe SET touched = 2`;
        throw new Rollback();
      },
      { timeout: 30_000 },
    )
    .catch((err: unknown) => {
      if (!(err instanceof Rollback)) throw err;
    });
  return updated;
}

describe('triggers con tablas de transición: plan reutilizado (int)', () => {
  afterAll(() => owner.$disconnect());

  it('tras un primer uso sin filas, la escritura masiva sigue siendo lineal en todos', async () => {
    const triggers = await owner.$queryRaw<TransitionTrigger[]>`
      SELECT c.relname::text AS "table", p.proname::text AS "fn"
        FROM pg_trigger t
        JOIN pg_proc p ON p.oid = t.tgfoid
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace s ON s.oid = c.relnamespace
       WHERE s.nspname = 'public'
         AND t.tgoldtable IS NOT NULL AND t.tgnewtable IS NOT NULL
       ORDER BY 1, 2`;
    expect(triggers.map((t) => t.fn)).toEqual(
      expect.arrayContaining([
        'dx_recall_due_history_on_recalls',
        'patient_ledgers_on_payments',
      ]),
    );

    const slow: string[] = [];
    for (const trigger of triggers) {
      try {
        expect(await bulkUpdateAfterEmptyOne(trigger)).toBe(ROWS);
      } catch (err) {
        const reason = (err as Error).message.includes('statement timeout')
          ? `más de ${TIMEOUT_MS} ms`
          : (err as Error).message;
        slow.push(`${trigger.fn} (${trigger.table}): ${reason}`);
      }
    }
    expect(slow).toEqual([]);
  }, 180_000);
});
