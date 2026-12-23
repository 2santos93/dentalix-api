import { csvAmount, csvDocument, csvText } from '../../../shared/csv/csv-cells';
import type { RedoFigures } from '../domain/redos';
import type { RedosView } from './use-cases/get-redos.use-case';

export const REDOS_CSV_COLUMNS = [
  'Agrupado por',
  'Código',
  'Nombre',
  'Realizados',
  'Rehechos',
  'Tasa %',
  'Moneda',
  'No cobrado',
] as const;

export const UNKNOWN_PROFESSIONAL_LABEL = 'Sin profesional';

/** Una línea por moneda con importe; sin ninguno, una con el importe vacío. */
function lines(
  group: string,
  code: string,
  name: string,
  row: RedoFigures,
): string[] {
  const start = [
    csvText(group),
    csvText(code),
    csvText(name),
    String(row.done),
    String(row.redone),
    row.ratePercent === null ? '' : String(row.ratePercent),
  ];
  const amounts =
    row.waived.length > 0
      ? row.waived.map((w) => [
          csvText(w.currency),
          csvAmount(w.amount, w.currency),
        ])
      : [[csvText(''), '']];
  return amounts.map((amount) => [...start, ...amount].join(','));
}

/** CSV de «Retratamientos» (DX-217): lo que enseña la pantalla. Sin pacientes. */
export function toRedosCsv(report: RedosView): string {
  const { filters } = report;
  const header = [
    ['Retratamientos'],
    ['Período', `${report.from} a ${report.to}`],
    ['Sede', filters.locationName ?? 'Todas tus sedes'],
    [
      'Profesional',
      filters.professionalId === null
        ? 'Todo el equipo'
        : (filters.professionalName ?? 'Profesional sin datos en esta clínica'),
    ],
    ['Importes', 'Por moneda, sin convertir'],
    [],
    [...REDOS_CSV_COLUMNS],
  ].map((cells) => cells.map(csvText).join(','));
  return csvDocument([
    ...header,
    ...report.byProfessional.flatMap((row) =>
      lines(
        'Profesional',
        '',
        row.professionalName ?? UNKNOWN_PROFESSIONAL_LABEL,
        row,
      ),
    ),
    ...report.byProcedure.flatMap((row) =>
      lines('Tratamiento', row.code, row.label, row),
    ),
    ...lines('Total', '', '', report.total),
  ]);
}
