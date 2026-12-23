import {
  recallFunnelBreakdown,
  recallFunnelMetrics,
  sharedBookingGoal,
  type RecallFunnelRow,
} from './recall-funnel';

const row = (over: Partial<RecallFunnelRow>): RecallFunnelRow => ({
  recallTypeId: 't1',
  recallTypeName: 'Limpieza',
  providerId: 'p1',
  providerName: 'Ana',
  due: 4,
  contacted: 3,
  booked: 2,
  bookedWithoutContact: 1,
  attended: 1,
  prebooked: 1,
  ...over,
});

describe('embudo de recall (DX-391)', () => {
  it('sin vencidos no hay tasas, no 0 %', () => {
    expect(recallFunnelMetrics([])).toMatchObject({
      due: 0,
      contactRate: null,
      bookingRate: null,
      attendanceRate: null,
      prebookingRate: null,
    });
  });

  it('las tasas se calculan sobre la suma, no como media de grupos', () => {
    const out = recallFunnelBreakdown([
      row({}),
      row({ providerId: null, providerName: null, due: 12, booked: 0 }),
      row({ recallTypeId: 't2', recallTypeName: 'Control', due: 4, booked: 3 }),
    ]);
    expect(out.totals).toMatchObject({ due: 20, booked: 5, bookingRate: 0.25 });
    expect(
      out.byType.map((t) => [t.recallTypeName, t.due, t.bookingRate]),
    ).toEqual([
      ['Control', 4, 0.75],
      ['Limpieza', 16, 0.125],
    ]);
    // Sin profesional, al final.
    expect(out.byProvider.map((p) => [p.providerName, p.due])).toEqual([
      ['Ana', 8],
      [null, 12],
    ]);
  });

  it.each([
    [[70], 70],
    [[70, 70], 70],
    [[70, null], null],
    [[70, 60], null],
    [[], null],
  ])('meta de %j → %s', (goals, expected) => {
    expect(sharedBookingGoal(goals)).toBe(expected);
  });
});
