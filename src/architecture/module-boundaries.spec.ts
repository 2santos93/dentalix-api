import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative, sep } from 'node:path';

/**
 * DX-056: la regla `dentalix/module-boundaries` de ESLint impide que un módulo
 * importe `infrastructure/` o `presentation/` de otro. Aquí se vigila su lista
 * de lo que ya se importaba al nacer: ordenada, y sin entradas que ya no use
 * nadie. Si este test falla por una entrada de más, bórrala de
 * eslint-module-boundaries.json: la lista solo mengua.
 */
const ROOT = join(__dirname, '../..');
const MODULES = join(ROOT, 'src/modules');

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__fixtures__' ? [] : tsFiles(path);
    }
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
      ? [path]
      : [];
  });
}

/** `modulo/infrastructure/...` importados desde fuera de su módulo. */
function crossings(): string[] {
  const found = new Set<string>();
  for (const file of tsFiles(join(ROOT, 'src'))) {
    const own = relative(MODULES, file).split(sep)[0];
    const code = readFileSync(file, 'utf8');
    for (const [, spec] of code.matchAll(
      /(?:from|import)\s*\(?\s*'(\.[^']+)'/g,
    )) {
      const target = relative(MODULES, normalize(join(dirname(file), spec)))
        .split(sep)
        .join('/');
      const [module, layer] = target.split('/');
      if (
        module !== '..' &&
        module !== own &&
        (layer === 'infrastructure' || layer === 'presentation')
      ) {
        found.add(target);
      }
    }
  }
  return [...found].sort();
}

describe('límites entre módulos (DX-056)', () => {
  it('la lista de cruces conocidos es exactamente la que se usa', () => {
    const known = JSON.parse(
      readFileSync(join(ROOT, 'eslint-module-boundaries.json'), 'utf8'),
    ) as string[];
    expect(known).toEqual(crossings());
  });
});
