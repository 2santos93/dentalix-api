import type { Interval } from './openings';
import {
  findFamilyBlockOpenings,
  type FamilyBlockQuery,
} from './family-block-openings';

// DX-563: todo en UTC (el dominio solo ve instantes; la zona ya se aplicó al
// buscar los huecos de cada miembro).
const at = (time: string, day = '2027-03-01') =>
  new Date(`${day}T${time}:00.000Z`);
const gap = (from: string, to: string, day?: string): Interval => ({
  start: at(from, day),
  end: at(to, day),
});
const hhmm = (d: Date) => d.toISOString().slice(11, 16);

/** Dos miembros de 30 min; `gaps[miembro][profesional]`. */
function query(over: Partial<FamilyBlockQuery> = {}): FamilyBlockQuery {
  return {
    members: [{ durationMinutes: 30 }, { durationMinutes: 30 }],
    providerIds: ['p1'],
    gaps: [[[gap('09:00', '10:00')]], [[gap('09:00', '10:00')]]],
    chairs: null,
    ...over,
  };
}

const shape = (o: {
  slots: { member: number; providerId: string; start: Date; end: Date }[];
}) =>
  o.slots.map(
    (s) => `${s.member}:${s.providerId}:${hhmm(s.start)}-${hhmm(s.end)}`,
  );

