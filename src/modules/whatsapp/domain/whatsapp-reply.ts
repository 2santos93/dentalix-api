import { isOptOutMessage } from '../../reminders/domain/opt-out-keywords';
import {
  QUICK_REPLY_PAYLOADS,
  type QuickReplyPayload,
} from './messaging-provider.port';
import type { InboundContent } from './whatsapp-webhook-payload';

/** Tope del texto libre que queda en la cita (CHECK de la BD: 1..1000). */
export const MAX_REPLY_TEXT = 1000;

/**
 * DX-126: lo que hace una respuesta al recordatorio.
 * - Botones Confirmar, Cancelar y Llamarme: los casos de uso del enlace de
 *   confirmación (DX-005), con origen WHATSAPP.
 * - Una palabra de baja («BAJA», «STOP»...): la baja de DX-128.
 * - Cualquier otra cosa (texto, un botón desconocido, una foto, un audio):
 *   «Respondió por WhatsApp» en la cita, con el texto para que recepción lo
 *   lea y conteste por wa.me. Un texto NUNCA cambia el estado de la cita.
 */
export type ReplyAction =
  | { kind: QuickReplyPayload }
  | { kind: 'OPT_OUT'; text: string }
  | { kind: 'TEXT'; text: string };

const OTHER_LABELS: Record<string, string> = {
  image: 'una imagen',
  audio: 'un audio',
  voice: 'un audio',
  video: 'un video',
  document: 'un documento',
  sticker: 'un sticker',
  location: 'una ubicación',
  contacts: 'un contacto',
  reaction: 'una reacción',
};

/**
 * El texto tal como se guarda: sin caracteres de control ni de formato
 * invisibles, espacios seguidos colapsados y recortado a MAX_REPLY_TEXT con
 * «…». Nunca vacío.
 */
export function replyTextForAppointment(text: string): string {
  const clean = text
    .replace(/\p{Cf}/gu, '')
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...(clean || '(mensaje vacío)')];
  return chars.length > MAX_REPLY_TEXT
    ? `${chars.slice(0, MAX_REPLY_TEXT - 1).join('')}…`
    : chars.join('');
}

export function mapReply(content: InboundContent): ReplyAction {
  if (content.type === 'BUTTON') {
    const payload = QUICK_REPLY_PAYLOADS.find((p) => p === content.payload);
    if (payload) return { kind: payload };
    return {
      kind: 'TEXT',
      text: replyTextForAppointment(content.text || content.payload),
    };
  }
  if (content.type === 'TEXT') {
    if (isOptOutMessage(content.text)) {
      return { kind: 'OPT_OUT', text: content.text };
    }
    return { kind: 'TEXT', text: replyTextForAppointment(content.text) };
  }
  const label = OTHER_LABELS[content.messageType] ?? 'un mensaje sin texto';
  return { kind: 'TEXT', text: `(Envió ${label})` };
}
