import type { Breadcrumb, ErrorEvent } from '@sentry/node';
import { REDACTED, SENSITIVE_KEY } from '../redact';

/**
 * Scrubber del servicio de errores (DX-087): `beforeSend` y
 * `beforeBreadcrumb` de la API. Es la última barrera antes de que un evento
 * salga del proceso; la primera es que la API solo captura lo que ella misma
 * arma (tipo del error, stack, ruta plantilla y etiquetas técnicas).
 *
 * Quita, pase lo que pase:
 * - de la petición: el cuerpo, la query string, las cookies y TODAS las
 *   cabeceras (Authorization, Cookie y cualquiera con token); de la URL queda
 *   solo la ruta, con los ids sustituidos por plantillas (`:id`) y sin host
 *   (el subdominio identifica a la clínica);
 * - del usuario: todo salvo el id;
 * - el mensaje de las excepciones (como el log, DX-023: el de Prisma
 *   reproduce la query con sus argumentos y uno propio puede llevar lo que el
 *   código interpoló); quedan el tipo y los marcos del stack, sin variables
 *   locales ni líneas de código, y solo los marcos con ruta real, línea y
 *   columna (una línea del mensaje que empiece por «at» no pasa), con
 *   función, módulo y fichero redactados;
 * - de `extra` y de los contextos propios: cualquier clave de la lista del
 *   log (DX-023: contraseñas, tokens, secretos, nº de afiliado, triaje) o de
 *   un dato del paciente (nombres, documento, teléfono, email, nacimiento,
 *   direcciones, notas clínicas...);
 * - en los textos que quedan (mensaje de un aviso, migas): emails, UUID y
 *   números largos (documentos, teléfonos).
 *
 * Las etiquetas van por lista cerrada (`ALLOWED_TAGS`).
 */

/** Claves de un dato del paciente (o de cualquier persona) en `extra`/contextos. */
export const PATIENT_KEY =
  /patient|person|guardian|responsible|name|document|doc[-_]?(number|type)|national[-_]?id|id[-_]?number|passport|phone|mobile|whats|e[-_]?mail|birth|dob|^age$|sex|gender|address|street|city|zip|postal|note|diagnos|allerg|medic|clinic(al)?[-_]?(entry|record|history)|symptom|observ|comment|reason|signature|anamnesis|treatment|tooth|body|query|cookie|header|payload|^ip$|ip[-_]?address|client[-_]?ip/i;

/** Las únicas etiquetas que salen (las pone reportServerError / reportAlert). */
export const ALLOWED_TAGS = new Set([
  'request_id',
  'tenant_id',
  'route',
  'method',
  'status',
  'event',
  'app_role',
  'error_type',
]);

/** Contextos estándar del SDK, sin datos de personas. */
const SAFE_CONTEXTS = new Set([
  'app',
  'cloud_resource',
  'culture',
  'device',
  'os',
  'runtime',
  'trace',
]);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EMAIL = /[^\s@/:?#]+@[^\s@/:?#]+\.[^\s@/:?#]+/g;
/** 5+ dígitos seguidos, con separadores habituales (documentos, teléfonos). */
const LONG_NUMBER = /\+?\d(?:[\d .-]{3,}\d)/g;

/** Emails, UUID y números largos fuera de un texto libre. */
export function redactText(text: string): string {
  return text
    .replace(EMAIL, '[email]')
    .replace(UUID, ':id')
    .replace(LONG_NUMBER, (match) =>
      match.replace(/\D/g, '').length >= 5 ? '[number]' : match,
    );
}

const ID_SEGMENT =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+|[A-Za-z0-9_-]{20,})$/i;

/**
 * Ruta plantilla de una URL: sin origen, query ni fragmento, y cada segmento
 * que parece un id (UUID, número, token largo) como `:id`; un segmento con
 * un email o un número largo también. `null` si no hay URL.
 */
export function templateUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  let path: string;
  try {
    path = new URL(raw, 'http://x.invalid').pathname;
  } catch {
    return undefined;
  }
  return path
    .split('/')
    .map((segment) => {
      if (segment === '') return segment;
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        return ':id';
      }
      if (ID_SEGMENT.test(decoded)) return ':id';
      return redactText(decoded) === decoded ? segment : ':id';
    })
    .join('/');
}

function isPersonalKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || PATIENT_KEY.test(key);
}

/** Copia sin las claves personales o sensibles, con los textos redactados. */
export function scrubValue(value: unknown, seen: object[] = []): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.includes(value)) return '[Circular]';
  seen.push(value);
  let out: unknown;
  if (Array.isArray(value)) {
    out = value.map((item) => scrubValue(item, seen));
  } else {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      copy[key] = isPersonalKey(key) ? REDACTED : scrubValue(item, seen);
    }
    out = copy;
  }
  seen.pop();
  return out;
}

