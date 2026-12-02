import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FAKE_NOW_ENV,
  LEGACY_FAKE_NOW_ENV,
  assertNoLegacyFakeNow,
  calendarBoundary,
  installCalendarClock,
  parseFakeNow,
  shiftedDate,
} from '../support/calendar-clock';

// DX-495 (TST-062): el job «fronteras de calendario» corre unit e int con
// el reloj fijado (FAKE_NOW, el único reloj de test desde DX-495-bis) a fin de mes, a la medianoche de la
// sede y a fin de año. El reloj avanza desde esa hora (no se congela: las
// esperas por plazo siguen terminando) y solo cambia lo que lee `Date`.

const REPO_ROOT = join(__dirname, '..', '..');

describe('DX-495: reloj de las fronteras de calendario', () => {
  const RealDate = Date;

  it('sin argumentos arranca en la hora fijada y avanza con el reloj real', () => {
    const real = RealDate.now();
    const target = Date.parse('2026-10-31T23:59:30Z');
    const Shifted = shiftedDate(RealDate, target - real);
    expect(Math.abs(Shifted.now() - target)).toBeLessThan(1000);
    expect(Math.abs(new Shifted().getTime() - target)).toBeLessThan(1000);
    expect(Shifted.now()).toBeGreaterThanOrEqual(target);
  });

  it('con argumentos se comporta como Date y mantiene los estáticos', () => {
    const Shifted = shiftedDate(RealDate, 86_400_000);
    expect(new Shifted('2026-01-01T00:00:00Z').toISOString()).toBe(
      '2026-01-01T00:00:00.000Z',
    );
    expect(new Shifted(0).getTime()).toBe(0);
    expect(new Shifted(Date.UTC(2026, 11, 31)).toISOString()).toBe(
      '2026-12-31T00:00:00.000Z',
    );
    expect(Shifted.UTC(2026, 0, 1)).toBe(RealDate.UTC(2026, 0, 1));
    expect(Shifted.parse('2026-01-01T00:00:00Z')).toBe(
      RealDate.parse('2026-01-01T00:00:00Z'),
    );
  });

  it('las fechas de uno y otro Date se reconocen como Date', () => {
    const Shifted = shiftedDate(RealDate, 1000);
    expect(new Shifted()).toBeInstanceOf(RealDate);
    expect(new RealDate()).toBeInstanceOf(Shifted);
    expect(Object.prototype.toString.call(new Shifted())).toBe('[object Date]');
  });

  it('comparte el prototype: un spy sobre Date.prototype alcanza a las dos', () => {
    const Shifted = shiftedDate(RealDate, 1000);
    expect(Shifted.prototype).toBe(RealDate.prototype);
    const spy = jest
      .spyOn(Shifted.prototype, 'getFullYear')
      .mockReturnValue(1999);
    try {
      expect(new Shifted().getFullYear()).toBe(1999);
      expect(new RealDate().getFullYear()).toBe(1999);
    } finally {
      spy.mockRestore();
    }
  });

  it('Date() sin new devuelve el texto de la hora fijada', () => {
    const Shifted = shiftedDate(
      RealDate,
      Date.UTC(2030, 0, 1) - RealDate.now(),
    );
    expect((Shifted as unknown as () => string)()).toContain('2030');
  });

  it('FAKE_NOW acepta un instante ISO con zona y rechaza lo demás', () => {
    expect(parseFakeNow('2026-12-31T23:59:30Z')).toBe(
      Date.parse('2026-12-31T23:59:30Z'),
    );
    expect(parseFakeNow(undefined)).toBeNull();
    expect(parseFakeNow('')).toBeNull();
    expect(() => parseFakeNow('2026-12-31T23:59:30')).toThrow(FAKE_NOW_ENV);
    expect(() => parseFakeNow('mañana')).toThrow(FAKE_NOW_ENV);
  });

  it('FAKE_NOW acepta el nombre de una frontera y la resuelve en el mes en curso', () => {
    const today = new Date('2026-11-14T03:45:00Z');
    expect(parseFakeNow('fin-de-mes', today)).toBe(
      Date.parse('2026-11-30T23:59:30Z'),
    );
    expect(parseFakeNow('medianoche-sede', today)).toBe(
      Date.parse('2026-11-01T04:01:00Z'),
    );
    expect(parseFakeNow('fin-de-anio', today)).toBe(
      Date.parse('2026-12-31T23:59:30Z'),
    );
  });

  describe('calendarBoundary', () => {
    it.each([
      ['2026-10-01T00:00:00Z', '2026-10-31T23:59:30Z'],
      ['2026-11-14T12:00:00Z', '2026-11-30T23:59:30Z'],
      ['2027-02-10T12:00:00Z', '2027-02-28T23:59:30Z'],
      ['2028-02-10T12:00:00Z', '2028-02-29T23:59:30Z'],
      ['2026-12-31T23:59:59Z', '2026-12-31T23:59:30Z'],
    ])(
      'fin de mes: el 31 si el mes lo tiene, si no su último día (%s)',
      (today, expected) => {
        expect(calendarBoundary('fin-de-mes', new Date(today))).toBe(expected);
      },
    );

    it('medianoche de la sede: el día 1 del mes en curso a las 04:01 UTC', () => {
      expect(
        calendarBoundary('medianoche-sede', new Date('2026-11-14T03:45:00Z')),
      ).toBe('2026-11-01T04:01:00Z');
      expect(
        calendarBoundary('medianoche-sede', new Date('2027-01-31T23:00:00Z')),
      ).toBe('2027-01-01T04:01:00Z');
    });

    it('fin de año: el 31 de diciembre del año en curso', () => {
      expect(
        calendarBoundary('fin-de-anio', new Date('2026-11-14T03:45:00Z')),
      ).toBe('2026-12-31T23:59:30Z');
      expect(
        calendarBoundary('fin-de-anio', new Date('2027-01-01T00:00:00Z')),
      ).toBe('2027-12-31T23:59:30Z');
    });
  });

  describe('DX-495-bis: un solo reloj (FAKE_NOW)', () => {
    it('installCalendarClock con FAKE_NOW cambia el Date del destino y lo devuelve', () => {
      const target = { Date: RealDate };
      const fixed = installCalendarClock(
        { [FAKE_NOW_ENV]: '2026-12-31T23:59:30Z' },
        target,
      );
      expect(fixed).toBe(Date.parse('2026-12-31T23:59:30Z'));
      expect(target.Date).not.toBe(RealDate);
      expect(Math.abs(target.Date.now() - fixed!)).toBeLessThan(1000);
      expect(new target.Date().toISOString().slice(0, 10)).toBe('2026-12-31');
    });

    it('sin FAKE_NOW no toca nada', () => {
      const target = { Date: RealDate };
      expect(installCalendarClock({}, target)).toBeNull();
      expect(target.Date).toBe(RealDate);
    });

    it('la variable retirada (E2E_FAKE_NOW) falla en vez de ignorarse, y dice cuál usar', () => {
      expect(LEGACY_FAKE_NOW_ENV).toBe('E2E_FAKE_NOW');
      const legacy = { [LEGACY_FAKE_NOW_ENV]: '2026-11-09T04:45:00Z' };
      expect(() => assertNoLegacyFakeNow(legacy)).toThrow(
        `${FAKE_NOW_ENV}=2026-11-09T04:45:00Z`,
      );
      const target = { Date: RealDate };
      expect(() =>
        installCalendarClock(
          { ...legacy, [FAKE_NOW_ENV]: '2026-12-31T23:59:30Z' },
          target,
        ),
      ).toThrow(LEGACY_FAKE_NOW_ENV);
      expect(target.Date).toBe(RealDate);
      expect(() =>
        assertNoLegacyFakeNow({ [LEGACY_FAKE_NOW_ENV]: '' }),
      ).not.toThrow();
    });

    it('el segundo mecanismo (DX-460) ya no existe y nadie más lee la variable vieja', () => {
      expect(existsSync(join(REPO_ROOT, 'test/support/fake-now.ts'))).toBe(
        false,
      );
      // `git ls-files`: los ficheros nuevos cuentan tras el commit.
      const tracked = execFileSync('git', ['ls-files'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      })
        .split('\n')
        .filter((f) => /\.(ts|js|json|ya?ml|sh)$/.test(f));
      const allowed = new Set([
        'test/support/calendar-clock.ts',
        'test/invariants/calendar-clock.spec.ts',
      ]);
      const offenders = tracked.filter(
        (f) =>
          !allowed.has(f) &&
          existsSync(join(REPO_ROOT, f)) &&
          readFileSync(join(REPO_ROOT, f), 'utf8').includes(
            LEGACY_FAKE_NOW_ENV,
          ),
      );
      expect(offenders).toEqual([]);
    });
  });

  /** setupFiles de cada configuración de jest. */
  function setupFilesByConfig(): Array<[string, string[]]> {
    const pkg = JSON.parse(
      readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
    ) as { jest: { setupFiles?: string[] } };
    return [
      ['package.json', pkg.jest.setupFiles ?? []],
      ...['jest-int.json', 'jest-e2e.json', 'jest-owner-nosu.json'].map(
        (file): [string, string[]] => [
          file,
          (
            JSON.parse(readFileSync(join(REPO_ROOT, 'test', file), 'utf8')) as {
              setupFiles?: string[];
            }
          ).setupFiles ?? [],
        ],
      ),
    ];
  }

  it('las cuatro configuraciones de jest cargan el mismo setupFile del reloj (unit, int, e2e, owner-nosu)', () => {
    for (const [file, setupFiles] of setupFilesByConfig()) {
      expect([
        file,
        setupFiles.filter((f) => f.endsWith('/test/setup-calendar-clock.ts'))
          .length,
      ]).toEqual([file, 1]);
    }
  });

  it('int y e2e instalan el reloj DESPUÉS de cargar .env.test (un FAKE_NOW escrito ahí cuenta)', () => {
    for (const [file, setupFiles] of setupFilesByConfig()) {
      const clock = setupFiles.findIndex((f) =>
        f.endsWith('/test/setup-calendar-clock.ts'),
      );
      const env = setupFiles.findIndex((f) =>
        /\/test\/setup-(int|e2e)\.ts$/.test(f),
      );
      if (env !== -1) expect([file, clock > env]).toEqual([file, true]);
    }
  });
});
