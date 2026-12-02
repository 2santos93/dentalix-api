import type { ErrorEvent } from '@sentry/node';
import { REDACTED } from '../redact';
import {
  redactText,
  scrubBreadcrumb,
  scrubEvent,
  templateUrl,
} from './scrub-event';

const PATIENT_ID = '0b6f3c1e-2d4a-4f5b-9c8d-7e6f5a4b3c2d';

/** Un evento con todo lo que NO puede salir de la API (DX-087). */
function dirtyEvent(): ErrorEvent {
  return {
    type: undefined,
    message: 'Fallo con maria.lopez@correo.com y el 0414-555-1234',
    request: {
      method: 'POST',
      url: `https://clinica-sonrisa.dentalix.app/api/v1/patients/${PATIENT_ID}/notes?query=Juan%20P%C3%A9rez&doc=12345678`,
      query_string: 'query=Juan%20P%C3%A9rez&doc=12345678',
      data: {
        firstName: 'Juan',
        lastName: 'Pérez',
        documentNumber: 'V-12345678',
      },
      cookies: { dx_refresh: 'secreto' },
      headers: {
        Authorization: 'Bearer eyJ.secreto.firma',
        Cookie: 'dx_refresh=secreto',
        'X-Api-Token': 'tok',
        'User-Agent': 'Mozilla',
      },
      env: { REMOTE_ADDR: '10.0.0.1' },
    },
    user: {
      id: 'user-1',
      email: 'doctora@clinica.com',
      username: 'Dra. Ana Gómez',
      ip_address: '190.1.2.3',
    },
    exception: {
      values: [
        {
          type: 'PrismaClientValidationError',
          value: 'Argument `firstName`: "Juan" … documentNumber "V-12345678"',
          mechanism: { type: 'generic', handled: true, data: { x: 'y' } },
          stacktrace: {
            frames: [
              {
                filename: '/app/dist/patients.js',
                function: 'save',
                lineno: 10,
                colno: 3,
                in_app: true,
                vars: { patient: { firstName: 'Juan' } },
                context_line: 'const name = "Juan Pérez";',
                pre_context: ['// Juan'],
              },
            ],
          },
        },
      ],
    },
    tags: {
      request_id: 'req-1',
      tenant_id: 'tenant-1',
      clinic_name: 'Clínica Sonrisa',
    },
    extra: {
      patient: {
        firstName: 'Juan',
        phone: '+58 414 5551234',
        birthDate: '1990-01-01',
        address: 'Av. Libertador',
      },
      clinicalNotes: 'Dolor en la pieza 36',
      attempts: 3,
      refreshToken: 'r',
      detail: 'Paciente con cédula 12345678',
    },
    contexts: {
      runtime: { name: 'node', version: 'v24.1.0' },
      patient: { firstName: 'Juan' },
      alert: { lagMs: 1200, email: 'x@y.com' },
    },
    breadcrumbs: [
      { category: 'console', message: 'paciente Juan Pérez' },
      {
        category: 'http',
        type: 'http',
        data: {
          method: 'GET',
          url: `/api/v1/patients?query=Juan&documentNumber=12345678`,
          status_code: 500,
          request_body: { firstName: 'Juan' },
        },
      },
    ],
  };
}

