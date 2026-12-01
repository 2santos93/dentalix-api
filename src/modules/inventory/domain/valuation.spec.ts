import { Prisma } from '@prisma/client';
import { valueStock } from './valuation';

const D = (v: number | string) => new Prisma.Decimal(v);

describe('valoración del stock (DX-078)', () => {
  it('Σ cantidad × coste por línea, exacto', () => {
    const { total, uncostedLines } = valueStock(
      [
        { quantity: D(10), unitCost: D('12.50') },
        { quantity: D('2.5'), unitCost: D('3.10') },
      ],
      2,
    );
    expect(total.toString()).toBe('132.75');
    expect(uncostedLines).toBe(0);
  });

  it('cada línea se redondea UNA vez a la moneda (mitad hacia arriba) y se suma exacta', () => {
    // 0,333 × 0,05 = 0,01665 → 0,02 ; ×3 líneas = 0,06 (no 0,05 de redondear el total)
    const line = { quantity: D('0.333'), unitCost: D('0.05') };
    expect(valueStock([line, line, line], 2).total.toString()).toBe('0.06');
    // Moneda sin decimales: 2,5 × 1 = 2,5 → 3
    expect(
      valueStock([{ quantity: D('2.5'), unitCost: D(1) }], 0).total.toString(),
    ).toBe('3');
  });

  it('sin coste: no suma y se cuenta; sin existencias (o negativas): no cuenta', () => {
    const { total, uncostedLines } = valueStock(
      [
        { quantity: D(4), unitCost: null },
        { quantity: D(0), unitCost: null },
        { quantity: D(-3), unitCost: D(10) },
        { quantity: D(1), unitCost: D(7) },
      ],
      2,
    );
    expect(total.toString()).toBe('7');
    expect(uncostedLines).toBe(1);
  });
});
