import { Injectable, OnModuleInit } from '@nestjs/common';
import { JobRegistry } from '../../jobs/application/job-registry';
import { RecallNoticeSweep } from './recall-notice-sweep';

export const RECALL_NOTICE_SWEEP_JOB = 'recall-notice.sweep';
export const RECALL_NOTICE_SWEEP_SCHEDULE = 'recall-notice.sweep.hourly';
/** Cada hora: cada sede avisa dentro de SU franja. */
export const RECALL_NOTICE_SWEEP_CRON = '17 * * * *';

/** Registra en la cola de DX-085 el barrido de avisos de recall (DX-391). */
@Injectable()
export class RecallNoticeJobs implements OnModuleInit {
  constructor(
    private readonly registry: JobRegistry,
    private readonly sweep: RecallNoticeSweep,
  ) {}

  onModuleInit(): void {
    this.registry.register({
      name: RECALL_NOTICE_SWEEP_JOB,
      maxAttempts: 3,
      handle: async () => {
        await this.sweep.run();
      },
    });
    this.registry.schedule({
      name: RECALL_NOTICE_SWEEP_SCHEDULE,
      cron: RECALL_NOTICE_SWEEP_CRON,
      job: RECALL_NOTICE_SWEEP_JOB,
      singleton: true,
    });
  }
}
