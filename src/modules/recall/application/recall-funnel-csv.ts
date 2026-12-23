import { csvDocument, csvText } from '../../../shared/csv/csv-cells';
import { wholePercent } from '../../../shared/format/whole-percent';
import type { RecallFunnelMetrics } from '../domain/recall-funnel';
import type { RecallFunnelReport } from './use-cases/get-recall-funnel.use-case';

/*
 * CSV del embudo de recall (DX-391): solo agregados (total, por tipo y por
 * profesional), con las cifras de la pantalla. Sin pacientes.
 */
export const RECALL_FUNNEL_CSV_COLUMNS = [
  'Fila',
  'Tipo o profesional',
  'Vencidos',
  'Contactados',
  'Reservados',
  'Reservados sin contacto',
  'Atendidos',
  'Reservados antes de vencer',
  '% contactado',
  '% reservado',
  '% atendido',
  '% prerreserva',
] as const;

/** Una tasa 0..1 como % con un decimal como mucho; vacío sin base. */
const percent = (rate: number | null): string =>
  rate === null ? '' : String(wholePercent(rate * 10) / 10);

const cells = (m: RecallFunnelMetrics): string[] => [
  String(m.due),
  String(m.contacted),
  String(m.booked),
  String(m.bookedWithoutContact),
  String(m.attended),
  String(m.prebooked),
  percent(m.contactRate),
  percent(m.bookingRate),
  percent(m.attendanceRate),
  percent(m.prebookingRate),
];

export function toRecallFunnelCsv(report: RecallFunnelReport): string {
  const scope =
    report.locationId !== null
      ? 'Una sede'
      : report.restrictedToLocations
        ? 'Todas tus sedes'
        : 'Todas las sedes';
  const rows: string[][] = [
    [csvText('Embudo de recall')],
    [csvText('Período'), csvText(`${report.from} a ${report.to}`)],
    [csvText('Sede'), csvText(scope)],
    [
      csvText('Tipo de recall'),
      csvText(
        report.recallTypeId === null
          ? 'Todos'
          : (report.byType[0]?.recallTypeName ?? 'Sin vencimientos'),
      ),
    ],
    [
      csvText('Profesional'),
      csvText(
        report.providerId === null
          ? 'Todo el equipo'
          : (report.byProvider[0]?.providerName ?? 'Sin vencimientos'),
      ),
    ],
    [
      csvText('Meta de reservados'),
      csvText(
        report.bookingGoalPercent === null
          ? 'Sin meta'
          : `${report.bookingGoalPercent} %`,
      ),
    ],
    [],
    RECALL_FUNNEL_CSV_COLUMNS.map(csvText),
    [csvText('Total'), csvText(''), ...cells(report.totals)],
    ...report.byType.map((t) => [
      csvText('Tipo'),
      csvText(t.recallTypeName),
      ...cells(t),
    ]),
    ...report.byProvider.map((p) => [
      csvText('Profesional'),
      csvText(p.providerName ?? 'Sin visita anterior'),
      ...cells(p),
    ]),
  ];
  return csvDocument(rows.map((r) => r.join(',')));
}
