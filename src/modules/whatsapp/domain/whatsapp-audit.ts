import type { AuditEventDraft } from '../../audit/domain/audit-event';
import {
  auditDraftFromContext,
  type AuditRequestContext,
  type AuditRequestMeta,
} from '../../audit/domain/audit-request-context';

export const WHATSAPP_REPLY_RECEIVED = 'WHATSAPP_REPLY_RECEIVED';
export const WHATSAPP_REPLY_RESOLVED = 'WHATSAPP_REPLY_RESOLVED';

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

/**
 * DX-126-bis: el personal marcó «Atendida» la respuesta por WhatsApp: UPDATE
 * de la cita (solo se limpian la fecha y el texto), con la sede de la cita.
 * El texto NO va en el evento.
 */
export function whatsappReplyResolvedAuditEvent(
  audit: AuditRequestContext,
  input: { appointmentId: string; locationId: string },
): AuditEventDraft {
  return {
    ...auditDraftFromContext(audit, {
      action: 'UPDATE',
      resourceType: 'APPOINTMENT',
      resourceId: input.appointmentId,
      metadata: {
        reason: WHATSAPP_REPLY_RESOLVED,
        changedFields: ['whatsappReplyAt', 'whatsappReplyText'],
      },
    }),
    locationId: input.locationId,
    patient: { kind: 'appointment', id: input.appointmentId },
  };
}
