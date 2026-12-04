import { ApiProperty } from '@nestjs/swagger';
import type { OutboundRecipientKind } from '@prisma/client';
import type { WhatsappReplyContactGap } from '../../domain/whatsapp-responsible';

/**
 * DX-126-ter: a quién se contesta la respuesta por WhatsApp de la cita: el
 * MISMO móvil al que va el recordatorio (el del responsable de avisos, si lo
 * hay). La web solo pinta el enlace wa.me con `phoneE164`; no calcula nada.
 */
export class WhatsappReplyContactDto {
  @ApiProperty({
    enum: ['PATIENT', 'RESPONSIBLE'],
    description:
      'PATIENT: al propio paciente. RESPONSIBLE: a su responsable de avisos (DX-203)',
  })
  recipientKind!: OutboundRecipientKind;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Nombre de pila de a quien se contesta (nunca el apellido)',
    example: 'María',
  })
  name!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Móvil válido en E.164 para el enlace wa.me; null = no hay enlace (ver `missing`)',
    example: '+584141234567',
  })
  phoneE164!: string | null;

  @ApiProperty({
    enum: ['NO_MOBILE', 'RESPONSIBLE_NO_MOBILE'],
    nullable: true,
    description:
      'Por qué no hay enlace: NO_MOBILE (el paciente no tiene móvil válido) o RESPONSIBLE_NO_MOBILE (su responsable de avisos no tiene móvil válido); null si hay enlace',
  })
  missing!: WhatsappReplyContactGap | null;
}
