import { round2 } from '../../../shared/money/money';
import {
  coversTotal,
  priceLines,
  shortagesOf,
  type SaleProduct,
} from './product-sale-rules';

const product = (over: Partial<SaleProduct> = {}) => ({
  id: 'a',
  locationId: 'l',
  name: 'Cepillo',
  unit: 'unidad',
  sellable: true,
  salePriceCurrency: 'USD',
  tracksLots: false,
  available: 10,
  ...over,
  salePrice: over.salePrice ?? 3,
});
const byId = (...items: ReturnType<typeof product>[]) =>
  new Map(items.map((p) => [p.id, p]));

describe('Reglas de la venta de productos (DX-579)', () => {
  it('2 cepillos a 3 USD son 6 USD', () => {
    expect(priceLines([{ itemId: 'a', quantity: 2 }], byId(product()))).toEqual(
      {
        total: 6,
        lines: [
          {
            itemId: 'a',
            name: 'Cepillo',
            unit: 'unidad',
            quantity: 2,
            unitPrice: 3,
            amount: 6,
          },
        ],
      },
    );
  });

  it('suma en céntimos: 3 × 0,10 + 1 × 0,20 son 0,50', () => {
    const { total } = priceLines(
      [
        { itemId: 'a', quantity: 3 },
        { itemId: 'b', quantity: 1 },
      ],
      byId(product({ salePrice: 0.1 }), product({ id: 'b', salePrice: 0.2 })),
    );
    expect(total).toBe(0.5);
  });

  describe('las formas de pago cubren el total', () => {
    const same = (amount: number) => ({
      amount,
      currency: 'USD',
      converted: amount,
      unit: 0.01,
    });

    it('en la moneda de la venta, al céntimo', () => {
      expect(coversTotal(10, 'USD', [same(10)])).toBe(true);
      expect(coversTotal(10, 'USD', [same(4), same(6)])).toBe(true);
      expect(coversTotal(10, 'USD', [same(9.99)])).toBe(false);
      expect(coversTotal(10, 'USD', [same(10.01)])).toBe(false);
    });

    it('en otra moneda, con la holgura de su unidad mínima y no más', () => {
      // 1000 VES a 36,5: 27,40 USD son 1000,10 VES; no hay importe exacto.
      const usd = (amount: number) => ({
        amount,
        currency: 'USD',
        converted: round2(amount * 36.5),
        unit: 0.01,
      });
      expect(coversTotal(1000, 'VES', [usd(27.4)])).toBe(true);
      expect(coversTotal(1000, 'VES', [usd(27.42)])).toBe(false);
      expect(coversTotal(1000, 'VES', [usd(27.38)])).toBe(false);
    });

    it('una moneda sin decimales admite su unidad entera', () => {
      // 10 USD a 150 JPY: 1500 exactos; 1501 es una unidad más.
      const jpy = (amount: number) => ({
        amount,
        currency: 'JPY',
        converted: round2(amount / 150),
        unit: 1,
      });
      expect(coversTotal(10, 'USD', [jpy(1500)])).toBe(true);
      expect(coversTotal(10, 'USD', [jpy(1505)])).toBe(false);
    });
  });

  it('dice de qué falta y cuánto queda', () => {
    const items = byId(
      product({ available: 1 }),
      product({ id: 'b', available: 2 }),
    );
    expect(
      shortagesOf(
        [
          { itemId: 'a', quantity: 2 },
          { itemId: 'b', quantity: 2 },
        ],
        items,
      ),
    ).toEqual([
      expect.objectContaining({ itemId: 'a', requested: 2, available: 1 }),
    ]);
  });
});
