import { parseRateUsd } from '../domain/whatsapp-cost';

export const WHATSAPP_CONFIG = Symbol('WHATSAPP_CONFIG');

export type WhatsappTransport = 'meta' | 'console' | 'file';
export const WHATSAPP_TRANSPORTS: readonly WhatsappTransport[] = [
  'meta',
  'console',
  'file',
];

export interface WhatsappConfig {
  transport: WhatsappTransport;
  /** Carpeta del adaptador `file` (solo dev y e2e). */
  fileDir: string | null;
  /** Base de la Graph API (sin barra final); tests y proxies la cambian. */
  graphBaseUrl: string;
  /** Tarifa de la plataforma por mensaje utility (USD), o null. */
  platformUtilityRateUsd: number | null;
  /** Intentos del envío de un recordatorio antes de quedar FAILED. */
  maxAttempts: number;
  /** Tiempo máximo de una llamada al proveedor. */
  requestTimeoutMs: number;
}

const DEFAULT_GRAPH = 'https://graph.facebook.com/v21.0';
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_TIMEOUT_MS = 10_000;

function intIn(
  raw: string | undefined,
  min: number,
  max: number,
): number | null {
  const v = raw?.trim();
  if (!v || !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

/**
 * DX-126, a partir del entorno ya validado (whatsappEnvProblems):
 * - `WHATSAPP_TRANSPORT`: `meta` (por defecto en producción) | `console`
 *   (por defecto fuera de producción) | `file` (cada envío en
 *   `WHATSAPP_FILE_DIR`, solo dev y e2e). `meta` solo envía de verdad a las
 *   clínicas con su canal configurado; sin canal, ningún recordatorio sale.
 * - `WHATSAPP_UTILITY_RATE_USD`: tarifa de la plataforma por mensaje.
 * - `WHATSAPP_MAX_ATTEMPTS` (1..10, 3) y `WHATSAPP_TIMEOUT_MS` (10 s).
 * - `WHATSAPP_GRAPH_BASE_URL`: la de Meta con su versión.
 */
export function loadWhatsappConfig(
  get: (key: string) => string | undefined,
): WhatsappConfig {
  const requested = get('WHATSAPP_TRANSPORT')?.trim().toLowerCase();
  const production = get('NODE_ENV') === 'production';
  const transport =
    WHATSAPP_TRANSPORTS.find((t) => t === requested) ??
    (production ? 'meta' : 'console');
  return {
    transport,
    fileDir: get('WHATSAPP_FILE_DIR')?.trim() || null,
    graphBaseUrl: (
      get('WHATSAPP_GRAPH_BASE_URL')?.trim() || DEFAULT_GRAPH
    ).replace(/\/+$/, ''),
    platformUtilityRateUsd: parseRateUsd(get('WHATSAPP_UTILITY_RATE_USD')),
    maxAttempts: intIn(get('WHATSAPP_MAX_ATTEMPTS'), 1, 10) ?? DEFAULT_ATTEMPTS,
    requestTimeoutMs:
      intIn(get('WHATSAPP_TIMEOUT_MS'), 1000, 60_000) ?? DEFAULT_TIMEOUT_MS,
  };
}

/** Problemas del entorno de WhatsApp, en español (validateEnv). */
export function whatsappEnvProblems(
  get: (key: string) => string | undefined,
): string[] {
  const problems: string[] = [];
  const transport = get('WHATSAPP_TRANSPORT')?.trim().toLowerCase();
  const production = get('NODE_ENV') === 'production';
  if (transport && !WHATSAPP_TRANSPORTS.some((t) => t === transport)) {
    problems.push(
      `WHATSAPP_TRANSPORT debe ser uno de: ${WHATSAPP_TRANSPORTS.join(', ')}.`,
    );
  }
  if (transport === 'file' && !get('WHATSAPP_FILE_DIR')?.trim()) {
    problems.push(
      'WHATSAPP_FILE_DIR es obligatoria con WHATSAPP_TRANSPORT="file" (carpeta donde se dejan los mensajes; solo desarrollo y e2e).',
    );
  }
  if (production && transport && transport !== 'meta') {
    problems.push(
      'En producción WHATSAPP_TRANSPORT tiene que ser "meta" (o vacío): con console o file los recordatorios de WhatsApp no llegarían.',
    );
  }
  const rate = get('WHATSAPP_UTILITY_RATE_USD')?.trim();
  if (rate && parseRateUsd(rate) === null) {
    problems.push(
      'WHATSAPP_UTILITY_RATE_USD es la tarifa por mensaje en USD, de 0 a 10 con hasta 4 decimales (p. ej. 0.0080).',
    );
  }
  const attempts = get('WHATSAPP_MAX_ATTEMPTS')?.trim();
  if (attempts && intIn(attempts, 1, 10) === null) {
    problems.push('WHATSAPP_MAX_ATTEMPTS debe ser un entero de 1 a 10.');
  }
  const timeout = get('WHATSAPP_TIMEOUT_MS')?.trim();
  if (timeout && intIn(timeout, 1000, 60_000) === null) {
    problems.push('WHATSAPP_TIMEOUT_MS debe ser un entero de 1000 a 60000.');
  }
  const base = get('WHATSAPP_GRAPH_BASE_URL')?.trim();
  if (base) {
    let ok = false;
    try {
      const url = new URL(base);
      ok =
        url.protocol === 'https:' || (!production && url.protocol === 'http:');
    } catch {
      ok = false;
    }
    if (!ok) {
      problems.push(
        'WHATSAPP_GRAPH_BASE_URL tiene que ser una URL https:// (p. ej. https://graph.facebook.com/v21.0).',
      );
    }
  }
  return problems;
}
