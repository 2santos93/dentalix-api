import { AgreementKind, PriceSource } from '@prisma/client';
import { roundToDigits } from '../../../../shared/money/line-rounding';
import { REFERENCE_CURRENCY_DIGITS } from '../../../../shared/money/__fixtures__/reference-currency-digits';

const digits = (code: string) => REFERENCE_CURRENCY_DIGITS.roundingDigits(code);
import {
  percentPrice,
  resolveItemPrice,
  type PricingAgreement,
  type PricingContext,
} from './resolve-item-price';

const TODAY = '2026-10-20';
const SEDE = 'loc-norte';

function percentAgreement(
  overrides: Partial<PricingAgreement> = {},
): PricingAgreement {
  return {
    id: 'agr-1',
    name: 'Surco Salud',
    kind: AgreementKind.PERCENT_DISCOUNT,
    percent: 15,
    percentByCategory: null,
    priceListId: null,
    locationId: null,
    active: true,
    validFrom: null,
    validTo: null,
    assignmentValidFrom: null,
    assignmentValidTo: null,
    ...overrides,
  };
}

function listAgreement(
  overrides: Partial<PricingAgreement> = {},
): PricingAgreement {
  return percentAgreement({
    id: 'agr-2',
    name: 'Empresa X',
    kind: AgreementKind.PRICE_LIST,
    percent: null,
    priceListId: 'list-agr',
    ...overrides,
  });
}

function ctx(overrides: Partial<PricingContext> = {}): PricingContext {
  return {
    catalogItem: {
      defaultPrice: 100000,
      category: 'Endodoncia',
      allowDiscount: true,
    },
    planCurrency: 'VES',
    planRoundingDigits: 0,
    catalogCurrency: 'VES',
    today: TODAY,
    locationId: SEDE,
    agreement: null,
    agreementListPrice: null,
    locationList: null,
    ...overrides,
  };
}

const CATALOG = {
  basePrice: 100000,
  catalogCurrency: 'VES',
  price: 100000,
  source: PriceSource.CATALOG,
  agreementId: null,
  agreementName: null,
  membershipId: null,
  membershipName: null,
  membershipYear: null,
  allowDiscount: true,
};

