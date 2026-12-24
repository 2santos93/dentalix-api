import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, from, switchMap } from 'rxjs';
import { currentRequestId } from '../../../shared/observability/request-context';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { TenantHostRequest } from '../../../shared/tenancy/tenant-host-request';
import {
  apiKeyHashFromHeader,
  apiKeyStatus,
  type ApiKeyScope,
} from '../domain/api-key';
import {
  PrismaIntegrationsRepository,
  type AuthenticatedApiKey,
} from '../infrastructure/prisma-integrations.repository';

const SCOPE = 'dentalix:api-key-scope';
/** Alcance que pide una ruta pública. Sin él, la ruta no responde a nadie. */
export const RequireScope = (...scopes: ApiKeyScope[]) =>
  SetMetadata(SCOPE, scopes);

const TOUCH_EVERY_MS = 60_000;

/**
 * DX-578: autentica la clave y abre el contexto de su clínica y sus sedes. Es
 * un interceptor y no un guard porque el contexto (AsyncLocalStorage) no
 * sobrevive del guard al handler. Corre antes que la validación de los
 * parámetros: sin clave válida, solo 401.
 *
 * La clínica sale del host. La clave se lee de la base en cada petición, sin
 * caché: revocarla corta en la siguiente.
 */
@Injectable()
export class ApiKeyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly repo: PrismaIntegrationsRepository,
    private readonly tenantContext: TenantContextService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context
      .switchToHttp()
      .getRequest<TenantHostRequest & { ip?: string }>();
    const scopes =
      this.reflector.getAllAndOverride<ApiKeyScope[] | undefined>(SCOPE, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    return from(this.authenticate(req, scopes)).pipe(
      switchMap(
        ({ tenantId, key }) =>
          new Observable((subscriber) => {
            this.tenantContext.run(
              tenantId,
              undefined,
              () => {
                next.handle().subscribe(subscriber);
              },
              key.allLocations ? undefined : key.locationIds,
            );
          }),
      ),
    );
  }

  private async authenticate(
    req: TenantHostRequest & { ip?: string },
    scopes: ApiKeyScope[],
  ): Promise<{ tenantId: string; key: AuthenticatedApiKey }> {
    const tenantId = req.tenantHost?.tenantId;
    const hash = apiKeyHashFromHeader(req.headers.authorization);
    const now = new Date();
    const key =
      tenantId && hash ? await this.repo.findKeyByHash(tenantId, hash) : null;
    // La misma respuesta para ausente, desconocida, de otra clínica, caducada
    // o revocada.
    if (!tenantId || !key || apiKeyStatus(key, now) !== 'ACTIVE') {
      throw new UnauthorizedException({
        statusCode: 401,
        code: 'API_KEY_INVALID',
        message: 'Clave de API no válida.',
      });
    }
    if (!scopes.some((scope) => key.scopes.includes(scope))) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'API_KEY_SCOPE_REQUIRED',
        message: `La clave no tiene el alcance ${scopes.join(' o ')}.`,
      });
    }
    if (
      !key.lastUsedAt ||
      now.getTime() - key.lastUsedAt.getTime() >= TOUCH_EVERY_MS
    ) {
      const agent = req.headers['user-agent'];
      await this.repo.touchKey(tenantId, key, now, {
        requestId: currentRequestId() ?? null,
        ip: req.ip ?? null,
        userAgent: (Array.isArray(agent) ? agent[0] : agent) ?? null,
      });
    }
    return { tenantId, key };
  }
}
