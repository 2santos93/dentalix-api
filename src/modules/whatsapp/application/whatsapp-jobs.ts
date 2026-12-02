import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { JobRegistry } from '../../jobs/application/job-registry';
import {
  WHATSAPP_CONFIG,
  type WhatsappConfig,
} from '../infrastructure/whatsapp-config';
import {
  PLAN_WHATSAPP_JOB,
  PLAN_WHATSAPP_SCHEDULE,
  PlanWhatsappReminders,
  SEND_WHATSAPP_JOB,
} from './plan-whatsapp-reminders';
import { SendWhatsappReminder } from './send-whatsapp-reminder';

/**
 * DX-126: registra en la cola de DX-085 el barrido de recordatorios por
 * WhatsApp (cada 5 min, un ejecutor por tick) y el envío de cada uno, con
 * `WHATSAPP_MAX_ATTEMPTS` intentos (3 por defecto).
 */
@Injectable()
export class WhatsappJobs implements OnModuleInit {
  constructor(
    private readonly registry: JobRegistry,
    private readonly plan: PlanWhatsappReminders,
    private readonly send: SendWhatsappReminder,
    @Inject(WHATSAPP_CONFIG) private readonly config: WhatsappConfig,
  ) {}

  onModuleInit(): void {
    this.registry.register({
      name: SEND_WHATSAPP_JOB,
      maxAttempts: this.config.maxAttempts,
      handle: (payload, context) => this.send.handle(payload, context),
    });
    this.registry.register({
      name: PLAN_WHATSAPP_JOB,
      maxAttempts: 3,
      handle: async () => {
        await this.plan.run();
      },
    });
    this.registry.schedule({
      name: PLAN_WHATSAPP_SCHEDULE,
      cron: '*/5 * * * *',
      job: PLAN_WHATSAPP_JOB,
      singleton: true,
    });
  }
}
