import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * DX-112 (BE-009): utilidades que estaban copiadas módulo a módulo y ahora
 * tienen UNA definición compartida. Una copia nueva hace fallar este test:
 * importa la compartida en lugar de duplicarla.
 *
 * - `JwtModule.register` → `shared/auth/jwt-auth.module.ts` (`JwtAuthModule`).
 * - `TokenService` → lo provee solo `JwtAuthModule` (DX-056).
 * - Guards, roles y permisos → `shared/auth/` (DX-056).
 * - `requireTenantId()` → `TenantContextService.requireTenantId()`.
 * - `AuthenticatedRequest` → `shared/auth/authenticated-request.ts`.
 * - «hoy en la zona» y «zona válida» → `shared/time/civil-day.ts`
 *   (`todayIn`, `isValidTimeZone`).
 * - BE-010: el adaptador `PrismaCurrencyWhitelist` solo lo registra
 *   treatment-plans (`CurrencyWhitelistModule`, reexportado por
 *   `TreatmentPlansModule`), y el cableado de payments no importa
 *   infraestructura de otro módulo.
 */
const SRC = join(__dirname, '..');

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

const production = tsFiles(SRC)
  .filter(
    (file) =>
      !file.endsWith('.spec.ts') && !file.split(sep).includes('__fixtures__'),
  )
  .map((file) => ({
    path: relative(SRC, file).split(sep).join('/'),
    // Sin comentarios: un comentario que nombra la utilidad no es una copia.
    code: readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, ''),
  }));

const offenders = (pattern: RegExp): string[] =>
  production
    .filter(({ code }) => pattern.test(code))
    .map(({ path }) => path)
    .sort();

describe('utilidades compartidas de auth, tenancy y día civil (DX-112)', () => {
  it('JwtModule.register solo en JwtAuthModule', () => {
    expect(offenders(/JwtModule\s*\.\s*register\s*\(/)).toEqual([
      'shared/auth/jwt-auth.module.ts',
    ]);
  });

  it('TokenService solo lo provee JwtAuthModule (DX-056)', () => {
    expect(
      production
        .filter(
          ({ path, code }) =>
            path.endsWith('.module.ts') && /\bTokenService\b/.test(code),
        )
        .map(({ path }) => path),
    ).toEqual(['shared/auth/jwt-auth.module.ts']);
  });

  it('los guards y decoradores de acceso solo se definen en shared/auth (DX-056)', () => {
    expect(
      offenders(
        /\b(?:class (?:JwtAuthGuard|RolesGuard)|const (?:Roles|AllowPermissions|CurrentUser))\b/,
      ),
    ).toEqual([
      'shared/auth/current-user.decorator.ts',
      'shared/auth/jwt-auth.guard.ts',
      'shared/auth/permissions.decorator.ts',
      'shared/auth/roles.decorator.ts',
      'shared/auth/roles.guard.ts',
    ]);
  });

  it('requireTenantId solo se define en TenantContextService', () => {
    expect(offenders(/\brequireTenantId\s*\(\s*\)\s*:\s*string\s*\{/)).toEqual([
      // Su mensaje de error es otro (en español): se dejó tal cual.
      'modules/clinical-record-copies/infrastructure/prisma-clinical-record-copy.repository.ts',
      'shared/tenancy/tenant-context.service.ts',
    ]);
  });

  it('AuthenticatedRequest no se redefine en los controladores', () => {
    expect(
      offenders(
        /^\s*(?:export\s+)?(?:interface|type)\s+AuthenticatedRequest\b/m,
      ),
    ).toEqual([
      // Cruzan con `Request` de Express o con `EvidenceRequest` (cabeceras de
      // Node, otro tipo): se quedan como intersección local.
      'modules/consents/presentation/patient-consents.controller.ts',
      'modules/data-consents/presentation/patient-data-consents.controller.ts',
      'modules/patients/presentation/patients.controller.ts',
      'modules/treatment-plans/presentation/plan-quote.controller.ts',
      'shared/auth/authenticated-request.ts',
    ]);
  });

  it('«hoy en la zona» y «zona válida» solo en shared/time/civil-day.ts', () => {
    expect(
      offenders(
        /\b(?:function|const|let)\s+(?:todayIn|isValidTimezone|isValidTimeZone|clinicDate)\b/,
      ),
    ).toEqual(['shared/time/civil-day.ts']);
  });

  it('nadie formatea el día de una zona con su propio Intl en-CA', () => {
    expect(offenders(/new\s+Intl\.DateTimeFormat\(\s*'en-CA'/)).toEqual([
      // Hora de pared (con horas y minutos), no el día civil.
      'modules/location-schedule/application/business-hours.ts',
    ]);
  });

  it('el adaptador de monedas solo se importa dentro de treatment-plans (BE-010)', () => {
    expect(
      offenders(
        /infrastructure\/adapters\/prisma-currency-whitelist\.adapter'/,
      ),
    ).toEqual(['modules/treatment-plans/currency-whitelist.module.ts']);
  });

  it('los módulos de payments no importan infraestructura de otro módulo (BE-010)', () => {
    const wiring = production.filter(({ path }) =>
      /^modules\/payments\/[^/]+\.module\.ts$/.test(path),
    );
    expect(wiring.length).toBeGreaterThan(0);
    for (const { path, code } of wiring) {
      expect({
        path,
        foreign: code.match(/from '\.\.\/[^']*\/infrastructure\/[^']*'/g),
      }).toEqual({ path, foreign: null });
    }
  });
});
