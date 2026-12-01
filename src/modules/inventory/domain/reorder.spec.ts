import { isBelowMinimum, stockStatus, suggestedOrderQuantity } from './reorder';

describe('«Por pedir»: cantidad sugerida (DX-078)', () => {
  it('con máximo: máximo − actual', () => {
    expect(
      suggestedOrderQuantity({ stock: 3, minStock: 5, maxStock: 20 }),
    ).toBe(17);
  });

  it('sin máximo: hasta mínimo × 2 (mínimo × 2 − actual)', () => {
    const q = (stock: number) =>
      suggestedOrderQuantity({ stock, minStock: 5, maxStock: null });
    expect(q(3)).toBe(7);
    expect(q(5)).toBe(5);
    expect(q(0)).toBe(10);
  });

  it('sin máximo y con stock negativo: cuenta 0, nunca por encima de mínimo × 2', () => {
    expect(
      suggestedOrderQuantity({ stock: -3, minStock: 4, maxStock: null }),
    ).toBe(8);
  });

  it('en el mínimo justo también se pide (stock <= mínimo, como lowStock)', () => {
    expect(isBelowMinimum({ stock: 5, minStock: 5, maxStock: null })).toBe(
      true,
    );
    expect(suggestedOrderQuantity({ stock: 5, minStock: 5, maxStock: 8 })).toBe(
      3,
    );
  });

  it('por encima del mínimo no se pide', () => {
    expect(
      suggestedOrderQuantity({ stock: 6, minStock: 5, maxStock: 20 }),
    ).toBe(0);
  });

  it('un stock negativo cuenta como 0: nunca por encima del máximo', () => {
    expect(
      suggestedOrderQuantity({ stock: -4, minStock: 2, maxStock: 10 }),
    ).toBe(10);
  });

  it('mínimo 0 y sin máximo: nada que pedir', () => {
    expect(
      suggestedOrderQuantity({ stock: 0, minStock: 0, maxStock: null }),
    ).toBe(0);
  });

  it('decimales exactos', () => {
    expect(
      suggestedOrderQuantity({ stock: 0.1, minStock: 0.2, maxStock: 0.3 }),
    ).toBe(0.2);
    expect(
      suggestedOrderQuantity({ stock: 0, minStock: 1.255, maxStock: null }),
    ).toBe(2.51);
    expect(
      suggestedOrderQuantity({ stock: 0.1, minStock: 0.2, maxStock: null }),
    ).toBe(0.3);
  });
});

describe('semáforo de stock (DX-078)', () => {
  it.each([
    [0, 5, 'OUT'],
    [-1, 0, 'OUT'],
    [5, 5, 'LOW'],
    [3, 5, 'LOW'],
    [6, 5, 'OK'],
    [1, 0, 'OK'],
  ] as const)('stock %p, mínimo %p → %p', (stock, min, status) => {
    expect(stockStatus(stock, min)).toBe(status);
  });
});