describe('resolveItemPrice (DX-105 §3)', () => {
  it('sin convenio ni lista: precio de catálogo', () => {
    expect(resolveItemPrice(ctx())).toEqual(CATALOG);
  });

  it('sin convenio ni lista ni precio de catálogo: precio null (el caso de uso lo pide)', () => {
    expect(
      resolveItemPrice(
        ctx({
          catalogItem: {
            defaultPrice: null,
            category: null,
            allowDiscount: true,
          },
        }),
      ),
    ).toEqual({ ...CATALOG, basePrice: null, price: null });
  });

  it('convenio % general: base × (1 − p/100), con nombre y id del convenio', () => {
    expect(resolveItemPrice(ctx({ agreement: percentAgreement() }))).toEqual({
      basePrice: 100000,
      catalogCurrency: 'VES',
      price: 85000,
      source: PriceSource.AGREEMENT_PERCENT,
      agreementId: 'agr-1',
      agreementName: 'Surco Salud',
      membershipId: null,
      membershipName: null,
      membershipYear: null,
      allowDiscount: true,
    });
  });

  it('convenio % por categoría: gana el de la categoría, comparada normalizada', () => {
    const agreement = percentAgreement({
      percentByCategory: { 'ENDODÓNCIA ': 30, Ortodoncia: 5 },
    });
    expect(
      resolveItemPrice(
        ctx({
          agreement,
          catalogItem: {
            defaultPrice: 100000,
            category: 'endodoncia',
            allowDiscount: true,
          },
        }),
      ).price,
    ).toBe(70000);
  });

  it('convenio % con categoría sin entrada propia, o ítem sin categoría: el % general', () => {
    const agreement = percentAgreement({
      percentByCategory: { Ortodoncia: 5 },
    });
    expect(resolveItemPrice(ctx({ agreement })).price).toBe(85000);
    expect(
      resolveItemPrice(
        ctx({
          agreement,
          catalogItem: {
            defaultPrice: 100000,
            category: null,
            allowDiscount: true,
          },
        }),
      ).price,
    ).toBe(85000);
  });

  it('convenio % y prestación sin descuentos: el convenio no aplica (cae a lista de sede o catálogo)', () => {
    const noDiscount = {
      defaultPrice: 100000,
      category: 'Endodoncia',
      allowDiscount: false,
    };
    expect(
      resolveItemPrice(
        ctx({ agreement: percentAgreement(), catalogItem: noDiscount }),
      ),
    ).toEqual({ ...CATALOG, allowDiscount: false });
    expect(
      resolveItemPrice(
        ctx({
          agreement: percentAgreement(),
          catalogItem: noDiscount,
          locationList: { price: 90000, currency: 'VES' },
        }),
      ),
    ).toEqual({
      ...CATALOG,
      price: 90000,
      source: PriceSource.PRICE_LIST,
      allowDiscount: false,
    });
  });

  it('convenio % sin precio de catálogo: no hay base, cae al paso siguiente', () => {
    expect(
      resolveItemPrice(
        ctx({
          agreement: percentAgreement(),
          catalogItem: {
            defaultPrice: null,
            category: null,
            allowDiscount: true,
          },
        }),
      ),
    ).toEqual({ ...CATALOG, basePrice: null, price: null });
  });

  it('lista del convenio con precio para el ítem: precio pactado, aunque no admita descuentos', () => {
    const result = resolveItemPrice(
      ctx({
        agreement: listAgreement(),
        agreementListPrice: { price: 72000, currency: 'VES', active: true },
        catalogItem: {
          defaultPrice: 100000,
          category: null,
          allowDiscount: false,
        },
      }),
    );
    expect(result).toEqual({
      basePrice: 100000,
      catalogCurrency: 'VES',
      price: 72000,
      source: PriceSource.AGREEMENT_PRICE_LIST,
      agreementId: 'agr-2',
      agreementName: 'Empresa X',
      membershipId: null,
      membershipName: null,
      membershipYear: null,
      allowDiscount: false,
    });
  });

  it('lista del convenio sin precio para el ítem: cae a la lista de la sede', () => {
    expect(
      resolveItemPrice(
        ctx({
          agreement: listAgreement(),
          agreementListPrice: null,
          locationList: { price: 95000, currency: 'VES' },
        }),
      ),
    ).toEqual({ ...CATALOG, price: 95000, source: PriceSource.PRICE_LIST });
  });

  it('lista del convenio inactiva o en otra moneda: no aplica (R12)', () => {
    const agreement = listAgreement();
    expect(
      resolveItemPrice(
        ctx({
          agreement,
          agreementListPrice: { price: 72000, currency: 'VES', active: false },
        }),
      ),
    ).toEqual(CATALOG);
    expect(
      resolveItemPrice(
        ctx({
          agreement,
          agreementListPrice: { price: 72000, currency: 'USD', active: true },
        }),
      ),
    ).toEqual(CATALOG);
  });

  it('lista activa de la sede en la moneda del plan con precio: PRICE_LIST', () => {
    expect(
      resolveItemPrice(
        ctx({ locationList: { price: 95000, currency: 'VES' } }),
      ),
    ).toEqual({ ...CATALOG, price: 95000, source: PriceSource.PRICE_LIST });
  });

  it('lista de la sede en otra moneda o sin precio para el ítem: catálogo (R12)', () => {
    expect(
      resolveItemPrice(
        ctx({ locationList: { price: 95000, currency: 'USD' } }),
      ),
    ).toEqual(CATALOG);
    expect(
      resolveItemPrice(ctx({ locationList: { price: null, currency: 'VES' } })),
    ).toEqual(CATALOG);
  });

  it('el convenio gana a la lista de la sede', () => {
    expect(
      resolveItemPrice(
        ctx({
          agreement: percentAgreement(),
          locationList: { price: 95000, currency: 'VES' },
        }),
      ).source,
    ).toBe(PriceSource.AGREEMENT_PERCENT);
  });

  it('convenio de otra sede: no aplica; de la sede del request o de toda la clínica, sí', () => {
    expect(
      resolveItemPrice(
        ctx({ agreement: percentAgreement({ locationId: 'loc-sur' }) }),
      ),
    ).toEqual(CATALOG);
    expect(
      resolveItemPrice(
        ctx({ agreement: percentAgreement({ locationId: SEDE }) }),
      ).source,
    ).toBe(PriceSource.AGREEMENT_PERCENT);
  });

  it('convenio inactivo: no aplica', () => {
    expect(
      resolveItemPrice(ctx({ agreement: percentAgreement({ active: false }) })),
    ).toEqual(CATALOG);
  });

  describe('vigencias (extremos incluidos, convenio Y asignación)', () => {
    const applies = (overrides: Partial<PricingAgreement>) =>
      resolveItemPrice(ctx({ agreement: percentAgreement(overrides) }))
        .source === PriceSource.AGREEMENT_PERCENT;

    it.each([
      ['convenio desde hoy', { validFrom: TODAY }, true],
      ['convenio hasta hoy', { validTo: TODAY }, true],
      [
        'convenio de un solo día, hoy',
        { validFrom: TODAY, validTo: TODAY },
        true,
      ],
      ['convenio desde mañana', { validFrom: '2026-10-21' }, false],
      ['convenio vencido ayer', { validTo: '2026-10-19' }, false],
      ['asignación desde hoy', { assignmentValidFrom: TODAY }, true],
      ['asignación hasta hoy', { assignmentValidTo: TODAY }, true],
      ['asignación desde mañana', { assignmentValidFrom: '2026-10-21' }, false],
      ['asignación vencida ayer', { assignmentValidTo: '2026-10-19' }, false],
      [
        'convenio vigente pero asignación vencida',
        {
          validFrom: '2026-01-01',
          validTo: '2026-12-31',
          assignmentValidTo: '2026-10-19',
        },
        false,
      ],
    ] as const)('%s → aplica: %s', (_label, overrides, expected) => {
      expect(applies(overrides)).toBe(expected);
    });
  });

  describe('redondeo a la moneda del plan (R6)', () => {
    it('RSD sin decimales, la mitad hacia arriba', () => {
      // 33 333 × 0,85 = 28 333,05 → 28 333; 10 001 × 0,85 = 8 500,85 → 8 501.
      expect(percentPrice(33333, 15, digits('RSD'))).toBe(28333);
      expect(percentPrice(10001, 15, digits('RSD'))).toBe(8501);
      // 7,5 %: 99 999 × 0,925 = 92 499,075 → 92 499; 1 × 0,5 = 0,5 → 1.
      expect(percentPrice(99999, 7.5, digits('RSD'))).toBe(92499);
      expect(percentPrice(1, 50, digits('RSD'))).toBe(1);
    });

    it('USD a céntimos, la mitad hacia arriba sin perderla por coma flotante', () => {
      // 10,01 × 0,5 = 5,005 → 5,01 (en coma flotante 5,005 sería 5,00499…).
      expect(percentPrice(10.01, 50, digits('USD'))).toBe(5.01);
      expect(percentPrice(123.45, 7.5, digits('USD'))).toBe(114.19);
      expect(percentPrice(19.99, 12.34, digits('USD'))).toBe(
        roundToDigits(19.99 * (1 - 0.1234), 2),
      );
    });

    it('nunca negativo ni por encima de la base', () => {
      expect(percentPrice(100, 100, digits('USD'))).toBe(0);
      expect(percentPrice(100, 0, digits('USD'))).toBe(100);
      // Base con decimales en una moneda sin ellos: no sube por encima.
      expect(percentPrice(100.6, 0, digits('RSD'))).toBe(100);
    });

    it('el precio por % del convenio sale redondeado en la moneda del plan', () => {
      expect(
        resolveItemPrice(
          ctx({
            agreement: percentAgreement({ percent: 15 }),
            catalogItem: {
              defaultPrice: 33333,
              category: null,
              allowDiscount: true,
            },
          }),
        ).price,
      ).toBe(28333);
    });
  });

  describe('moneda del catálogo (DX-502)', () => {
    it('acompaña al precio de catálogo en cualquier origen del precio', () => {
      const sede = ctx({
        planCurrency: 'EUR',
        catalogCurrency: 'VES',
        locationList: { price: 100.55, currency: 'EUR' },
      });
      expect(resolveItemPrice(sede)).toMatchObject({
        basePrice: 100000,
        catalogCurrency: 'VES',
        price: 100.55,
        source: PriceSource.PRICE_LIST,
      });
    });

    it('null si no se sabe (sedes sin moneda común)', () => {
      expect(
        resolveItemPrice(ctx({ catalogCurrency: null })).catalogCurrency,
      ).toBeNull();
    });
  });
});

