import { spreadSlots } from './spread-slots';

const ZONE = 'America/Caracas'; // UTC−4
const at = (iso: string) => new Date(`${iso}:00-04:00`);
const iso = (dates: Date[]) => dates.map((d) => d.toISOString());

describe('spreadSlots (DX-575)', () => {
  it('la primera de la mañana y la primera de la tarde de cada día', () => {
    const free = [
      '2026-10-07T09:00',
      '2026-10-07T09:15',
      '2026-10-07T12:00',
      '2026-10-07T12:15',
      '2026-10-08T09:00',
      '2026-10-08T15:00',
      '2026-10-09T09:00',
      '2026-10-09T15:00',
    ].map(at);
    expect(iso(spreadSlots(free, ZONE, 5))).toEqual(
      iso([free[0], free[2], free[4], free[5], free[6]]),
    );
  });

  it('si no llegan, las siguientes más próximas, siempre en orden', () => {
    const free = [
      '2026-10-07T09:00',
      '2026-10-07T09:15',
      '2026-10-07T09:30',
      '2026-10-07T15:00',
    ].map(at);
    expect(iso(spreadSlots(free, ZONE, 3))).toEqual(
      iso([free[0], free[1], free[3]]),
    );
    expect(spreadSlots([], ZONE, 5)).toEqual([]);
  });
});
