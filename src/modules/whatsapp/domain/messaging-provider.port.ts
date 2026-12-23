/**
 * DX-126: puerto del proveedor de mensajería (WhatsApp Business). El dominio
 * no sabe de Meta ni de 360dialog: el adaptador traduce. Hoy:
 * - `meta` (Cloud API de Meta, Graph API `/{phone-number-id}/messages`), solo
 *   cuando la clínica tiene sus credenciales;
 * - `console` / `file` para desarrollo, tests y e2e (nada sale de la máquina).
 *
 * Firmar y leer el webhook son funciones puras del dominio
 * (whatsapp-webhook-signature.ts, whatsapp-webhook-payload.ts): no dependen
 * del transporte con el que se envía.
 */

export const MESSAGING_PROVIDER = Symbol('MESSAGING_PROVIDER');

/** Credenciales del número de la clínica, ya descifradas (solo en memoria). */
export interface MessagingCredentials {
  phoneNumberId: string;
  accessToken: string;
}

/** Payload de los botones quick-reply de la plantilla, en orden. */
export const QUICK_REPLY_PAYLOADS = ['CONFIRM', 'CANCEL', 'CALL_ME'] as const;
export type QuickReplyPayload = (typeof QUICK_REPLY_PAYLOADS)[number];

/** Una plantilla aprobada con sus variables cerradas, lista para enviar. */
export interface TemplateMessage {
  /** E.164 con `+`. */
  to: string;
  templateName: string;
  /** Código de idioma de Meta (es, en_US, pt_BR...). */
  languageCode: string;
  /** Variables del cuerpo, en orden ({{1}}..{{4}}). */
  bodyParams: string[];
  /** Un botón quick-reply por payload, en el orden de la plantilla. */
  quickReplies: readonly QuickReplyPayload[];
  /**
   * DX-126-bis: dato opaco que el proveedor devuelve en los webhooks de
   * estado (en Meta, `biz_opaque_callback_data`): el id de la fila de
   * outbound_messages. Con él, un envío cuyo resultado no supimos (el worker
   * murió o el proveedor no respondió) se reconoce por el webhook. No va en
   * el payload cifrado: se pone al enviar.
   */
  callbackData?: string;
}

/** DX-575: una opción que el paciente puede pulsar. */
export interface InteractiveChoice {
  /** Vuelve tal cual en el webhook (hasta 200 caracteres). */
  id: string;
  /** Hasta 24 caracteres (20 si va como botón). */
  title: string;
  /** Solo en las listas; hasta 72 caracteres. */
  description?: string;
}

/**
 * DX-575: mensaje libre del asistente (solo dentro de las 24 h desde que el
 * paciente escribe). Sin opciones es un texto; con hasta tres y títulos
 * cortos, botones; si no, una lista (hasta 10 filas).
 */
export interface InteractiveMessage {
  /** E.164 con `+`. */
  to: string;
  body: string;
  /** Pie fijo que dice que contesta un asistente automático. */
  footer: string;
  choices: InteractiveChoice[];
  /** El botón que abre la lista. */
  listButton: string;
  /** Como en TemplateMessage. */
  callbackData?: string;
}

export interface SendResult {
  /** wamid del proveedor. */
  providerMessageId: string;
}

/**
 * DX-126-bis: ¿sabemos que el proveedor NO envió el mensaje?
 * - `REJECTED`: respondió con un error (4xx, 429) o no se pudo ni conectar:
 *   el mensaje no salió y reintentar no duplica nada.
 * - `UNKNOWN`: pudo salir (tiempo de espera agotado, conexión cortada a
 *   mitad, 5xx, 2xx sin id). NUNCA se reintenta: lo decide el webhook de
 *   estado o, al vencer el plazo, queda «envío sin confirmar».
 */
export type SendOutcome = 'REJECTED' | 'UNKNOWN';

/**
 * Fallo del proveedor. `permanent` = reintentar no lo arregla (número no
 * válido, plantilla no aprobada, credenciales rechazadas): el mensaje queda
 * FAILED sin gastar más intentos. `reason` es el motivo en español que ve la
 * clínica (nunca el mensaje crudo del proveedor ni datos del paciente).
 */
export class MessagingProviderError extends Error {
  constructor(
    readonly code: string,
    readonly reason: string,
    readonly permanent: boolean,
    readonly outcome: SendOutcome = 'REJECTED',
  ) {
    super(reason);
    this.name = 'MessagingProviderError';
  }
}

export interface MessagingProvider {
  /** Nombre del adaptador (`meta`, `console`, `file`), para los logs. */
  readonly name: string;
  sendTemplate(
    credentials: MessagingCredentials,
    message: TemplateMessage,
  ): Promise<SendResult>;
  /** DX-575: respuesta del asistente. Los mismos errores que la plantilla. */
  sendInteractive(
    credentials: MessagingCredentials,
    message: InteractiveMessage,
  ): Promise<SendResult>;
}
