import type { Prisma } from '@prisma/client';
import type {
  ClaimedJob,
  EnqueueResult,
  ExhaustedJob,
  FailedJob,
  JobPayload,
  PlatformActor,
  QueueSnapshot,
  RetryResult,
  WorkerBeat,
} from './job';

export const JOB_REPOSITORY = Symbol('JOB_REPOSITORY');

export interface NewJob {
  name: string;
  payload: JobPayload;
  /** Ya resuelta por JobQueue: null = plataforma. */
  tenantId: string | null;
  runAt?: Date;
  idempotencyKey?: string;
  maxAttempts: number;
}

export interface ScheduleSync {
  name: string;
  cron: string;
  /** Primer tick posterior a `now` (hora de la BD). */
  firstRunAfter: (now: Date) => Date;
}

export interface ScheduleToFire {
  name: string;
  /** Cron de esta réplica: solo dispara si coincide con el de la fila. */
  cron: string;
  job: string;
  payload: JobPayload;
  maxAttempts: number;
  /**
   * DX-380: no dispara si un trabajo de un tick anterior de esta tarea sigue
   * en PENDING o RUNNING (ver ScheduleDefinition.singleton).
   */
  singleton: boolean;
  /** Próximo tick posterior a `now` (hora de la BD). */
  nextRunAfter: (now: Date) => Date;
}

/** Lo que hizo `fireDueSchedules` en una vuelta. */
export interface FiredSchedules {
  /** Tareas que encolaron su trabajo. */
  fired: number;
  /** Tareas `singleton` cuyo tick se saltó (el anterior sigue en curso). */
  skipped: string[];
}

/** Persistencia de la cola (DX-085). Ver PrismaJobRepository. */
export interface JobRepository {
  /**
   * INSERT … ON CONFLICT (tenantId, idempotencyKey) DO NOTHING, en `tx` si se
   * da. En conflicto devuelve el trabajo existente DE ESA MISMA clínica.
   */
  insert(job: NewJob, tx?: Prisma.TransactionClient): Promise<EnqueueResult>;
  /** `app.current_tenant` de la transacción (null si no lo fija). */
  transactionTenant(tx: Prisma.TransactionClient): Promise<string | null>;
  /**
   * Latido: renueva la reserva `leaseSeconds` más SOLO si el trabajo sigue
   * RUNNING en ese intento (fencing). false = otro worker lo retomó.
   */
  heartbeat(
    id: string,
    attempts: number,
    leaseSeconds: number,
  ): Promise<boolean>;
  /**
   * Reclama hasta `limit` trabajos vencidos con esos nombres (FOR UPDATE SKIP
   * LOCKED): RUNNING, intento + 1 y reserva de `leaseSeconds`. Ignora las
   * filas con `attempts > maxAttempts` (DX-220, OPS-030): sumarles uno
   * violaría `jobs_attempts_check` y tumbaría el lote entero.
   */
  claim(
    names: string[],
    limit: number,
    leaseSeconds: number,
    workerId: string,
  ): Promise<ClaimedJob[]>;
  /**
   * DX-220 (OPS-030): pasa a FAILED `LeaseExpired`, SIN sumar intento, hasta
   * `limit` RUNNING con la reserva vencida que ya gastaron sus intentos
   * (`attempts >= maxAttempts`): su último intento se quedó a medias y no se
   * repite. Corre en cada vuelta del worker antes del reclamo.
   */
  failExhausted(limit: number): Promise<ExhaustedJob[]>;
  /** Cierres con fencing: solo si sigue RUNNING en ESE intento. */
  complete(id: string, attempts: number): Promise<boolean>;
  reschedule(
    id: string,
    attempts: number,
    delayMs: number,
    lastError: string,
  ): Promise<boolean>;
  fail(id: string, attempts: number, lastError: string): Promise<boolean>;
  /**
   * DX-195-ter: el apagado cortó el intento (gracia agotada). Vuelve a
   * PENDING para ya, con fencing, y NO gasta un intento: sube `maxAttempts`
   * en uno (tope MAX_ATTEMPTS_LIMIT, el CHECK de la tabla) en vez de bajar
   * `attempts`, que es el token de fencing y nunca retrocede. Con despliegues
   * seguidos un trabajo largo no agota sus intentos sin haber fallado.
   */
  releaseInterrupted(
    id: string,
    attempts: number,
    lastError: string,
  ): Promise<boolean>;
  /** Crea las tareas que falten y reprograma las que cambiaron de cron. */
  syncSchedules(schedules: ScheduleSync[]): Promise<void>;
  /**
   * Un solo worker por tick: bloquea las tareas vencidas (SKIP LOCKED), encola
   * su trabajo con idempotencyKey `schedule:<nombre>:<tick>` y las mueve al
   * siguiente tick, todo en una transacción. Una tarea cuyo cron en la BD no
   * es el de esta réplica (despliegue escalonado) no la toca: la dispara la
   * réplica que la sincronizó. DX-380: una tarea `singleton` con un trabajo
   * de un tick anterior en PENDING o RUNNING no encola: pasa al siguiente
   * tick y suma un salto (`skippedCount`, `lastSkippedAt`), en la misma
   * transacción y con la fila de la tarea bloqueada. Devuelve cuántas
   * disparó y cuáles saltó.
   */
  fireDueSchedules(schedules: ScheduleToFire[]): Promise<FiredSchedules>;
  listFailed(limit: number): Promise<FailedJob[]>;
  /** Borra COMPLETED y FAILED terminados antes de `before`. */
  purgeFinished(before: Date): Promise<number>;
  /** DX-220: latido del worker en `job_workers` (upsert, hora de la BD). */
  beat(worker: WorkerBeat): Promise<void>;
  /** DX-220: borra los workers sin latido desde antes de `before`. */
  purgeStaleWorkers(before: Date): Promise<number>;
  /**
   * DX-220: `statement_timeout` efectivo de la conexión de la app, en ms (0 =
   * sin tope). Entra en el umbral de la sonda del worker.
   */
  statementTimeoutMs(): Promise<number>;
  /** DX-220: profundidad, retraso, workers y tareas (solo ids y fechas). */
  snapshot(): Promise<QueueSnapshot>;
  /**
   * DX-220: devuelve un FAILED a PENDING (attempts 0, ya) y deja su fila en
   * `platform_audit_events`, en una transacción. Solo si sigue FAILED (un
   * segundo reintento, o dos a la vez, dan `not_failed`).
   */
  retryFailed(id: string, actor: PlatformActor): Promise<RetryResult>;
}
