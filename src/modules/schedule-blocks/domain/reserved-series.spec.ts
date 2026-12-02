import {
  MAX_SERIES_DAYS,
  deriveSeriesRule,
  expandWeeklySeries,
  seriesRuleError,
  type WeeklySeriesRule,
} from './reserved-series';

const MADRID = 'Europe/Madrid';
const iso = (d: Date) => d.toISOString();

describe('reservados recurrentes por día de la semana (DX-471)', () => {
  const rule = (over: Partial<WeeklySeriesRule> = {}): WeeklySeriesRule => ({
    fromDay: '2027-03-22',
    untilDay: '2027-04-05',
    weekdays: [1, 5],
    startMinute: 15 * 60,
    endMinute: 15 * 60 + 30,
    ...over,
  });

  it('Europe/Madrid, cambio de hora de primavera: siempre las 15:00 de pared', () => {
    const days = expandWeeklySeries(rule(), MADRID);
    expect(days.map((d) => [d.day, iso(d.start), iso(d.end)])).toEqual([
      // CET (UTC+1): 15:00 = 14:00Z.
      ['2027-03-22', '2027-03-22T14:00:00.000Z', '2027-03-22T14:30:00.000Z'],
      ['2027-03-26', '2027-03-26T14:00:00.000Z', '2027-03-26T14:30:00.000Z'],
      // Desde el domingo 28/03, CEST (UTC+2): 15:00 = 13:00Z.
      ['2027-03-29', '2027-03-29T13:00:00.000Z', '2027-03-29T13:30:00.000Z'],
      ['2027-04-02', '2027-04-02T13:00:00.000Z', '2027-04-02T13:30:00.000Z'],
      ['2027-04-05', '2027-04-05T13:00:00.000Z', '2027-04-05T13:30:00.000Z'],
    ]);
  });

  it('Europe/Madrid, cambio de hora de otoño (31/10/2027), y el mismo domingo del cambio', () => {
    const days = expandWeeklySeries(
      rule({
        fromDay: '2027-10-24',
        untilDay: '2027-11-01',
        weekdays: [0, 1],
        startMinute: 9 * 60,
        endMinute: 10 * 60,
      }),
      MADRID,
    );
    expect(days.map((d) => [d.day, iso(d.start)])).toEqual([
      ['2027-10-24', '2027-10-24T07:00:00.000Z'],
      ['2027-10-25', '2027-10-25T07:00:00.000Z'],
      // El domingo del cambio (a las 03:00 vuelve a las 02:00): ya CET.
      ['2027-10-31', '2027-10-31T08:00:00.000Z'],
      ['2027-11-01', '2027-11-01T08:00:00.000Z'],
    ]);
    // Una hora de pared cada día, aunque ese día dure 25 h.
    for (const d of days) {
      expect(d.end.getTime() - d.start.getTime()).toBe(60 * 60 * 1000);
    }
  });

  it('America/Caracas (sin cambio de hora): solo los días pedidos', () => {
    const days = expandWeeklySeries(
      rule({ fromDay: '2027-03-01', untilDay: '2027-03-14', weekdays: [3] }),
      'America/Caracas',
    );
    expect(days.map((d) => iso(d.start))).toEqual([
      '2027-03-03T19:00:00.000Z',
      '2027-03-10T19:00:00.000Z',
    ]);
  });

  it('la regla se lee de vuelta de sus días (también a través del cambio de hora)', () => {
    const days = expandWeeklySeries(rule(), MADRID);
    expect(deriveSeriesRule(days, MADRID)).toEqual(rule());
    expect(deriveSeriesRule([], MADRID)).toBeNull();
  });

  it('valida fechas, días y horas con mensajes en español', () => {
    expect(seriesRuleError(rule())).toBeNull();
    expect(seriesRuleError(rule({ fromDay: '2027-02-30' }))).toMatch(
      /días reales/,
    );
    expect(
      seriesRuleError(rule({ fromDay: '2027-04-06', untilDay: '2027-04-05' })),
    ).toMatch(/anterior/);
    expect(
      seriesRuleError(rule({ fromDay: '2027-01-01', untilDay: '2028-01-02' })),
    ).toBe(`Una serie de reservados dura como mucho ${MAX_SERIES_DAYS} días.`);
    expect(seriesRuleError(rule({ weekdays: [] }))).toMatch(/día de la semana/);
    expect(seriesRuleError(rule({ weekdays: [1, 1] }))).toMatch(
      /día de la semana/,
    );
    expect(seriesRuleError(rule({ weekdays: [7] }))).toMatch(
      /día de la semana/,
    );
    expect(seriesRuleError(rule({ startMinute: 600, endMinute: 600 }))).toMatch(
      /posterior/,
    );
    expect(seriesRuleError(rule({ endMinute: 1441 }))).toMatch(/horas válidas/);
  });
});
