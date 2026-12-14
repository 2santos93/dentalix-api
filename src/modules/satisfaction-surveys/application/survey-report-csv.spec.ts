import { toSatisfactionCsv } from './survey-report-csv';
import {
  SATISFACTION_DEFINITIONS,
  type SatisfactionReport,
} from './survey-report.use-case';

const FIG = {
  sent: 12,
  answered: 10,
  responseRate: 83.3,
  promoters: 5,
  passives: 3,
  detractors: 2,
  nps: 30,
};

const REPORT: SatisfactionReport = {
  period: { from: '2026-10-01', to: '2026-10-31' },
  filters: { locationId: null, providerId: null },
  restrictedToLocations: false,
  total: FIG,
  byMonth: [{ month: '2026-10', ...FIG }],
  byLocation: [{ locationId: 'l1', locationName: 'Sede Altamira', ...FIG }],
  byProvider: [{ providerId: 'p1', providerName: 'Dra. Rojas', ...FIG }],
  comments: [
    {
      respondedOn: '2026-10-21',
      score: 3,
      comment: '=HYPERLINK("http://x")',
      locationName: 'Sede Altamira',
      providerName: 'Dra. Rojas',
    },
  ],
  commentsTotal: 1,
  definitions: SATISFACTION_DEFINITIONS.map((d) => ({ ...d })),
  options: { locations: [], providers: [] },
};

describe('DX-171 · CSV de «Satisfacción»', () => {
  const csv = toSatisfactionCsv(REPORT, {
    locationName: null,
    providerName: null,
  });

  it('BOM, CRLF y el NPS 30 en el total', () => {
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain('"Total","",12,10,83.3,5,3,2,30');
  });

  it('un comentario que empieza por «=» no se ejecuta como fórmula', () => {
    expect(csv).not.toMatch(/(^|,)"?=HYPERLINK/m);
  });

  it('sin nombres de pacientes: solo nota, día, sede y profesional', () => {
    expect(csv).toContain('"Fecha","Nota","Comentario","Sede","Profesional"');
  });
});
