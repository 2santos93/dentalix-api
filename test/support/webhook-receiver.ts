import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer, type RequestOptions } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebhookNetwork } from '../../src/modules/public-api/infrastructure/webhook-sender';

export const RECEIVER_HOST = 'hooks.example.com';

export interface ReceivedWebhook {
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

/**
 * DX-578: un receptor HTTPS de verdad en 127.0.0.1, con un certificado propio
 * para `hooks.example.com` creado al vuelo (nada de claves en el repo).
 */
export async function startWebhookReceiver() {
  const dir = mkdtempSync(join(tmpdir(), 'dx578-'));
  const keyFile = join(dir, 'key.pem');
  const certFile = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-nodes', '-days', '2'],
      ...['-newkey', 'rsa:2048', '-keyout', keyFile, '-out', certFile],
      ...['-subj', `/CN=${RECEIVER_HOST}`],
      ...['-addext', `subjectAltName=DNS:${RECEIVER_HOST}`],
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certFile);
  const received: ReceivedWebhook[] = [];
  const state = { status: 200 };
  const server = createServer(
    { key: readFileSync(keyFile), cert },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          path: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(state.status, { Location: 'https://169.254.169.254/' });
        res.end('gracias');
      });
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  rmSync(dir, { recursive: true, force: true });
  return {
    received,
    state,
    cert,
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
export type WebhookReceiver = Awaited<ReturnType<typeof startWebhookReceiver>>;

/**
 * La red de las pruebas: `hooks.example.com` es el receptor local. Con
 * `trusted = false` se aplica la regla REAL y 127.0.0.1 queda rechazada.
 */
export class TestWebhookNetwork extends WebhookNetwork {
  trusted = true;

  constructor(private readonly receiver: WebhookReceiver) {
    super();
  }

  override resolve(): Promise<string[]> {
    return Promise.resolve(['127.0.0.1']);
  }

  override isAllowed(address: string): boolean {
    return this.trusted || super.isAllowed(address);
  }

  override connectionOptions(): RequestOptions {
    return { port: this.receiver.port, ca: this.receiver.cert };
  }
}
