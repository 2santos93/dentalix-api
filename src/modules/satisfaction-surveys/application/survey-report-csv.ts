import { csvDocument, csvText } from '../../../shared/csv/csv-cells';
import type {
  SatisfactionReport,
  SurveyFigures,
} from './survey-report.use-case';

/*
 * CSV de «Satisfacción» (DX-171). Mismo formato que los demás reportes: UTF-8
 * con BOM, CRLF, texto entre comillas y celdas protegidas contra fórmulas (los
 * comentarios los escribe el paciente). Sin datos del paciente: el total, por
 * mes, por sede, por profesional y los comentarios con su nota, día, sede y
 * profesional.
 */
export const SATISFACTION_CSV_TITLE = 'Satisfacción de pacientes';

const num = (value: number | null) => (value === null ? '' : String(value));

const HEADERS = [
  'Enviadas',
  'Respondidas',
  'Tasa de respuesta %',
  'Promotores',
  'Pasivos',
  'Detractores',
  'NPS',
];

function cells(f: SurveyFigures): string[] {
  return [
    String(f.sent),
    String(f.answered),
    num(f.responseRate),
    String(f.promoters),
    String(f.passives),
    String(f.detractors),
    num(f.nps),
  ];
}

export function toSatisfactionCsv(
  report: SatisfactionReport,
  filterNames: { locationName: string | null; providerName: string | null },
): string {
  const lines: string[][] = [
    [csvText(SATISFACTION_CSV_TITLE)],
    [
      csvText('Período'),
      csvText(`${report.period.from} a ${report.period.to}`),
    ],
    [csvText('Sede'), csvText(filterNames.locationName ?? 'Todas tus sedes')],
    [csvText('Profesional'), csvText(filterNames.providerName ?? 'Todos')],
    ...report.definitions.map((d) => [
      csvText(d.label),
      csvText(d.howItIsCalculated),
    ]),
    [],
    [csvText('Grupo'), csvText(''), ...HEADERS.map(csvText)],
    [csvText('Total'), csvText(''), ...cells(report.total)],
  ];
  for (const m of report.byMonth) {
    lines.push([csvText('Mes'), csvText(m.month), ...cells(m)]);
  }
  for (const l of report.byLocation) {
    lines.push([csvText('Sede'), csvText(l.locationName), ...cells(l)]);
  }
  for (const p of report.byProvider) {
    lines.push([csvText('Profesional'), csvText(p.providerName), ...cells(p)]);
  }
  lines.push([]);
  lines.push(
    ['Fecha', 'Nota', 'Comentario', 'Sede', 'Profesional'].map(csvText),
  );
  for (const c of report.comments) {
    lines.push([
      csvText(c.respondedOn),
      String(c.score),
      csvText(c.comment),
      csvText(c.locationName),
      csvText(c.providerName),
    ]);
  }
  if (report.commentsTotal > report.comments.length) {
    lines.push([
      csvText('Aviso'),
      csvText(
        `Solo los ${report.comments.length} comentarios más recientes de ${report.commentsTotal}.`,
      ),
    ]);
  }
  return csvDocument(lines.map((row) => row.join(',')));
}
