import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/**
 * Token del enlace de la encuesta (DX-171): FIRMADO, no aleatorio. Es el HMAC
 * del id del envío con una clave derivada (HKDF) de un secreto del servidor
 * que nunca vive en la base. Así recepción puede volver a abrir el wa.me del
 * mismo envío sin emitir otro enlace, y un volcado de la base (que solo
 * guarda el hash del token) no basta para fabricar uno. Un solo uso: la
 * respuesta es UNIQUE por envío.
 */
// 32 bytes en base64url sin relleno = 43 caracteres del alfabeto URL-safe.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const HKDF_SALT = 'dentalix';

/** Ruta pública (sin sesión) donde el paciente responde. */
export const SURVEY_PUBLIC_PATH = '/s';

export function deriveSurveyTokenKey(secret: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', secret, HKDF_SALT, 'satisfaction-survey-token-v1', 32),
  );
}

/** El token de un envío (siempre el mismo para el mismo envío y clave). */
export function surveyToken(key: Buffer, dispatchId: string): string {
  return createHmac('sha256', key)
    .update(`survey:${dispatchId}`)
    .digest('base64url');
}

/** Hash estable del token, para guardar y buscar sin el texto plano. */
export function hashSurveyToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Descarta en el acto lo que no puede ser un token nuestro, sin consultar la BD. */
export function isWellFormedSurveyToken(token: string): boolean {
  return TOKEN_SHAPE.test(token);
}

/** ¿Es este el token firmado de ese envío? (comparación en tiempo constante). */
export function surveyTokenMatches(
  key: Buffer,
  dispatchId: string,
  token: string,
): boolean {
  const expected = Buffer.from(surveyToken(key, dispatchId));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function buildSurveyUrl(linkBase: string, token: string): string {
  return `${linkBase}${SURVEY_PUBLIC_PATH}/${token}`;
}
