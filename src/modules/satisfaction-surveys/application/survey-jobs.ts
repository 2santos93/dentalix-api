import { Injectable, OnModuleInit } from '@nestjs/common';
import { JobRegistry } from '../../jobs/application/job-registry';
import {
  SATISFACTION_SURVEY_SWEEP_CRON,
  SATISFACTION_SURVEY_SWEEP_JOB,
  SATISFACTION_SURVEY_SWEEP_SCHEDULE,
  SatisfactionSurveySweep,
} from './survey-sweep';

/**
 * Registra en la cola de DX-085 el barrido de la encuesta de satisfacción
 * (cada 15 minutos, un ejecutor por tick y sin solaparse: DX-380).
 */
@Injectable()
export class SatisfactionSurveyJobs implements OnModuleInit {
  constructor(
    private readonly registry: JobRegistry,
    private readonly sweep: SatisfactionSurveySweep,
  ) {}

  onModuleInit(): void {
    this.registry.register({
      name: SATISFACTION_SURVEY_SWEEP_JOB,
      maxAttempts: 3,
      handle: async () => {
        await this.sweep.run();
      },
    });
    this.registry.schedule({
      name: SATISFACTION_SURVEY_SWEEP_SCHEDULE,
      cron: SATISFACTION_SURVEY_SWEEP_CRON,
      job: SATISFACTION_SURVEY_SWEEP_JOB,
      singleton: true,
    });
  }
}
