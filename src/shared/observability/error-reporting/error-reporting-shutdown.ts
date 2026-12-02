import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { closeErrorReporting } from './error-reporter';

/**
 * DX-087: al cerrar la app (SIGTERM en la API o en el worker), manda lo que
 * quede en la cola del SDK con un tope de 2 s. Sin DSN no hace nada.
 */
@Injectable()
export class ErrorReportingShutdown implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await closeErrorReporting(2000);
  }
}
