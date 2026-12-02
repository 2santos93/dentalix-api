import type { ExtraPermission } from '@prisma/client';
import type { JwtPayload, TenantJwtPayload } from '../crypto/token.service';

/**
 * DX-112 (BE-009): la petición de una ruta autenticada tal como la ven los
 * controladores, en UNA definición (antes había una copia por controlador).
 * `user` lo deja `JwtAuthGuard`; el resto son marcas opcionales que ponen los
 * guards o el propio handler y lee el interceptor de auditoría.
 */
export interface AuthenticatedRequest<P extends JwtPayload = JwtPayload> {
  user: P;
  /** DX-090: rol base ∪ permisos extra (lo deja RolesGuard con `@AllowPermissions`). */
  effectivePermissions?: ExtraPermission[];
  /** El handler ya auditó por su cuenta (en su transacción): el interceptor no repite. */
  skipAudit?: boolean;
  /** Metadatos del evento que el handler añade al de `@Audit`. */
  auditMetadata?: Record<string, unknown>;
}

/**
 * La misma petición con lo que piden la auditoría (`AuditableRequest`) y la
 * sede del host (`TenantHostRequest`): IP, cabeceras, método y cuerpo.
 */
export interface AuthenticatedHttpRequest<
  P extends JwtPayload = JwtPayload,
> extends AuthenticatedRequest<P> {
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
  method?: string;
  body?: unknown;
  tenantHost?: { host?: string; tenantId: string | null };
}

/** Ruta de clínica detrás de RolesGuard: el token siempre es de clínica (con rol). */
export type TenantAuthenticatedRequest = AuthenticatedRequest<TenantJwtPayload>;

/** `TenantAuthenticatedRequest` con IP, cabeceras y host (auditoría, sede del host). */
export type TenantAuthenticatedHttpRequest =
  AuthenticatedHttpRequest<TenantJwtPayload>;
