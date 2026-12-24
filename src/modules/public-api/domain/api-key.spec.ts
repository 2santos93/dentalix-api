import { createHash } from 'node:crypto';
import { apiKeyHashFromHeader, apiKeyStatus, generateApiKey } from './api-key';

describe('clave de la API pública (DX-578)', () => {
  it('guarda el SHA-256 de la clave entera y un prefijo que no la revela', () => {
    const key = generateApiKey();
    expect(key.plain).toMatch(/^dxk_[A-Za-z0-9_-]{43}$/);
    expect(key.hash).toBe(createHash('sha256').update(key.plain).digest('hex'));
    expect(key.prefix).toBe(key.plain.slice(0, 12));
    expect(generateApiKey().plain).not.toBe(key.plain);
  });

  it('la cabecera da el mismo hash que se guardó', () => {
    const key = generateApiKey();
    expect(apiKeyHashFromHeader(`Bearer ${key.plain}`)).toBe(key.hash);
    expect(apiKeyHashFromHeader(`bearer ${key.plain}`)).toBe(key.hash);
  });

  it.each([
    undefined,
    '',
    'Bearer',
    'Bearer dxk_corta',
    'Bearer eyJhbGciOi.J9.x',
    `Basic dxk_${'a'.repeat(43)}`,
    `Bearer dxk_${'a'.repeat(44)}`,
    [`Bearer dxk_${'a'.repeat(43)}`],
  ])('descarta %p sin tocar la base', (header) => {
    expect(apiKeyHashFromHeader(header)).toBeNull();
  });

  it('caduca en el instante exacto, y revocada gana a caducada', () => {
    const at = new Date('2027-01-10T12:00:00Z');
    const before = new Date(at.getTime() - 1);
    const key = { revokedAt: null, expiresAt: at };
    expect(apiKeyStatus(key, before)).toBe('ACTIVE');
    expect(apiKeyStatus(key, at)).toBe('EXPIRED');
    expect(apiKeyStatus({ ...key, revokedAt: before }, at)).toBe('REVOKED');
    expect(apiKeyStatus({ revokedAt: null, expiresAt: null }, at)).toBe(
      'ACTIVE',
    );
  });
});
