import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { ClinicRole } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  CATALOG_CURRENCY_READER,
  type CatalogCurrencyReader,
} from '../../dental-catalog/domain/ports/catalog-currency-reader.port';
import {
  CURRENCY_DIGITS_CATALOG,
  type CurrencyDigitsCatalog,
} from '../../../shared/money/currency-digits';
import { fitsRoundingDigits } from '../../../shared/money/line-rounding';
import {
  INVENTORY_MESSAGES,
  badRequest,
  saleCurrencyMissing,
} from './inventory-errors';

export interface SalePriceInput {
  sellable?: boolean;
  salePrice?: number | null;
}

export interface SalePriceFields extends SalePriceInput {
  salePriceCurrency?: string | null;
}

/**
 * DX-579: el precio de venta de un artículo. Lo pone el ADMIN, en la moneda
 * del catálogo (como los tratamientos), y la moneda se guarda con él: si la
 * clínica cambia de moneda, un precio viejo no pasa a valer otra cosa.
 */
@Injectable()
export class SalePriceRules {
  constructor(
    @Inject(CATALOG_CURRENCY_READER)
    private readonly catalogCurrency: CatalogCurrencyReader,
    @Inject(CURRENCY_DIGITS_CATALOG)
    private readonly digits: CurrencyDigitsCatalog,
  ) {}

  async resolve(
    audit: AuditRequestContext,
    input: SalePriceInput,
    current: { sellable: boolean; salePrice: number | null } = {
      sellable: false,
      salePrice: null,
    },
  ): Promise<SalePriceFields> {
    const { sellable, salePrice } = input;
    if (sellable === undefined && salePrice === undefined) return {};
    if (audit.actor.role !== ClinicRole.ADMIN) {
      throw new ForbiddenException(INVENTORY_MESSAGES.saleAdminOnly);
    }
    const price = salePrice === undefined ? current.salePrice : salePrice;
    if ((sellable ?? current.sellable) && price === null) {
      throw badRequest(INVENTORY_MESSAGES.salePriceRequired);
    }
    if (salePrice === undefined) return { sellable };
    if (salePrice === null) {
      return { sellable, salePrice, salePriceCurrency: null };
    }
    const currency = await this.catalogCurrency.current();
    if (currency === null) throw saleCurrencyMissing();
    const digits = (await this.digits.table([currency])).roundingDigits(
      currency,
    );
    if (!fitsRoundingDigits(salePrice, digits)) {
      throw badRequest(
        digits === 0
          ? `El precio en ${currency} va sin decimales.`
          : `El precio en ${currency} admite como mucho ${digits} decimales.`,
      );
    }
    return { sellable, salePrice, salePriceCurrency: currency };
  }
}
