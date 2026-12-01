import { parseHost, RESERVED_SUBDOMAINS } from './host-parser';
import {
  BRAND_RESERVED_SUBDOMAINS,
  normalizeSubdomain,
  SUBDOMAIN_PATTERN,
  subdomainRuleVerdict,
} from './subdomain-rules';

describe('subdomain rules', () => {
  it.each(['sonrisa', 'sonrisa-norte', 'a', '9', 'c1', 'a'.repeat(63), 'ab-c'])(
    'acepta %p',
    (s) => expect(subdomainRuleVerdict(s)).toBe('ok'),
  );

  it.each([
    '',
    '-sonrisa',
    'sonrisa-',
    'Sonrisa',
    'sonrisa.norte',
    'sonrisa_norte',
    'clínica',
    'a'.repeat(64),
    'xn--bcher-kva',
    'ab--c',
    'son risa',
  ])('rechaza el formato de %p', (s) =>
    expect(subdomainRuleVerdict(s)).toBe('invalid'),
  );

  it.each(['www', 'api', 'app', 'admin'])('%p es de la plataforma', (s) =>
    expect(subdomainRuleVerdict(s)).toBe('reserved'),
  );

  it.each(['dentalix', 'soporte', 'support', 'login', 'ayuda', 'billing'])(
    '%p es de marca o soporte (SEC-018)',
    (s) => expect(subdomainRuleVerdict(s)).toBe('reserved'),
  );

  it.each(['dentalix-norte', 'soporte-dental', 'clinica-login'])(
    'solo reserva el nombre exacto: %p se acepta',
    (s) => expect(subdomainRuleVerdict(s)).toBe('ok'),
  );

  it('las listas de reservados no se pisan y todas cumplen el formato', () => {
    const all = [...RESERVED_SUBDOMAINS, ...BRAND_RESERVED_SUBDOMAINS];
    expect(new Set(all).size).toBe(all.length);
    for (const s of all) expect(SUBDOMAIN_PATTERN.test(s)).toBe(true);
  });

  it('el parser de hosts sigue resolviendo una clínica ya existente con un nombre de marca (la demo vive en «dentalix»)', () => {
    expect(parseHost('dentalix.ncaicedo.dev', ['ncaicedo.dev'])).toEqual({
      kind: 'subdomain',
      subdomain: 'dentalix',
    });
  });

  it('normaliza como el registro', () => {
    expect(normalizeSubdomain('  Sonrisa-Norte ')).toBe('sonrisa-norte');
  });

  it('la expresión no usa lookbehind (la web la reusa en navegadores antiguos)', () => {
    expect(SUBDOMAIN_PATTERN.source).not.toMatch(/\(\?<[=!]/);
  });
});
