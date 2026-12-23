import { Prisma, PrismaClient } from '@prisma/client';

// DX-391-bis · el trigger que guarda los vencimientos cerrados no se vuelve
// cuadrático en una escritura masiva cuando la conexión ya lo usó con pocas
// filas (PL/pgSQL reutiliza el plan del primer uso). Se engancha la función
// REAL a una tabla temporal con sus columnas; ninguna fila avanza de fecha, así
// que no escribe historia. Todo en una transacción que se deshace.
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

/** Con el plan malo tarda más de 20 s; con el bueno, décimas. */
const ROWS = 16_000;

class Rollback extends Error {}

describe('DX-391-bis · plan del trigger de vencimientos (int)', () => {
  afterAll(() => owner.$disconnect());

  it('tras un primer uso sin filas, la escritura masiva sigue siendo lineal', async () => {
    let updated = 0;
    await expect(
      owner.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL statement_timeout = '10s'`;
          await tx.$executeRaw`
            CREATE TEMP TABLE dx391bis_recalls AS
            SELECT gen_random_uuid() AS "id", gen_random_uuid() AS "tenantId",
                   gen_random_uuid() AS "patientId", gen_random_uuid() AS "recallTypeId",
                   gen_random_uuid() AS "visitLocationId", gen_random_uuid() AS "locationId",
                   DATE '2026-01-01' AS "lastDoneAt", DATE '2026-07-01' AS "dueAt",
                   TRUE AS "active", 0 AS "touched"
              FROM generate_series(1, ${ROWS}::int)`;
          await tx.$executeRaw`
            CREATE TRIGGER dx391bis_due_history AFTER UPDATE ON dx391bis_recalls
            REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
            FOR EACH STATEMENT EXECUTE FUNCTION public.dx_recall_due_history_on_recalls()`;
          await tx.$executeRaw`UPDATE dx391bis_recalls SET "touched" = 1 WHERE FALSE`;
          updated =
            await tx.$executeRaw`UPDATE dx391bis_recalls SET "touched" = 2`;
          throw new Rollback();
        },
        { timeout: 30_000 },
      ),
    ).rejects.toThrow(Rollback);
    expect(updated).toBe(ROWS);
  }, 45_000);
});
