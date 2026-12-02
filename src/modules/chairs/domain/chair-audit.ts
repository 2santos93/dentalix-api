import type { AuditEventDraft } from '../../audit/domain/audit-event';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  configAuditEvent,
  type ConfigSnapshot,
} from '../../audit/domain/config-audit';
import type { Chair } from './entities/chair.entity';

/**
 * DX-512: lo que la auditoría guarda de un sillón (patrón de DX-360): su
 * nombre, su orden, el profesional por defecto (id del usuario, nunca su
 * nombre) y si está activo.
 */
export function chairSnapshot(chair: Chair): ConfigSnapshot {
  return {
    name: chair.name,
    sortOrder: chair.sortOrder,
    defaultProviderId: chair.defaultProviderId,
    active: chair.active,
  };
}

/** Código del evento de una edición de un sillón. */
export type ChairUpdateReason =
  'CHAIR_UPDATED' | 'CHAIR_DEACTIVATED' | 'CHAIR_REACTIVATED';

/** Alta (CREATE CHAIR, CHAIR_CREATED) con el después, en la sede del sillón. */
export function chairCreatedAuditEvent(
  ctx: AuditRequestContext,
  chair: Chair,
): AuditEventDraft {
  return configAuditEvent(ctx, {
    action: 'CREATE',
    resourceType: 'CHAIR',
    resourceId: chair.id,
    reason: 'CHAIR_CREATED',
    locationId: chair.locationId,
    after: chairSnapshot(chair),
  });
}

/**
 * Edición, desactivación o reactivación (UPDATE CHAIR) con el antes y el
 * después de los campos que cambiaron. `null` si no cambió nada (desactivar
 * uno ya inactivo, renombrar con el mismo nombre): no hay evento.
 */
export function chairUpdatedAuditEvent(
  ctx: AuditRequestContext,
  reason: ChairUpdateReason,
  before: Chair,
  after: Chair,
): AuditEventDraft | null {
  return configAuditEvent(ctx, {
    action: 'UPDATE',
    resourceType: 'CHAIR',
    resourceId: after.id,
    reason,
    locationId: after.locationId,
    before: chairSnapshot(before),
    after: chairSnapshot(after),
  });
}

/**
 * Orden de los sillones de una sede (UPDATE CHAIR, CHAIR_ORDER, sin
 * `resourceId`: son todos): los nombres en el orden de antes y en el de
 * después. `null` si el orden no cambió.
 */
export function chairOrderAuditEvent(
  ctx: AuditRequestContext,
  locationId: string,
  before: readonly Chair[],
  after: readonly Chair[],
): AuditEventDraft | null {
  return configAuditEvent(ctx, {
    action: 'UPDATE',
    resourceType: 'CHAIR',
    resourceId: null,
    reason: 'CHAIR_ORDER',
    locationId,
    before: { order: before.map((c) => c.name) },
    after: { order: after.map((c) => c.name) },
  });
}
