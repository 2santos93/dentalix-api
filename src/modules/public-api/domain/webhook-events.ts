/** DX-578: lo que se avisa. Los mismos nombres que `webhook_endpoints_events_check`. */
export const WEBHOOK_EVENTS = [
  'appointment.created',
  'appointment.updated',
  'appointment.cancelled',
  'payment.created',
  'payment.voided',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** Trabajo de la cola: el nombre, los intentos y la clave los usa también el disparador. */
export const DELIVER_WEBHOOK_JOB = 'public-api.deliver-webhook';
export const DELIVERY_MAX_ATTEMPTS = 8;
/** Con el backoff exponencial: 1, 2, 4… hasta 60 min; unas 2 h en total. */
export const DELIVERY_RETRY_BASE_MS = 60_000;
export const DELIVERY_RETENTION_DAYS = 30;

export const MAX_ACTIVE_API_KEYS = 20;
export const MAX_WEBHOOK_ENDPOINTS = 10;

export interface WebhookEventSource {
  id: string;
  eventType: string;
  occurredAt: Date;
  resourceId: string;
  locationId: string;
}

/**
 * El cuerpo del aviso: solo ids. Quien lo recibe lee el detalle con su clave y
 * sus alcances. Es el MISMO texto en cada reintento, y `id` no cambia: sirve
 * para descartar repetidos.
 */
export function webhookBody(event: WebhookEventSource): string {
  return JSON.stringify({
    id: event.id,
    type: event.eventType,
    occurredAt: event.occurredAt.toISOString(),
    data: { id: event.resourceId, locationId: event.locationId },
  });
}
