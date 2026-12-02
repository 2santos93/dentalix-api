import {
  TEST_DSN,
  captureTransport,
} from '../../../../test/support/error-reporting-capture';
import {
  closeErrorReporting,
  errorReportingProblems,
  initErrorReporting,
  isErrorReportingEnabled,
  loadErrorReportingConfig,
  reportAlert,
  reportServerError,
} from './error-reporter';

const env =
  (values: Record<string, string>) =>
  (key: string): string | undefined =>
    values[key];

describe('servicio de errores de la API (DX-087)', () => {
  afterEach(async () => {
    await closeErrorReporting();
  });

  describe('sin DSN: apagado del todo', () => {
    it('no hay configuración, no se inicializa ni se carga el SDK', async () => {
      const config = loadErrorReportingConfig(env({ NODE_ENV: 'production' }));
      expect(config).toBeNull();
      expect(loadErrorReportingConfig(env({ SENTRY_DSN: '   ' }))).toBeNull();

      let sdkLoaded = false;
      await jest.isolateModulesAsync(async () => {
        jest.doMock('@sentry/node', () => {
          sdkLoaded = true;
          return {};
        });
        const isolated =
          // eslint-disable-next-line @typescript-eslint/no-require-imports -- módulo nuevo, con el SDK simulado
          require('./error-reporter') as typeof import('./error-reporter');
        await expect(isolated.initErrorReporting(null)).resolves.toBe(false);
        expect(isolated.isErrorReportingEnabled()).toBe(false);
        // Ni el 500 ni el aviso llegan a cargar nada.
        isolated.reportServerError(new Error('x'), { status: 500 });
        isolated.reportAlert('jobs.poll_failed');
      });
      jest.dontMock('@sentry/node');
      expect(sdkLoaded).toBe(false);
    });

    it('reportServerError y reportAlert no hacen nada', () => {
      expect(isErrorReportingEnabled()).toBe(false);
      expect(() =>
        reportServerError(new Error('boom'), { status: 500 }),
      ).not.toThrow();
      expect(() => reportAlert('domains.disabled', {})).not.toThrow();
    });
  });

  describe('configuración', () => {
    it('release = APP_VERSION, entorno = SENTRY_ENVIRONMENT o NODE_ENV, papel = APP_ROLE', () => {
      expect(
        loadErrorReportingConfig(
          env({
            SENTRY_DSN: TEST_DSN,
            APP_VERSION: 'abc1234',
            NODE_ENV: 'production',
            APP_ROLE: 'worker',
          }),
        ),
      ).toEqual({
        dsn: TEST_DSN,
        environment: 'production',
        release: 'abc1234',
        appRole: 'worker',
      });
      expect(
        loadErrorReportingConfig(
          env({ SENTRY_DSN: TEST_DSN, SENTRY_ENVIRONMENT: 'demo' }),
        ),
      ).toMatchObject({
        environment: 'demo',
        release: undefined,
        appRole: 'api',
      });
    });

    it('rechaza un DSN mal formado sin repetir su valor', () => {
      expect(errorReportingProblems(env({}))).toEqual([]);
      expect(errorReportingProblems(env({ SENTRY_DSN: TEST_DSN }))).toEqual([]);
      const problems = errorReportingProblems(
        env({ SENTRY_DSN: 'no-es-un-dsn-secreto' }),
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).not.toContain('no-es-un-dsn-secreto');
      expect(
        errorReportingProblems(
          env({ SENTRY_DSN: 'https://sentry.example.com/1' }),
        ),
      ).toHaveLength(1);
      expect(
        errorReportingProblems(
          env({ SENTRY_DSN: TEST_DSN, SENTRY_ENVIRONMENT: 'con espacio' }),
        ),
      ).toHaveLength(1);
    });
  });

  describe('con DSN', () => {
    it('un 500 sale con request id, tenant id, ruta plantilla y release, sin el mensaje', async () => {
      const capture = captureTransport();
      await expect(
        initErrorReporting(
          {
            dsn: TEST_DSN,
            environment: 'test',
            release: 'abc1234',
            appRole: 'api',
          },
          { transport: capture.transport },
        ),
      ).resolves.toBe(true);

      reportServerError(
        new Error('No se pudo guardar a Juan Pérez, doc 12345678'),
        {
          requestId: 'req-dx087-0001',
          tenantId: '6f0c1a2b-0000-4000-8000-000000000001',
          route: '/api/v1/patients/:id',
          method: 'PATCH',
          status: 500,
        },
      );
      await closeErrorReporting();

      const [event] = capture.events();
      expect(event).toMatchObject({
        release: 'abc1234',
        environment: 'test',
        tags: {
          request_id: 'req-dx087-0001',
          tenant_id: '6f0c1a2b-0000-4000-8000-000000000001',
          route: '/api/v1/patients/:id',
          method: 'PATCH',
          status: '500',
          app_role: 'api',
        },
      });
      const text = capture.raw.join('\n');
      expect(text).not.toContain('Juan');
      expect(text).not.toContain('12345678');
      const exception = (
        event.exception as { values: { type: string; value?: string }[] }
      ).values[0];
      expect(exception.type).toBe('Error');
      expect(exception.value).toBeUndefined();
    });

    it('un mensaje de varias líneas con «at …» no llega ni al valor ni a los marcos, tampoco en la causa (revisión de seguridad)', async () => {
      const capture = captureTransport();
      await initErrorReporting(
        { dsn: TEST_DSN, environment: 'test', appRole: 'api' },
        { transport: capture.transport },
      );
      const cause = new Error(
        'Invalid `prisma.patient.update()` invocation:\n    at Juan Pérez (V-12345678)\n  at Maria.Gomez (/tmp/04145551234:1:2)',
      );
      const error = new Error(
        'No se pudo guardar:\n    at Juan Pérez (V-12345678)\n    at Ana Lopez (ana@correo.com)',
        { cause },
      );
      reportServerError(error, { status: 500, requestId: 'req-dx087-0002' });
      await closeErrorReporting();

      const text = capture.raw.join('\n');
      for (const leaked of [
        'Juan',
        'Pérez',
        '12345678',
        'Maria',
        'Gomez',
        '04145551234',
        'Ana Lopez',
        'ana@correo.com',
        'prisma.patient',
      ]) {
        expect({ leaked, found: text.includes(leaked) }).toEqual({
          leaked,
          found: false,
        });
      }
      const [event] = capture.events();
      const values = (
        event.exception as {
          values: {
            type: string;
            value?: string;
            stacktrace?: { frames?: { filename?: string }[] };
          }[];
        }
      ).values;
      // La causa también sale (linkedErrors), sin mensaje.
      expect(values).toHaveLength(2);
      for (const value of values) {
        expect(value.type).toBe('Error');
        expect(value.value).toBeUndefined();
        for (const frame of value.stacktrace?.frames ?? []) {
          expect(frame.filename).toMatch(/^(\/|node:)/);
        }
      }
      // Los marcos reales del test sí llegan.
      expect(text).toContain('error-reporter.spec');
    });

    it('un aviso de operación agrupa por evento y lleva sus campos técnicos', async () => {
      const capture = captureTransport();
      await initErrorReporting(
        { dsn: TEST_DSN, environment: 'test', appRole: 'worker' },
        { transport: capture.transport },
      );
      reportAlert('domains.disabled', {
        tenantId: '6f0c1a2b-0000-4000-8000-000000000001',
        failedChecks: 3,
      });
      await closeErrorReporting();

      const [event] = capture.events();
      expect(event).toMatchObject({
        level: 'warning',
        message: 'domains.disabled',
        fingerprint: ['domains.disabled'],
        tags: {
          event: 'domains.disabled',
          tenant_id: '6f0c1a2b-0000-4000-8000-000000000001',
          app_role: 'worker',
        },
        contexts: { alert: { failedChecks: 3 } },
      });
    });
  });
});
