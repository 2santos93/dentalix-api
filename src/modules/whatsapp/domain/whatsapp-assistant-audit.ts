import type { AuditEventDraft } from '../../audit/domain/audit-event';
import type { AuditRequestMeta } from '../../audit/domain/audit-request-context';

export const WHATSAPP_ASSISTANT_HANDOFF = 'WHATSAPP_ASSISTANT_HANDOFF';
export const WHATSAPP_ASSISTANT_SETTINGS_UPDATED =
  'WHATSAPP_ASSISTANT_SETTINGS_UPDATED';

/**
 * DX-575: el asistente pasó la conversación a recepción (abrió su tarea).
 * Sin usuario, origen ASSISTANT; ni el teléfono ni lo que escribió.
 */
export function assistantHandoffAuditEvent(
  request: AuditRequestMeta | null,
  input: {
    tenantId: string;
    locationId: string;
    taskId: string;
    patientId: string | null;
  },
): AuditEventDraft {
  return {
    tenantId: input.tenantId,
    locationId: input.locationId,
    actor: { kind: 'patient' },
    action: 'CREATE',
    resourceType: 'STAFF_TASK',
    resourceId: input.taskId,
    patient: input.patientId ? { kind: 'patient', id: input.patientId } : null,
    requestId: request?.requestId ?? null,
    ip: request?.ip ?? null,
    userAgent: request?.userAgent ?? null,
    metadata: { origin: 'ASSISTANT', reason: WHATSAPP_ASSISTANT_HANDOFF },
  };
}
