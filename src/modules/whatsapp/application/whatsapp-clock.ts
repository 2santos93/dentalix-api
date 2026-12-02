import { Injectable } from '@nestjs/common';

/**
 * Reloj de los recordatorios por WhatsApp (DX-126), como ReminderClock: el
 * barrido, el envío, el webhook y el panel leen «ahora» de aquí, para que los
 * tests avancen el tiempo sin dormir.
 */
@Injectable()
export class WhatsappClock {
  now(): Date {
    return new Date();
  }
}
