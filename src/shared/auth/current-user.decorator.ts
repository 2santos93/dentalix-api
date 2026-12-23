import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { JwtPayload } from '../crypto/token.service';
import type { AuthenticatedRequest } from './authenticated-request';

/**
 * Quien hace la petición: el `user` que deja `JwtAuthGuard` (DX-056). Solo en
 * rutas detrás de ese guard. El tipo lo pone el parámetro: `TenantJwtPayload`
 * si además hay `RolesGuard` (token de clínica, con rol), `JwtPayload` si no.
 */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): JwtPayload =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().user,
);
