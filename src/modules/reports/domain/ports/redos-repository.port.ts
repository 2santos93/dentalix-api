import type { CivilPeriod } from '../comparison-period';
import type { RedoSums } from '../redos';
import type { ProductionScope } from './production-by-procedure-repository.port';

export const REDOS_REPOSITORY = Symbol('REDOS_REPOSITORY');

export interface RedosRepository {
  /**
   * Realizados en `period` (días civiles de la sede donde se realizaron) en
   * `scope.locationIds`, por quien los realizó, procedimiento y moneda, con los
   * que tienen un retratamiento vivo y lo que no se cobró.
   */
  aggregate(
    period: CivilPeriod,
    scope: Omit<ProductionScope, 'category'>,
  ): Promise<RedoSums[]>;
}
