import { Inject, Injectable, Logger } from '@nestjs/common';
import { JobQueue } from '../../jobs/application/job-queue.service';
import { reminderDueAt } from '../../reminders/domain/reminder-window';
import {
  WHATSAPP_REPOSITORY,
  type WhatsappRepository,
} from '../domain/ports/whatsapp-repository.port';
import { whatsappReminderIdempotencyKey } from '../domain/whatsapp-reminder-decision';
import { WhatsappClock } from './whatsapp-clock';

export const PLAN_WHATSAPP_JOB = 'whatsapp.plan';
export const PLAN_WHATSAPP_SCHEDULE = 'whatsapp.plan.every-5-min';
export const SEND_WHATSAPP_JOB = 'whatsapp.send-reminder';

/** Payload del envío: solo ids y valores técnicos (DX-085). */
export interface SendWhatsappPayload {
  [key: string]: string | number;
  appointmentId: string;
  leadHours: number;
  /** Hora de inicio ISO con la que se planificó (la de la clave). */
  start: string;
}

/**
 * DX-126: barrido periódico (cada 5 min, un ejecutor por tick), como el del
 * email (DX-026): clínica a clínica (solo las que tienen número de
 * WhatsApp), encola un envío por cita y antelación cuya hora cae en la
 * ventana, con `runAt` en esa hora e `idempotencyKey` por (cita, antelación,
 * hora de inicio). Repetirlo, o que dos ticks se solapen, no crea trabajos
 * nuevos; reprogramar la cita da otra clave (el horario nuevo, su envío).
 */
@Injectable()
export class PlanWhatsappReminders {
  private readonly logger = new Logger('WhatsApp');

  constructor(
    @Inject(WHATSAPP_REPOSITORY) private readonly repo: WhatsappRepository,
    private readonly jobs: JobQueue,
    private readonly clock: WhatsappClock,
  ) {}

  /** Devuelve cuántos envíos encoló (nuevos o ya existentes). */
  async run(): Promise<number> {
    const now = this.clock.now();
    let planned = 0;
    let failed = 0;
    for (const tenantId of await this.repo.tenantIdsWithChannel()) {
      try {
        // DX-126-bis: los envíos sin confirmar cuyo plazo venció quedan
        // FAILED «envío sin confirmar» (nunca se reenvían).
        const expired = await this.repo.expireSending(now, tenantId);
        if (expired > 0) {
          this.logger.warn({
            event: 'whatsapp.send_expired',
            tenantId,
            expired,
          });
        }
        const candidates = await this.repo.dueCandidates(tenantId, now);
        for (const c of candidates) {
          const due = reminderDueAt(c.start, c.leadHours);
          const payload: SendWhatsappPayload = {
            appointmentId: c.appointmentId,
            leadHours: c.leadHours,
            start: c.start.toISOString(),
          };
          await this.jobs.enqueue(SEND_WHATSAPP_JOB, payload, {
            tenantId,
            // Atrasado: sin `runAt` (la BD pone «ya»), como el email.
            ...(due.getTime() > now.getTime() ? { runAt: due } : {}),
            idempotencyKey: whatsappReminderIdempotencyKey(
              c.appointmentId,
              c.leadHours,
              c.start,
            ),
          });
        }
        planned += candidates.length;
      } catch (error) {
        // Una clínica rota no deja sin recordatorios a las demás.
        failed += 1;
        this.logger.warn({
          event: 'whatsapp.plan_failed',
          tenantId,
          error: error instanceof Error ? error.name : 'Error',
        });
      }
    }
    this.logger.log({ event: 'whatsapp.planned', planned, failed });
    if (failed > 0) {
      throw new Error(`Planificar WhatsApp falló en ${failed} clínica(s)`);
    }
    return planned;
  }
}
