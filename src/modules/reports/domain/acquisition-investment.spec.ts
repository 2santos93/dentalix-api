import {
  buildInvestment,
  coversWholeMonths,
  lastDayOfMonth,
  paidGroupIn,
  spendIn,
  spendRateDays,
  type InvestmentPaidGroup,
} from './acquisition-investment';

const INSTAGRAM = { id: 'ig', name: 'Instagram', isActive: true };
const GOOGLE = { id: 'go', name: 'Google', isActive: true };
const noRates = () => Promise.resolve(null);

function build(over: Partial<Parameters<typeof buildInvestment>[0]> = {}) {
  return buildInvestment({
    sources: [INSTAGRAM, GOOGLE],
    spends: [],
    paid: [],
    leads: new Map(),
    newPatients: new Map(),
    noSourceLabel: 'Sin dato',
    ...over,
  });
}

describe('inversión en captación (DX-557)', () => {
  it('300 USD y 6 pacientes nuevos: 50 USD por paciente', () => {
    const { rows } = build({
      spends: [{ sourceId: 'ig', amount: 300 }],
      paid: [{ sourceId: 'ig', amount: 750 }],
      newPatients: new Map([['ig', 6]]),
    });
    expect(rows[0]).toMatchObject({
      invested: 300,
      newPatients: 6,
      costPerNewPatient: 50,
      returnRatio: 2.5,
    });
  });

  it('sin inversión: ni coste ni retorno (null, no cero)', () => {
    const { rows, totals } = build({
      spends: [{ sourceId: 'go', amount: 0 }],
      paid: [{ sourceId: 'go', amount: 100 }],
      newPatients: new Map([['go', 2]]),
    });
    for (const r of [rows[1], totals]) {
      expect(r).toMatchObject({
        invested: null,
        costPerNewPatient: null,
        returnRatio: null,
        collected: 100,
      });
    }
  });

  it('con inversión y sin pacientes: sin coste, y retorno 0', () => {
    const { rows } = build({ spends: [{ sourceId: 'ig', amount: 80 }] });
    expect(rows[0]).toMatchObject({ costPerNewPatient: null, returnRatio: 0 });
  });

  it('sin tasa: la fila lo dice y no da una cifra falsa', () => {
    const { rows } = build({
      spends: [
        { sourceId: 'ig', amount: 100 },
        { sourceId: 'go', amount: null },
      ],
      paid: [
        { sourceId: 'ig', amount: 40 },
        { sourceId: 'ig', amount: null },
      ],
      newPatients: new Map([
        ['ig', 2],
        ['go', 1],
      ]),
    });
    expect(rows[0]).toMatchObject({
      collected: 40,
      collectedWithoutRate: true,
      costPerNewPatient: 50,
      returnRatio: null,
    });
    expect(rows[1]).toMatchObject({
      invested: null,
      spendWithoutRate: true,
      costPerNewPatient: null,
      returnRatio: null,
    });
  });

  it('el coste y el retorno del total solo miran las fuentes con inversión', () => {
    const { rows, totals } = build({
      spends: [{ sourceId: 'ig', amount: 300 }],
      paid: [
        { sourceId: 'ig', amount: 600 },
        { sourceId: null, amount: 9_000 },
      ],
      leads: new Map([['ig', 10]]),
      newPatients: new Map([
        ['ig', 6],
        [null, 94],
      ]),
    });
    expect(rows.at(-1)).toMatchObject({ sourceId: null, name: 'Sin dato' });
    expect(totals).toMatchObject({
      invested: 300,
      leads: 10,
      newPatients: 100,
      collected: 9_600,
      costPerNewPatient: 50,
      returnRatio: 2,
    });
  });

  it('una fuente desactivada solo sale si tiene algo', () => {
    const off = { id: 'fb', name: 'Facebook', isActive: false };
    expect(build({ sources: [off] }).rows).toEqual([]);
    expect(
      build({ sources: [off], spends: [{ sourceId: 'fb', amount: 5 }] }).rows,
    ).toHaveLength(1);
  });

  it('meses: último día y período de meses completos', () => {
    expect(lastDayOfMonth('2028-02')).toBe('2028-02-29');
    expect(coversWholeMonths({ from: '2026-10-01', to: '2026-11-30' })).toBe(
      true,
    );
    expect(coversWholeMonths({ from: '2026-10-01', to: '2026-11-15' })).toBe(
      false,
    );
    expect(coversWholeMonths({ from: '2026-10-02', to: '2026-10-31' })).toBe(
      false,
    );
  });

  describe('conversión', () => {
    const paid: InvestmentPaidGroup = {
      sourceId: 'ig',
      currency: 'VES',
      amount: 4_000,
      paidOn: '2026-10-05',
      exchangeRateCurrency: 'USD',
      fromPerBase: 40,
      toPerBase: 1,
    };

    it('un abono usa su tasa congelada, no la del día', async () => {
      const ratesOf = () => Promise.resolve({ VES: 80 });
      await expect(paidGroupIn(paid, 'USD', ratesOf)).resolves.toBe(100);
    });

    it('«sin tasa» en su moneda de destino: null aunque hoy haya tasa', async () => {
      const missing = { ...paid, fromPerBase: null, toPerBase: null };
      const ratesOf = () => Promise.resolve({ VES: 80 });
      await expect(paidGroupIn(missing, 'USD', ratesOf)).resolves.toBeNull();
    });

    it('a otra moneda, la tasa guardada de su día', async () => {
      const ratesOf = jest.fn().mockResolvedValue({ VES: 50, EUR: 0.9 });
      await expect(paidGroupIn(paid, 'EUR', ratesOf)).resolves.toBeCloseTo(72);
      expect(ratesOf).toHaveBeenCalledWith('2026-10-05', 'VES');
    });

    it('la inversión: último día del mes, o el anterior más cercano con tasa', async () => {
      const spend = {
        sourceId: 'ig',
        month: '2026-10',
        currency: 'VES',
        amount: 4_000,
      };
      const ratesOf = (day: string) =>
        Promise.resolve(day === '2026-10-29' ? { VES: 40 } : null);
      await expect(spendIn(spend, 'USD', '2026-12-01', ratesOf)).resolves.toBe(
        100,
      );
      await expect(
        spendIn(spend, 'USD', '2026-12-01', noRates),
      ).resolves.toBeNull();
      // Mes en curso: desde hoy.
      expect(spendRateDays('2026-10', '2026-10-12')[0]).toBe('2026-10-12');
    });
  });
});
