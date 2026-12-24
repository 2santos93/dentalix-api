import { Injectable } from '@nestjs/common';
import { lookup } from 'node:dns/promises';
import { request, type RequestOptions } from 'node:https';
import { isPublicAddress, webhookUrlProblem } from '../domain/webhook-target';

export const WEBHOOK_TIMEOUT_MS = 10_000;

export interface WebhookRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
}

export interface WebhookResult {
  /** Código HTTP, o null si no hubo respuesta. */
  status: number | null;
  /** Código corto si no hubo respuesta; nunca el mensaje. */
  errorCode: string | null;
  durationMs: number;
}

/** La red, aparte para que las pruebas la sustituyan (`overrideProvider`). */
@Injectable()
export class WebhookNetwork {
  async resolve(hostname: string): Promise<string[]> {
    const found = await lookup(hostname, { all: true, verbatim: true });
    return found.map((entry) => entry.address);
  }

  isAllowed(address: string): boolean {
    return isPublicAddress(address);
  }

  /** Opciones extra de la conexión TLS. */
  connectionOptions(): RequestOptions {
    return {};
  }

  /** El motivo por el que una URL no sirve, o null. */
  urlProblem(url: string): string | null {
    return webhookUrlProblem(url);
  }
}

class SendError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * DX-578: manda un aviso. Contra SSRF, en CADA intento se resuelve el nombre,
 * se rechaza si alguna dirección no es de Internet y se conecta a una de las
 * YA comprobadas (no se vuelve a resolver: el DNS podría cambiar en medio);
 * el certificado se valida contra el nombre. No sigue redirecciones ni lee la
 * respuesta: solo cuenta el código.
 */
@Injectable()
export class WebhookSender {
  constructor(private readonly network: WebhookNetwork) {}

  async send(input: WebhookRequest): Promise<WebhookResult> {
    const startedAt = performance.now();
    const signal = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS);
    let status: number | null = null;
    let errorCode: string | null = null;
    try {
      status = await Promise.race([
        this.post(input, signal),
        new Promise<never>((_, reject) =>
          signal.addEventListener(
            'abort',
            () => reject(new SendError('TIMEOUT')),
            { once: true },
          ),
        ),
      ]);
    } catch (error) {
      errorCode = signal.aborted ? 'TIMEOUT' : safeCode(error);
    }
    return {
      status,
      errorCode,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  private async post(
    { url: raw, body, headers }: WebhookRequest,
    signal: AbortSignal,
  ): Promise<number> {
    if (this.network.urlProblem(raw)) throw new SendError('URL_NOT_ALLOWED');
    const url = new URL(raw);
    const addresses = await this.network.resolve(url.hostname);
    if (
      addresses.length === 0 ||
      !addresses.every((address) => this.network.isAllowed(address))
    ) {
      throw new SendError('ADDRESS_NOT_ALLOWED');
    }
    const address = addresses[0];
    const family = address.includes(':') ? 6 : 4;
    return new Promise<number>((resolve, reject) => {
      const req = request(
        url,
        {
          method: 'POST',
          agent: false,
          signal,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'User-Agent': 'Dentalix-Webhooks/1',
            ...headers,
          },
          lookup: (_host, options, callback) => {
            if (options.all) callback(null, [{ address, family }]);
            else callback(null, address, family);
          },
          ...this.network.connectionOptions(),
        },
        (res) => {
          resolve(res.statusCode ?? 0);
          // El cuerpo no interesa, y uno enorme no debe entrar en memoria.
          res.on('error', () => undefined);
          res.destroy();
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }
}

function safeCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,60}$/.test(code)
    ? code
    : 'NETWORK_ERROR';
}