function scrubRecord(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!value) return undefined;
  return scrubValue(value) as Record<string, unknown>;
}

type Frame = NonNullable<
  NonNullable<
    NonNullable<
      NonNullable<ErrorEvent['exception']>['values']
    >[number]['stacktrace']
  >['frames']
>[number];

/** Ruta de un fichero real: absoluta, `node:`, `file://`, `webpack` o `app:///`. */
const REAL_FILENAME = /^(?:\/|node:|file:\/\/|webpack|app:\/\/\/|[A-Za-z]:\\)/;

/**
 * Defensa extra (DX-087): un marco que el SDK sacó de una línea del mensaje
 * («at Juan Pérez (V-12345678)») no tiene ruta real ni línea y columna; se
 * descarta.
 */
function isRealFrame(frame: Frame): boolean {
  return (
    typeof frame.filename === 'string' &&
    REAL_FILENAME.test(frame.filename) &&
    typeof frame.lineno === 'number' &&
    typeof frame.colno === 'number'
  );
}

function redactOptional(text: string | undefined): string | undefined {
  return text === undefined ? undefined : redactText(text);
}

/** `beforeSend`: el evento sin datos personales ni de la petición. */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  const out: ErrorEvent = { ...event };

  if (out.request) {
    // Solo el método y la ruta plantilla: ni cuerpo, ni query, ni cookies,
    // ni cabeceras, ni el host.
    out.request = {
      method: out.request.method,
      url: templateUrl(out.request.url),
    };
  }
  if (out.user) {
    out.user = out.user.id !== undefined ? { id: out.user.id } : undefined;
    if (!out.user) delete out.user;
  }
  if (out.transaction) out.transaction = templateUrl(out.transaction);
  if (out.message) out.message = redactText(out.message);
  if (out.logentry) {
    out.logentry = {
      message:
        out.logentry.message !== undefined
          ? redactText(out.logentry.message)
          : undefined,
    };
  }
  if (out.exception?.values) {
    out.exception = {
      ...out.exception,
      values: out.exception.values.map((value) => ({
        type: value.type,
        mechanism: value.mechanism
          ? { type: value.mechanism.type, handled: value.mechanism.handled }
          : undefined,
        stacktrace: value.stacktrace
          ? {
              frames: value.stacktrace.frames
                ?.filter(isRealFrame)
                .map((frame) => ({
                  filename: redactOptional(frame.filename),
                  module: redactOptional(frame.module),
                  function: redactOptional(frame.function),
                  lineno: frame.lineno,
                  colno: frame.colno,
                  in_app: frame.in_app,
                })),
            }
          : undefined,
      })),
    };
  }
  if (out.tags) {
    out.tags = Object.fromEntries(
      Object.entries(out.tags).filter(([key]) => ALLOWED_TAGS.has(key)),
    );
  }
  out.extra = scrubRecord(out.extra);
  if (out.contexts) {
    out.contexts = Object.fromEntries(
      Object.entries(out.contexts)
        .filter(([key]) => SAFE_CONTEXTS.has(key) || key === 'alert')
        .map(([key, ctx]) => [
          key,
          key === 'alert' ? (scrubRecord(ctx) ?? {}) : ctx,
        ]),
    );
  }
  if (out.breadcrumbs) {
    out.breadcrumbs = out.breadcrumbs
      .map((crumb) => scrubBreadcrumb(crumb))
      .filter((crumb): crumb is Breadcrumb => crumb !== null);
  }
  return out;
}

/**
 * `beforeBreadcrumb`: las migas de consola se descartan (un `console.log`
 * puede llevar cualquier cosa); las demás pierden sus datos salvo el método,
 * la URL plantilla y el status.
 */
export function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb | null {
  if (crumb.category === 'console') return null;
  const data = crumb.data ?? {};
  const kept: Record<string, unknown> = {};
  if (typeof data.method === 'string') kept.method = data.method;
  if (typeof data.status_code === 'number') kept.status_code = data.status_code;
  const url = templateUrl(data.url);
  if (url) kept.url = url;
  const from = templateUrl(data.from);
  if (from) kept.from = from;
  const to = templateUrl(data.to);
  if (to) kept.to = to;
  return {
    type: crumb.type,
    category: crumb.category,
    level: crumb.level,
    timestamp: crumb.timestamp,
    message:
      crumb.message !== undefined ? redactText(crumb.message) : undefined,
    ...(Object.keys(kept).length > 0 ? { data: kept } : {}),
  };
}
