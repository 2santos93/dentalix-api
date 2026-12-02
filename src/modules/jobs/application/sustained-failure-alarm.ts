/** DX-087: `jobs.poll_failed` más de esto seguido avisa al servicio de errores. */
export const POLL_FAILED_ALERT_AFTER_MS = 2 * 60_000;

/**
 * Alarma de un fallo SOSTENIDO (DX-087, OPS-029): un fallo suelto del bucle
 * del worker (un corte de la BD de segundos) no avisa; uno que dura más de
 * `thresholdMs` avisa UNA vez por episodio. Un éxito cierra el episodio.
 */
export class SustainedFailureAlarm {
  private failingSince: number | null = null;
  private reported = false;

  constructor(private readonly thresholdMs: number) {}

  /** Apunta un fallo; devuelve cuánto lleva fallando si toca avisar ahora. */
  failed(nowMs: number): number | null {
    this.failingSince ??= nowMs;
    const failingForMs = nowMs - this.failingSince;
    if (this.reported || failingForMs < this.thresholdMs) return null;
    this.reported = true;
    return failingForMs;
  }

  /** Apunta un éxito; devuelve si cierra un episodio que se avisó. */
  succeeded(): boolean {
    const wasReported = this.reported;
    this.failingSince = null;
    this.reported = false;
    return wasReported;
  }
}