describe('scrubEvent (DX-087)', () => {
  it('no deja ningún dato del paciente, de la petición ni credenciales', () => {
    const out = scrubEvent(dirtyEvent());
    const text = JSON.stringify(out);
    for (const leaked of [
      'Juan',
      'Pérez',
      '12345678',
      'maria.lopez',
      '0414',
      '5551234',
      'doctora@',
      'Gómez',
      '190.1.2.3',
      'secreto',
      'eyJ',
      'tok"',
      '1990-01-01',
      'Libertador',
      'pieza 36',
      'clinica-sonrisa',
      'Sonrisa',
      PATIENT_ID,
    ]) {
      expect({ leaked, found: text.includes(leaked) }).toEqual({
        leaked,
        found: false,
      });
    }
  });

  it('la petición queda en método y ruta plantilla, sin cuerpo, query, cookies ni cabeceras', () => {
    expect(scrubEvent(dirtyEvent()).request).toEqual({
      method: 'POST',
      url: '/api/v1/patients/:id/notes',
    });
  });

  it('del usuario solo queda el id', () => {
    expect(scrubEvent(dirtyEvent()).user).toEqual({ id: 'user-1' });
    const noId = scrubEvent({ ...dirtyEvent(), user: { email: 'a@b.com' } });
    expect(noId.user).toBeUndefined();
  });

  it('la excepción conserva tipo y marcos, sin mensaje, variables ni código', () => {
    const [value] = scrubEvent(dirtyEvent()).exception!.values!;
    expect(value).toEqual({
      type: 'PrismaClientValidationError',
      mechanism: { type: 'generic', handled: true },
      stacktrace: {
        frames: [
          {
            filename: '/app/dist/patients.js',
            module: undefined,
            function: 'save',
            lineno: 10,
            colno: 3,
            in_app: true,
          },
        ],
      },
    });
  });

  it('descarta los marcos sin ruta real, línea y columna (líneas del mensaje con «at») y redacta los demás', () => {
    const event = dirtyEvent();
    event.exception!.values![0].stacktrace!.frames!.push(
      { function: 'Juan Pérez', filename: 'V-12345678', in_app: true },
      { function: 'Juan', filename: 'V-12345678', lineno: 1, colno: 2 },
      {
        function: 'save',
        module: 'pacientes',
        filename: `/app/dist/${PATIENT_ID}/x.js`,
        lineno: 3,
        colno: 4,
      },
    );
    const frames = scrubEvent(event).exception!.values![0].stacktrace!.frames!;
    expect(frames.map((f) => f.filename)).toEqual([
      '/app/dist/patients.js',
      '/app/dist/:id/x.js',
    ]);
    expect(JSON.stringify(frames)).not.toContain('Juan');
  });

  it('etiquetas por lista cerrada: request id y tenant id sí, nombres no', () => {
    expect(scrubEvent(dirtyEvent()).tags).toEqual({
      request_id: 'req-1',
      tenant_id: 'tenant-1',
    });
  });

  it('extra y contextos: claves personales fuera, contextos propios descartados', () => {
    const out = scrubEvent(dirtyEvent());
    expect(out.extra).toEqual({
      patient: REDACTED,
      clinicalNotes: REDACTED,
      attempts: 3,
      refreshToken: REDACTED,
      detail: 'Paciente con cédula [number]',
    });
    expect(out.contexts).toEqual({
      runtime: { name: 'node', version: 'v24.1.0' },
      alert: { lagMs: 1200, email: REDACTED },
    });
  });

  it('migas: fuera las de consola; las http sin cuerpo ni query', () => {
    expect(scrubEvent(dirtyEvent()).breadcrumbs).toEqual([
      {
        type: 'http',
        category: 'http',
        level: undefined,
        timestamp: undefined,
        message: undefined,
        data: { method: 'GET', status_code: 500, url: '/api/v1/patients' },
      },
    ]);
  });
});

describe('scrubBreadcrumb (DX-087)', () => {
  it('descarta la consola y redacta el mensaje de las demás', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'x' })).toBeNull();
    expect(
      scrubBreadcrumb({
        category: 'navigation',
        data: { from: `/patients/${PATIENT_ID}`, to: '/agenda?d=2026-12-01' },
        message: 'llamada a 04145551234',
      }),
    ).toEqual({
      category: 'navigation',
      type: undefined,
      level: undefined,
      timestamp: undefined,
      message: 'llamada a [number]',
      data: { from: '/patients/:id', to: '/agenda' },
    });
  });
});

describe('templateUrl y redactText', () => {
  it('sustituye ids, tokens, emails y números largos de la ruta y quita host y query', () => {
    expect(
      templateUrl(
        `https://demo.dentalix.app/api/v1/patients/${PATIENT_ID}?q=1#x`,
      ),
    ).toBe('/api/v1/patients/:id');
    expect(templateUrl('/anamnesis/abcdefghijklmnopqrstuvwxyz012345')).toBe(
      '/anamnesis/:id',
    );
    expect(templateUrl('/patients/by-document/V-12345678')).toBe(
      '/patients/by-document/:id',
    );
    expect(templateUrl('/staff/ana%40clinica.com')).toBe('/staff/:id');
    expect(templateUrl('/invoices/42/pdf')).toBe('/invoices/:id/pdf');
    expect(templateUrl(undefined)).toBeUndefined();
  });

  it('redacta emails, UUID y números de 5 o más dígitos, no los cortos', () => {
    expect(
      redactText(
        `a@b.co ${PATIENT_ID} V-12.345.678 +58 414-555-1234 pieza 36 en 2026`,
      ),
    ).toBe('[email] :id V-[number] [number] pieza 36 en 2026');
  });
});
