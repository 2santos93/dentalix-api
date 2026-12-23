/**
 * DX-126: lectura defensiva del cuerpo del webhook de la Cloud API de Meta
 * (`object: whatsapp_business_account`). Nada se asume: un campo con otro
 * tipo se ignora. Solo extrae lo que el dominio usa: estados de los mensajes
 * enviados y mensajes entrantes (botón o texto), cada uno con el número de
 * DESTINO (`metadata.phone_number_id`), que es lo único que resuelve la
 * clínica, y solo después de verificar la firma con su app secret.
 */

export type ProviderStatus = 'sent' | 'delivered' | 'read' | 'failed';

export interface StatusEvent {
  kind: 'STATUS';
  phoneNumberId: string;
  /** wamid del mensaje que ENVIAMOS. */
  providerMessageId: string;
  status: ProviderStatus;
  at: Date | null;
  /** Código numérico del error del proveedor (solo `failed`). */
  errorCode: string | null;
  /**
   * DX-126-bis: `biz_opaque_callback_data`, el id de NUESTRA fila (UUID) que
   * mandamos al enviar; null si no viene o no es un UUID.
   */
  callbackId: string | null;
  /** Teléfono del destinatario (dígitos, sin `+`), si viene. */
  recipientId: string | null;
}

export type InboundContent =
  | { type: 'BUTTON'; payload: string; text: string }
  | { type: 'TEXT'; text: string }
  /** Imagen, audio, ubicación...: el tipo, sin el contenido. */
  | { type: 'OTHER'; messageType: string };

export interface MessageEvent {
  kind: 'MESSAGE';
  phoneNumberId: string;
  /** wamid del mensaje ENTRANTE (idempotencia). */
  providerMessageId: string;
  /** Teléfono del paciente (dígitos, sin `+`), tal como lo da Meta. */
  from: string;
  /** wamid del mensaje nuestro al que responde (botón o «Responder»). */
  contextId: string | null;
  content: InboundContent;
}

export type WebhookEvent = StatusEvent | MessageEvent;

const MAX_ID = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT = 4096;
const PHONE_NUMBER_ID = /^[0-9]{5,30}$/;
const STATUSES: readonly ProviderStatus[] = [
  'sent',
  'delivered',
  'read',
  'failed',
];

type Json = Record<string, unknown>;

function obj(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown, max = MAX_ID): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    ? value
    : null;
}

function epoch(value: unknown): Date | null {
  const raw = typeof value === 'string' ? value : null;
  if (!raw || !/^\d{1,12}$/.test(raw)) return null;
  const at = new Date(Number(raw) * 1000);
  return Number.isNaN(at.getTime()) ? null : at;
}

function statusEvent(phoneNumberId: string, raw: unknown): StatusEvent | null {
  const s = obj(raw);
  const id = str(s?.id);
  const status = STATUSES.find((v) => v === s?.status);
  if (!s || !id || !status) return null;
  const firstError = obj(arr(s.errors)[0]);
  const code = firstError?.code;
  const callback = str(s.biz_opaque_callback_data, 512);
  const recipient = str(s.recipient_id, 32);
  return {
    kind: 'STATUS',
    phoneNumberId,
    providerMessageId: id,
    status,
    at: epoch(s.timestamp),
    errorCode:
      status === 'failed' &&
      (typeof code === 'number' || typeof code === 'string') &&
      /^\d{1,10}$/.test(String(code))
        ? String(code)
        : null,
    callbackId: callback && UUID.test(callback) ? callback.toLowerCase() : null,
    recipientId: recipient && /^\d{6,20}$/.test(recipient) ? recipient : null,
  };
}

function content(m: Json): InboundContent | null {
  const type = str(m.type, 40);
  if (type === 'button') {
    const button = obj(m.button);
    const payload = str(button?.payload, 256);
    if (!payload) return null;
    return { type: 'BUTTON', payload, text: str(button?.text, 256) ?? '' };
  }
  if (type === 'interactive') {
    const interactive = obj(m.interactive);
    // DX-575: un botón o una fila de una lista del asistente.
    const reply =
      obj(interactive?.button_reply) ?? obj(interactive?.list_reply);
    const payload = str(reply?.id, 256);
    if (!payload) return null;
    return { type: 'BUTTON', payload, text: str(reply?.title, 256) ?? '' };
  }
  if (type === 'text') {
    const body = str(obj(m.text)?.body, MAX_TEXT);
    return body ? { type: 'TEXT', text: body } : null;
  }
  return type && /^[a-z_]{1,40}$/.test(type)
    ? { type: 'OTHER', messageType: type }
    : null;
}

function messageEvent(
  phoneNumberId: string,
  raw: unknown,
): MessageEvent | null {
  const m = obj(raw);
  if (!m) return null;
  const id = str(m.id);
  const from = str(m.from, 32);
  const parsed = content(m);
  if (!id || !from || !/^\d{6,20}$/.test(from) || !parsed) return null;
  return {
    kind: 'MESSAGE',
    phoneNumberId,
    providerMessageId: id,
    from,
    contextId: str(obj(m.context)?.id),
    content: parsed,
  };
}

/** Los eventos del cuerpo, en orden. Un cuerpo que no es de WhatsApp: []. */
export function parseWebhookEvents(body: unknown): WebhookEvent[] {
  const root = obj(body);
  if (!root || root.object !== 'whatsapp_business_account') return [];
  const events: WebhookEvent[] = [];
  for (const entry of arr(root.entry)) {
    for (const change of arr(obj(entry)?.changes)) {
      const c = obj(change);
      if (c?.field !== 'messages') continue;
      const value = obj(c.value);
      const phoneNumberId = str(obj(value?.metadata)?.phone_number_id, 30);
      if (!value || !phoneNumberId || !PHONE_NUMBER_ID.test(phoneNumberId)) {
        continue;
      }
      for (const s of arr(value.statuses)) {
        const event = statusEvent(phoneNumberId, s);
        if (event) events.push(event);
      }
      for (const m of arr(value.messages)) {
        const event = messageEvent(phoneNumberId, m);
        if (event) events.push(event);
      }
    }
  }
  return events;
}

/**
 * Los números de destino del cuerpo, SIN verificar aún: solo sirven para
 * elegir con qué app secret se comprueba la firma.
 */
export function webhookPhoneNumberIds(body: unknown): string[] {
  const root = obj(body);
  if (!root || root.object !== 'whatsapp_business_account') return [];
  const ids = new Set<string>();
  for (const entry of arr(root.entry)) {
    for (const change of arr(obj(entry)?.changes)) {
      const id = str(
        obj(obj(obj(change)?.value)?.metadata)?.phone_number_id,
        30,
      );
      if (id && PHONE_NUMBER_ID.test(id)) ids.add(id);
    }
  }
  return [...ids];
}
