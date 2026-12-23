import { buildRedoReport, type RedoSums } from './redos';

const sums = (overrides: Partial<RedoSums> = {}): RedoSums => ({
  professionalId: 'ana',
  professionalName: 'Dra. Ana',
  catalogItemId: 'corona',
  code: 'D2740',
  label: 'Corona',
  currency: 'USD',
  done: 10,
  redone: 0,
  waived: 0,
  ...overrides,
});

describe('buildRedoReport (DX-217)', () => {
  it('por profesional y por tratamiento, con tasa sobre TODOS los realizados del grupo', () => {
    const r = buildRedoReport([
      sums({ done: 8, redone: 1, waived: 100.1 }),
      sums({ done: 1, redone: 1, waived: 0.2, currency: 'USD' }),
      sums({ currency: 'VES', done: 0, redone: 0 }),
      sums({
        catalogItemId: 'resina',
        code: 'D2391',
        label: 'Resina',
        done: 3,
      }),
      sums({
        professionalId: 'luis',
        professionalName: 'Dr. Luis',
        currency: 'VES',
        done: 4,
        redone: 1,
        waived: 5000,
      }),
      sums({ professionalId: 'eva', professionalName: 'Dra. Eva', done: 5 }),
    ]);
    expect(r.byProfessional).toEqual([
      {
        professionalId: 'ana',
        professionalName: 'Dra. Ana',
        done: 12,
        redone: 2,
        ratePercent: 16.7,
        waived: [{ currency: 'USD', amount: 100.3 }],
      },
      {
        professionalId: 'luis',
        professionalName: 'Dr. Luis',
        done: 4,
        redone: 1,
        ratePercent: 25,
        waived: [{ currency: 'VES', amount: 5000 }],
      },
    ]);
    expect(r.byProcedure).toEqual([
      expect.objectContaining({
        catalogItemId: 'corona',
        done: 18,
        redone: 3,
        ratePercent: 16.7,
        waived: [
          { currency: 'USD', amount: 100.3 },
          { currency: 'VES', amount: 5000 },
        ],
      }),
    ]);
    // El total cuenta también a quien no tuvo que rehacer nada.
    expect(r.total).toMatchObject({ done: 21, redone: 3, ratePercent: 14.3 });
  });

  it('un rehecho cobrado cuenta sin importe; sin realizados, tasa null', () => {
    const r = buildRedoReport([sums({ done: 2, redone: 1 })]);
    expect(r.total).toEqual({
      done: 2,
      redone: 1,
      ratePercent: 50,
      waived: [],
    });
    expect(buildRedoReport([])).toEqual({
      byProfessional: [],
      byProcedure: [],
      total: { done: 0, redone: 0, ratePercent: null, waived: [] },
    });
  });

  it('realizados sin profesional: una fila propia', () => {
    const r = buildRedoReport([
      sums({ professionalId: null, professionalName: null, redone: 1 }),
    ]);
    expect(r.byProfessional[0]).toMatchObject({
      professionalId: null,
      professionalName: null,
      redone: 1,
    });
  });
});
