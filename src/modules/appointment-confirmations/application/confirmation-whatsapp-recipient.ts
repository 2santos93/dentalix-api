import type { OutboundRecipientKind } from '@prisma/client';
import { whatsAppDigits } from '../../../shared/phone/phone-number';
import { civilDateIn, isValidTimeZone } from '../../../shared/time/civil-day';
import {
  whatsappReplyContact,
  type WhatsappReplyContactGap,
} from '../../whatsapp/domain/whatsapp-responsible';
import type { ConfirmationWhatsappNotice } from '../domain/entities/appointment-confirmation.entity';

/** DX-565-quater: a quién se abre el wa.me de la confirmación. */
export interface ConfirmationWhatsappRecipient {
  recipientKind: OutboundRecipientKind;
  /** Nombre de pila de quien lo recibe (nunca el apellido). */
  name: string | null;
  /** E.164 sin «+» para `wa.me`, o null: no hay enlace (ver `missing`). */
  phone: string | null;
  /** Por qué no hay enlace, con los códigos de DX-126-ter; null si lo hay. */
  missing: WhatsappReplyContactGap | null;
}

/**
 * DX-565-quater: el destinatario del wa.me de la confirmación es el MISMO que
 * el del recordatorio por WhatsApp y el de «Contestar por WhatsApp»
 * (`whatsappReplyContact`, la regla de DX-126-ter/DX-203): el móvil del
 * responsable de avisos si lo hay; si no, el del paciente. Si la regla deja
 * al menor sin destinatario (su responsable no tiene móvil válido), no hay
 * enlace (`RESPONSIBLE_NO_MOBILE`): nunca se cae al móvil del menor.
 *
 * Cuando va al propio paciente, el número es el de siempre (el teléfono de la
 * ficha leído con la región de la sede, DX-329): para un adulto no cambia
 * nada. Sin zona válida en la sede no se puede contar la edad: no hay enlace
 * (tampoco hay texto: la sede no tiene reloj).
 */
export function confirmationWhatsappRecipient(
  input: ConfirmationWhatsappNotice,
  now: Date,
): ConfirmationWhatsappRecipient | null {
  const timeZone = input.locationTimeZone;
  if (!timeZone || !isValidTimeZone(timeZone)) return null;
  const contact = whatsappReplyContact({
    ...input.notice,
    today: civilDateIn(now, timeZone),
    timeZone,
  });
  if (contact.recipientKind === 'RESPONSIBLE') {
    return {
      recipientKind: 'RESPONSIBLE',
      name: contact.name,
      phone: contact.mobileE164?.replace(/^\+/, '') ?? null,
      missing: contact.missing,
    };
  }
  const phone = whatsAppDigits(input.patientPhone, input.locationPhoneRegion);
  return {
    recipientKind: 'PATIENT',
    name: contact.name,
    phone,
    missing: phone ? null : 'NO_MOBILE',
  };
}
