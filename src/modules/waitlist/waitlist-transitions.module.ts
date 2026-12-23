import { Module } from '@nestjs/common';
import { WAITLIST_TRANSITIONS } from './domain/ports/waitlist-transitions.port';
import { prismaWaitlistTransitions } from './infrastructure/waitlist-transitions';

/**
 * El puerto de la lista de espera para citas y confirmaciones (DX-056). Aparte
 * de `WaitlistModule`, que ya importa el de citas: juntos harían un ciclo.
 */
@Module({
  providers: [
    { provide: WAITLIST_TRANSITIONS, useValue: prismaWaitlistTransitions },
  ],
  exports: [WAITLIST_TRANSITIONS],
})
export class WaitlistTransitionsModule {}
