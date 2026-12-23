import type { AuditEventDraft } from '../../audit/domain/audit-event';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { configAuditEvent } from '../../audit/domain/config-audit';

/**
 * Avisos automáticos de recall de una sede (DX-391, D1). Sin fila, estos
 * valores y apagado. Los mensajes son los que ve el ADMIN.
 */
export interface RecallNoticeSettingsValues {
  enabled: boolean;
  /** Días antes del vencimiento del primer aviso; 0 = sin aviso previo. */
  daysBefore: number;
  /** Tras vencer, un aviso cada N días. */
  repeatEveryDays: number;
  /** Tope de avisos enviados por vencimiento. */
  maxNotices: number;
  /** Tope de meses tras vencer. Manda el tope que llegue antes. */
  maxMonthsOverdue: number;
  /** Franja local de la sede [desde, hasta), en horas enteras. */
  sendFromHour: number;
  sendUntilHour: number;
}

export const RECALL_NOTICE_DEFAULTS: RecallNoticeSettingsValues = {
  enabled: false,
  daysBefore: 14,
  repeatEveryDays: 60,
  maxNotices: 6,
  maxMonthsOverdue: 24,
  sendFromHour: 9,
  sendUntilHour: 19,
};

type NumericField = Exclude<keyof RecallNoticeSettingsValues, 'enabled'>;

/** Los mismos límites que los CHECK de la tabla. */
export const RECALL_NOTICE_LIMITS: Record<
  NumericField,
  { min: number; max: number; message: string }
> = {
  daysBefore: {
    min: 0,
    max: 60,
    message: 'El aviso previo va de 0 (sin aviso) a 60 días antes.',
  },
  repeatEveryDays: {
    min: 7,
    max: 180,
    message: 'Los avisos se repiten cada 7 a 180 días.',
  },
  maxNotices: {
    min: 1,
    max: 12,
    message: 'El tope de avisos va de 1 a 12.',
  },
  maxMonthsOverdue: {
    min: 1,
    max: 24,
    message: 'Se avisa hasta 1 a 24 meses después del vencimiento.',
  },
  sendFromHour: {
    min: 0,
    max: 23,
    message: 'La franja empieza a una hora entera de 0 a 23.',
  },
  sendUntilHour: {
    min: 1,
    max: 24,
    message: 'La franja termina a una hora entera de 1 a 24.',
  },
};

export const RECALL_NOTICE_WINDOW_MESSAGE =
  'La franja horaria debe terminar después de empezar (por ejemplo, de 9 a 19).';

/** El primer problema de unos ajustes, en español; `null` si valen. */
export function recallNoticeSettingsError(
  input: RecallNoticeSettingsValues,
): string | null {
  for (const field of Object.keys(RECALL_NOTICE_LIMITS) as NumericField[]) {
    const { min, max, message } = RECALL_NOTICE_LIMITS[field];
    const value = input[field];
    if (!Number.isInteger(value) || value < min || value > max) return message;
  }
  return input.sendUntilHour > input.sendFromHour
    ? null
    : RECALL_NOTICE_WINDOW_MESSAGE;
}

export const RECALL_NOTICE_SETTINGS_REASON = 'RECALL_NOTICE_SETTINGS_UPDATED';

/**
 * Auditoría de `PUT /recall-notice-settings/:locationId`: UPDATE de
 * CLINIC_SETTINGS con el antes y el después (patrón de DX-360 y DX-171).
 * `null` si nada cambió.
 */
export function recallNoticeSettingsAuditEvent(
  ctx: AuditRequestContext,
  locationId: string,
  before: RecallNoticeSettingsValues,
  after: RecallNoticeSettingsValues,
): AuditEventDraft | null {
  return configAuditEvent(ctx, {
    action: 'UPDATE',
    resourceType: 'CLINIC_SETTINGS',
    resourceId: locationId,
    locationId,
    reason: RECALL_NOTICE_SETTINGS_REASON,
    before: { ...before },
    after: { ...after },
  });
}
