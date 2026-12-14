import {
  PLAN_OPTION_PROCEDURES,
  summarizePlanOption,
} from './plan-option-summary';

describe('summarizePlanOption (DX-421)', () => {
  it('sin ítems: nada que nombrar y total 0', () => {
    expect(summarizePlanOption([])).toEqual({
      procedures: [],
      procedureCount: 0,
      total: 0,
    });
  });

  it('nombra los tres primeros en su orden y cuenta todos', () => {
    const items = [
      { label: 'Endodoncia', price: 120, discount: 0 },
      { label: 'Corona', price: 300.1, discount: 0.1 },
      { label: 'Implante dental', price: 900, discount: 50 },
      { label: 'Limpieza', price: 40, discount: 0 },
      { label: 'Resina', price: 35.55, discount: 0 },
    ];
    const summary = summarizePlanOption(items);
    expect(PLAN_OPTION_PROCEDURES).toBe(3);
    expect(summary.procedures).toEqual([
      'Endodoncia',
      'Corona',
      'Implante dental',
    ]);
    expect(summary.procedureCount).toBe(5);
    // 120 + 300 + 850 + 40 + 35.55, en céntimos exactos.
    expect(summary.total).toBe(1345.55);
  });

  it('con menos de tres, los nombra todos', () => {
    expect(
      summarizePlanOption([{ label: 'Exodoncia', price: 60, discount: 10 }]),
    ).toEqual({ procedures: ['Exodoncia'], procedureCount: 1, total: 50 });
  });
});
