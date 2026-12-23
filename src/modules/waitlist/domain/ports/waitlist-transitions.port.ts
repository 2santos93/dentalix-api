import type { Prisma } from '@prisma/client';

/** Resultado del alta automática: la entrada y si se reabrió en vez de crearse. */
export interface EnqueuedWaitlistEntry {
  id: string;
  reopened: boolean;
}

/**
 * Pasos de «Pendientes por agendar» que otro módulo (citas, confirmaciones) da
 * DENTRO de su propia transacción, para que el cambio de la cita y el de la
 * lista se confirmen o se deshagan juntos (DX-122, DX-056). Por eso reciben el
 * `tx` de quien llama.
 */
export interface WaitlistTransitions {
  /** Alta (o reapertura) de una cita recién cancelada o no-show; `null` si no aplica. */
  enqueueFromAppointment(
    tx: Prisma.TransactionClient,
    appointmentId: string,
    createdById: string | null,
  ): Promise<EnqueuedWaitlistEntry | null>;
  /** La cita resuelve la entrada; `false` si ya no estaba abierta. */
  markScheduled(
    tx: Prisma.TransactionClient,
    entryId: string,
    appointmentId: string,
    resolvedById: string | null,
  ): Promise<boolean>;
  /** La cita se reactivó: cierra su entrada abierta y devuelve su id, o `null`. */
  resolveForReactivated(
    tx: Prisma.TransactionClient,
    appointmentId: string,
    resolvedById: string | null,
  ): Promise<string | null>;
}

export const WAITLIST_TRANSITIONS = Symbol('WAITLIST_TRANSITIONS');
