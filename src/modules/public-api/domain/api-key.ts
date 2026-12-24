import {
  generatePublicLinkToken,
  hashPublicLinkToken,
  isWellFormedPublicLinkToken,
} from '../../../shared/public-links/public-link-token';

/** DX-578: lo que una clave puede leer. Lista cerrada; no hay escritura. */
export const API_KEY_SCOPES = [
  'appointments:read',
  'availability:read',
  'patients:read',
  'payments:read',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Distingue la clave a simple vista (y en un escáner de secretos). */
export const API_KEY_MARK = 'dxk_';
const VISIBLE_CHARS = 8;

export interface NewApiKey {
  /** En claro: se enseña UNA vez y nunca se guarda. */
  plain: string;
  /** SHA-256 en hexadecimal, lo único que queda en la base. */
  hash: string;
  /** Principio de la clave, para reconocerla en la lista. */
  prefix: string;
}

/**
 * 32 bytes aleatorios: con esa entropía basta un SHA-256 (no hay contraseña
 * que adivinar), y permite buscar la clave por su hash en cada petición.
 */
export function generateApiKey(): NewApiKey {
  const plain = `${API_KEY_MARK}${generatePublicLinkToken()}`;
  return {
    plain,
    hash: hashPublicLinkToken(plain),
    prefix: plain.slice(0, API_KEY_MARK.length + VISIBLE_CHARS),
  };
}

/** Hash de la clave de `Authorization: Bearer dxk_…`; null si no lo parece. */
export function apiKeyHashFromHeader(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer +(\S+)$/i.exec(header.trim());
  if (!match || !match[1].startsWith(API_KEY_MARK)) return null;
  return isWellFormedPublicLinkToken(match[1].slice(API_KEY_MARK.length))
    ? hashPublicLinkToken(match[1])
    : null;
}

export type ApiKeyStatus = 'ACTIVE' | 'EXPIRED' | 'REVOKED';

export function apiKeyStatus(
  key: { revokedAt: Date | null; expiresAt: Date | null },
  now: Date,
): ApiKeyStatus {
  if (key.revokedAt) return 'REVOKED';
  // En el instante exacto de la caducidad ya no vale.
  if (key.expiresAt && key.expiresAt.getTime() <= now.getTime()) {
    return 'EXPIRED';
  }
  return 'ACTIVE';
}
