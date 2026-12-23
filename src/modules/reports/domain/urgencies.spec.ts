import {
  signalFigures,
  URGENCY_PLAN_DAYS,
  urgencyFigures,
  urgencySlotOutcome,
  type UrgencyFact,
  type UrgencySlotFact,
} from './urgencies';

const empty = {
  ended: true,
  releasable: false,
  allowedType: false,
  override: false,
  otherType: false,
};

const slot = (facts: Partial<UrgencySlotFact>): UrgencySlotFact => ({
  locationId: 'l1',
  count: 1,
  ...empty,
  ...facts,
});

const urgency = (facts: Partial<UrgencyFact>): UrgencyFact => ({
  locationId: 'l1',
  walkIn: true,
  hasSignals: false,
  windowClosed: true,
  planPresented: false,
  count: 1,
  ...facts,
});

describe('qué pasó con un hueco reservado (DX-471-bis)', () => {
  it.each([
    [
      'sin terminar es pendiente, aunque ya tenga cita',
      { ended: false, allowedType: true },
      'PENDING',
    ],
    ['con una cita de un tipo permitido, usado', { allowedType: true }, 'USED'],
    [
      'también si se podía liberar',
      { allowedType: true, releasable: true },
      'USED',
    ],
    [
      'y si además entró otra de otro tipo',
      { allowedType: true, otherType: true, override: true },
      'USED',
    ],
    [
      'otro tipo saltándose la reserva, usado por otro tipo',
      { otherType: true, override: true, releasable: true },
      'USED_BY_OTHER_TYPE',
    ],
    [
      'otro tipo en un hueco que no se libera, usado por otro tipo',
      { otherType: true },
      'USED_BY_OTHER_TYPE',
    ],
    ['liberado y vacío', { releasable: true }, 'RELEASED'],
    [
      'liberado y ocupado después',
      { releasable: true, otherType: true },
      'RELEASED_FILLED',
    ],
    ['sin hora de liberación y vacío, perdido', {}, 'LOST'],
  ] as const)('%s', (_name, facts, outcome) => {
    expect(urgencySlotOutcome({ ...empty, ...facts })).toBe(outcome);
  });
});

describe('cifras de urgencias (DX-471-bis)', () => {
  it('el plazo del plan es de 30 días', () => {
    expect(URGENCY_PLAN_DAYS).toBe(30);
  });

  it('sin hechos: ceros y tasas null, nunca NaN', () => {
    expect(urgencyFigures([], [])).toEqual({
      attended: 0,
      withoutAppointment: 0,
      withAppointment: 0,
      withSignals: 0,
      plan: { closed: 0, presented: 0, rate: null, open: 0, openPresented: 0 },
      slots: {
        total: 0,
        used: 0,
        usedByOtherType: 0,
        released: 0,
        releasedFilled: 0,
        lost: 0,
        usedRate: null,
        releasedRate: null,
        lostRate: null,
        pending: 0,
      },
    });
  });

  it('las que siguen en plazo no entran en el % del plan', () => {
    const figures = urgencyFigures(
      [
        urgency({ count: 3, planPresented: true, hasSignals: true }),
        urgency({ count: 1, walkIn: false }),
        urgency({ count: 5, windowClosed: false }),
        urgency({ count: 2, windowClosed: false, planPresented: true }),
      ],
      [],
    );
    expect(figures).toMatchObject({
      attended: 11,
      withoutAppointment: 10,
      withAppointment: 1,
      withSignals: 3,
      plan: { closed: 4, presented: 3, rate: 0.75, open: 7, openPresented: 2 },
    });
  });

  it('usados + liberados + perdidos = total; los pendientes, aparte', () => {
    const { slots } = urgencyFigures(
      [],
      [
        slot({ allowedType: true, count: 3 }),
        slot({ otherType: true, override: true }),
        slot({ releasable: true, count: 2 }),
        slot({ releasable: true, otherType: true }),
        slot({ count: 1 }),
        slot({ ended: false, count: 9 }),
      ],
    );
    expect(slots).toEqual({
      total: 8,
      used: 4,
      usedByOtherType: 1,
      released: 3,
      releasedFilled: 1,
      lost: 1,
      usedRate: 0.5,
      releasedRate: 3 / 8,
      lostRate: 1 / 8,
      pending: 9,
    });
  });

  it('señales: de más a menos, sin las de cero y sobre las que tienen alguna', () => {
    expect(
      signalFigures(
        [
          { signal: 'FEVER', count: 1 },
          { signal: 'SWELLING', count: 1 },
          { signal: 'PAIN', count: 3 },
        ],
        4,
      ),
    ).toEqual([
      { signal: 'PAIN', count: 3, rate: 0.75 },
      // Empate: el orden de la pantalla de «Atender sin cita».
      { signal: 'SWELLING', count: 1, rate: 0.25 },
      { signal: 'FEVER', count: 1, rate: 0.25 },
    ]);
    expect(signalFigures([], 0)).toEqual([]);
  });
});
