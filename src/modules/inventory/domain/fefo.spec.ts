import { Prisma } from '@prisma/client';
import { allocateFefo, type FefoLot } from './fefo';

const D = (v: number | string) => new Prisma.Decimal(v);
const lot = (
  id: string,
  expiresOn: string,
  quantity: number | string,
  createdAt = '2026-01-01T00:00:00Z',
): FefoLot => ({
  id,
  lotNumber: `L-${id}`,
  expiresOn,
  createdAt: new Date(createdAt),
  quantity: D(quantity),
});

const TODAY = '2026-12-01';

describe('allocateFefo (DX-078)', () => {
  it('descuenta del lote que caduca antes, aunque llegara después', () => {
    const result = allocateFefo(
      [
        lot('b', '2027-06-30', 10),
        lot('a', '2027-01-31', 10, '2026-11-30T00:00:00Z'),
      ],
      D(4),
      TODAY,
    );
    expect(result).toEqual({
      ok: true,
      allocations: [
        {
          lotId: 'a',
          lotNumber: 'L-a',
          expiresOn: '2027-01-31',
          quantity: D(4),
        },
      ],
    });
  });

  it('reparte entre varios lotes en orden de caducidad sin dejar ninguno en negativo', () => {
    const result = allocateFefo(
      [
        lot('late', '2027-09-01', 5),
        lot('early', '2027-02-01', 2),
        lot('mid', '2027-05-01', 3),
      ],
      D(6),
      TODAY,
    );
    if (!result.ok) throw new Error('debía alcanzar');
    expect(
      result.allocations.map((a) => [a.lotId, a.quantity.toNumber()]),
    ).toEqual([
      ['early', 2],
      ['mid', 3],
      ['late', 1],
    ]);
    expect(result.allocations.every((a) => a.quantity.gt(0))).toBe(true);
  });

  it('a igual caducidad gana el que entró antes y luego el id', () => {
    const result = allocateFefo(
      [
        lot('z', '2027-03-01', 1, '2026-10-02T00:00:00Z'),
        lot('y', '2027-03-01', 1, '2026-10-01T00:00:00Z'),
        lot('x', '2027-03-01', 1, '2026-10-02T00:00:00Z'),
      ],
      D(3),
      TODAY,
    );
    if (!result.ok) throw new Error('debía alcanzar');
    expect(result.allocations.map((a) => a.lotId)).toEqual(['y', 'x', 'z']);
  });

  it('no consume lotes caducados; uno que caduca HOY todavía vale', () => {
    const result = allocateFefo(
      [lot('expired', '2026-11-30', 50), lot('today', TODAY, 2)],
      D(2),
      TODAY,
    );
    if (!result.ok) throw new Error('debía alcanzar');
    expect(result.allocations.map((a) => a.lotId)).toEqual(['today']);
  });

  it('si los vigentes no alcanzan, no reparte nada y dice cuánto hay', () => {
    const result = allocateFefo(
      [
        lot('expired', '2026-11-01', 50),
        lot('a', '2027-01-01', 1.5),
        lot('b', '2027-02-01', 1),
      ],
      D(3),
      TODAY,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.available.toNumber()).toBe(2.5);
  });

  it('ignora los lotes agotados y suma decimales exactos (0,1 + 0,2)', () => {
    const result = allocateFefo(
      [
        lot('empty', '2026-12-05', 0),
        lot('a', '2026-12-10', '0.1'),
        lot('b', '2026-12-11', '0.2'),
      ],
      D('0.3'),
      TODAY,
    );
    if (!result.ok) throw new Error('debía alcanzar');
    expect(
      result.allocations.map((a) => [a.lotId, a.quantity.toString()]),
    ).toEqual([
      ['a', '0.1'],
      ['b', '0.2'],
    ]);
  });
});
