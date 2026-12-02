import type { AuditEventDraft } from '../../audit/domain/audit-event';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  configAuditEvent,
  type ConfigSnapshot,
} from '../../audit/domain/config-audit';
import type { AuditRegionalSettingsSide } from '../../audit/domain/audit-metadata';
import { DOCUMENT_TYPES } from '../../patients/domain/document-type';
import { DOC_TYPE_NAME_FIELD } from '../../patients/domain/document-type-names';
import { canonicalTimeZoneName } from '../../../shared/time/canonical-time-zone';
import { healthRegistrationChange } from './health-registration';
import { isHourCycle } from './regional-settings';
import type { Location } from './ports/location-repository.port';

/**
 * DX-360: alta de una sede (`POST /locations`). Su nombre, país, valores
 * regionales y teléfono: datos públicos de la SEDE. La dirección no se
 * guarda (texto libre).
 */
export function locationCreatedAuditEvent(
  ctx: AuditRequestContext,
  location: Location,
): AuditEventDraft {
  return configAuditEvent(ctx, {
    action: 'CREATE',
    resourceType: 'LOCATION',
    resourceId: location.id,
    reason: 'LOCATION_CREATED',
    after: {
      name: location.name,
      country: location.country,
      currency: location.currency,
      timeZone: location.timeZone,
      locale: location.locale,
      hourCycle: location.hourCycle,
      phone: location.phone,
      defaultPhoneRegion: location.defaultPhoneRegion,
    },
  });
}

/**
 * Campos de la sede que cuentan como cambio pero cuyo valor no entra en
 * `configChange`: la dirección (texto libre), el nº de registro sanitario y
 * si se imprime (su antes y después ya van en `healthRegistration`, DX-319)
 * y la marca de revisión de los valores regionales (una fecha).
 */
const LOCATION_HIDDEN_FIELDS = [
  'address',
  'healthRegistrationNumber',
  'showHealthRegistrationNumber',
  'regionalSettingsReviewedAt',
] as const;

/**
 * La zona tal como se compara y se audita: la canónica (`asia/kolkata` →
 * `Asia/Kolkata`); reescribirla solo en mayúsculas no es un cambio (M5).
 */
function auditTimeZone(timeZone: string | null): string | null {
  return timeZone === null
    ? null
    : (canonicalTimeZoneName(timeZone) ?? timeZone);
}

/** DX-512: lo que la auditoría compara de una sede en una edición. */
export function locationSnapshot(location: Location): ConfigSnapshot {
  return {
    name: location.name,
    address: location.address,
    country: location.country,
    phone: location.phone,
    defaultPhoneRegion: location.defaultPhoneRegion,
    isActive: location.isActive,
    currency: location.currency,
    timeZone: auditTimeZone(location.timeZone),
    locale: location.locale,
    hourCycle: location.hourCycle,
    healthRegistrationNumber: location.healthRegistrationNumber,
    showHealthRegistrationNumber: location.showHealthRegistrationNumber,
    regionalSettingsReviewedAt:
      location.regionalSettingsReviewedAt?.toISOString() ?? null,
    // DX-524: los nombres de documento propios de la sede, por columna.
    ...Object.fromEntries(
      DOCUMENT_TYPES.map((type) => [
        DOC_TYPE_NAME_FIELD[type],
        location.docTypeNames[type],
      ]),
    ),
  };
}

const regionalSide = (location: Location): AuditRegionalSettingsSide => ({
  currency: location.currency,
  timeZone: auditTimeZone(location.timeZone),
  locale: location.locale,
  hourCycle: isHourCycle(location.hourCycle) ? location.hourCycle : null,
});

/**
 * DX-512: edición de una sede (`PATCH /locations/:id`), escrita por el
 * repositorio en la transacción del cambio con el antes leído con la fila
 * bloqueada (patrón de DX-360). UPDATE LOCATION, LOCATION_UPDATED, en la
 * propia sede:
 * - `changedFields`: lo que de verdad cambió (no lo que llegó en el cuerpo);
 * - `configChange`: antes y después de nombre, país, teléfono, región
 *   telefónica, activa, moneda, zona, formato, reloj y nombres de documento;
 * - `healthRegistration` (DX-319) si cambió el nº o si se imprime;
 * - `regionalSettings` (G1, R13) si la edición dejó la sede revisada.
 * `null` si no cambió nada: no hay evento.
 */
export function locationUpdatedAuditEvent(
  ctx: AuditRequestContext,
  before: Location,
  after: Location,
  regionalReviewed: boolean,
): AuditEventDraft | null {
  const registration = healthRegistrationChange(before, after);
  return configAuditEvent(ctx, {
    action: 'UPDATE',
    resourceType: 'LOCATION',
    resourceId: after.id,
    reason: 'LOCATION_UPDATED',
    locationId: after.id,
    before: locationSnapshot(before),
    after: locationSnapshot(after),
    hiddenFields: LOCATION_HIDDEN_FIELDS,
    extra: {
      ...(registration ? { healthRegistration: registration } : {}),
      ...(regionalReviewed
        ? {
            regionalSettings: {
              before: regionalSide(before),
              after: regionalSide(after),
              reviewed: true,
            },
          }
        : {}),
    },
  });
}
