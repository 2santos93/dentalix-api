import { csvAmount, csvDocument, csvText } from '../../../shared/csv/csv-cells';
import type { MembershipReportRow } from '../domain/membership-repository.port';

const HEADERS = [
  'Sede',
  'Moneda',
  'Socios activos',
  'En mora',
  'Altas del mes',
  'Bajas del mes',
  'Ingreso recurrente al mes',
];

/** CSV de «Socios» (DX-206): una fila por sede y moneda. */
export function membershipReportCsv(report: {
  month: string;
  rows: readonly MembershipReportRow[];
}): string {
  return csvDocument(
    [
      [csvText('Socios de los planes de la clínica'), csvText(report.month)],
      [],
      HEADERS.map(csvText),
      ...report.rows.map((r) => [
        csvText(r.locationName),
        csvText(r.currency),
        String(r.active),
        String(r.pastDue),
        String(r.joined),
        String(r.left),
        csvAmount(r.monthlyRecurring, r.currency),
      ]),
    ].map((cells) => cells.join(',')),
  );
}
