import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  translateFrameworkMessage,
  translateHttpishMessage,
} from '../http/framework-messages';
import { PrismaExceptionFilter } from '../prisma/prisma-exception.filter';
import { AppLogger } from './app-logger';
import { reportServerError } from './error-reporting/error-reporter';
import { currentRequestId } from './request-context';
import { stackWithoutMessage } from './safe-stack';
import {
  STORAGE_RETRY_AFTER_SECONDS,
  StorageUnavailableError,
} from '../storage/storage-errors';
import {
  ObservedRequest,
  routeTemplate,
} from './request-observability.middleware';

interface FilterResponse {
  headersSent: boolean;
  end(): unknown;
  setHeader(name: string, value: string): unknown;
  status(code: number): { json(body: unknown): unknown };
}

/** Errores de `http-errors` (body-parser: 400 JSON inválido, 413...). */
interface HttpishError {
  statusCode: number;
  message: string;
}

const INTERNAL_ERROR = {
  statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
  error: 'Internal Server Error',
  message: 'Ocurrió un error procesando la solicitud.',
};

function isHttpishError(value: unknown): value is HttpishError {
  if (!(value instanceof Error)) return false;
  const { statusCode } = value as Partial<HttpishError>;
  return (
    typeof statusCode === 'number' && statusCode >= 400 && statusCode < 600
  );
}

/**
 * Filtro global de la API (DX-023), instalado por applyObservability:
 *
 * - 4xx: misma respuesta que el filtro por defecto de Nest; no es un error
 *   del servidor y no se registra como tal.
 * - 5xx lanzado a propósito (HttpException, p. ej. el 503 de la readiness o
 *   el de un almacén de ficheros que no responde, DX-259, con `Retry-After`):
 *   UNA línea `warn` sin stack (es un estado previsto, no un fallo del
 *   código), con el tipo de su `cause` si la trae.
 * - Error no controlado: 500 genérico y una línea `error` con el request id,
 *   el método, la ruta plantilla (nunca la URL, la query ni el cuerpo), el
 *   tipo del error y los marcos del stack, SIN su mensaje: el de Prisma
 *   (ValidationError, RustPanic, Initialization...) lleva los argumentos de
 *   la query y uno propio puede llevar lo que el código interpoló. Para
 *   diagnosticarlo bastan el tipo, el marco que lo lanzó y el request id.
 * - La respuesta de un 5xx solo añade el `requestId`, para que soporte lo
 *   encuentre en el log; el stack y el mensaje interno nunca salen.
 * - DX-111: los mensajes que genera el framework en inglés («Validation
 *   failed (uuid is expected)», «Forbidden resource», «Cannot GET /x», el
 *   nombre del status) salen en español (`shared/http/framework-messages.ts`).
 *   Los del parser del cuerpo nunca salen tal cual: son inglés técnico y
 *   pueden citar el cuerpo.
 * - DX-087: el error no controlado (y el 500 de Prisma) también va al
 *   servicio de errores (`error-reporting/`, apagado sin `SENTRY_DSN`), con
 *   el request id, el tenant id y la ruta plantilla; nunca un 4xx ni un 5xx
 *   previsto.
 * - Prisma Known/Unknown: lo resuelve PrismaExceptionFilter (409/400 o un 500
 *   con el mensaje sin el DETAIL de Postgres), que también añade el request
 *   id a sus 500.
 */
@Catch()
export class AppExceptionFilter implements ExceptionFilter {
  constructor(
    private readonly logger: AppLogger,
    private readonly prismaFilter = new PrismaExceptionFilter(),
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    if (
      exception instanceof Prisma.PrismaClientKnownRequestError ||
      exception instanceof Prisma.PrismaClientUnknownRequestError
    ) {
      this.prismaFilter.catch(exception, host);
      return;
    }

    const http = host.switchToHttp();
    const req = http.getRequest<ObservedRequest>();
    const res = http.getResponse<FilterResponse>();
    const { status, body } = this.toResponse(exception);

    if (status >= 500) {
      this.logServerError(exception, req, status);
      const requestId = currentRequestId();
      if (requestId && body !== null && typeof body === 'object') {
        Object.assign(body, { requestId });
      }
    }
    if (res.headersSent) {
      // La respuesta ya salió a medias: no se puede reescribir, pero se
      // cierra para que el cliente no quede esperando.
      res.end();
      return;
    }
    if (exception instanceof StorageUnavailableError) {
      // DX-259: el almacén no respondió; el cliente puede reintentar.
      res.setHeader('Retry-After', String(STORAGE_RETRY_AFTER_SECONDS));
    }
    res.status(status).json(body);
  }

  private toResponse(exception: unknown): { status: number; body: object } {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      // Copia: el requestId no debe quedar pegado a la excepción.
      const body: Record<string, unknown> =
        typeof response === 'string'
          ? { statusCode: status, message: response }
          : { ...response };
      const translated =
        typeof body.message === 'string'
          ? translateFrameworkMessage(status, body.message)
          : undefined;
      if (translated) {
        body.message = translated.message;
        if (translated.code && body.code === undefined) {
          body.code = translated.code;
        }
      }
      return { status, body };
    }
    if (isHttpishError(exception) && exception.statusCode < 500) {
      return {
        status: exception.statusCode,
        body: {
          statusCode: exception.statusCode,
          message: translateHttpishMessage(
            exception.statusCode,
            exception.message,
          ),
        },
      };
    }
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: { ...INTERNAL_ERROR },
    };
  }

  private logServerError(
    exception: unknown,
    req: ObservedRequest,
    status: number,
  ): void {
    const route = routeTemplate(req);
    const msg = `${req.method} ${route ?? '-'} ${status}`;
    const fields = { method: req.method, route, status };
    if (exception instanceof HttpException) {
      const cause = exception.cause;
      this.logger.entry('warn', 'ExceptionFilter', msg, {
        ...fields,
        error: exception.name,
        ...(cause instanceof Error ? { cause: cause.name } : {}),
      });
      return;
    }
    const error = exception instanceof Error ? exception : undefined;
    this.logger.entry(
      'error',
      'ExceptionFilter',
      msg,
      { ...fields, error: error?.name ?? 'NonError' },
      error ? stackWithoutMessage(error) : undefined,
    );
    // DX-087: solo el error no controlado va al servicio de errores (sin
    // DSN no hace nada); el mensaje lo quita su scrubber, como aquí el log.
    reportServerError(exception, {
      requestId: currentRequestId(),
      tenantId: req.tenantHost?.tenantId ?? null,
      route,
      method: req.method,
      status,
    });
  }
}
