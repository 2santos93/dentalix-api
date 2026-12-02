import type { AuditEventDraft } from '../../audit/domain/audit-event';
import type { AuditRequestMeta } from '../../audit/domain/audit-request-context';

export const WHATSAPP_REPLY_RECEIVED = 'WHATSAPP_REPLY_RECEIVED';

/**
 * DX-126: el paciente respondió al recordatorio de WhatsApp con texto libre
 * («Respondió por WhatsApp»): UPDATE de la cita, sin usuario, origen
 * WHATSAPP. El texto NO va en el evento (queda en la cita, bajo RLS); solo
 * qué campos cambiaron.
 */
export function whatsappReplyAuditEvent(
  request: AuditRequestMeta | null,
  input: { tenantId: string; appointmentId: string; locationId: string },
): AuditEventDraft {
  return {
    tenantId: input.tenantId,
    locationId: input.locationId,
    actor: { kind: 'patient' },
    action: 'UPDATE',
    resourceType: 'APPOINTMENT',
    resourceId: input.appointmentId,
    patient: { kind: 'appointment', id: input.appointmentId },
    requestId: request?.requestId ?? null,
    ip: request?.ip ?? null,
    userAgent: request?.userAgent ?? null,
    metadata: {
      origin: 'WHATSAPP',
      reason: WHATSAPP_REPLY_RECEIVED,
      changedFields: ['whatsappReplyAt', 'whatsappReplyText'],
    },
  };
}
