import { isWaivedRedo, warrantyOf } from './plan-item-redo';

const CARACAS = 'America/Caracas';
const at = (iso: string) => new Date(iso);

describe('warrantyOf (DX-217)', () => {
  const item = {
    warrantyFrom: at('2026-01-31T15:00:00Z'),
    timeZone: CARACAS,
    warrantyMonths: 1,
  };

  it('vence a los N meses civiles, en fin de mes al último día que haya', () => {
    expect(warrantyOf(item, at('2026-02-10T12:00:00Z'))).toEqual({
      until: '2026-02-28',
      active: true,
    });
  });

  it('el último día cuenta entero en la zona de la sede; al siguiente ya no', () => {
    // 23:59 y 00:00 en Caracas (UTC−4).
    expect(warrantyOf(item, at('2026-03-01T03:59:59Z'))?.active).toBe(true);
    expect(warrantyOf(item, at('2026-03-01T04:00:00Z'))?.active).toBe(false);
  });

  it('el día de partida es el de la sede, no el de UTC', () => {
    // 1 de febrero en UTC, todavía 31 de enero en Caracas.
    expect(
      warrantyOf(
        { ...item, warrantyFrom: at('2026-02-01T02:00:00Z') },
        at('2026-02-10T12:00:00Z'),
      )?.until,
    ).toBe('2026-02-28');
  });

  it('29 de febrero + 12 meses: 28 de febrero', () => {
    expect(
      warrantyOf(
        {
          ...item,
          warrantyFrom: at('2028-02-29T15:00:00Z'),
          warrantyMonths: 12,
        },
        at('2028-03-01T15:00:00Z'),
      )?.until,
    ).toBe('2029-02-28');
  });

  it.each([
    ['garantía 0', { warrantyMonths: 0 }],
    ['sin garantía', { warrantyMonths: null }],
    ['sin fecha de realización', { warrantyFrom: null }],
    ['sin sede de realización', { timeZone: null }],
  ])('%s: null', (_label, change) => {
    expect(warrantyOf({ ...item, ...change }, at('2026-02-01T12:00:00Z'))).toBe(
      null,
    );
  });
});

describe('isWaivedRedo (DX-217)', () => {
  it('lo es con importe no cobrado, también 0; sin él, no', () => {
    expect(isWaivedRedo({ redoWaivedAmount: 50 })).toBe(true);
    expect(isWaivedRedo({ redoWaivedAmount: 0 })).toBe(true);
    expect(isWaivedRedo({ redoWaivedAmount: null })).toBe(false);
    expect(isWaivedRedo({})).toBe(false);
  });
});
