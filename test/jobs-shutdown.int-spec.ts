import { INestApplicationContext, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { JobRegistry } from '../src/modules/jobs/application/job-registry';
import { JobQueue } from '../src/modules/jobs/application/job-queue.service';
import { JobWorker } from '../src/modules/jobs/application/job-worker.service';
import { JOBS_CONFIG } from '../src/modules/jobs/infrastructure/jobs-config';
import type { JobsConfig } from '../src/modules/jobs/infrastructure/jobs-config';
import { PrismaJobRepository } from '../src/modules/jobs/infrastructure/prisma-job.repository';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { deferred, waitFor } from './support/wait-for';

// DX-085: apagado ordenado del worker con la app REAL (AppModule, como el
// proceso APP_ROLE=worker): `close()` (lo que dispara SIGTERM con
// enableShutdownHooks) no resuelve hasta que el trabajo en curso termina, y
// ese trabajo aún puede usar la BD (el worker se destruye antes que Prisma).
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const NAME = 'test-shutdown.slow';
const STUCK = 'test-shutdown.stuck';

function workerConfig(overrides: Partial<JobsConfig>): JobsConfig {
  return {
    role: 'worker',
    workerEnabled: true,
    workerId: 'int:shutdown:00000000',
    pollIntervalMs: 50,
    concurrency: 2,
    leaseSeconds: 300,
    maxAttempts: 3,
    retryBaseMs: 1000,
    shutdownGraceMs: 30_000,
    heartbeatMs: 100,
    retentionDays: 14,
    healthPort: null,
    version: null,
    ...overrides,
  };
}

/** La app real (AppModule) con la configuración de la cola de este test. */
function workerApp(config: JobsConfig): Promise<INestApplicationContext> {
  return Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(JOBS_CONFIG)
    .useFactory({ factory: () => config })
    .compile();
}

describe('DX-085 · apagado ordenado del worker (int)', () => {
  let app: INestApplicationContext;

  beforeAll(() => {
    Logger.overrideLogger(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await owner.$executeRaw`DELETE FROM "jobs" WHERE "name" IN (${NAME}, ${STUCK})`;
    await owner.$disconnect();
    Logger.overrideLogger(true);
  });

  it('termina el trabajo en curso (y lo marca COMPLETED) antes de cerrar', async () => {
    app = await workerApp(workerConfig({}));

    const started = deferred();
    const release = deferred();
    const events: string[] = [];
    app.get(JobRegistry).register({
      name: NAME,
      handle: async () => {
        started.resolve();
        await release.promise;
        // Después de la señal de apagado el handler sigue pudiendo usar la BD.
        await app.get(PrismaService).$queryRaw`SELECT 1`;
        events.push('job-done');
      },
    });
    await app.init(); // arranca el worker (onApplicationBootstrap)
    const { id } = await app.get(JobQueue).enqueue(NAME, {});
    await started.promise;

    const closing = app.close().then(() => events.push('closed'));
    const worker = app.get(JobWorker);
    await waitFor(() => worker.isStopping(), 'el worker recibe el apagado');
    expect(events).toEqual([]);

    release.resolve();
    await closing;

    expect(events).toEqual(['job-done', 'closed']);
    expect(await owner.job.findUniqueOrThrow({ where: { id } })).toMatchObject({
      state: 'COMPLETED',
      attempts: 1,
    });
  });

  // DX-195 (TST-023): la gracia se agota con el trabajo aún en curso. Es el
  // camino que devuelve el intento a PENDING con fencing (OPS-022): sin él, un
  // despliegue deja trabajos que nadie completa o que se ejecutan dos veces.
  it('gracia agotada: el trabajo vuelve a PENDING, el handler recibe abort, su cierre tardío no pisa la fila y otro worker lo completa una sola vez', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const logged = (event: string) =>
      warn.mock.calls.some(
        ([entry]) => (entry as { event?: string } | null)?.event === event,
      );

    // Worker A: gracia de 200 ms y un handler que no termina por su cuenta.
    const aLateFinish = deferred();
    const bRelease = deferred();
    let aClosed = false;
    let b: INestApplicationContext | null = null;
    const a = await workerApp(
      workerConfig({ workerId: 'int:shutdown:aaaaaaaa', shutdownGraceMs: 200 }),
    );
    try {
      const aStarted = deferred<AbortSignal>();
      const aAborted = deferred();
      a.get(JobRegistry).register({
        name: STUCK,
        handle: async (_payload, context) => {
          context.signal.addEventListener('abort', () => aAborted.resolve());
          aStarted.resolve(context.signal);
          // Ignora el abort a propósito: solo vuelve cuando el test lo suelta,
          // DESPUÉS del cierre y con la fila ya en manos de otro worker.
          await aLateFinish.promise;
        },
      });
      await a.init();
      const { id } = await a.get(JobQueue).enqueue(STUCK, {});
      await waitFor(
        () => aStarted.settled(),
        'el worker A reclama el trabajo',
        {
          timeoutMs: 15_000,
        },
      );
      const signal = await aStarted.promise;
      expect(signal.aborted).toBe(false);
      expect(
        await owner.job.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({
        state: 'RUNNING',
        attempts: 1,
        lockedBy: 'int:shutdown:aaaaaaaa',
      });

      // close() espera la gracia, devuelve el intento a la cola y resuelve sin
      // que el handler haya terminado.
      await a.close();
      aClosed = true;
      expect(aAborted.settled()).toBe(true);
      expect(signal.aborted).toBe(true);
      expect(aLateFinish.settled()).toBe(false);
      expect(logged('jobs.shutdown_grace_expired')).toBe(true);
      const released = await owner.job.findUniqueOrThrow({ where: { id } });
      // attempts se conserva (es el token de fencing: el siguiente reclamo lo
      // sube) y queda listo para ya, sin esperar a la reserva. DX-195-ter: el
      // intento interrumpido no gasta, maxAttempts sube en uno (3 → 4).
      expect(released).toMatchObject({
        state: 'PENDING',
        attempts: 1,
        maxAttempts: 4,
        lockedBy: null,
        lastError: 'ShutdownInterrupted',
        finishedAt: null,
      });

      // Worker B lo retoma. Su handler se para dentro para soltar el de A en
      // ese momento: el peor caso, con la fila RUNNING de B.
      b = await workerApp(
        // Sin latido durante el test: la fila de B no cambia mientras se suelta
        // el handler de A, así la comparación puede ser exacta.
        workerConfig({
          workerId: 'int:shutdown:bbbbbbbb',
          workerEnabled: false,
          heartbeatMs: 60_000,
        }),
      );
      const bStarted = deferred();
      let bRuns = 0;
      b.get(JobRegistry).register({
        name: STUCK,
        handle: async (_payload, context) => {
          bRuns += 1;
          expect(context.attempt).toBe(2);
          bStarted.resolve();
          await bRelease.promise;
        },
      });
      await b.init();
      const workerB = b.get(JobWorker);
      const firstRound = workerB.runOnce();
      await waitFor(() => bStarted.settled(), 'el worker B retoma el trabajo', {
        timeoutMs: 15_000,
      });
      const takenByB = await owner.job.findUniqueOrThrow({ where: { id } });
      expect(takenByB).toMatchObject({
        state: 'RUNNING',
        attempts: 2,
        lockedBy: 'int:shutdown:bbbbbbbb',
      });

      // El cierre tardío de A: no cuenta y no toca la fila.
      aLateFinish.resolve();
      await waitFor(
        () => logged('jobs.attempt_lost'),
        'el worker A descarta el cierre tardío de su intento',
      );
      expect(await owner.job.findUniqueOrThrow({ where: { id } })).toEqual(
        takenByB,
      );

      bRelease.resolve();
      await firstRound;
      await workerB.drain();

      expect(bRuns).toBe(1);
      expect(
        await owner.job.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({
        state: 'COMPLETED',
        attempts: 2,
        maxAttempts: 4,
        lockedBy: null,
        lastError: null,
      });
    } finally {
      // Nunca deja handlers ni apps vivos (jest no terminaría si algo falla).
      aLateFinish.resolve();
      bRelease.resolve();
      if (!aClosed) await a.close();
      await b?.close();
    }
  });

  // DX-195-ter: con despliegues seguidos, un trabajo largo cortado en cada
  // apagado no agota sus intentos sin haber fallado nunca.
  it('DX-195-ter: el intento cortado por el apagado no gasta de maxAttempts (tope 25) y respeta el fencing', async () => {
    const repo = new PrismaJobRepository(owner as unknown as PrismaService);
    const lone = await owner.job.create({
      data: { name: STUCK, payload: {}, maxAttempts: 1 },
    });
    const capped = await owner.job.create({
      data: { name: STUCK, payload: {}, maxAttempts: 25 },
    });
    const claimed = await repo.claim([STUCK], 10, 300, 'int:shutdown:cccccccc');
    expect(claimed.map((j) => j.id).sort()).toEqual(
      [lone.id, capped.id].sort(),
    );

    // Fencing: con otro intento no toca la fila.
    expect(
      await repo.releaseInterrupted(lone.id, 2, 'ShutdownInterrupted'),
    ).toBe(false);
    expect(
      await repo.releaseInterrupted(lone.id, 1, 'ShutdownInterrupted'),
    ).toBe(true);
    expect(
      await repo.releaseInterrupted(capped.id, 1, 'ShutdownInterrupted'),
    ).toBe(true);
    expect(
      await owner.job.findUniqueOrThrow({ where: { id: lone.id } }),
    ).toMatchObject({
      state: 'PENDING',
      attempts: 1,
      maxAttempts: 2,
      lockedBy: null,
      lastError: 'ShutdownInterrupted',
    });
    // El tope es el CHECK de la tabla (MAX_ATTEMPTS_LIMIT).
    expect(
      await owner.job.findUniqueOrThrow({ where: { id: capped.id } }),
    ).toMatchObject({ state: 'PENDING', attempts: 1, maxAttempts: 25 });

    // Con maxAttempts 1 el trabajo se ejecuta otra vez (antes de DX-195-ter
    // el reclamo lo dejaba en 2 de 1 y se cerraba LeaseExpired sin correr).
    const again = await repo.claim([STUCK], 10, 300, 'int:shutdown:cccccccc');
    expect(again.find((j) => j.id === lone.id)).toMatchObject({
      attempts: 2,
      maxAttempts: 2,
    });
    await owner.job.deleteMany({ where: { id: { in: [lone.id, capped.id] } } });
  });
});
