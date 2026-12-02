import {
  Inject,
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  isErrorReportingEnabled,
  reportAlert,
} from '../../../shared/observability/error-reporting/error-reporter';
import { JOBS_CONFIG } from '../infrastructure/jobs-config';
import type { JobsConfig } from '../infrastructure/jobs-config';
import { JobsAdmin, type JobsStats } from './jobs-admin.service';

/** Retraso de la cola que avisa (DX-087, OPS-029). */
export const QUEUE_LAG_ALERT_MS = 10 * 60_000;
/** Cada cuánto mira la API el estado de la cola. */
export const WATCHDOG_INTERVAL_MS = 60_000;
/** Mientras una condición siga, se repite el aviso como mucho cada esto. */
export const WATCHDOG_REPEAT_MS = 30 * 60_000;

export interface WatchdogAlert {
  event: 'jobs.queue_lag' | 'jobs.no_workers' | 'jobs.schedule_overdue';
  fields: Record<string, unknown>;
}

/**
 * Lo que merece aviso en `GET /platform/jobs/stats` (DX-220): retraso de la
 * cola de más de 10 min, ningún worker vivo y tareas programadas con más de 2
 * periodos sin correr (`overdue`, ya calculado por JobsAdmin). Solo
 * contadores, fechas y nombres de tareas: nunca payloads ni clínicas.
 */
export function evaluateJobsStats(stats: JobsStats): WatchdogAlert[] {
  const alerts: WatchdogAlert[] = [];
  if (stats.queue.lagMs > QUEUE_LAG_ALERT_MS) {
    alerts.push({
      event: 'jobs.queue_lag',
      fields: {
        lagMs: stats.queue.lagMs,
        pendingDue: stats.queue.pendingDue,
        aliveWorkers: stats.workers.alive,
      },
    });
  }
  if (stats.workers.alive === 0) {
    alerts.push({
      event: 'jobs.no_workers',
      fields: {
        lastBeatAt: stats.workers.lastBeatAt?.toISOString() ?? null,
        pendingDue: stats.queue.pendingDue,
      },
    });
  }
  const overdue = stats.schedules.filter((s) => s.overdue);
  if (overdue.length > 0) {
    alerts.push({
      event: 'jobs.schedule_overdue',
      fields: {
        schedules: overdue.map((s) => s.name),
        maxDelayMs: Math.max(...overdue.map((s) => s.delayMs)),
      },
    });
  }
  return alerts;
}

/**
 * Vigía de la cola (DX-087, OPS-029): la API (APP_ROLE `api` o `all`, que
 * sigue viva aunque el worker caiga) mira `JobsAdmin.stats()` cada minuto y
 * avisa al servicio de errores de lo que da `evaluateJobsStats`. Así el
 * monitor externo no necesita un token de plataforma (con MFA) para leer
 * `/platform/jobs/stats`.
 *
 * Solo arranca si el servicio de errores está encendido (con `SENTRY_DSN`):
 * sin DSN no hay temporizador ni consultas. Cada condición avisa al empezar y,
 * si sigue, como mucho cada 30 min; al resolverse se olvida. Con varias
 * réplicas avisan todas: la huella (`event`) las agrupa en una incidencia.
 * Si la consulta falla (BD caída), no avisa: eso lo ve el monitor de
 * `/health/ready`.
 */
@Injectable()
export class JobsWatchdog implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private readonly lastReported = new Map<string, number>();

  constructor(
    private readonly jobs: JobsAdmin,
    @Inject(JOBS_CONFIG) private readonly config: JobsConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.role === 'worker' || !isErrorReportingEnabled()) return;
    this.timer = setInterval(() => void this.check(), WATCHDOG_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Una pasada; devuelve los avisos enviados (tests). */
  async check(now: number = Date.now()): Promise<WatchdogAlert[]> {
    let stats: JobsStats;
    try {
      stats = await this.jobs.stats();
    } catch {
      return [];
    }
    const alerts = evaluateJobsStats(stats);
    const active = new Set(alerts.map((a) => a.event));
    for (const event of this.lastReported.keys()) {
      if (!active.has(event as WatchdogAlert['event'])) {
        // Un Map en memoria (no la BD): la regla de borrado duro no aplica.
        // eslint-disable-next-line no-restricted-syntax
        this.lastReported.delete(event);
      }
    }
    const sent: WatchdogAlert[] = [];
    for (const alert of alerts) {
      const last = this.lastReported.get(alert.event);
      if (last !== undefined && now - last < WATCHDOG_REPEAT_MS) continue;
      this.lastReported.set(alert.event, now);
      reportAlert(alert.event, alert.fields, 'error');
      sent.push(alert);
    }
    return sent;
  }
}
