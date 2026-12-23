import type { AllowedLocations } from '../../../shared/tenancy/location-access';
import { UNKNOWN_CURRENCY_MESSAGE } from '../../../shared/money/currency-messages';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';

export const ACQUISITION_SPEND_REPOSITORY = Symbol(
  'ACQUISITION_SPEND_REPOSITORY',
);

/** Tope de Decimal(14,2). */
export const ACQUISITION_SPEND_MAX = 999_999_999_999.99;
/** Líneas de un guardado: de sobra para el catálogo de una clínica. */
export const ACQUISITION_SPEND_MAX_ITEMS = 200;

export const ACQUISITION_SPEND_MESSAGES = {
  adminOnly: 'Solo la administración ve y cambia la inversión en captación.',
  month: 'month debe ser un mes AAAA-MM entre 2000-01 y 2100-12.',
  repeated: 'Cada fuente puede ir una sola vez en el mes.',
  currency: UNKNOWN_CURRENCY_MESSAGE,
  source: 'Alguna de las fuentes no existe en la clínica.',
} as const;

export interface AcquisitionSpendLine {
  sourceId: string;
  amount: number;
  currency: string;
}

/** Una fuente en el mes; `amount` null = nada anotado. */
export interface AcquisitionSpendItem {
  sourceId: string;
  name: string;
  isActive: boolean;
  amount: number | null;
  currency: string | null;
}

export interface AcquisitionSpendMonth {
  /** AAAA-MM. */
  month: string;
  /** null = toda la clínica. */
  locationId: string | null;
  /** La moneda por defecto: la de la sede o, sin ella, la de la principal. */
  currency: string;
  items: AcquisitionSpendItem[];
}

export interface AcquisitionSpendTarget {
  month: string;
  locationId: string | null;
}

export interface AcquisitionSpendInput {
  month: string;
  locationId?: string | null;
  allowedLocationIds: AllowedLocations;
}

export interface AcquisitionSpendRepository {
  locationInClinic(locationId: string): Promise<boolean>;
  read(target: AcquisitionSpendTarget): Promise<AcquisitionSpendMonth>;
  /** false si alguna fuente no es de la clínica: no se guarda nada. */
  save(
    target: AcquisitionSpendTarget,
    lines: readonly AcquisitionSpendLine[],
    audit: AuditRequestContext,
  ): Promise<boolean>;
}
