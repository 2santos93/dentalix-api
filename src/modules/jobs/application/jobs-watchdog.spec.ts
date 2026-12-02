import * as errorReporter from '../../../shared/observability/error-reporting/error-reporter';
import type { JobsConfig } from '../infrastructure/jobs-config';
import type { JobsAdmin, JobsStats } from './jobs-admin.service';
import {
  JobsWatchdog,
  QUEUE_LAG_ALERT_MS,
  WATCHDOG_REPEAT_MS,
  evaluateJobsStats,
} from './jobs-watchdog';

function stats(overrides: {
  lagMs?: number;
  alive?: number;
  overdue?: string[];
}): JobsStats {
  const overdue = new Set(overrides.overdue ?? []);
  return {
    generatedAt: new Date('2026-12-01T12:00:00Z'),
    queue: {
      pendingDue: 7,
      pendingScheduled: 0,
      lagMs: overrides.lagMs ?? 0,
      oldestDueRunAt: null,
      running: 0,
      runningExpired: 0,
      failedLast24h: 0,
    },
    workers: {
      alive: overrides.alive ?? 1,
      lastBeatAt: new Date('2026-12-01T11:50:00Z'),
      recent: [],
    },
    schedules: ['reminders.plan.every-5-min', 'jobs.purge.daily'].map(
      (name) => ({
        name,
        cron: '*/5 * * * *',
        lastRunAt: null,
        nextRunAt: null,
        periodMs: 300_000,
        delayMs: overdue.has(name) ? 900_000 : 0,
        overdue: overdue.has(name),
        singleton: false,
        skippedCount: 0,
        lastSkippedAt: null,
      }),
    ),
  };
}

describe('evaluateJobsStats (DX-087, OPS-029)', () => {
  it('sin problemas no avisa', () => {
    expect(evaluateJobsStats(stats({}))).toEqual([]);
  });

  it('retraso de más de 10 min, 0 workers y tareas con más de 2 periodos sin correr', () => {
    expect(evaluateJobsStats(stats({ lagMs: QUEUE_LAG_ALERT_MS }))).toEqual([]);
    expect(
      evaluateJobsStats(
        stats({
          lagMs: QUEUE_LAG_ALERT_MS + 1,
          alive: 0,
          overdue: ['reminders.plan.every-5-min'],
        }),
      ),
    ).toEqual([
      {
        event: 'jobs.queue_lag',
        fields: {
          lagMs: QUEUE_LAG_ALERT_MS + 1,
          pendingDue: 7,
          aliveWorkers: 0,
        },
      },
      {
        event: 'jobs.no_workers',
        fields: { lastBeatAt: '2026-12-01T11:50:00.000Z', pendingDue: 7 },
      },
      {
        event: 'jobs.schedule_overdue',
        fields: {
          schedules: ['reminders.plan.every-5-min'],
          maxDelayMs: 900_000,
        },
      },
    ]);
  });
});

describe('JobsWatchdog (DX-087)', () => {
  const config = { role: 'api' } as JobsConfig;

  afterEach(() => jest.restoreAllMocks());

  it('sin servicio de errores no arranca ningún temporizador', () => {
    const spy = jest.spyOn(global, 'setInterval');
    const watchdog = new JobsWatchdog({} as JobsAdmin, config);
    watchdog.onApplicationBootstrap();
    expect(spy).not.toHaveBeenCalled();
    watchdog.onModuleDestroy();
  });

  it('en un worker tampoco (lo vigila la API)', () => {
    jest.spyOn(errorReporter, 'isErrorReportingEnabled').mockReturnValue(true);
    const spy = jest.spyOn(global, 'setInterval');
    new JobsWatchdog(
      {} as JobsAdmin,
      {
        role: 'worker',
      } as JobsConfig,
    ).onApplicationBootstrap();
    expect(spy).not.toHaveBeenCalled();
  });

  it('avisa al empezar, repite cada 30 min como mucho y olvida lo resuelto', async () => {
    const alert = jest
      .spyOn(errorReporter, 'reportAlert')
      .mockImplementation(() => undefined);
    let current = stats({ alive: 0 });
    const jobs = { stats: () => Promise.resolve(current) } as JobsAdmin;
    const watchdog = new JobsWatchdog(jobs, config);

    await watchdog.check(0);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenLastCalledWith(
      'jobs.no_workers',
      expect.any(Object),
      'error',
    );
    await watchdog.check(60_000);
    expect(alert).toHaveBeenCalledTimes(1);
    await watchdog.check(WATCHDOG_REPEAT_MS);
    expect(alert).toHaveBeenCalledTimes(2);

    current = stats({});
    await watchdog.check(WATCHDOG_REPEAT_MS + 60_000);
    current = stats({ alive: 0 });
    await watchdog.check(WATCHDOG_REPEAT_MS + 120_000);
    expect(alert).toHaveBeenCalledTimes(3);
  });

  it('si la consulta falla (BD caída) no avisa ni lanza', async () => {
    const alert = jest.spyOn(errorReporter, 'reportAlert');
    const jobs = {
      stats: () => Promise.reject(new Error('down')),
    } as unknown as JobsAdmin;
    await expect(new JobsWatchdog(jobs, config).check()).resolves.toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  });
});
