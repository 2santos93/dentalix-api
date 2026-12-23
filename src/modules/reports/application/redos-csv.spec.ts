import { buildRedoReport } from '../domain/redos';
import { REDOS_CSV_COLUMNS, toRedosCsv } from './redos-csv';
import type { RedosView } from './use-cases/get-redos.use-case';

const base = {
  professionalId: 'ana',
  professionalName: 'Dra. Ana',
  catalogItemId: 'c1',
  code: '=1+1',
  label: '+Corona',
  done: 4,
  redone: 1,
};

function view(sums = buildRedoReport([])): RedosView {
  return {
    from: '2026-10-01',
    to: '2026-10-31',
    filters: {
      locationId: null,
      locationName: null,
      professionalId: null,
      professionalName: null,
    },
    options: { locations: [], professionals: [] },
    ...sums,
  };
}
const lines = (csv: string) => csv.trim().split('\r\n');

describe('toRedosCsv (DX-217)', () => {
  it('una línea por moneda, celdas protegidas contra fórmulas', () => {
    const out = lines(
      toRedosCsv(
        view(
          buildRedoReport([
            { ...base, currency: 'USD', waived: 120 },
            { ...base, currency: 'VES', waived: 5000 },
          ]),
        ),
      ),
    );
    expect(out[6]).toBe(REDOS_CSV_COLUMNS.map((c) => `"${c}"`).join(','));
    expect(out.slice(7)).toEqual([
      '"Profesional","","Dra. Ana",8,2,25,"USD",120.00',
      '"Profesional","","Dra. Ana",8,2,25,"VES",5000.00',
      `"Tratamiento","'=1+1","'+Corona",8,2,25,"USD",120.00`,
      `"Tratamiento","'=1+1","'+Corona",8,2,25,"VES",5000.00`,
      '"Total","","",8,2,25,"USD",120.00',
      '"Total","","",8,2,25,"VES",5000.00',
    ]);
  });

  it('sin actividad: cabecera, columnas y el total a cero', () => {
    const out = lines(toRedosCsv(view()));
    expect(out).toHaveLength(8);
    expect(out[7]).toBe('"Total","","",0,0,,"",');
  });
});
