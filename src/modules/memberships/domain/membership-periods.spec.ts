import { addCivilMonths } from '../../../shared/time/civil-day';
import { feeDueOn, feesDueBy, membershipYear } from './membership-periods';

describe('calendario del socio (DX-206)', () => {
  it.each([
    ['2027-01-31', 1, '2027-02-28'],
    ['2027-01-31', 2, '2027-03-31'],
    ['2028-01-31', 1, '2028-02-29'],
    ['2028-02-29', 12, '2029-02-28'],
    ['2028-02-29', 48, '2032-02-29'],
    ['2027-12-15', 1, '2028-01-15'],
    ['2027-03-10', 0, '2027-03-10'],
  ])('%s + %i meses = %s', (day, months, expected) => {
    expect(addCivilMonths(day, months)).toBe(expected);
  });

  it('las cuotas cuentan desde el alta: tras febrero vuelve al 31', () => {
    const due = [0, 1, 2, 3].map((n) => feeDueOn('2027-01-31', 'MONTHLY', n));
    expect(due).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
      '2027-04-30',
    ]);
    expect(feeDueOn('2027-01-31', 'YEARLY', 1)).toBe('2028-01-31');
  });

  it('devenga la del alta en el acto y la siguiente el día que vence', () => {
    const monthly = {
      startsOn: '2027-03-10',
      interval: 'MONTHLY' as const,
      endsOn: null,
    };
    expect(feesDueBy(monthly, '2027-03-09')).toEqual([]);
    expect(feesDueBy(monthly, '2027-03-10')).toHaveLength(1);
    expect(feesDueBy(monthly, '2027-04-09')).toHaveLength(1);
    expect(feesDueBy(monthly, '2027-04-10')).toEqual([
      { sequence: 0, dueOn: '2027-03-10' },
      { sequence: 1, dueOn: '2027-04-10' },
    ]);
  });

  it('la baja no abre periodo el mismo día', () => {
    const ended = {
      startsOn: '2027-03-10',
      interval: 'MONTHLY' as const,
      endsOn: '2027-05-10',
    };
    expect(feesDueBy(ended, '2027-12-31').map((f) => f.dueOn)).toEqual([
      '2027-03-10',
      '2027-04-10',
    ]);
  });

  it('el año va de aniversario a aniversario', () => {
    expect(membershipYear('2027-03-10', '2028-03-09')).toEqual({
      index: 0,
      from: '2027-03-10',
      until: '2028-03-10',
    });
    expect(membershipYear('2027-03-10', '2028-03-10').index).toBe(1);
    // Alta un 29 de febrero: en año no bisiesto, el aniversario es el 28.
    expect(membershipYear('2028-02-29', '2029-02-27').index).toBe(0);
    expect(membershipYear('2028-02-29', '2029-02-28').index).toBe(1);
    expect(membershipYear('2028-02-29', '2032-02-28').index).toBe(3);
    expect(() => membershipYear('2027-03-10', '2027-03-09')).toThrow();
  });
});
