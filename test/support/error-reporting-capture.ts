import { createTransport } from '@sentry/node';
import type { NodeOptions } from '@sentry/node';

/**
 * DX-087: transporte falso del servicio de errores. En vez de mandar el
 * sobre (envelope) por HTTP, lo guarda en memoria para que los tests lean
 * exactamente lo que habría salido del proceso, ya pasado por `beforeSend`.
 * Nunca se habla con un servicio real: el DSN de prueba apunta a un puerto
 * cerrado de 127.0.0.1 y no se usa.
 */
export const TEST_DSN = 'http://publickey@127.0.0.1:9/42';

export interface CapturedItem {
  type: string;
  payload: Record<string, unknown>;
}

export interface CaptureTransport {
  transport: NonNullable<NodeOptions['transport']>;
  /** El texto crudo de cada sobre enviado. */
  raw: string[];
  /** Los eventos (`type: event`) de todos los sobres. */
  events(): Record<string, unknown>[];
}

function parseEnvelope(raw: string): CapturedItem[] {
  const lines = raw.split('\n').filter((line) => line.length > 0);
  const items: CapturedItem[] = [];
  // Línea 0: cabecera del sobre; después, pares cabecera de ítem + carga.
  for (let i = 1; i + 1 < lines.length; i += 2) {
    const header = JSON.parse(lines[i]) as { type: string };
    items.push({
      type: header.type,
      payload: JSON.parse(lines[i + 1]) as Record<string, unknown>,
    });
  }
  return items;
}

export function captureTransport(): CaptureTransport {
  const raw: string[] = [];
  return {
    raw,
    transport: (options) =>
      createTransport(options, (request) => {
        raw.push(
          typeof request.body === 'string'
            ? request.body
            : Buffer.from(request.body).toString('utf8'),
        );
        return Promise.resolve({ statusCode: 200 });
      }),
    events: () =>
      raw
        .flatMap(parseEnvelope)
        .filter((item) => item.type === 'event')
        .map((item) => item.payload),
  };
}