describe('findFamilyBlockOpenings (DX-563)', () => {
  it('madre e hijo de 30 min: un hueco consecutivo de 60 min con un profesional', () => {
    const r = findFamilyBlockOpenings(query());
    expect(r.consecutive.map(shape)).toEqual([
      ['0:p1:09:00-09:30', '1:p1:09:30-10:00'],
    ]);
    expect(hhmm(r.consecutive[0].start)).toBe('09:00');
    expect(hhmm(r.consecutive[0].end)).toBe('10:00');
    expect(r.parallel).toEqual([]);
    expect(r.truncated).toBe(false);
  });

  it('no ofrece nada si las dos no caben seguidas', () => {
    const r = findFamilyBlockOpenings(
      query({ gaps: [[[gap('09:00', '09:55')]], [[gap('09:00', '09:55')]]] }),
    );
    expect(r.consecutive).toEqual([]);
  });

  it('propone el inicio del hueco y luego cada media hora', () => {
    const free = [gap('09:10', '11:00')];
    const r = findFamilyBlockOpenings(query({ gaps: [[free], [free]] }));
    expect(r.consecutive.map((o) => hhmm(o.start))).toEqual([
      '09:10',
      '09:30',
      '10:00',
    ]);
  });

  it('cambia el orden de los miembros si el pedido no cabe', () => {
    // El primero solo puede desde las 9:30 (tiene otra cita a las 9).
    const r = findFamilyBlockOpenings(
      query({ gaps: [[[gap('09:30', '10:00')]], [[gap('09:00', '10:00')]]] }),
    );
    expect(r.consecutive.map(shape)).toEqual([
      ['1:p1:09:00-09:30', '0:p1:09:30-10:00'],
    ]);
  });

  it('en paralelo: a la misma hora, cada uno con un profesional distinto', () => {
    const free = [gap('09:00', '09:30')];
    const r = findFamilyBlockOpenings(
      query({
        providerIds: ['p1', 'p2'],
        gaps: [
          [free, free],
          [free, free],
        ],
      }),
    );
    expect(r.consecutive).toEqual([]);
    expect(r.parallel.map(shape)).toEqual([
      ['0:p1:09:00-09:30', '1:p2:09:00-09:30'],
    ]);
  });

  it('en paralelo reasigna si el primer profesional solo le sirve a uno', () => {
    const free = [gap('09:00', '09:30')];
    const r = findFamilyBlockOpenings(
      query({
        providerIds: ['p1', 'p2'],
        gaps: [
          [free, free],
          [free, []],
        ],
      }),
    );
    expect(r.parallel.map(shape)).toEqual([
      ['0:p2:09:00-09:30', '1:p1:09:00-09:30'],
    ]);
  });

  it('con dos profesionales pero un solo sillón no hay paralelo', () => {
    const free = [gap('09:00', '10:00')];
    const gaps = [
      [free, free],
      [free, free],
    ];
    const one = findFamilyBlockOpenings(
      query({
        providerIds: ['p1', 'p2'],
        gaps,
        chairs: [{ id: 'c1', busy: [] }],
      }),
    );
    expect(one.parallel).toEqual([]);
    expect(one.consecutive[0].slots.map((s) => s.chairId)).toEqual([
      'c1',
      'c1',
    ]);
    const two = findFamilyBlockOpenings(
      query({
        providerIds: ['p1', 'p2'],
        gaps,
        chairs: [
          { id: 'c1', busy: [] },
          { id: 'c2', busy: [] },
        ],
      }),
    );
    expect(two.parallel[0].slots.map((s) => s.chairId)).toEqual(['c1', 'c2']);
  });

  it('en paralelo el sillón que se libera antes va a la cita más corta', () => {
    const free = [gap('09:00', '10:00')];
    const r = findFamilyBlockOpenings(
      query({
        members: [{ durationMinutes: 30 }, { durationMinutes: 60 }],
        providerIds: ['p1', 'p2'],
        gaps: [
          [free, free],
          [free, free],
        ],
        chairs: [
          { id: 'c1', busy: [] },
          { id: 'c2', busy: [gap('09:30', '10:00')] },
        ],
      }),
    );
    expect(r.parallel[0].slots.map((s) => s.chairId)).toEqual(['c2', 'c1']);
  });

  it('un sillón ocupado a mitad cambia de sillón; sin ninguno libre, no cabe', () => {
    const r = findFamilyBlockOpenings(
      query({
        chairs: [
          { id: 'c1', busy: [gap('09:30', '10:00')] },
          { id: 'c2', busy: [gap('09:00', '09:30')] },
        ],
      }),
    );
    expect(r.consecutive[0].slots.map((s) => s.chairId)).toEqual(['c1', 'c2']);
    expect(
      findFamilyBlockOpenings(
        query({ chairs: [{ id: 'c1', busy: [gap('09:30', '10:00')] }] }),
      ).consecutive,
    ).toEqual([]);
  });

  it('el bloque en paralelo termina cuando acaba la cita más larga', () => {
    const free = [gap('09:00', '10:00')];
    const r = findFamilyBlockOpenings(
      query({
        members: [{ durationMinutes: 30 }, { durationMinutes: 60 }],
        providerIds: ['p1', 'p2'],
        gaps: [
          [free, free],
          [free, free],
        ],
      }),
    );
    expect(hhmm(r.parallel[0].end)).toBe('10:00');
  });

  it('nunca mezcla días y corta en el tope', () => {
    const days = ['2027-03-01', '2027-03-02', '2027-03-03'];
    const free = days.map((d) => gap('09:00', '10:00', d));
    const r = findFamilyBlockOpenings(
      query({ gaps: [[free], [free]], limit: 2 }),
    );
    expect(r.consecutive).toHaveLength(2);
    expect(r.truncated).toBe(true);
    for (const o of r.consecutive) {
      expect(o.end.getTime() - o.start.getTime()).toBe(3_600_000);
    }
  });

  describe('junto a una cita que ya existe (ancla)', () => {
    const anchor = gap('10:00', '10:30');

    it('primero lo pegado a la cita (antes o después) y luego lo más cercano', () => {
      const free = [gap('09:00', '10:00'), gap('10:30', '12:00')];
      const r = findFamilyBlockOpenings(
        query({
          members: [{ durationMinutes: 40 }],
          gaps: [[free]],
          anchor,
        }),
      );
      expect(
        r.consecutive.slice(0, 3).map((o) => [hhmm(o.start), o.adjacent]),
      ).toEqual([
        ['09:20', true],
        ['10:30', true],
        ['09:00', false],
      ]);
    });

    it('consecutivo no se solapa con la cita aunque otro profesional esté libre; en paralelo va a su misma hora', () => {
      const free = [gap('09:30', '11:00')];
      const r = findFamilyBlockOpenings(
        query({
          members: [{ durationMinutes: 30 }],
          providerIds: ['p2'],
          gaps: [[free]],
          anchor,
        }),
      );
      expect(r.consecutive.map((o) => hhmm(o.start))).toEqual([
        '09:30',
        '10:30',
      ]);
      expect(r.parallel.map(shape)).toEqual([['0:p2:10:00-10:30']]);
    });
  });
});
