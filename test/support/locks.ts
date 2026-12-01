import type { PrismaClient } from '@prisma/client';

/**
 * DX-131 (TST-016): las carreras de los tests de integración avanzan cuando
 * Postgres MUESTRA la espera (una sesión en `wait_event_type = 'Lock'`), nunca
 * tras una pausa fija: con un `setTimeout` de 300 ms el test pasa también
 * cuando la segunda transacción no llegó al bloqueo, y deja de detectar que
 * alguien lo quitó. Este fichero tiene el ÚNICO sondeo de esas esperas; el
 * intervalo solo marca el ritmo, la condición de avance es `pg_stat_activity`.
 */

const POLL_MS = 10;
const DEADLINE_MS = 5000;

async function pollUntil(
  condition: () => Promise<boolean>,
  failure: string,
): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(failure);
}

/**
 * Espera a que haya `count` sesiones esperando un bloqueo que tienen los
 * `holderPids` del test, directa o detrás de otra espera (`pg_blocking_pids`):
 * no cuenta las esperas de otra suite, de otra clínica ni de un barrido que
 * corra a la vez en la misma BD. El PID del holder sale de `backendPid(tx)`
 * (./postgres-concurrency).
 */
export async function waitForLockWaiters(
  observer: PrismaClient,
  holderPids: number[],
  count = 1,
): Promise<void> {
  await pollUntil(
    async () => {
      // Transitivo: una espera detrás de otra espera del mismo bloqueo (p. ej.
      // la que pide el plan que tiene otra que ya espera el ítem) también cuenta.
      const [row] = await observer.$queryRaw<{ waiting: number }[]>`
      WITH RECURSIVE chain(pid) AS (
        SELECT a.pid FROM pg_catalog.pg_stat_activity a
         WHERE a.datname = current_database()
           AND a.wait_event_type = 'Lock'
           AND pg_blocking_pids(a.pid) && ${holderPids}::int[]
        UNION
        SELECT a.pid FROM pg_catalog.pg_stat_activity a
          JOIN chain c ON c.pid = ANY (pg_blocking_pids(a.pid))
         WHERE a.datname = current_database()
           AND a.wait_event_type = 'Lock'
      )
      SELECT count(*)::int AS waiting FROM chain`;
      return row.waiting >= count;
    },
    `no llegaron ${count} esperas a un bloqueo de los pid ${holderPids.join(',')}`,
  );
}

/**
 * Para cuando el holder corre dentro de la app y el test no tiene su
 * transacción (ni su PID): espera a que `count` sesiones de esta BD estén en
 * `wait_event_type = 'Lock'` con una sentencia que cumpla `query`. Usa un
 * patrón lo bastante concreto para no contar las esperas de otra suite.
 */
export async function waitForLockedQuery(
  observer: PrismaClient,
  query: RegExp,
  count = 1,
): Promise<void> {
  await pollUntil(
    async () => {
      const rows = await observer.$queryRaw<{ query: string }[]>`
      SELECT a.query FROM pg_catalog.pg_stat_activity a
       WHERE a.datname = current_database()
         AND a.wait_event_type = 'Lock'`;
      return rows.filter((r) => query.test(r.query)).length >= count;
    },
    `no llegaron ${count} esperas de bloqueo con una sentencia ${String(query)}`,
  );
}
