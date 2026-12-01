import type { INestApplication } from '@nestjs/common';
import {
  RequestPasswordResetUseCase,
  type RequestPasswordResetOutcome,
} from '../../src/modules/auth/application/use-cases/request-password-reset.use-case';
import { EmailDispatcher } from '../../src/modules/notifications/email/application/email-dispatcher.service';

/**
 * DX-131 (TST-016): «¿Olvidaste tu contraseña?» responde 202 y deja el trabajo
 * en segundo plano (`accept`). Un negativo («no sale ningún correo») que
 * espera un tiempo fijo da falso verde si ese trabajo tarda más que la pausa.
 *
 * `trackPasswordResets` registra cada trabajo que lanza el caso de uso, y
 * `drain()` espera a que TODOS terminen (con su resultado: SENT, NO_MEMBER o
 * THROTTLED) y después a que el despachador quede ocioso. Tras `drain()` lo
 * que haya en email_outbox (y en el mailer) es definitivo.
 *
 * `delayMs` retrasa el arranque de cada trabajo (un segundo plano lento, como
 * bajo carga o con la cola de turnos llena): lo usa el test de control que
 * demuestra que el drenaje espera de verdad y una pausa fija no.
 */
export interface PasswordResetDrain {
  /** Espera los trabajos en vuelo y al despachador; devuelve sus resultados. */
  drain: () => Promise<RequestPasswordResetOutcome[]>;
  /** Retraso artificial antes de cada trabajo (0: ninguno). */
  delayMs: number;
  restore: () => void;
}

export function trackPasswordResets(app: INestApplication): PasswordResetDrain {
  const useCase = app.get(RequestPasswordResetUseCase);
  const dispatcher = app.get(EmailDispatcher);
  const pending: Promise<RequestPasswordResetOutcome>[] = [];
  const original = useCase.execute.bind(useCase);
  const tracker: PasswordResetDrain = {
    delayMs: 0,
    drain,
    restore: () => spy.mockRestore(),
  };
  const spy = jest.spyOn(useCase, 'execute').mockImplementation((input) => {
    const delay = tracker.delayMs;
    const run =
      delay > 0
        ? new Promise<void>((resolve) => setTimeout(resolve, delay)).then(() =>
            original(input),
          )
        : original(input);
    pending.push(run);
    return run;
  });
  return tracker;

  async function drain(): Promise<RequestPasswordResetOutcome[]> {
    const outcomes: RequestPasswordResetOutcome[] = [];
    // Un trabajo puede lanzar otro mientras se espera: hasta vaciar.
    while (pending.length > 0) {
      const batch = pending.splice(0, pending.length);
      for (const result of await Promise.allSettled(batch)) {
        if (result.status === 'rejected') throw result.reason;
        outcomes.push(result.value);
      }
    }
    await dispatcher.whenIdle();
    return outcomes;
  }
}
