import type {
  InvestmentPaidGroup,
  InvestmentSource,
  InvestmentSpend,
} from '../acquisition-investment';
import type { CivilPeriod } from '../comparison-period';
import type { AcquisitionScope } from './acquisition-repository.port';

export const ACQUISITION_RETURN_REPOSITORY = Symbol(
  'ACQUISITION_RETURN_REPOSITORY',
);

export interface AcquisitionReturnAggregate {
  /** La sede elegida o la principal: su moneda es la de por defecto. */
  reference: { currency: string; timeZone: string };
  /** El catálogo, en su orden. */
  sources: InvestmentSource[];
  spends: InvestmentSpend[];
  /**
   * Hay inversión de «toda la clínica» en esos meses que no entra, porque el
   * alcance no es la clínica entera.
   */
  clinicWideExcluded: boolean;
  newPatients: { sourceId: string | null; count: number }[];
  /** Prospectos por la fuente de su canal (null = su canal no dice la fuente). */
  leads: { sourceId: string | null; count: number }[];
  paid: InvestmentPaidGroup[];
}

export interface AcquisitionReturnRepository {
  aggregate(
    period: CivilPeriod,
    scope: AcquisitionScope,
    locationId: string | null,
  ): Promise<AcquisitionReturnAggregate>;
}
