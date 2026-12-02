import type { NodeOptions } from '@sentry/node';
import { reportableError } from '../safe-stack';
import { scrubBreadcrumb, scrubEvent } from './scrub-event';

/**
 * Servicio de errores de la API (DX-087, OPS-010) con el SDK de Sentry. Habla
 * el protocolo de Sentry, así que sirve igual para Sentry SaaS o GlitchTip
 * autoalojado: solo cambia el DSN (`SENTRY_DSN`).
 *
 * - **Sin DSN, apagado del todo:** ni se carga el SDK (import dinámico), ni se
 *   inicializa, ni se envía nada; `reportServerError` y `reportAlert` no hacen
 *   nada.
 * - **Qué se captura:** los 500 no controlados (filtro global y el de Prisma),
 *   nunca los 4xx ni los 5xx previstos (503 de la readiness, almacén caído,
 *   tiempo agotado), y avisos de operación (`reportAlert`: worker, dominios).
 * - **Sin integraciones automáticas** (`defaultIntegrations: false`, sin
 *   OpenTelemetry ni trazas): no se instrumenta HTTP ni Prisma, no hay migas
 *   de consola y nada añade la petición al evento. Lo que sale es lo que arma
 *   este fichero, y aun así pasa por el scrubber (`scrub-event.ts`).
 * - **Etiquetas:** request id, tenant id (nunca el nombre ni el subdominio),
 *   ruta plantilla, método, status, papel del proceso (`APP_ROLE`) y la
 *   release (`APP_VERSION`, el SHA corto de la imagen).
 */

type SentryModule = typeof import('@sentry/node');

export interface ErrorReportingConfig {
  dsn: string;
  environment: string;
  release?: string;
  appRole: string;
}

let sentry: SentryModule | null = null;

/** Problemas de configuración, para `validateEnv` (nunca con el valor). */
export function errorReportingProblems(
  get: (key: string) => string | undefined,
): string[] {
  const dsn = get('SENTRY_DSN')?.trim();
  if (!dsn) return [];
  if (!isValidDsn(dsn)) {
    return [
      'SENTRY_DSN no es un DSN válido (https://<clave pública>@<host>/<id del proyecto>).',
    ];
  }
  const environment = get('SENTRY_ENVIRONMENT')?.trim();
  if (
    environment !== undefined &&
    !/^[A-Za-z0-9._-]{1,64}$/.test(environment)
  ) {
    return [
      'SENTRY_ENVIRONMENT debe tener de 1 a 64 caracteres entre letras, dígitos y . _ -.',
    ];
  }
  return [];
}

export function isValidDsn(dsn: string): boolean {
  try {
    const url = new URL(dsn);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.username.length > 0 &&
      /\/\d+$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/** La configuración del entorno, o `null` sin `SENTRY_DSN` (apagado). */
export function loadErrorReportingConfig(
  get: (key: string) => string | undefined,
): ErrorReportingConfig | null {
  const dsn = get('SENTRY_DSN')?.trim();
  if (!dsn) return null;
  const release = get('APP_VERSION')?.trim();
  return {
    dsn,
    environment:
      get('SENTRY_ENVIRONMENT')?.trim() || get('NODE_ENV') || 'development',
    release: release || undefined,
    appRole: get('APP_ROLE')?.trim() || 'api',
  };
}

export interface InitErrorReportingOptions {
  /** Solo los tests: un transporte que captura el sobre en memoria. */
  transport?: NodeOptions['transport'];
}

/**
 * Arranca el SDK si hay configuración. Devuelve si quedó encendido. Sin
 * configuración no importa siquiera `@sentry/node`.
 */
export function initErrorReporting(
  config: ErrorReportingConfig | null,
  options: InitErrorReportingOptions = {},
): Promise<boolean> {
  if (!config) return Promise.resolve(false);
  // `require` y no `import()`: con module nodenext el import dinámico queda
  // nativo y Jest (CommonJS) no lo carga. Solo aquí se carga el SDK.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Sentry = require('@sentry/node') as SentryModule;
  Sentry.init({
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    sendDefaultPii: false,
    defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration()],
    skipOpenTelemetrySetup: true,
    maxBreadcrumbs: 20,
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: (crumb) => scrubBreadcrumb(crumb),
    initialScope: { tags: { app_role: config.appRole } },
    ...(options.transport ? { transport: options.transport } : {}),
  });
  sentry = Sentry;
  return Promise.resolve(true);
}

export function isErrorReportingEnabled(): boolean {
  return sentry !== null;
}

/** Envía lo pendiente sin apagar el SDK (tests). */
export async function flushErrorReporting(timeoutMs = 2000): Promise<void> {
  if (sentry) await sentry.flush(timeoutMs);
}

/** Envía lo pendiente y apaga el SDK (apagado ordenado y tests). */
export async function closeErrorReporting(timeoutMs = 2000): Promise<void> {
  const current = sentry;
  sentry = null;
  if (current) await current.close(timeoutMs);
}

export interface ServerErrorContext {
  requestId?: string;
  tenantId?: string | null;
  route?: string | null;
  method?: string;
  status: number;
}

/** Un 500 no controlado de la API. No hace nada sin DSN. */
export function reportServerError(
  error: unknown,
  context: ServerErrorContext,
): void {
  const Sentry = sentry;
  if (!Sentry) return;
  Sentry.withScope((scope) => {
    scope.setTags({
      status: String(context.status),
      ...(context.requestId ? { request_id: context.requestId } : {}),
      ...(context.tenantId ? { tenant_id: context.tenantId } : {}),
      ...(context.route ? { route: context.route } : {}),
      ...(context.method ? { method: context.method } : {}),
    });
    if (context.route)
      scope.setTransactionName(
        `${context.method ?? ''} ${context.route}`.trim(),
      );
    // Una copia sin el mensaje ni sus líneas (tampoco en `cause`): una línea
    // del mensaje que empiece por «at» la leería el SDK como un marco.
    Sentry.captureException(reportableError(error));
  });
}

/**
 * Aviso de operación (worker parado, cola atrasada, dominio desactivado...):
 * un mensaje por `event` (la huella agrupa todas las repeticiones en una sola
 * incidencia) con campos técnicos. No hace nada sin DSN.
 */
export function reportAlert(
  event: string,
  fields: Record<string, unknown> = {},
  level: 'warning' | 'error' = 'warning',
): void {
  const Sentry = sentry;
  if (!Sentry) return;
  Sentry.withScope((scope) => {
    scope.setLevel(level);
    scope.setFingerprint([event]);
    scope.setTag('event', event);
    const tenantId = fields.tenantId;
    if (typeof tenantId === 'string') scope.setTag('tenant_id', tenantId);
    scope.setContext('alert', fields);
    Sentry.captureMessage(event);
  });
}