describe('plan de socio (DX-206)', () => {
  const membership = {
    id: 'mem-1',
    planName: 'Sonrisa al día',
    percent: 10,
    yearIndex: 1,
    benefitRemaining: 0,
  };
  const included = { ...membership, benefitRemaining: 1 };
  const source = (over: Partial<PricingContext>) => {
    const { price, source, membershipId, agreementId } = resolveItemPrice(
      ctx({ membership, ...over }),
    );
    return { price, source, member: membershipId !== null, agreementId };
  };

  it('la prestación incluida es gratis, gasta su año y gana a cualquier convenio', () => {
    expect(
      resolveItemPrice(
        ctx({
          membership: included,
          agreement: percentAgreement({ percent: 100 }),
          catalogItem: {
            defaultPrice: 100000,
            category: null,
            allowDiscount: false,
          },
        }),
      ),
    ).toMatchObject({
      price: 0,
      basePrice: 100000,
      source: 'MEMBERSHIP_BENEFIT',
      membershipYear: 1,
      membershipName: 'Sonrisa al día',
      agreementId: null,
    });
  });

  it('sin cupo, el % sobre el catálogo o, si la hay, sobre la lista de la sede', () => {
    expect(source({})).toMatchObject({
      price: 90000,
      source: 'MEMBERSHIP_PERCENT',
      member: true,
    });
    expect(
      source({ locationList: { price: 80000, currency: 'VES' } }),
    ).toMatchObject({ price: 72000, source: 'MEMBERSHIP_LIST_PERCENT' });
  });

  it('con convenio no se suman: el menor de los dos', () => {
    expect(source({ agreement: percentAgreement({ percent: 15 }) })).toEqual({
      price: 85000,
      source: 'AGREEMENT_PERCENT',
      member: false,
      agreementId: 'agr-1',
    });
    expect(source({ agreement: percentAgreement({ percent: 5 }) })).toEqual({
      price: 90000,
      source: 'MEMBERSHIP_PERCENT',
      member: true,
      agreementId: null,
    });
  });

  it('en monedas distintas no se comparan: manda el convenio', () => {
    expect(
      source({
        catalogCurrency: 'USD',
        agreement: listAgreement(),
        agreementListPrice: { price: 500000, currency: 'VES', active: true },
      }),
    ).toMatchObject({ source: 'AGREEMENT_PRICE_LIST', member: false });
  });

  it('el % no toca lo que no admite descuentos ni lo que no tiene precio', () => {
    const item = { defaultPrice: 100000, category: null, allowDiscount: false };
    expect(source({ catalogItem: item })).toMatchObject({
      price: 100000,
      source: 'CATALOG',
      member: false,
    });
    expect(
      source({
        catalogItem: { ...item, defaultPrice: null, allowDiscount: true },
      }),
    ).toMatchObject({ price: null, member: false });
  });
});
