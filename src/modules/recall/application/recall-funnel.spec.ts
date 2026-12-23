import type { RecallFunnelQuery } from '../domain/ports/recall-funnel-repository.port';
import type { RecallFunnelRow } from '../domain/recall-funnel';
import { toRecallFunnelCsv } from './recall-funnel-csv';
import {
  GetRecallFunnelUseCase,
  RECALL_FUNNEL_INVALID_PERIOD_MESSAGE,
  RECALL_FUNNEL_PERIOD_TOO_LONG_MESSAGE,
} from './use-cases/get-recall-funnel.use-case';

const NOW = new Date('2026-07-15T16:00:00Z');
const ROW: RecallFunnelRow = {
  recallTypeId: 't1',
  recallTypeName: '=Limpieza',
  providerId: null,
  providerName: null,
  due: 3,
  contacted: 2,
  booked: 1,
  bookedWithoutContact: 0,
  attended: 1,
  prebooked: 0,
};

function setup(rows: RecallFunnelRow[] = [ROW]) {
  const queries: RecallFunnelQuery[] = [];
  const useCase = new GetRecallFunnelUseCase(
    {
      locations: () =>
        Promise.resolve([
          { id: 's1', bookingGoalPercent: 70 },
          { id: 's2', bookingGoalPercent: null },
        ]),
      rows: (q) => {
        queries.push(q);
        return Promise.resolve(rows);
      },
    },
    () => NOW,
  );
  const run = (over: object = {}) =>
    useCase.execute({
      from: '2026-06-01',
      to: '2026-06-30',
      allowedLocationIds: 'ALL',
      ...over,
    });
  return { queries, run };
}

describe('GetRecallFunnelUseCase (DX-391)', () => {
  it('período al revés, imposible o de más de 366 días: 400 sin consultar', async () => {
    const { run, queries } = setup();
    await expect(run({ from: '2026-07-01' })).rejects.toThrow(
      RECALL_FUNNEL_INVALID_PERIOD_MESSAGE,
    );
    await expect(run({ to: '2026-06-31' })).rejects.toThrow(
      RECALL_FUNNEL_INVALID_PERIOD_MESSAGE,
    );
    await expect(run({ from: '2025-06-29' })).rejects.toThrow(
      RECALL_FUNNEL_PERIOD_TOO_LONG_MESSAGE,
    );
    expect(queries).toEqual([]);
  });

  it('una sede: solo ella y su meta; una que no ve, 403', async () => {
    const { run, queries } = setup();
    await expect(run({ locationId: 's1' })).resolves.toMatchObject({
      locationId: 's1',
      bookingGoalPercent: 70,
    });
    expect(queries[0]).toMatchObject({ locationIds: ['s1'], now: NOW });
    await expect(run()).resolves.toMatchObject({ bookingGoalPercent: null });
    await expect(run({ locationId: 'ajena' })).rejects.toThrow(
      'No tienes acceso a esta sede.',
    );
  });
});

describe('CSV del embudo de recall (DX-391)', () => {
  it('las cifras de la pantalla, porcentajes con un decimal y celdas protegidas', async () => {
    const csv = toRecallFunnelCsv(await setup().run({ locationId: 's1' }));
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.trim().split('\r\n');
    expect(lines).toContain('"Meta de reservados","70 %"');
    expect(lines).toContain('"Total","",3,2,1,0,1,0,66.7,33.3,33.3,0');
    expect(lines.at(-2)).toMatch(/^"Tipo","'=Limpieza",3,/);
    expect(lines.at(-1)).toMatch(/^"Profesional","Sin visita anterior",3,/);
  });

  it('sin vencidos, tasas vacías', async () => {
    const csv = toRecallFunnelCsv(await setup([]).run());
    expect(csv).toContain('"Total","",0,0,0,0,0,0,,,,');
  });
});
