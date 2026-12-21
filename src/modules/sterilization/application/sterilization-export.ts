import { csvDocument, csvText } from '../../../shared/csv/csv-cells';
import type { RegionalFormat } from '../../../shared/format/regional-format';
import { toWinAnsi } from '../../../shared/pdf/win-ansi';
import { zonedIsoInstant } from '../../../shared/format/zoned-iso-instant';
import type {
  SterilizationBiCode,
  SterilizationCheckCode,
  SterilizationLoadStatusCode,
} from '../domain/sterilization-rules';
import type { LoadView, SterilizationExport } from './sterilization.use-cases';

export const CHECK_LABEL: Record<SterilizationCheckCode, string> = {
  OK: 'OK',
  FAIL: 'Fallo',
};

export const BI_LABEL: Record<SterilizationBiCode, string> = {
  NOT_RUN: 'No realizado',
  PENDING: 'Pendiente',
  NEGATIVE: 'Negativo',
  POSITIVE: 'Positivo',
};

export const STATUS_LABEL: Record<SterilizationLoadStatusCode, string> = {
  QUARANTINE: 'Cuarentena',
  RELEASED: 'Liberada',
  REJECTED: 'Rechazada',
};

/**
 * Instante ISO con el desfase de la sede (`2027-02-19T09:30:00-04:00`):
 * formato de intercambio del CSV, legible y ordenable (DX-053).
 */
export function wallStamp(instant: Date, timeZone: string): string {
  return zonedIsoInstant(instant.toISOString(), timeZone);
}

const num = (value: number | null) => (value === null ? '' : String(value));

/** Columnas del CSV del libro: TODOS los campos de una carga. */
const CSV_COLUMNS: { header: string; cell: (l: LoadView) => string }[] = [
  { header: 'Sede', cell: (l) => csvText(l.locationName) },
  { header: 'Autoclave', cell: (l) => csvText(l.sterilizerName) },
  { header: 'Código del autoclave', cell: (l) => csvText(l.sterilizerCode) },
  { header: 'Nº de carga', cell: (l) => String(l.loadNumber) },
  { header: 'Código de la etiqueta', cell: (l) => csvText(l.code) },
  {
    header: 'Fecha y hora del ciclo',
    cell: (l) => csvText(wallStamp(l.startedAt, l.timeZone)),
  },
  { header: 'Programa', cell: (l) => csvText(l.program) },
  { header: 'Tiempo (min)', cell: (l) => num(l.durationMinutes) },
  { header: 'Temperatura (°C)', cell: (l) => num(l.temperatureC) },
  { header: 'Presión (bar)', cell: (l) => num(l.pressureBar) },
  {
    header: 'Parámetros físicos',
    cell: (l) => csvText(CHECK_LABEL[l.physicalResult]),
  },
  {
    header: 'Indicador químico',
    cell: (l) => csvText(CHECK_LABEL[l.chemicalResult]),
  },
  {
    header: 'Indicador biológico',
    cell: (l) => csvText(BI_LABEL[l.biologicalResult]),
  },
  {
    header: 'Biológico leído el',
    cell: (l) =>
      csvText(
        l.biologicalResultAt ? wallStamp(l.biologicalResultAt, l.timeZone) : '',
      ),
  },
  {
    header: 'Biológico leído por',
    cell: (l) => csvText(l.biologicalResultByName),
  },
  {
    header: 'Contiene implantables',
    cell: (l) => csvText(l.containsImplants ? 'Sí' : 'No'),
  },
  { header: 'Nº de paquetes', cell: (l) => String(l.packageCount) },
  { header: 'Contenido', cell: (l) => csvText(l.contents) },
  { header: 'Vence el', cell: (l) => csvText(l.expiresOn) },
  { header: 'Estado', cell: (l) => csvText(STATUS_LABEL[l.status]) },
  {
    header: 'Liberada o rechazada el',
    cell: (l) => csvText(l.decidedAt ? wallStamp(l.decidedAt, l.timeZone) : ''),
  },
  {
    header: 'Liberada o rechazada por',
    cell: (l) => csvText(l.decidedByName),
  },
  { header: 'Motivo del rechazo', cell: (l) => csvText(l.rejectionReason) },
  { header: 'Responsable', cell: (l) => csvText(l.createdByName) },
  {
    header: 'Registrada el',
    cell: (l) => csvText(wallStamp(l.createdAt, l.timeZone)),
  },
  { header: 'Paquetes usados en citas', cell: (l) => String(l.usesCount) },
];

