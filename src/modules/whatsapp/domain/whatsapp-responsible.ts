import type { OutboundRecipientKind } from '@prisma/client';
import {
  mobileNoticeRecipient,
  type MobileNoticeRecipientInput,
} from '../../patients/domain/communication/notice-recipient';
import { whatsappRecipient } from './whatsapp-reminder-decision';

/**
 * DX-126-ter: por qué el aviso «Respondió por WhatsApp» no tiene enlace
 * wa.me:
 * - NO_MOBILE: el recordatorio va al propio paciente y no tiene móvil válido;
 * - RESPONSIBLE_NO_MOBILE: va a su responsable de avisos y este no tiene
 *   móvil válido.
 */
export type WhatsappReplyContactGap = 'NO_MOBILE' | 'RESPONSIBLE_NO_MOBILE';

/** DX-126-ter: a quién se contesta por WhatsApp desde el detalle de la cita. */
export interface WhatsappReplyContact {
  recipientKind: OutboundRecipientKind;
  /** Nombre de pila de a quien se contesta (nunca el apellido). */
  name: string | null;
  /** E.164 del móvil del enlace wa.me; null = no hay enlace. */
  mobileE164: string | null;
  missing: WhatsappReplyContactGap | null;
}

/**
 * DX-126-ter: el móvil al que se contesta la respuesta por WhatsApp es el
 * MISMO al que va el recordatorio (`whatsappRecipient`, la regla de DX-203
 * con los móviles, como envío automático): el del responsable de avisos si
 * lo hay, si no el del paciente. Si no hay móvil válido, no hay enlace y se
 * dice por qué; nunca se cae al móvil del menor.
 */
export function whatsappReplyContact(
  input: MobileNoticeRecipientInput,
): WhatsappReplyContact {
  const recipient = whatsappRecipient({ ...input, automatic: true });
  const { name } = mobileNoticeRecipient({ ...input, automatic: true });
  if (recipient.responsibleWithoutMobile) {
    return {
      recipientKind: 'RESPONSIBLE',
      name,
      mobileE164: null,
      missing: 'RESPONSIBLE_NO_MOBILE',
    };
  }
  return {
    recipientKind: recipient.kind,
    name,
    mobileE164: recipient.mobileE164,
    missing: recipient.mobileE164 ? null : 'NO_MOBILE',
  };
}

/** DX-126-ter: un paciente con un responsable de avisos que tiene ese móvil. */
export interface ResponsibleDependent {
  patientId: string;
  /** Lo que la regla de destinatario necesita (como al enviar). */
  notice: MobileNoticeRecipientInput;
}

/**
 * DX-126-ter: de los pacientes con un responsable que tiene el móvil
 * `mobileE164`, los que tienen ESE móvil como destinatario de sus
 * recordatorios por WhatsApp (la misma regla que el envío): a esos les llega
 * lo que el responsable pidió parar. Un adulto con su propio móvil, o un
 * menor cuyos avisos van a otro responsable (el pagador primero), no.
 */
export function dependentsNoticedAt(
  dependents: readonly ResponsibleDependent[],
  mobileE164: string,
): string[] {
  const out = new Set<string>();
  for (const d of dependents) {
    const r = whatsappRecipient({ ...d.notice, automatic: true });
    if (r.kind === 'RESPONSIBLE' && r.mobileE164 === mobileE164) {
      out.add(d.patientId);
    }
  }
  return [...out];
}