export const STERILIZATION_CSV_HEADERS = CSV_COLUMNS.map((c) => c.header);

/** El libro en CSV: UTF-8 con BOM, CRLF y celdas protegidas contra fórmulas. */
export function sterilizationCsv(data: SterilizationExport): string {
  return csvDocument([
    CSV_COLUMNS.map((c) => csvText(c.header)).join(','),
    ...data.items.map((l) => CSV_COLUMNS.map((c) => c.cell(l)).join(',')),
  ]);
}

export function sterilizationFileName(
  data: SterilizationExport,
  ext: 'csv' | 'pdf',
): string {
  return `libro-esterilizacion-${data.from}-${data.to}.${ext}`;
}

/** Fila del PDF: textos ya formateados y pintables (WinAnsi). */
export interface SterilizationPdfRow {
  load: string;
  started: string;
  program: string;
  physical: string;
  chemical: string;
  biological: string;
  implants: string;
  packages: string;
  contents: string;
  expires: string;
  status: string;
  responsible: string;
}

export interface SterilizationPdfModel {
  title: string;
  clinicName: string;
  locationName: string;
  periodLabel: string;
  generatedLabel: string;
  generatedAt: Date;
  warning: string | null;
  rows: SterilizationPdfRow[];
  notice: string;
}

function physicalText(l: LoadView, fmt: RegionalFormat): string {
  const parts = [
    `${fmt.number(l.durationMinutes)} min`,
    `${fmt.number(l.temperatureC)} °C`,
  ];
  if (l.pressureBar !== null) parts.push(`${fmt.number(l.pressureBar)} bar`);
  return `${CHECK_LABEL[l.physicalResult]} (${parts.join(' · ')})`;
}

/** El modelo del PDF del libro, con el formato regional de la sede. */
export function sterilizationPdfModel(
  data: SterilizationExport,
  fmt: RegionalFormat,
): SterilizationPdfModel {
  const tz = data.location.timeZone;
  const warning = data.biWarning?.overdue
    ? `Aviso: la sede lleva ${data.biWarning.daysWithoutNegative} días sin un indicador biológico negativo (frecuencia mínima de la clínica: ${data.biWarning.maxDays} días).`
    : null;
  return {
    title: 'Libro de esterilización',
    clinicName: toWinAnsi(data.location.clinicName),
    locationName: toWinAnsi(data.location.name),
    periodLabel: toWinAnsi(
      `Del ${fmt.civilDate(data.from)} al ${fmt.civilDate(data.to)} · ${data.items.length} cargas`,
    ),
    generatedLabel: toWinAnsi(
      `Generado el ${fmt.dateTime(data.generatedAt, tz)}`,
    ),
    generatedAt: data.generatedAt,
    warning: warning ? toWinAnsi(warning) : null,
    rows: data.items.map((l) => ({
      load: toWinAnsi(`${l.code}\n${l.sterilizerName}`),
      started: toWinAnsi(fmt.dateTime(l.startedAt, l.timeZone)),
      program: toWinAnsi(`${l.program}\n${physicalText(l, fmt)}`),
      physical: toWinAnsi(CHECK_LABEL[l.physicalResult]),
      chemical: toWinAnsi(CHECK_LABEL[l.chemicalResult]),
      biological: toWinAnsi(
        l.biologicalResultAt
          ? `${BI_LABEL[l.biologicalResult]} (${fmt.dateTime(l.biologicalResultAt, l.timeZone)})`
          : BI_LABEL[l.biologicalResult],
      ),
      implants: l.containsImplants ? 'Sí' : 'No',
      packages: String(l.packageCount),
      contents: toWinAnsi(l.contents),
      expires: toWinAnsi(fmt.civilDate(l.expiresOn)),
      status: toWinAnsi(
        [
          STATUS_LABEL[l.status],
          l.decidedByName ? `por ${l.decidedByName}` : null,
          l.rejectionReason,
        ]
          .filter(Boolean)
          .join('\n'),
      ),
      responsible: toWinAnsi(l.createdByName ?? ''),
    })),
    notice: toWinAnsi(
      'Libro de esterilización de la sede: cada carga con sus controles (parámetros físicos, indicador químico e indicador biológico), su contenido y su responsable. Las correcciones posteriores quedan en la auditoría de Dentalix con su autor.',
    ),
  };
}
