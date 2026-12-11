import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { ISO3166_COUNTRIES } from '../../prisma/reference/iso3166';
import {
  IMPORT_DOC_NUMBER_HEADER_ALIASES,
  IMPORT_DOC_TYPE_ALIASES,
} from '../modules/patients/domain/legacy-document-codes';
import { ISO4217_CURRENCIES } from '../../prisma/reference/iso4217';

/**
 * GLOBAL-G1 (spec §9, R5): ningún código deriva la zona de una sede del país
 * ni la sustituye por una de reserva. Dos pasadas sobre `src/`:
 *  (a) código de producción (sin `*.spec.ts` ni `__fixtures__/`): ningún
 *      `'America/Bogota'` salvo en los `example:` de OpenAPI;
 *  (b) todo `src/`, sin exclusiones: ningún nombre de los fallbacks retirados.
 * G1-B (spec §14, pre-flight I5) añade tres más, al final.
 * Los literales se arman por partes para que este fichero no se delate solo.
 */
const SRC = join(__dirname, '..');
const BOGOTA = `'America/${'Bogota'}'`;
const IANA_ZONE_NAMES_FILE = join(SRC, 'shared', 'time', 'iana-zone-names.ts');
const RETIRED = new RegExp(
  [
    'timeZoneFor' + 'Country',
    'DEFAULT_BUSINESS_HOURS_' + 'TIMEZONE',
    'FALLBACK_' + 'TIME_ZONE',
    'requireConfigured' + 'LocationTimeZone',
  ].join('|'),
);

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** `fichero:línea` de cada línea que cumple `matches`. */
function offending(
  files: string[],
  matches: (line: string) => boolean,
): string[] {
  return files.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, i) =>
        matches(line) ? [`${relative(SRC, file)}:${i + 1}`] : [],
      ),
  );
}

/**
 * `fichero:línea` de cada coincidencia de `pattern` (con `g`) sobre el fichero
 * entero, no línea a línea: una llamada partida en varias líneas por Prettier
 * (`new Intl.NumberFormat(\n  'es',`) también cuenta. `accept` recibe la
 * coincidencia y la línea donde empieza.
 */
function offendingMatches(
  files: string[],
  pattern: RegExp,
  accept: (match: RegExpExecArray, line: string) => boolean,
): string[] {
  return files.flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    return [...text.matchAll(pattern)].flatMap((match) => {
      const lineIndex = text.slice(0, match.index).split('\n').length - 1;
      return accept(match, lines[lineIndex])
        ? [`${relative(SRC, file)}:${lineIndex + 1}`]
        : [];
    });
  });
}

/** Código de producción: sin `*.spec.ts` ni `__fixtures__/`. */
const isProduction = (file: string): boolean =>
  !file.endsWith('.spec.ts') && !file.split(sep).includes('__fixtures__');

describe('sin zona por defecto ni derivada del país (G1, R5)', () => {
  const files = tsFiles(SRC);

  it('(a) production code has no America/Bogota outside OpenAPI examples', () => {
    const production = files.filter(
      (file) =>
        isProduction(file) &&
        // Lista generada de todas las zonas IANA: referencia, no un fallback.
        file !== IANA_ZONE_NAMES_FILE,
    );
    expect(
      offending(
        production,
        (line) => line.includes(BOGOTA) && !line.includes('example:'),
      ),
    ).toEqual([]);
  });

  it('(b) src has none of the retired zone fallbacks', () => {
    expect(offending(files, (line) => RETIRED.test(line))).toEqual([]);
  });
});

/**
 * G1-B (spec §14, R2/R4, pre-flight I5): formato regional y reloj solo desde
 * el helper (`shared/format/`). Lista EXPLÍCITA de formatters neutros que se
 * quedan: sacan partes numéricas para lógica (claves `YYYY-MM-DD`, minutos),
 * nunca texto para una persona, y solo con `'en-US'`/`'en-CA'`.
 */
const FORMAT_DIR = join(SRC, 'shared', 'format') + sep;
const NEUTRAL_FORMATTERS = [
  'shared/time/civil-day.ts',
  'modules/location-schedule/application/business-hours.ts',
  'modules/periodontal/application/use-cases/perio-exams.use-cases.ts',
  'modules/prescriptions/application/use-cases/prescriptions.use-cases.ts',
  'modules/treatment-plans/application/use-cases/plan-quote.use-cases.ts',
].map((path) => join(SRC, ...path.split('/')));
const NEUTRAL_LOCALES = ['en-US', 'en-CA'];
/**
 * Un locale literal pasado a `Intl.*(` o `toLocale*String(`, también en un array y
 * aunque la llamada ocupe varias líneas: con región (`'es-CO'`), región
 * numérica (`'es-419'`), escritura (`'zh-Hant-TW'`) o solo el idioma (`'es'`,
 * la forma del `formatMoney` retirado). Solo en el contexto de la llamada, para
 * no confundir un texto cualquiera en español con un locale.
 * `toLocaleLowerCase('es')` (claves de comparación) no formatea: no entra.
 */
const LOCALE_CALL =
  /(?:Intl\.[A-Za-z]+\(|\.toLocale[A-Za-z]*String\()\s*\[?\s*'([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)'/g;
/** Un reloj fijo: `hourCycle: 'h23'`, o `hour12:` (que manda sobre `hourCycle`, §5.1). */
const HOUR_CYCLE_LITERAL = /hourCycle:\s*'h\d{2}'|\bhour12\s*:/;
/**
 * Donde se arma el texto del recordatorio y el helper, y de donde sale la
 * mayoría de edad de la clínica (DX-328): sin país.
 */
const COUNTRY_FREE = [
  join(SRC, 'modules', 'reminders', 'domain', 'starts-at-label.ts'),
  join(
    SRC,
    'modules',
    'reminders',
    'domain',
    'ports',
    'reminder-repository.port.ts',
  ),
  join(
    SRC,
    'modules',
    'patients',
    'domain',
    'communication',
    'notice-recipient.ts',
  ),
  join(
    SRC,
    'modules',
    'patients',
    'domain',
    'responsible-parties',
    'majority-age.ts',
  ),
  join(
    SRC,
    'modules',
    'patients',
    'infrastructure',
    'notices',
    'notice-context.ts',
  ),
  join(SRC, 'shared', 'time', 'business-days.ts'),
  // DX-316: el calendario de la sede y su cargador (I4).
  join(SRC, 'shared', 'locations', 'location-business-calendar.ts'),
  ...tsFiles(join(SRC, 'modules', 'location-calendar')).filter(isProduction),
  // DX-324: el módulo de recetas entero, salvo los legados de R12, en
  // `prescriptions module reads no country` (abajo).
];

describe('formato regional y reloj solo desde el helper (G1-B, I5)', () => {
  const files = tsFiles(SRC);
  const production = files.filter(
    (file) => isProduction(file) && !file.startsWith(FORMAT_DIR),
  );

  it('the neutral allowlist names files that exist', () => {
    const known = new Set(files);
    expect(NEUTRAL_FORMATTERS.filter((file) => !known.has(file))).toEqual([]);
  });

  it('architecture: locale literals only in the neutral allowlist', () => {
    const neutral = (file: string) => NEUTRAL_FORMATTERS.includes(file);
    const localeLiteral =
      (allowed: string[]) => (match: RegExpExecArray, line: string) =>
        !line.includes('example:') && !allowed.includes(match[1]);
    expect([
      ...offendingMatches(
        production.filter((file) => !neutral(file)),
        LOCALE_CALL,
        localeLiteral([]),
      ),
      ...offendingMatches(
        production.filter(neutral),
        LOCALE_CALL,
        localeLiteral(NEUTRAL_LOCALES),
      ),
    ]).toEqual([]);
  });

  it('the locale pattern catches every literal shape and skips plain Spanish text', () => {
    const caught = (code: string) =>
      [...code.matchAll(LOCALE_CALL)].map((match) => match[1]);
    expect(
      caught(
        [
          "new Intl.NumberFormat('es', { style: 'currency' })",
          "new Intl.DateTimeFormat(['es-CO'])",
          "Intl.NumberFormat('es-419')",
          "new Intl.DateTimeFormat('zh-Hant-TW', {})",
          "amount.toLocaleString('es')",
          "day.toLocaleDateString(\n  'de-DE',\n)",
          "new Intl.NumberFormat(\n  'fr',\n  { minimumFractionDigits: 2 },\n)",
        ].join('\n'),
      ),
    ).toEqual(['es', 'es-CO', 'es-419', 'zh-Hant-TW', 'es', 'de-DE', 'fr']);
    expect(
      caught(
        [
          "throw new BadRequestException('es obligatorio')",
          "const label = 'de la sede';",
          "message: 'en la sede no hay caja abierta'",
          "a.name.localeCompare(b.name, 'es')",
          "label.toLocaleLowerCase('es')",
        ].join('\n'),
      ),
    ).toEqual([]);
    expect(HOUR_CYCLE_LITERAL.test('{ hour12: true }')).toBe(true);
    expect(HOUR_CYCLE_LITERAL.test("{ hourCycle: 'h12' }")).toBe(true);
    expect(HOUR_CYCLE_LITERAL.test('{ hourCycle: fmt.hourCycle }')).toBe(false);
  });

  it('architecture: no hourCycle literal nor hour12 outside the helper and the allowlist', () => {
    expect(
      offending(
        production.filter((file) => !NEUTRAL_FORMATTERS.includes(file)),
        (line) => HOUR_CYCLE_LITERAL.test(line),
      ),
    ).toEqual([]);
  });

  // DX-354 (D5): las horas de un texto salen de `fmt.clock`. Ningún literal de
  // plantilla las compone a mano (`${pad(h)}:${pad(m)}`, `${String(h).padStart(2, '0')}:…`).
  // DX-520-bis: tampoco un día `dd/mm` (`${pad(d)}/${pad(m)}`): sale de `fmt.civilDate`.
  const TEMPLATE = /`(?:[^`\\]|\\.)*`/g;
  const ZERO_PAD = /(?:padStart\(\s*2\s*,\s*'0'\s*\)|\bpad\w*\()/;
  const handClock = (template: string): boolean =>
    new RegExp(
      `${ZERO_PAD.source}[^\`]*\\}[:/]\\$\\{|\\}[:/]\\$\\{[^\`]*${ZERO_PAD.source}`,
    ).test(template);
  /** Fechas de máquina y relojes de salida que sí componen ceros a mano. */
  const MACHINE_CLOCK = [
    join(SRC, 'shared', 'time', 'civil-day.ts'),
    join(SRC, 'modules', 'recall', 'domain', 'recall-rules.ts'),
  ];

  it('DX-354: ningún literal de plantilla compone una hora con ceros a mano fuera de shared/format/', () => {
    const files = production.filter(
      (file) =>
        !MACHINE_CLOCK.includes(file) && !file.endsWith(`${sep}csv-cells.ts`),
    );
    expect(
      offendingMatches(files, TEMPLATE, (match) => handClock(match[0])),
    ).toEqual([]);
  });

  it('DX-354 y DX-520-bis: la regla de la hora a mano detecta ${pad(h)}:${pad(m)} y ${pad(d)}/${pad(m)} y deja pasar fmt.clock', () => {
    for (const template of [
      '`${pad(h)}:${pad(m)}–${pad(h2)}:${pad(m2)}`',
      "`${String(hour).padStart(2, '0')}:${mm}`",
      "`${h}:${String(minute).padStart(2, '0')}`",
      '`${pad(day)}/${pad(month)}`',
      "`${String(d).padStart(2, '0')}/${m}`",
    ]) {
      expect({ template, caught: handClock(template) }).toEqual({
        template,
        caught: true,
      });
    }
    for (const template of [
      '`Fuera del horario (${fmt.clock(9, 0)}–${fmt.clock(13, 0)})`',
      "`${series}-${String(number).padStart(6, '0')}`",
      '`${locationId}:${weekday}`',
      '`${base}/${id}/${slug}`',
    ]) {
      expect({ template, caught: handClock(template) }).toEqual({
        template,
        caught: false,
      });
    }
  });

  it('DX-316: every production file of the location calendar is in the country-free list', () => {
    const calendar = join(SRC, 'modules', 'location-calendar');
    for (const layer of [
      'domain',
      'application',
      'infrastructure',
      'presentation',
    ]) {
      expect({
        layer,
        listed: COUNTRY_FREE.some((file) =>
          file.startsWith(join(calendar, layer)),
        ),
      }).toEqual({ layer, listed: true });
    }
    expect(COUNTRY_FREE.filter((file) => file.endsWith('.spec.ts'))).toEqual(
      [],
    );
  });

  it('architecture: reminder text builder has no country', () => {
    const formatFiles = files.filter((file) => file.startsWith(FORMAT_DIR));
    expect(formatFiles.length).toBeGreaterThan(0);
    expect(
      offending([...COUNTRY_FREE, ...formatFiles], (line) =>
        /country/i.test(line),
      ),
    ).toEqual([]);
  });
});

/**
 * DX-324 (spec §6.10, R12, R14): el módulo de recetas no nombra una regla
 * nacional, en mayúsculas o minúsculas. Fuera queda solo el tipo legado con
 * nombre (R12). El hash, la entidad, el repositorio y el DTO legados sí se
 * escanean: R12 les deja nombrar el país, no una regla nacional.
 */
const NATIONAL_RULE = new RegExp(
  [
    'colegiado',
    'DNI\\/NIE',
    'AEMPS',
    'CIMA',
    'Decreto',
    'Dec\\. 780',
    'RD 1718',
    'Espa' + 'ña',
    'Colom' + 'bia',
  ].join('|'),
  'i',
);
const PRESCRIPTIONS = join(SRC, 'modules', 'prescriptions');
const LEGACY_PRESCRIPTION_FILES = [
  join(PRESCRIPTIONS, 'domain', 'legacy-prescription.ts'),
];
/**
 * R1/R12: los únicos ficheros de producción del módulo que nombran el país
 * legado, cada uno con la cabecera «Excepción G5.3 (DX-334)» por la que
 * G5.3 los encontrará. Cualquier otro que lo lea (una regla, el controlador,
 * la seguridad, las letras…) falla.
 */
const R12_HEADER = 'Excepción G5.3 (DX-334)';
const R12_COUNTRY_FILES = [
  'domain/legacy-prescription.ts',
  'domain/prescription-hash.ts',
  'domain/entities/prescription.entity.ts',
  'infrastructure/repositories/prisma-prescription.repository.ts',
  'presentation/dto/prescription.dto.ts',
  'presentation/prescription.presenter.ts',
].map((path) => join(PRESCRIPTIONS, ...path.split('/')));

describe('receta sin reglas nacionales (DX-324)', () => {
  it('architecture: prescriptions module names no national rule', () => {
    const files = tsFiles(PRESCRIPTIONS).filter(
      (file) => isProduction(file) && !LEGACY_PRESCRIPTION_FILES.includes(file),
    );
    expect(files.length).toBeGreaterThan(10);
    expect(offending(files, (line) => NATIONAL_RULE.test(line))).toEqual([]);
  });

  it('architecture: prescriptions module reads no country outside the R12 legacy files', () => {
    const files = tsFiles(PRESCRIPTIONS).filter(
      (file) => isProduction(file) && !R12_COUNTRY_FILES.includes(file),
    );
    expect(files.length).toBeGreaterThan(20);
    expect(offending(files, (line) => /country/i.test(line))).toEqual([]);
  });

  it('every R12 legacy file exists and carries the G5.3 header', () => {
    for (const file of R12_COUNTRY_FILES) {
      expect({
        file: relative(SRC, file),
        header: readFileSync(file, 'utf8').slice(0, 200).includes(R12_HEADER),
      }).toEqual({ file: relative(SRC, file), header: true });
    }
  });

  it('architecture: staff profile fields name no national rule', () => {
    const staff = join(SRC, 'modules', 'staff');
    const files = [
      join(staff, 'presentation', 'dto', 'update-staff.dto.ts'),
      join(staff, 'presentation', 'dto', 'staff-member.dto.ts'),
      join(staff, 'domain', 'entities', 'staff-member.entity.ts'),
    ];
    expect(
      offending(
        files,
        (line) => NATIONAL_RULE.test(line) || /RETHUS/i.test(line),
      ),
    ).toEqual([]);
  });

  it('the national-rule pattern catches each term and skips neutral text', () => {
    for (const line of [
      "'Falta tu número de colegiado'",
      "'Falta el DNI/NIE del paciente'",
      '// ficha técnica de la AEMPS',
      'cimaTechnicalSheetUrl: CIMA',
      ' * Decreto 780',
      ' * (Dec. 780/2016)',
      ' * RD 1718/2010',
      "'En " + 'Espa' + "ña cada receta'",
      "'Las sedes son de " + 'Colom' + "bia'",
      "'falta el dni/nie'",
      "'clínicas de " + 'colom' + "bia'",
      "'número de COLEGIADO'",
    ]) {
      expect({ line, caught: NATIONAL_RULE.test(line) }).toEqual({
        line,
        caught: true,
      });
    }
    for (const line of [
      "'Falta tu número de registro profesional'",
      "'Falta el número de historia clínica'",
      'const decree = 1;',
    ]) {
      expect({ line, caught: NATIONAL_RULE.test(line) }).toEqual({
        line,
        caught: false,
      });
    }
  });
});

/**
 * DX-326 (spec §6.8, R8, R10, R11): los pagadores no tienen país y los códigos
 * de tipo anteriores a DX-326 ya no existen en ningún sitio de `src` (la
 * migración 20261110130000 los tradujo y los quitó del enum). Los literales
 * de los controles se arman por partes.
 */
const PAYER_MODULES = [
  'payers',
  'agreements',
  'patient-agreements',
  'patient-coverages',
].map((name) => join(SRC, 'modules', name));
const PAYER_REPOSITORIES = [
  'payers/infrastructure/repositories/prisma-payer.repository.ts',
  'agreements/infrastructure/repositories/prisma-agreement.repository.ts',
  'patient-agreements/infrastructure/repositories/prisma-patient-agreement.repository.ts',
  'patient-coverages/infrastructure/repositories/prisma-patient-coverage.repository.ts',
].map((path) => join(SRC, 'modules', ...path.split('/')));
/** Los códigos antiguos en código (spec §6.8). */
const LEGACY_PAYER_CODE =
  /\b(MUTUA_ES|PREPAGADA_CO|EPS_CO)\b|['"](EMPRESA|OTRO)['"]|PayerType\.(EMPRESA|OTRO)/;
/** `OTRO` como tipo en prosa; «OTRO usuario» y «OTRO tenant» son la palabra. */
const LEGACY_PAYER_PROSE = /\bOTRO\b(?! usuario| tenant)/;
/** Un comentario (`//`, `*`) o una cadena `description:`/`summary:`. */
const isProseLine = (line: string): boolean =>
  /^\s*(\/\/|\/?\*)/.test(line) || /\b(description|summary)\s*:/.test(line);
const legacyPayerTypeHit = (line: string): boolean =>
  LEGACY_PAYER_CODE.test(line) ||
  (isProseLine(line) && LEGACY_PAYER_PROSE.test(line));
/** `PayerType` en un import de `@prisma/client` (también de varias líneas). */
const PRISMA_PAYER_IMPORT =
  /import\s+(?:type\s+)?\{[^}]*\bPayerType\b[^}]*\}\s*from\s*'@prisma\/client'/g;
/**
 * El enum guardado por su nombre: `$Enums.PayerType`, `$Enums['PayerType']`,
 * `const { PayerType } = $Enums` y los tipos `Prisma.Payer*`. Los demás enums
 * de `$Enums` siguen permitidos.
 */
const PRISMA_PAYER_ENUM =
  /\$Enums\s*(?:\.\s*PayerType\b|\[\s*['"]PayerType['"]\s*\])|\{[^}]*\bPayerType\b[^}]*\}\s*=\s*\$Enums\b|Prisma\.Payer\w*/;
/**
 * Una relación `payer`/`payers` anidada que trae el tipo guardado sin nombrar
 * el enum: `payer: true`, `payer: { include: … }` o un `select` con
 * `type: true` (sobre el fichero entero: Prettier lo parte en varias líneas).
 * Límites conocidos, sin guarda: un `select` que anida otro objeto antes de
 * `type` (`[^}]` corta en la primera llave), un `select` en una constante
 * aparte, `tx.payer.find*` sin `select` y el SQL crudo sobre `payers`. Esos
 * caminos los cubren la revisión y los tests de SEC-047/049.
 */
const NESTED_PAYER_TYPE =
  /\bpayers?\s*:\s*(?:true\b|\{\s*include\b|\{\s*select\s*:\s*\{[^}]*\btype\s*:\s*true\b)/g;

describe('pagadores sin país (DX-326)', () => {
  const payerProduction = PAYER_MODULES.flatMap((dir) => tsFiles(dir)).filter(
    isProduction,
  );

  it('architecture: payer modules read no country', () => {
    expect(payerProduction.length).toBeGreaterThan(20);
    expect(offending(payerProduction, (line) => /country/i.test(line))).toEqual(
      [],
    );
  });

  it('architecture: no production file names a retired payer type, and legacy-payer-type.ts is gone', () => {
    const files = tsFiles(SRC).filter(isProduction);
    expect(files.length).toBeGreaterThan(500);
    // El código, en todo `src`; la prosa («tipo OTRO»), en los módulos de
    // pagadores (fuera de ellos «OTRO paciente» es la palabra).
    expect(offending(files, (line) => LEGACY_PAYER_CODE.test(line))).toEqual(
      [],
    );
    expect(offending(payerProduction, legacyPayerTypeHit)).toEqual([]);
    expect(
      existsSync(
        join(SRC, 'modules', 'payers', 'domain', 'legacy-payer-type.ts'),
      ),
    ).toBe(false);
  });

  it('architecture: only the four payer repositories name the stored payer enum', () => {
    const allowed = PAYER_REPOSITORIES;
    expect(PAYER_REPOSITORIES).toHaveLength(4);
    const files = tsFiles(SRC).filter(
      (file) => isProduction(file) && !allowed.includes(file),
    );
    expect([
      ...offending(files, (line) => PRISMA_PAYER_ENUM.test(line)),
      ...offendingMatches(files, PRISMA_PAYER_IMPORT, () => true),
    ]).toEqual([]);
  });

  it('architecture: only the four payer repositories read the stored payer type through a nested relation', () => {
    const files = tsFiles(SRC).filter(
      (file) => isProduction(file) && !PAYER_REPOSITORIES.includes(file),
    );
    expect(offendingMatches(files, NESTED_PAYER_TYPE, () => true)).toEqual([]);
  });

  it('the nested payer relation pattern catches the stored type and skips other selects', () => {
    const hits = (code: string): number =>
      [...code.matchAll(NESTED_PAYER_TYPE)].length;
    expect(
      [
        'include: { payer: true }',
        'payer: { include: { agreements: true } }',
        'payer: {\n  select: { id: true, type: true },\n}',
        'payers: { select: { name: true, type: true } }',
      ].map(hits),
    ).toEqual([1, 1, 1, 1]);
    expect(
      [
        'payer: { select: { name: true } }',
        'select: { id: true, payer: { select: { name: true } } }',
        'payer: { id: family.payer.id, firstName: family.payer.firstName }',
        'payer: { ...payer, relationship: null }',
      ].map(hits),
    ).toEqual([0, 0, 0, 0]);
  });

  it('the legacy payer type patterns catch each code and skip neutral text', () => {
    for (const line of [
      "const x = 'EPS" + "_CO';",
      'PayerType.' + 'OTRO',
      "type: 'EMPRE" + "SA',",
      'MUTUA' + '_ES',
      'PREPAGADA' + '_CO',
      '$Enums.PayerType',
      '// un pagador ' + 'OTRO',
      "description: 'Tipo OTRO del pagador'",
    ]) {
      expect({
        line,
        caught:
          legacyPayerTypeHit(line) ||
          PRISMA_PAYER_ENUM.test(line) ||
          [...line.matchAll(PRISMA_PAYER_IMPORT)].length > 0,
      }).toEqual({ line, caught: true });
    }
    expect(
      [
        "import {\n  PayerType,\n  Prisma,\n} from '@prisma/client';",
        "import type { PayerType } from '@prisma/client';",
      ].map((code) => [...code.matchAll(PRISMA_PAYER_IMPORT)].length),
    ).toEqual([1, 1]);
    expect([
      ..."import { Prisma } from '@prisma/client';".matchAll(
        PRISMA_PAYER_IMPORT,
      ),
    ]).toEqual([]);
    for (const line of [
      "$Enums['PayerType']",
      'const { PayerType } = $Enums;',
      'Prisma.PayerWhereInput',
    ]) {
      expect({ line, caught: PRISMA_PAYER_ENUM.test(line) }).toEqual({
        line,
        caught: true,
      });
    }
    for (const line of [
      '$Enums.ClinicRole',
      "import { $Enums } from '@prisma/client';",
      '$Enums.PayerTypeLike',
    ]) {
      expect({ line, caught: PRISMA_PAYER_ENUM.test(line) }).toEqual({
        line,
        caught: false,
      });
    }
    for (const line of [
      '// los registró ' + 'OTRO usuario',
      '// de ' + 'OTRO tenant',
      "type: 'OTHER',",
      "type: 'EMPLOYER',",
    ]) {
      expect({ line, caught: legacyPayerTypeHit(line) }).toEqual({
        line,
        caught: false,
      });
    }
  });
});

/**
 * DX-327 (spec §6.8, R1, R4, R13, pre-flight M1) y sin Colombia (DX-323): los
 * tipos de documento son genéricos. Los códigos anteriores y los nombres de
 * un país viven solo en `legacy-document-codes.ts` (lectores de JSON ya
 * guardado y alias de los ficheros de importación); ningún fichero nombra el
 * enum antiguo ni la columna congelada; hay un solo mapa de etiquetas y un
 * solo resolvedor de nombres. Además de la producción de `src` (`.ts`, y
 * `.sql` y `.json`), se recorren la demo (`prisma/demo/**`, datos y CSV),
 * `prisma/seed*.ts`, `schema.prisma` y el `README.md` (la ayuda del
 * desarrollador, spec §4.9). Las líneas se comparan plegadas (sin tildes) y
 * sin distinguir mayúsculas: «Cedula» y `'ti'` cuentan igual que «Cédula» y
 * `'TI'`.
 *
 * Fuera por construcción, y es a propósito: los tests (los de migraciones
 * nombran los códigos anteriores; los vectores de hash fijan textos ya
 * emitidos con «CC …») y las migraciones (traducen los códigos guardados).
 * Los literales de los controles se arman por partes.
 */
const ROOT = join(SRC, '..');
const PRISMA_DIR = join(ROOT, 'prisma');
const PATIENTS_DOMAIN = join(SRC, 'modules', 'patients', 'domain');
const LEGACY_DOCUMENT_CODES_FILE = join(
  PATIENTS_DOMAIN,
  'legacy-document-codes.ts',
);
const DOCUMENT_TYPE_FILE = join(PATIENTS_DOMAIN, 'document-type.ts');
const DOCUMENT_TYPE_NAME_FILES = [
  'patients/domain/document-type.ts',
  'patients/domain/document-type-names.ts',
  'patients/infrastructure/repositories/prisma-document-type-names.repository.ts',
].map((path) => join(SRC, 'modules', ...path.split('/')));
const R13_HEADER =
  'Excepción G5.3 (DX-334): códigos de documento anteriores a DX-327';

/** Todo fichero bajo `dir` (la demo trae CSV además de `.ts`). */
function allFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? allFiles(path) : [path];
  });
}

/**
 * DX-524: el ÚNICO fichero de la demo con nombres de documento de un país
 * («Cédula de identidad» en las sedes venezolanas, «CPF» en São Paulo). Son
 * datos de las sedes de la demo; el código no los conoce, y ningún otro
 * fichero de la demo, de producción ni de migraciones puede nombrarlos.
 */
const DEMO_DOC_NAMES_FILE = join(PRISMA_DIR, 'demo', 'document-type-names.ts');

/** `prisma/demo/**` y `prisma/seed*.ts`, sin el fichero de nombres de sede. */
const demoFiles = (): string[] =>
  demoFilesWithDocNames().filter((file) => file !== DEMO_DOC_NAMES_FILE);

const demoFilesWithDocNames = (): string[] => [
  ...allFiles(join(PRISMA_DIR, 'demo')),
  ...readdirSync(PRISMA_DIR)
    .filter((name) => /^seed.*\.ts$/.test(name))
    .map((name) => join(PRISMA_DIR, name)),
];

/** `src` de producción que no es `.ts`: fixtures SQL y casos JSON (M2). */
const productionDataFiles = (): string[] =>
  allFiles(SRC).filter(
    (file) => /\.(sql|json)$/.test(file) && isProduction(file),
  );

/** Línea sin tildes (NFKD sin marcas): «Cédula» → «Cedula». */
const fold = (line: string): string =>
  line.normalize('NFKD').replace(/\p{M}/gu, '');

const AUTHORITY = 'invi' + 'ma|marcado ' + 'ce';
/**
 * Un código anterior como tipo, el enum por su valor o un nombre de un país,
 * sobre la línea plegada y sin distinguir mayúsculas.
 */
const LEGACY_DOC_TYPE = new RegExp(
  '[\'"`](cc|ti|ce)[\'"`]|DocType\\.(CC|TI|CE)\\b|cedula|tarjeta de identidad|extranjeria|' +
    AUTHORITY,
  'i',
);
const legacyDocTypeHit = (line: string): boolean =>
  LEGACY_DOC_TYPE.test(fold(line));
/**
 * Siglas de documentos de otros países (M9), como palabra y sin distinguir
 * mayúsculas. `CC`, `TI` y `CE` solo cuentan como literal entre comillas
 * (`LEGACY_DOC_TYPE`): sueltas son demasiado comunes.
 */
const COUNTRY_DOC_ACRONYM = new RegExp(
  '\\b(' +
    [
      'DNI',
      'NIE',
      'NIF',
      'NIT',
      'RUT',
      'RUC',
      'RIF',
      'CURP',
      'CPF',
      'CUIL',
      'CUIT',
      'NUIP',
    ].join('|') +
    ')\\b',
  'i',
);
/**
 * El enum antiguo (`DocType`, hoy `LegacyDocumentCode`) o su columna
 * (`docType` en SQL, hoy `legacyDocumentCode`), con cualquiera de los dos
 * nombres: nadie los lee ni los escribe (migración 20261110130000).
 */
const FROZEN_DOC_CODE =
  /\bLegacyDocumentCode\b|\blegacyDocumentCode\b|"docType"|\$Enums\s*(?:\.\s*DocType\b|\[\s*['"]DocType['"]\s*\])|\{[^}]*\bDocType\b[^}]*\}\s*=\s*\$Enums\b/;
/**
 * `legacy-document-codes.ts` ya no se exime entero: solo estas líneas, los
 * alias de importación de uso en muchos países (en América y Europa), una
 * por una. Un código o un nombre de un solo país (las siglas y nombres
 * colombianos que había antes) no cabe aquí: añadirlo a la lista hace saltar
 * las guardas de nombres y siglas.
 */
const MULTI_COUNTRY_IMPORT_ALIAS_LINES = [
  "['NATIONAL_ID', ['cedula']],",
  "['OTHER', ['dni']],",
  "'cedula',",
  "'dni',",
  "'rut',",
];
/** `fichero:línea` de cada una; falla si alguna no está una sola vez. */
function multiCountryAliasHits(): string[] {
  const lines = readFileSync(LEGACY_DOCUMENT_CODES_FILE, 'utf8').split('\n');
  return MULTI_COUNTRY_IMPORT_ALIAS_LINES.map((pinned) => {
    const at = lines
      .map((line, i) => (line.trim() === pinned ? i : -1))
      .filter((i) => i >= 0);
    expect({ pinned, count: at.length }).toEqual({ pinned, count: 1 });
    return `${relative(SRC, LEGACY_DOCUMENT_CODES_FILE)}:${at[0] + 1}`;
  });
}
/** `DocType` en un import de `@prisma/client` (también de varias líneas). */
const PRISMA_DOC_TYPE_IMPORT =
  /import\s+(?:type\s+)?\{[^}]*\bDocType\b[^}]*\}\s*from\s*'@prisma\/client'/g;
const DOC_TYPE_LABEL_MAP =
  /\b(?:const|let)\s+DOC_TYPE_LABELS?\b|PASSPORT:\s*'Pasaporte'/;
/** La demo: además, el enum por su nombre y una línea CSV con un código. */
const DEMO_COUNTRY_DOCUMENT = new RegExp(
  'cedula|tarjeta de identidad|extranjeria|' +
    AUTHORITY +
    '|DocType\\.|^(?:CC|TI|CE);',
  'i',
);
const demoCountryDocumentHit = (line: string): boolean =>
  DEMO_COUNTRY_DOCUMENT.test(fold(line));
/**
 * Un nombre largo de documento (spec §6.8). Sobre el código sin comentarios:
 * la cabecera G5.3 y la prosa llevan tildes. Las claves de alias
 * normalizadas (`tarjetadeidentidad`) no lo cumplen: van sin tildes ni
 * espacios, y las comprueba `isLegacyKeyLiteral`.
 */
const LONG_DOCUMENT_NAME =
  /[Cc][ée]dula de|[Tt]arjeta de|[Ee]xtranjería|[ÁÉÍÓÚáéíóú]/;
/** Literal de `legacy-document-codes.ts`: un código (`CC`, `PASSPORT`) o una clave normalizada. */
const isLegacyKeyLiteral = (literal: string): boolean =>
  /^(?:[A-Z_]+|[a-z0-9]+)$/.test(literal);
/** Una línea que traduce un código y nombra la etiqueta a la vez. */
const LEGACY_TRANSLATION =
  /\b(?:docTypeFromCode|docTypeFromStored)\s*\(|\bIMPORT_DOC_TYPE_ALIASES\b/;
const DOC_TYPE_NAME_RESOLUTION =
  /DOC_TYPE_LABEL\[|docTypeName(?:NationalId|Passport|ResidencePermit|TaxId|Other)\b/;

const CLOSING: Record<string, string> = { '(': ')', '{': '}', '[': ']' };

/** Lo que encierra el `(`, `{` o `[` de `start` (equilibrado). */
function callArgument(text: string, start: number): string {
  const open = text[start];
  const close = CLOSING[open];
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === open) depth += 1;
    if (text[i] === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start + 1, i);
    }
  }
  return text.slice(start + 1);
}

/** Línea sin su comentario (`//`, `/*`, ` *`); para `legacy-document-codes.ts`. */
const codeOnly = (line: string): string =>
  /^\s*(\/\/|\/?\*)/.test(line) ? '' : line.replace(/\s\/\/.*$/, '');

describe('tipos de documento genéricos (DX-327, DX-323)', () => {
  const production = tsFiles(SRC).filter(isProduction);

  /** Lo que recorren las dos guardas de nombres (M2). */
  const scanned = (): string[] => [
    ...production,
    ...productionDataFiles(),
    ...demoFiles(),
    join(PRISMA_DIR, 'schema.prisma'),
    join(ROOT, 'README.md'),
  ];

  it('architecture: no legacy document type or country document name, outside the pinned multi-country import aliases', () => {
    const files = scanned();
    expect(files).toContain(LEGACY_DOCUMENT_CODES_FILE);
    expect(files.length).toBeGreaterThan(500);
    expect(productionDataFiles().length).toBeGreaterThan(0);
    const allowed = multiCountryAliasHits();
    expect(
      offending(files, legacyDocTypeHit).filter(
        (hit) => !allowed.includes(hit),
      ),
    ).toEqual([]);
  });

  it("architecture: no other country's document acronym, outside the pinned multi-country import aliases", () => {
    // Sin fichero exento: solo las líneas fijadas de los alias de uso en
    // muchos países. Los tests y las migraciones no se recorren.
    const files = scanned();
    expect(files).toContain(LEGACY_DOCUMENT_CODES_FILE);
    const allowed = multiCountryAliasHits();
    expect(
      offending(files, (line) => COUNTRY_DOC_ACRONYM.test(fold(line))).filter(
        (hit) => !allowed.includes(hit),
      ),
    ).toEqual([]);
  });

  it('import aliases are only the pinned multi-country names: no code or name of a single country', () => {
    const keys = [
      ...IMPORT_DOC_TYPE_ALIASES.flatMap(([, list]) => list),
      ...IMPORT_DOC_NUMBER_HEADER_ALIASES,
    ];
    expect([...new Set(keys)].sort()).toEqual(['cedula', 'dni', 'rut']);
    for (const retired of [
      'c' + 'c',
      't' + 'i',
      'c' + 'e',
      'ceduladeciu' + 'dadania',
      'tarjetadeiden' + 'tidad',
      'ceduladeextran' + 'jeria',
      'extran' + 'jeria',
      'r' + 'c',
      'registro' + 'civil',
      'nu' + 'ip',
      'p' + 'ep',
      'p' + 'pt',
      'n' + 'it',
      'c' + 'v',
      'm' + 's',
      'a' + 's',
    ]) {
      expect({ retired, alias: keys.includes(retired) }).toEqual({
        retired,
        alias: false,
      });
    }
  });

  it('architecture: no production, demo or seed file names the frozen document code, its enum or its column', () => {
    const files = [
      ...production,
      ...demoFiles().filter((file) => file.endsWith('.ts')),
    ];
    expect([
      ...offending(files, (line) => FROZEN_DOC_CODE.test(line)),
      ...offendingMatches(files, PRISMA_DOC_TYPE_IMPORT, () => true),
    ]).toEqual([]);
    expect(existsSync(join(PATIENTS_DOMAIN, 'legacy-doc-type.ts'))).toBe(false);
  });

  it('architecture: one document label map', () => {
    const hits = offending(production, (line) => DOC_TYPE_LABEL_MAP.test(line));
    expect(hits.length).toBeGreaterThan(0);
    expect(
      hits.filter(
        (hit) => !hit.startsWith(relative(SRC, DOCUMENT_TYPE_FILE) + ':'),
      ),
    ).toEqual([]);
  });

  it('legacy-document-codes.ts carries the G5.3 header', () => {
    expect(
      readFileSync(LEGACY_DOCUMENT_CODES_FILE, 'utf8')
        .slice(0, 200)
        .includes(R13_HEADER),
    ).toBe(true);
  });

  it('architecture: the country document names of the demo live only in its location-names data file (DX-524)', () => {
    expect(demoFilesWithDocNames()).toContain(DEMO_DOC_NAMES_FILE);
    // Es datos: sin importar nada de producción ni de la demo.
    const lines = readFileSync(DEMO_DOC_NAMES_FILE, 'utf8').split('\n');
    expect(lines.filter((line) => /^\s*import\b/.test(line))).toEqual([]);
    // Y lo lee solo la semilla de la demo.
    const readers = [...production, ...demoFiles()].filter((file) =>
      /demo\/document-type-names['"]/.test(readFileSync(file, 'utf8')),
    );
    expect(readers.map((file) => relative(ROOT, file)).sort()).toEqual([
      'prisma/seed-demo.ts',
    ]);
  });

  it('architecture: the demo names no country document or authority', () => {
    const files = demoFiles();
    expect(files.some((file) => file.endsWith('.csv'))).toBe(true);
    expect(offending(files, demoCountryDocumentHit)).toEqual([]);
  });

  it('architecture: no code derives a document label from a legacy code', () => {
    const legacyCode = readFileSync(LEGACY_DOCUMENT_CODES_FILE, 'utf8')
      .split('\n')
      .map(codeOnly);
    expect(
      legacyCode.flatMap((line, i) =>
        LONG_DOCUMENT_NAME.test(line)
          ? [`legacy-document-codes.ts:${i + 1}`]
          : [],
      ),
    ).toEqual([]);
    const literals = legacyCode
      .filter((line) => !/^\s*import\b|\bfrom\s+'/.test(line))
      .flatMap((line) => [...line.matchAll(/'([^']*)'/g)].map((m) => m[1]));
    expect(literals.length).toBeGreaterThan(8);
    expect(literals.filter((literal) => !isLegacyKeyLiteral(literal))).toEqual(
      [],
    );
    expect(
      offending(
        production,
        (line) =>
          line.includes('docTypeLabel') && LEGACY_TRANSLATION.test(line),
      ),
    ).toEqual([]);
  });

  it('architecture: one document type name resolver', () => {
    const files = production.filter(
      (file) => !DOCUMENT_TYPE_NAME_FILES.includes(file),
    );
    expect(
      offending(files, (line) => DOC_TYPE_NAME_RESOLUTION.test(line)),
    ).toEqual([]);
  });

  it('the document type patterns catch each legacy form and skip neutral text', () => {
    const caught = (line: string): boolean =>
      legacyDocTypeHit(line) ||
      FROZEN_DOC_CODE.test(line) ||
      [...line.matchAll(PRISMA_DOC_TYPE_IMPORT)].length > 0;
    for (const line of [
      "docType: 'C" + "C',",
      'DocType.' + 'TI',
      'Cédula de ciudadanía',
      // M1: sin tilde, en mayúsculas o con la tilde descompuesta.
      "label: 'Ced" + "ula'",
      'CÉDULA',
      'Cédula',
      "if (code === 't" + "i')",
      'case "c' + 'e":',
      'EXTRANJERÍA',
      'con marcado ' + 'CE',
      'INVI' + 'MA 2019',
      'Tarjeta' + ' de identidad',
      'SELECT p."doc' + 'Type" FROM patients p',
      'SELECT "legacy' + 'DocumentCode" FROM patients',
      'select: { legacy' + 'DocumentCode: true }',
      'import { Legacy' + "DocumentCode } from '@prisma/client';",
      'import { Doc' + "Type } from '@prisma/client';",
      'import {\n  Doc' + 'Type,\n  Prisma,\n} from ' + "'@prisma/client';",
      '$Enums.Doc' + 'Type',
    ]) {
      expect({ line, caught: caught(line) }).toEqual({ line, caught: true });
    }
    for (const line of [
      "docType: 'NATIONAL_ID',",
      'docType: dto.docType,',
      "enumName: 'DocType',",
      "import { DocumentType } from '@prisma/client';",
      'Documento nacional 123',
      'const ticket = 1;',
      'proceder con la cita',
    ]) {
      expect({ line, caught: caught(line) }).toEqual({ line, caught: false });
    }
    expect(demoCountryDocumentHit('C' + 'C;123;Ana')).toBe(true);
    expect(demoCountryDocumentHit('INVI' + 'MA 2019DM-0019876')).toBe(true);
    expect(demoCountryDocumentHit('invi' + 'ma 2019')).toBe(true);
    expect(demoCountryDocumentHit('Ced' + 'ula de identidad')).toBe(true);
    expect(demoCountryDocumentHit('Documento nacional;DEMO-I001')).toBe(false);
    // M9: siglas de otros países como palabra, en cualquier caja.
    for (const acronym of [
      'DNI',
      'nie',
      'NIF',
      'Nit',
      'RUT',
      'rif',
      'CURP',
      'cpf',
      'ruc',
      'CUIL',
      'Cuit',
      'nuip',
    ]) {
      expect({
        acronym,
        caught: COUNTRY_DOC_ACRONYM.test(`tipo ${acronym}: 1`),
      }).toEqual({
        acronym,
        caught: true,
      });
    }
    for (const word of [
      'unit',
      'nitrilo',
      'route',
      'GUA-NTR-M',
      'niece',
      'riffle',
    ]) {
      expect({ word, caught: COUNTRY_DOC_ACRONYM.test(word) }).toEqual({
        word,
        caught: false,
      });
    }
    expect(
      COUNTRY_DOC_ACRONYM.test(
        fold(
          '      : `${clinic.legalName} · NI' + 'T/NI' + 'F ${clinic.taxId}`,',
        ),
      ),
    ).toBe(true);
    expect(
      COUNTRY_DOC_ACRONYM.test(
        fold('      : `${clinic.legalName} · Id. fiscal ${clinic.taxId}`,'),
      ),
    ).toBe(false);
    expect(LONG_DOCUMENT_NAME.test('Tarjeta' + ' de identidad')).toBe(true);
    expect(LONG_DOCUMENT_NAME.test('Extranjería')).toBe(true);
    expect(isLegacyKeyLiteral('tarjetade' + 'identidad')).toBe(true);
    expect(isLegacyKeyLiteral('Tarjeta de ' + 'identidad')).toBe(false);
    expect(
      LEGACY_TRANSLATION.test('docTypeLabel: docTypeFromCode(row.docType)'),
    ).toBe(true);
    expect(DOC_TYPE_NAME_RESOLUTION.test('DOC_TYPE_LABEL[type]')).toBe(true);
    expect(DOC_TYPE_NAME_RESOLUTION.test('DOC_TYPE_LABEL_MAX')).toBe(false);
  });
});

/**
 * AC3 (DX-312, R3, pre-flight I7): ningún fichero de producción de `src/`, en
 * ningún módulo ni capa, decide una regla por el país de la sede. Los patrones
 * (PATTERNS §8) se aplican al fichero sin comentarios y se arman por partes.
 * Excepciones: la proyección legada y los legados R12 de recetas, cada uno
 * con su cabecera G5.3. (La tabla provisional de indicativos y su excepción
 * las borró DX-329.)
 *
 * Límite conocido: las guardas miran el texto, no siguen valores. Lo que
 * queda para la revisión:
 * - un alias sin «country» en el nombre (`const c = location.country;
 *   c === 'VE'`, o `const { country: c } = location`);
 * - la comparación con una constante con nombre en minúsculas o mixta
 *   (`country === veCode`). En MAYÚSCULAS (`=== VE_CODE`) o como miembro de
 *   dos letras (`=== Country.VE`) sí se ve;
 * - `Reflect.get(T, country)` y cualquier búsqueda con el país en un argumento
 *   que no sea el primero de un método de la lista de `MEMBERSHIP_CALL`;
 * - las reglas por país en SQL (como el `CASE l."country"` del barrido de
 *   G1, que borró DX-351): solo se recorre TS de `src/`.
 *
 * `T?.[country]`, `Object.hasOwn(T, country)` y `.findIndex`, `.filter`,
 * `.every` y `.exec` con el país en el argumento sí se ven (revisión final
 * de DX-312, M4).
 */
const COUNTRY = 'coun' + 'try';
const COUNTRY_EXCEPTIONS = [
  join(PRESCRIPTIONS, 'domain', 'legacy-prescription.ts'),
  join(PRESCRIPTIONS, 'domain', 'prescription-hash.ts'),
];
const COUNTRY_EXCEPTION_HEADER = 'Excepción G5.3 (DX-334)';
const CLINIC_COUNTRY = new RegExp('\\b' + 'Clinic' + 'Country' + '\\b');

/** Una expresión con «country»: `country`, `location.countryCode`, `x?.country`. */
const C = `[\\w$.?!()\\[\\]]*${COUNTRY}[\\w$]*(?:\\??\\.[\\w$]+|\\(\\))*`;
/**
 * Un literal de texto no vacío, con cualquier comilla; `group` es el número
 * de su grupo de comilla en el patrón entero.
 */
const L = (group: number): string => `(['"\`])[^'"\`\\n]{1,40}\\${group}`;
/** `typeof país` compara el tipo, no el país. */
const C_OPERAND = `(?<!typeof\\s+)${C}`;
const countryPattern = (source: string): RegExp => new RegExp(source, 'gi');
const COUNTRY_COMPARE = countryPattern(
  `(?:${C_OPERAND}\\s*[!=]==?\\s*${L(1)})|(?:${L(2)}\\s*[!=]==?\\s*${C_OPERAND})`,
);
/**
 * Una constante con nombre en lugar del literal: `VE_CODE` (MAYÚSCULAS, con
 * al menos dos caracteres) o un miembro de dos letras (`Country.VE`). Sin
 * `i`: `country === previous` o `country === other.country` no cuentan.
 */
const NAMED_CODE =
  '(?:\\b[A-Z][A-Z0-9_]+\\b(?![\\w$.(])|\\b[\\w$]+\\??\\.[A-Z]{2}\\b(?![\\w$.(]))';
/** `C_OPERAND` sin `i` en el patrón: «country» en cualquier caja, a mano. */
const C_OPERAND_ANY_CASE = C_OPERAND.replace(
  COUNTRY,
  [...COUNTRY].map((ch) => `[${ch}${ch.toUpperCase()}]`).join(''),
);
const COUNTRY_NAMED_COMPARE = new RegExp(
  `(?:${C_OPERAND_ANY_CASE}\\s*[!=]==?\\s*${NAMED_CODE})|(?:${NAMED_CODE}\\s*[!=]==?\\s*${C_OPERAND_ANY_CASE})`,
  'g',
);
/** Un `case` de dos letras, con cualquier comilla y en cualquier caja. */
const TWO_LETTER_CASE = /case\s*(['"`])[A-Za-z]{2}\1\s*:/i;
const COUNTRY_LOOKUPS = [
  `${C}\\s*\\??\\.(?:startsWith|endsWith|includes|indexOf|localeCompare|match|test)\\(`,
  `[\\w$\\])]\\s*(?:\\?\\.\\s*)?\\[\\s*${C}\\s*\\]`,
  `${C}\\s+in\\s+[\\w$]`,
].map(countryPattern);
/** `.get(país)`, salvo sobre `countries` o una `*Whitelist`. */
const COUNTRY_GET = countryPattern(`(\\b[\\w$]+)\\??\\.get\\(\\s*${C}\\s*\\)`);
/**
 * Una búsqueda de pertenencia sobre cualquier receptor: un array (con nombre,
 * en línea o con `as const`), un `Set`, `Object.keys(T)`, `Object.hasOwn` o
 * una expresión regular. Se mira el argumento entero, no el receptor.
 */
const MEMBERSHIP_CALL =
  /(\b[\w$]+)?\s*\??\.(?:includes|has|hasOwn|test|exec|indexOf|some|find|findIndex|filter|every)\s*\(/g;
const isCountryAllowList = (receiver: string): boolean =>
  /^(countries|\w*whitelist)$/i.test(receiver);
const ISO_CODES: ReadonlySet<string> = new Set(
  ISO3166_COUNTRIES.map((country) => country.code),
);
const COUNTRY_NAME = /colombi|espa[ñn]a|venezuel|\bCO o ES\b|campos legales/i;
const countryNameHit = (line: string): boolean => COUNTRY_NAME.test(fold(line));

/**
 * El texto sin comentarios (`/* … *\/` y `// …`), cambiados por espacios y
 * con los saltos de línea intactos para conservar el número de línea. Los
 * literales de texto se saltan, para no confundir `'https://…'` con un
 * comentario.
 */
const withoutComments = (text: string): string =>
  text.replace(
    /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (token) => (token.startsWith('/') ? token.replace(/[^\n]/g, ' ') : token),
  );

/** Línea (desde 1) de cada coincidencia de `pattern` (con `g`) en `text`. */
const matchLines = (
  text: string,
  pattern: RegExp,
  accept: (match: RegExpExecArray) => boolean = () => true,
): number[] =>
  [...text.matchAll(pattern)]
    .filter(accept)
    .map((match) => text.slice(0, match.index).split('\n').length);

const compareHits = (code: string): number[] => [
  ...new Set([
    ...matchLines(code, COUNTRY_COMPARE),
    ...matchLines(code, COUNTRY_NAMED_COMPARE),
  ]),
];
/**
 * `switch (…country…) {` con un `case` de dos letras en su bloque, antes de
 * otro `switch` anidado. La cabecera va equilibrada: `switch (norm(x.country))`
 * y `switch (this.country())` también cuentan.
 */
const switchHits = (code: string): number[] =>
  matchLines(code, /\bswitch\s*\(/g, (match) => {
    const headStart = match.index + match[0].length - 1;
    const head = callArgument(code, headStart);
    if (!new RegExp(COUNTRY, 'i').test(head)) return false;
    const after = code.slice(headStart + head.length + 2);
    const brace = /^\s*\{/.exec(after);
    if (!brace) return false;
    const body = callArgument(after, brace[0].length - 1);
    return TWO_LETTER_CASE.test(body.split(/\bswitch\s*\(/)[0]);
  });
const lookupHits = (code: string): number[] => [
  ...new Set([
    ...COUNTRY_LOOKUPS.flatMap((pattern) => matchLines(code, pattern)),
    ...matchLines(code, COUNTRY_GET, (match) => !isCountryAllowList(match[1])),
    ...matchLines(
      code,
      MEMBERSHIP_CALL,
      (match) =>
        !(match[1] && isCountryAllowList(match[1])) &&
        new RegExp(COUNTRY, 'i').test(
          callArgument(code, match.index + match[0].length - 1),
        ),
    ),
  ]),
];
/**
 * Cada objeto literal más interno con ≥ 2 claves, todas de dos letras, y ≥ 2
 * distintas que son códigos ISO 3166-1 (en mayúsculas). Exigir que todas sean
 * de dos letras deja pasar `{ SI, NO, NO_SE }` y `{ kind, at, by }`.
 */
const countryKeyedHits = (code: string): number[] =>
  matchLines(code, /\{[^{}]*\}/g, ([object]) => {
    const keys = [
      ...object.matchAll(/(?:^|[,{])\s*['"]?([\w$]+)['"]?\s*:(?!:)/g),
    ].map((key) => key[1]);
    const isoKeys = new Set(
      keys.map((key) => key.toUpperCase()).filter((key) => ISO_CODES.has(key)),
    );
    return (
      keys.length >= 2 &&
      keys.every((key) => /^[A-Za-z]{2}$/.test(key)) &&
      isoKeys.size >= 2
    );
  });
/**
 * `import … from '…'`, `export … from '…'`, `import '…'`, `import('…')` o
 * `require('…')`, también en varias líneas (DX-329, pre-flight m10).
 */
const IMPORT_STATEMENT =
  /\b(?:import|export)\s+(?:type\s+)?[^;'"`]*?\bfrom\s*(['"])[^'"]+\1|\bimport\s*\(\s*(['"])[^'"]+\2\s*\)|\brequire\s*\(\s*(['"])[^'"]+\3\s*\)|\bimport\s*(['"])[^'"]+\4/g;
const PHONE_LIBRARY = 'libphone' + 'number-js';
const FORBIDDEN_DOMAIN_IMPORT = new RegExp(
  [CLINIC_COUNTRY.source, 'legacy-clinic-' + COUNTRY, PHONE_LIBRARY].join('|'),
);
const domainImportHits = (code: string): number[] =>
  matchLines(code, IMPORT_STATEMENT, ([statement]) =>
    FORBIDDEN_DOMAIN_IMPORT.test(statement),
  );

/** `fichero:línea` de cada coincidencia de `hits` sobre el código sin comentarios. */
const countryOffenders = (
  files: string[],
  hits: (code: string) => number[],
): string[] =>
  files.flatMap((file) =>
    hits(withoutComments(readFileSync(file, 'utf8'))).map(
      (line) => `${relative(SRC, file)}:${line}`,
    ),
  );

describe('país de la sede libre (DX-312)', () => {
  const production = tsFiles(SRC).filter(isProduction);
  const ruled = production.filter((file) => !COUNTRY_EXCEPTIONS.includes(file));
  const DOMAIN = `${sep}domain${sep}`;
  const MODULES = join(SRC, 'modules') + sep;

  it('architecture: no production file compares a country with a literal, in either order and any case', () => {
    expect(ruled.length).toBeGreaterThan(500);
    expect(countryOffenders(ruled, compareHits)).toEqual([]);
  });

  it('architecture: no production file switches on a country with a two-letter case', () => {
    expect(countryOffenders(ruled, switchHits)).toEqual([]);
  });

  it('architecture: no production file looks a country up in a list, a table or a string method', () => {
    expect(countryOffenders(ruled, lookupHits)).toEqual([]);
  });

  it('architecture: no production file keys an object by country codes', () => {
    expect(countryOffenders(ruled, countryKeyedHits)).toEqual([]);
  });

  it('architecture: no domain file imports ClinicCountry, the legacy projection or libphonenumber-js', () => {
    const domain = production.filter(
      (file) => file.startsWith(MODULES) && file.includes(DOMAIN),
    );
    expect(domain.length).toBeGreaterThan(100);
    expect(countryOffenders(domain, domainImportHits)).toEqual([]);
  });

  it('architecture: ClinicCountry exists neither in the schema nor in src (DX-373)', () => {
    // Todo `src` (también pruebas, salvo esta guarda, que lo nombra en sus
    // títulos) y el esquema: el enum es ya `LegacyPrescriptionCountry`, solo
    // de las recetas legadas.
    const files = [
      ...tsFiles(SRC).filter((file) => file !== __filename),
      join(PRISMA_DIR, 'schema.prisma'),
    ];
    expect(files.length).toBeGreaterThan(500);
    const naming = files.filter((file) =>
      CLINIC_COUNTRY.test(readFileSync(file, 'utf8')),
    );
    expect(naming.map((file) => relative(ROOT, file))).toEqual([]);
    expect(
      existsSync(
        join(SRC, 'shared', 'locations', 'legacy-clinic-' + COUNTRY + '.ts'),
      ),
    ).toBe(false);
  });

  it('architecture: the location and registration code names no country', () => {
    const files = [
      join(SRC, 'modules', 'locations'),
      join(SRC, 'modules', 'auth'),
      join(SRC, 'shared', 'locations'),
      join(SRC, 'shared', 'phone'),
    ]
      .flatMap(tsFiles)
      .filter(isProduction);
    expect(files.length).toBeGreaterThan(30);
    expect(offending(files, countryNameHit)).toEqual([]);
  });

  it('every country exception file carries the G5.3 header', () => {
    for (const file of COUNTRY_EXCEPTIONS) {
      expect({
        file: relative(SRC, file),
        header: readFileSync(file, 'utf8')
          .slice(0, 200)
          .includes(COUNTRY_EXCEPTION_HEADER),
      }).toEqual({ file: relative(SRC, file), header: true });
    }
  });

  it('the country patterns catch each form and skip neutral text', () => {
    /** Cada guarda que atrapa `snippet`, como si fuera un fichero de producción. */
    const caughtBy = (snippet: string): string[] => {
      const code = withoutComments(snippet);
      return [
        ['compare', compareHits(code).length > 0],
        ['switch', switchHits(code).length > 0],
        ['lookup', lookupHits(code).length > 0],
        ['keys', countryKeyedHits(code).length > 0],
        ['domainImport', domainImportHits(code).length > 0],
        ['clinicCountry', CLINIC_COUNTRY.test(code)],
        ['name', snippet.split('\n').some(countryNameHit)],
      ].flatMap(([guard, hit]) => (hit ? [guard as string] : []));
    };
    const LOC = `location.${COUNTRY}`;
    const VE = 'Venez' + 'uela';
    for (const [snippet, guard] of [
      [`if ('VE' === ${LOC}) {}`, 'compare'],
      [`if (${LOC} === 've') {}`, 'compare'],
      [`${COUNTRY} == "VE"`, 'compare'],
      [`${COUNTRY} !== \`VE\``, 'compare'],
      [`${LOC} === '${VE}'`, 'compare'],
      [`['VE', 'CO'].includes(${LOC})`, 'lookup'],
      [`['VE','CO'].indexOf(${COUNTRY})`, 'lookup'],
      [`${LOC}.startsWith('V')`, 'lookup'],
      [`TABLE[${LOC}Code]`, 'lookup'],
      [`${COUNTRY}Code in CODES`, 'lookup'],
      [`CURRENCY_BY_COUNTRY.get(${LOC})`, 'lookup'],
      [`(['VE', 'CO'] as const).includes(${COUNTRY})`, 'lookup'],
      [`ALLOWED.includes(${LOC})`, 'lookup'],
      [`new Set(['VE', 'CO']).has(${COUNTRY})`, 'lookup'],
      [`Object.keys(TABLE).includes(${COUNTRY})`, 'lookup'],
      [`/^(VE|CO)$/.test(${COUNTRY})`, 'lookup'],
      [`RULES.some((code) => code === ${LOC})`, 'lookup'],
      [`RULES?.[${LOC}]`, 'lookup'],
      [`RULES ?. [${COUNTRY}Code]`, 'lookup'],
      [`Object.hasOwn(RULES, ${LOC})`, 'lookup'],
      [`CODES.findIndex((code) => code === ${LOC})`, 'lookup'],
      [`CODES.filter((code) => code === ${COUNTRY})`, 'lookup'],
      [`CODES.every((code) => code !== ${COUNTRY})`, 'lookup'],
      [`/^(VE|CO)$/.exec(${COUNTRY})`, 'lookup'],
      [`if (${LOC} === VE_CODE) {}`, 'compare'],
      [`if (VE_CODE !== phone${'Coun' + 'try'}) {}`, 'compare'],
      [`${LOC}Code === Country.VE`, 'compare'],
      [`switch (norm(${LOC})) {\n  case 'VE':\n    break;\n}`, 'switch'],
      [`switch (this.${COUNTRY}()) {\n  case 've':\n    break;\n}`, 'switch'],
      [`switch (${LOC}) {\n  case 'VE':\n    break;\n}`, 'switch'],
      [`const t = { VE: 'VES', CO: 'COP' };`, 'keys'],
      [`const t = { ve: 'VES', co: 'COP' };`, 'keys'],
      [`const t = { 'VE': 1, "CO": 2 };`, 'keys'],
      [
        `import { ${'Clinic' + 'Country'} } from '@prisma/client';`,
        'clinicCountry',
      ],
      [
        `import { ${'Clinic' + 'Country'} } from '@prisma/client';`,
        'domainImport',
      ],
      [`// ${'Espa' + 'na'}`, 'name'],
      [`'${'COLOM' + 'BIA'}'`, 'name'],
    ]) {
      expect({ snippet, caught: caughtBy(snippet).includes(guard) }).toEqual({
        snippet,
        caught: true,
      });
    }
    for (const snippet of [
      // inventory/domain/stock-signing.ts:29
      `switch (direction) {\n  case 'IN':\n    return 1;\n}`,
      // cancellation-fees/application/cancellation-fee.use-cases.ts:280
      `switch (status) {\n  case 'OK':\n    return true;\n}`,
      `switch (kind(${COUNTRY})) {\n  case 'phone':\n    return 1;\n}`,
      `switch (${COUNTRY}) {\n  default:\n    switch (mode) {\n      case 'AB':\n    }\n}`,
      `const labels = { SI: 'Sí', NO: 'No', NO_SE: 'No sé' };`,
      `const event = { kind: 'X', at: d, by: u };`,
      `const where = { OR: [a, b] };`,
      `const where = { OR: [a, b], AND: [c] };`,
      `validateCountry(raw, countries)`,
      `countries.has(code)`,
      `this.${COUNTRY}Whitelist.has(${COUNTRY})`,
      `normalizeMobile(phone, defaultRegion)`,
      `suggestedPhoneRegion(location.${COUNTRY})`,
      `// ${COUNTRY} === 'CO'`,
      `/** ${COUNTRY}Code === \`${COUNTRY}Code\` */`,
      `${COUNTRY} === ''`,
      `if (typeof ${COUNTRY} !== 'string') {}`,
      `if ('string' === typeof ${COUNTRY}) {}`,
      `if (${LOC} === dto.${COUNTRY}) {}`,
      `if (${COUNTRY} !== previous) {}`,
      `${COUNTRY} === MAX_LENGTH.length`,
      `items.filter((item) => item.active)`,
      `// País de la sede`,
    ]) {
      expect({ snippet, caughtBy: caughtBy(snippet) }).toEqual({
        snippet,
        caughtBy: [],
      });
    }
  });
});

/**
 * DX-329 (R2, R11, §5; pre-flight m10): el teléfono con `libphonenumber-js`,
 * sobre el código de producción sin comentarios:
 * - solo el adaptador importa la librería, en cualquier forma de
 *   `IMPORT_STATEMENT`;
 * - ninguna función de teléfono recibe un país como región. Su argumento de
 *   región (el segundo; el primero en `phoneRegionOrNull` y
 *   `callingCodeOf`) sale de `callArgument`, equilibrado y en varias líneas,
 *   y no nombra «country». `suggestedPhoneRegion(país)` no está en la lista:
 *   es la sugerencia de R2, y su cuerpo puede pasar el país a
 *   `phoneRegionOrNull`;
 * - no queda tabla de indicativos ni patrón de móvil por indicativo: ni los
 *   nombres retirados, ni un objeto `{ VE: '58' }` (claves de dos letras en
 *   mayúsculas, valores de 1-3 dígitos), ni pares `['57', /…/]`;
 * - el módulo de teléfono y el dominio no nombran un país: `countryNameHit`
 *   o un nombre de la lista ISO entera, en español o en inglés
 *   (`Intl.DisplayNames('en')`), sin tildes. Solo el literal `'Reunión'` se
 *   salta (el tipo de bloque de agenda).
 *
 * Límites conocidos (las guardas miran el texto, no siguen valores):
 * - un alias o una variable con otro nombre (`const r = patient.countryCode;
 *   parsePhone(p, r)`, `const { country: c } = location`);
 * - una importación de la librería con un especificador dinámico o en
 *   plantilla (`require(\`…\`)`, `import(nombre)`);
 * - los nombres de país en otras lenguas que no sean español ni inglés, y
 *   fuera del módulo de teléfono y del dominio;
 * - los comentarios (se quitan antes de mirar) y lo que no es `src/`: el
 *   informe `prisma/scripts/phones-report.ts` importa la librería y guarda
 *   una tabla de 24 indicativos solo para comparar.
 */
const PHONE_ADAPTER = join(SRC, 'shared', 'phone', 'phone-number.ts');
const PHONE_LIBRARY_SPECIFIER = new RegExp(
  `(['"])${PHONE_LIBRARY}(?:/[^'"]*)?\\1`,
);
const phoneLibraryHits = (code: string): number[] =>
  matchLines(code, IMPORT_STATEMENT, ([statement]) =>
    PHONE_LIBRARY_SPECIFIER.test(statement),
  );

const PHONE_FUNCTIONS = [
  'readPhone',
  'parsePhone',
  'phoneReadings',
  'whatsAppDigits',
  'phoneInternational',
  'withPhoneInternational',
  'normalizeMobile',
  'whatsappOfferPhone',
  'normalizePhone',
  'phoneRegionOrNull',
  'callingCodeOf',
];
/** Las funciones cuyo primer argumento es la región. */
const REGION_FIRST = new Set(['phoneRegionOrNull', 'callingCodeOf']);
const PHONE_CALL = new RegExp(`\\b(${PHONE_FUNCTIONS.join('|')})\\s*\\(`, 'g');
/** Los argumentos de primer nivel de lo que devuelve `callArgument`. */
function topLevelArguments(inside: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inside.length; i += 1) {
    if ('([{'.includes(inside[i])) depth += 1;
    else if (')]}'.includes(inside[i])) depth -= 1;
    else if (inside[i] === ',' && depth === 0) {
      parts.push(inside.slice(start, i));
      start = i + 1;
    }
  }
  return [...parts, inside.slice(start)];
}
/**
 * Lo que ocupa el cuerpo de cada `function suggestedPhoneRegion(…) {…}`. Las
 * declaraciones (`function callingCodeOf(region: CountryCode)`) no son
 * llamadas y se saltan.
 */
function suggestionBodies(code: string): [number, number][] {
  return [...code.matchAll(/\bfunction\s+suggestedPhoneRegion\s*\(/g)].map(
    (match) => {
      const params = match.index + match[0].length - 1;
      const open = code.indexOf(
        '{',
        params + callArgument(code, params).length + 2,
      );
      return [open, open + callArgument(code, open).length + 1];
    },
  );
}
const countryRegionHits = (code: string): number[] => {
  const bodies = suggestionBodies(code);
  return matchLines(code, PHONE_CALL, (match) => {
    if (
      /\bfunction\s+$/.test(
        code.slice(Math.max(0, match.index - 20), match.index),
      ) ||
      (match[1] === 'phoneRegionOrNull' &&
        bodies.some(([from, to]) => match.index > from && match.index < to))
    ) {
      return false;
    }
    const args = topLevelArguments(
      callArgument(code, match.index + match[0].length - 1),
    );
    // Sin el tipo de un `as` (`region as CountryCode`): el tipo no es un país.
    const region = (args[REGION_FIRST.has(match[1]) ? 0 : 1] ?? '').replace(
      /\bas\s+[A-Z][\w.]*/g,
      '',
    );
    return new RegExp(COUNTRY, 'i').test(region);
  });
};

const RETIRED_PHONE_NAMES = new RegExp(
  '\\b(?:' +
    [
      'PROVISIONAL_' + 'CALLING_CODES',
      'callingCodeOf' + 'Country',
      'MOBILE_BY_' + 'CALLING_CODE',
      'toE164' + 'Digits',
      'toWhatsApp' + 'Number',
    ].join('|') +
    ')\\b',
  'g',
);
const CALLING_CODE_ENTRY = /^(['"]?)[A-Z]{2}\1\s*:\s*(['"`])\d{1,3}\2$/;
const CALLING_CODE_PAIR = /\[\s*(['"`])\d{1,3}\1\s*,\s*(?:\/|new\s+RegExp\b)/g;
const callingCodeTableHits = (code: string): number[] => [
  ...new Set([
    ...matchLines(code, RETIRED_PHONE_NAMES),
    ...matchLines(code, /\{[^{}]*\}/g, ([object]) => {
      const entries = topLevelArguments(object.slice(1, -1))
        .map((entry) => entry.trim())
        .filter(Boolean);
      return (
        entries.length > 0 &&
        entries.every((entry) => CALLING_CODE_ENTRY.test(entry))
      );
    }),
    ...matchLines(code, CALLING_CODE_PAIR),
  ]),
];

/** Los nombres de la lista ISO en español (CLDR) y en inglés, sin tildes. */
const ENGLISH_REGION_NAMES = new Intl.DisplayNames('en', { type: 'region' });
const ISO_COUNTRY_NAMES = [
  ...new Set(
    ISO3166_COUNTRIES.flatMap((country) => [
      fold(country.name),
      fold(ENGLISH_REGION_NAMES.of(country.code) ?? country.name),
    ]),
  ),
];
const ISO_COUNTRY_NAME = new RegExp(
  '(?<![\\p{L}\\p{N}_$])(?:' +
    ISO_COUNTRY_NAMES.map((name) =>
      name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    ).join('|') +
    ')(?![\\p{L}\\p{N}_$])',
  'iu',
);
/**
 * El literal `'Reunión'`, y solo él: es el tipo de bloque de agenda
 * (`schedule-block-rules.ts`), no el territorio. «Reunión» en cualquier otro
 * sitio sí cuenta.
 */
const MEETING_LITERAL = /(['"`])Reunión\1/gu;
const phoneCountryNameHit = (line: string): boolean => {
  const text = line.normalize('NFC').replace(MEETING_LITERAL, "''");
  return countryNameHit(text) || ISO_COUNTRY_NAME.test(fold(text));
};
const phoneNameHits = (code: string): number[] =>
  code
    .split('\n')
    .flatMap((line, i) => (phoneCountryNameHit(line) ? [i + 1] : []));

describe('teléfono con libphonenumber (DX-329)', () => {
  const production = tsFiles(SRC).filter(isProduction);
  const DOMAIN = `${sep}domain${sep}`;
  const MODULES = join(SRC, 'modules') + sep;
  const PHONE_DIR = join(SRC, 'shared', 'phone') + sep;

  it('architecture: only src/shared/phone/phone-number.ts imports libphonenumber-js', () => {
    expect(production.length).toBeGreaterThan(500);
    const importing = production.filter(
      (file) => countryOffenders([file], phoneLibraryHits).length > 0,
    );
    expect(importing.map((file) => relative(SRC, file))).toEqual([
      relative(SRC, PHONE_ADAPTER),
    ]);
  });

  it('architecture: no phone function receives a country as its region', () => {
    expect(countryOffenders(production, countryRegionHits)).toEqual([]);
  });

  it('architecture: no calling-code table or mobile pattern by calling code survives', () => {
    expect(countryOffenders(production, callingCodeTableHits)).toEqual([]);
  });

  it('architecture: the phone module names no country', () => {
    const files = production.filter(
      (file) =>
        file.startsWith(PHONE_DIR) ||
        (file.startsWith(MODULES) && file.includes(DOMAIN)),
    );
    expect(files.filter((file) => file.startsWith(PHONE_DIR))).toContain(
      PHONE_ADAPTER,
    );
    expect(files.length).toBeGreaterThan(100);
    expect(countryOffenders(files, phoneNameHits)).toEqual([]);
  });

  it('the phone patterns catch each form and skip neutral text', () => {
    /** Cada guarda que atrapa `snippet`, como si fuera un fichero de producción. */
    const caughtBy = (snippet: string): string[] => {
      const code = withoutComments(snippet);
      return [
        ['region', countryRegionHits(code).length > 0],
        ['table', callingCodeTableHits(code).length > 0],
        ['import', phoneLibraryHits(code).length > 0],
        ['name', phoneNameHits(code).length > 0],
      ].flatMap(([guard, hit]) => (hit ? [guard as string] : []));
    };
    const LOC = `location.${COUNTRY}`;
    for (const [snippet, guard] of [
      [`parsePhone(p, ${LOC})`, 'region'],
      [`whatsAppDigits(\n  ctx.patient.phone,\n  ctx.${LOC},\n)`, 'region'],
      [`normalizeMobile(p, patient.${COUNTRY}Code)`, 'region'],
      [`whatsAppDigits(p, x?.${COUNTRY})`, 'region'],
      [`phoneRegionOrNull(patient.${COUNTRY}Code)`, 'region'],
      [`callingCodeOf(${LOC} as CountryCode)`, 'region'],
      [
        `parsePhone(\`+\${callingCodeOf(patient.${COUNTRY}Code)}\${d}\`, null)`,
        'region',
      ],
      [`{ VE: '58', CO: '57' }`, 'table'],
      [`[['57', /^3\\d{9}$/]]`, 'table'],
      [`const n = ${'toE164' + 'Digits'}(p);`, 'table'],
      [`import { parsePhoneNumber } from '${PHONE_LIBRARY}'`, 'import'],
      [`require('${PHONE_LIBRARY}/max')`, 'import'],
      [`await import('${PHONE_LIBRARY}')`, 'import'],
      [`export { isValidPhoneNumber } from '${PHONE_LIBRARY}'`, 'import'],
      [`const x = '${'Venez' + 'uela'}';`, 'name'],
      [`const x = '${'Per' + 'ú'}';`, 'name'],
      [`const x = '${'Bra' + 'zil'}';`, 'name'],
      [`const x = '${'Germ' + 'any'}';`, 'name'],
      [`const x = '${'Sp' + 'ain'}';`, 'name'],
      [`const x = 'Reunión de la isla';`, 'name'],
      [`const x = '${'Réun' + 'ion'}';`, 'name'],
      [`const ${'Reun' + 'ion'} = 1;`, 'name'],
    ]) {
      expect({ snippet, caught: caughtBy(snippet).includes(guard) }).toEqual({
        snippet,
        caught: true,
      });
    }
    for (const snippet of [
      `parsePhone(p, location.defaultPhoneRegion)`,
      `suggestedPhoneRegion(${COUNTRY})`,
      `export function suggestedPhoneRegion(\n  ${COUNTRY}: string | null,\n): PhoneRegion | null {\n  return phoneRegionOrNull(${COUNTRY});\n}`,
      `phoneRegionOrNull(location.defaultPhoneRegion)`,
      `callingCodeOf(region as CountryCode)`,
      `normalizeMobile(p, region)`,
      `normalizePhone(patch.phone)`,
      `{ SI: 'Sí', NO: 'No' }`,
      `{ id: '1', at: '2' }`,
      `// parsePhone(p, ${COUNTRY})`,
      `[ScheduleBlockKind.MEETING]: 'Reunión'`,
      `import { readPhone } from '../../shared/phone/phone-number';`,
    ]) {
      expect({ snippet, caughtBy: caughtBy(snippet) }).toEqual({
        snippet,
        caughtBy: [],
      });
    }
  });
});

/**
 * DX-368: ningún texto de producción pone de ejemplo un teléfono, una moneda,
 * una dirección o una ciudad de un país. Los ejemplos de moneda dicen «código
 * ISO 4217 de 3 letras»; los de teléfono, que lleva el indicativo, sin número.
 * Los documentos los guarda ya DX-327 (siglas de otros países, arriba).
 * Recorre todo el código de producción, comentarios incluidos, salvo la
 * ciudad, que los comentarios de zona horaria sí nombran.
 */
const ISO4217 = new Set(ISO4217_CURRENCIES.map((currency) => currency.code));

/** `example: 'XXX'` u `example: { XXX: … }` con un código ISO 4217. */
function currencyExampleHit(line: string): boolean {
  const value = /\bexample:\s*['"`]([A-Z]{3})['"`]/.exec(line);
  const key = /\bexample:\s*\{\s*['"]?([A-Z]{3})['"]?\s*:/.exec(line);
  return [value, key].some((match) => match !== null && ISO4217.has(match[1]));
}

/** «p. ej. XXX», «e.g. "XXX"», «por ejemplo XXX» con un código ISO 4217. */
function currencyForExampleHit(line: string): boolean {
  const match =
    /(?:p\.\s*ej\.|e\.\s*g\.|por ejemplo|ejemplo:)\s*[«"'`(]?([A-Z]{3})\b/i.exec(
      line,
    );
  return match !== null && ISO4217.has(match[1]);
}

/**
 * Un teléfono con indicativo real (`+57 601…`, `+34612…`, `+57…`); deja pasar
 * `U+202E`, `UTC+11`, `N+1`, `+20 %`, `+2 p.p.` y el ficticio `+00 000…`.
 */
const PHONE_EXAMPLE = /(?<![\w+])\+[1-9]\d{0,2}(?:[\s-]?\d{2,}|…|\.\.\.)/;

/**
 * Un literal que es solo un teléfono en formato nacional, sin indicativo
 * (`'310 000 0001'`, `"612 34 56 78"`): tres dígitos y dos grupos o más
 * separados por espacios. Deja pasar fechas (`'2026-10-17'`) e importes
 * (`'1 500 000'`).
 */
const NATIONAL_PHONE_EXAMPLE = /['"`>]\s*\(?\d{3}\)?(?: \d{2,4}){2,}\s*['"`<]/;

/** Dirección con número a la colombiana o similar: `Calle 1 # 2-3`, `Cra 15 #90-20`. */
const ADDRESS_EXAMPLE =
  /\b(?:Calle|Carrera|Cra|Cl|Kr|Avenida|Av|Diagonal|Dg|Transversal|Tv)\.?\s*\d+[A-Za-z]?\s*(?:#|N[°º.o]\.?)\s*\d/i;

/** Ciudades que eran ejemplo de dirección (con tilde: no son ids IANA). */
const CITY_EXAMPLE = new RegExp(['Bogot' + 'á', 'Medell' + 'ín'].join('|'));

const isComment = (line: string): boolean => /^\s*(?:\/\/|\/?\*)/.test(line);

function countryExampleHit(line: string): boolean {
  return (
    currencyExampleHit(line) ||
    currencyForExampleHit(line) ||
    PHONE_EXAMPLE.test(line) ||
    NATIONAL_PHONE_EXAMPLE.test(line) ||
    ADDRESS_EXAMPLE.test(line) ||
    (!isComment(line) && CITY_EXAMPLE.test(line))
  );
}

describe('textos sin ejemplos de un país (DX-368)', () => {
  it('architecture: no production text uses a currency, phone, address or city of one country as an example', () => {
    const production = tsFiles(SRC).filter(isProduction);
    expect(production.length).toBeGreaterThan(500);
    expect(offending(production, countryExampleHit)).toEqual([]);
  });

  it('the example patterns catch each retired form and skip neutral text', () => {
    for (const line of [
      `  @ApiProperty({ example: '${'CO' + 'P'}' })`,
      `    example: "${'EU' + 'R'}",`,
      `  @ApiProperty({ type: String, nullable: true, example: '${'VE' + 'S'}' })`,
      `    example: { ${'CO' + 'P'}: 4000, EUR: 0.92 },`,
      `'currency debe ser un código ISO 4217 de 3 letras (p. ej. ${'CO' + 'P'}).'`,
      `'Falta la moneda (código de 3 letras, p.ej. ${'MX' + 'N'}).'`,
      `/** ISO 4217 currency code, e.g. "${'CO' + 'P'}", "EUR". */`,
      `  example: '+${'57'} 300 123 4567',`,
      `hint: 'Con indicativo de país, p. ej. +${'57'} 601 555 0101'`,
      `'(p. ej. +${'34'}…)'`,
      `/** E.164 (p. ej. \`+${'57'}3101234567\`). */`,
      `    telefono: '${'310'} 000 0001',`,
      `  placeholder="${'612'} 34 56 78"`,
      `    direccion: '${'Calle'} 1 # 2-3',`,
      `  @ApiPropertyOptional({ example: '${'Cra'} 15 #90-20' })`,
      `    address: '${'Carrera'} 7 N° 72-10',`,
      `  @ApiProperty({ example: '${'Bogot' + 'á'}' })`,
      `'el 16/10 a las 20:00 en ${'Bogot' + 'á'}) o '`,
    ]) {
      expect({ line, caught: countryExampleHit(line) }).toEqual({
        line,
        caught: true,
      });
    }
    for (const line of [
      `  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })`,
      `  @ApiProperty({ example: 'BLT' })`,
      `  @ApiProperty({ example: 'America/Bogota' })`,
      `  codeHint: 'Corto y único, p. ej. EXO o CIR-3M.'`,
      `const ZERO = ['${'CO' + 'P'}', 'CLP', 'JPY'];`,
      ` * Controles y formato (p. ej. U+202E invierte el texto impreso)`,
      `  'Etc/GMT+10',`,
      ` * UTC−11 y UTC+11, también en el mismo día UTC.`,
      ` * sin N+1 — paciente,`,
      ` * PUNTOS (8 % → 10 % = +2 p.p.); el resto, en % relativo (10 → 12 = +20 %).`,
      `    telefono: '+00 000 000 0001',`,
      `    fecha: '2026-10-17',`,
      `    importe: '1 500 000',`,
      `    direccion: 'Dirección de ejemplo 123',`,
      ` * deja un abono de las 20:00 en ${'Bogot' + 'á'} fuera de`,
      `'Incluye el indicativo del país.'`,
    ]) {
      expect({ line, caught: countryExampleHit(line) }).toEqual({
        line,
        caught: false,
      });
    }
  });
});

/**
 * DX-325/DX-371: ningún texto de producción ni la demo cita una ley, una norma
 * con número o una autoridad de datos o sanitaria, comentarios incluidos: la
 * justificación de una regla es funcional, no una norma. El nombre `AUTHORITY`
 * ya lo usa DX-327 en este módulo.
 */
const NUM = String.raw`(?:n\.?[º°o]\.?\s*|no\.\s*)?`;
/** Regímenes por su sigla y normas con número, en español, inglés y portugués. */
const LAW_CITATION = new RegExp(
  String.raw`\b(?:h[aá]beas\s+data|lgpd|gdpr|rgpd|hipaa|ccpa|lopdgdd|lopd|lfpdppp|pipeda)\b` +
    String.raw`|\b(?:ley|decreto|reglamento|real\s+decreto|law|lei)\s+(?:org[aá]nica\s+|estatutaria\s+|\(ue\)\s+)?${NUM}\d` +
    String.raw`|\bresoluci[oó]n\s+${NUM}\d+\s*(?:de\s+\d{4}|\/\d{4})` +
    String.raw`|\bley\s+de\s+protecci[oó]n\s+de\s+datos|\bregulation\s+\(eu\)|\bart[ií]culo\s+\d` +
    String.raw`|\b(?:Res|[Aa]rt)\.\s*\d|\bDec\.\s*\d{3,}`,
  'i',
);
/** Autoridades de datos o sanitarias por su sigla o nombre; sensible a mayúsculas. */
const LAW_AUTHORITY = new RegExp(
  String.raw`\b(?:SIC|IN` +
    String.raw`VIMA|AEPD|AEMPS|ANMAT|COFEPRIS|ANVISA|DIGEMID|INHRR|SACS|ANPD|CNIL)\b` +
    String.raw`|\bRD\s*\d|Superintendencia`,
);
const citesLaw = (line: string): boolean =>
  LAW_CITATION.test(line) || LAW_AUTHORITY.test(line);

describe('textos sin leyes ni autoridades (DX-325)', () => {
  it('architecture: no production text or seed cites a law or an authority', () => {
    const files = [
      ...tsFiles(SRC).filter(isProduction),
      join(PRISMA_DIR, 'seed.ts'),
      // La demo (`prisma/demo/**`, `seed*.ts`): neutra desde V1.
      ...demoFiles().filter((file) => file.endsWith('.ts')),
    ];
    expect(files.length).toBeGreaterThan(500);
    expect(files.map((file) => relative(ROOT, file))).toEqual(
      expect.arrayContaining([
        join(
          'src',
          'modules',
          'data-consents',
          'application',
          'use-cases',
          'publish-privacy-policy.use-case.ts',
        ),
        join('prisma', 'seed.ts'),
      ]),
    );
    expect(offending(files, citesLaw)).toEqual([]);
  });

  it('the law patterns catch each citation and skip neutral text', () => {
    for (const line of [
      `'${'De' + 'c. 1377'} de 2013, art. 6'`,
      `'${'Le' + 'y 1581'} de 2012'`,
      `'${'Le' + 'y No. 1581'}'`,
      `'${'Re' + 's. 839'}/2017'`,
      `'${'Re' + 's. 4816'}/2008'`,
      `'${'R' + 'D 192'}/2023'`,
      `'${'Reglamento' + ' (UE) 2017'}/745'`,
      `'${'Regulation' + ' (EU)'} 2016/679'`,
      `'${'Superinten' + 'dencia'} de Industria y Comercio'`,
      `'ante la ${'S' + 'IC'}'`,
      `'Registro ${'IN' + 'VIMA'}'`,
      `'${'Real Decreto' + ' 1718'}/2010'`,
      `'${'Resolución' + ' 1995'} de 1999'`,
      `'${'Resolución' + ' No. 5'} de 2020'`,
      `'${'artículo' + ' 6'}'`,
      `'${'Ley de Protección' + ' de Datos'} Personales'`,
      `'${'Law' + ' No. 25'}.326'`,
      `'${'Lei' + ' 13'}.709'`,
      `'registro ${'IN' + 'HRR'}'`,
      `'permiso ${'SA' + 'CS'}'`,
      `// ${'Le' + 'y 1581'}, art. 6`,
      ` * ${'Res. ' + '839'}/2017`,
      `'${'AN' + 'PD'}'`,
      `'${'CN' + 'IL'}'`,
    ]) {
      expect({ line, caught: citesLaw(line) }).toEqual({
        line,
        caught: true,
      });
    }
    for (const line of [
      `'la resolución de precios del plan'`,
      `'Resolución del precio por convenio'`,
      `'Resolución 1920×1080'`,
      `'Resolución 300 ppp'`,
      `'Dec. 31'`,
      `'Leyenda del odontograma'`,
      `'ley de oferta y demanda'`,
      `'(sic)'`,
      `'basic'`,
      `'artículos de limpieza'`,
    ]) {
      expect({ line, caught: citesLaw(line) }).toEqual({
        line,
        caught: false,
      });
    }
  });
});

/**
 * DX-323/DX-325: Dentalix es un producto mundial; ningún país es el de por
 * defecto. Ni el código de producción ni sus comentarios, el esquema o el seed
 * de referencia nombran Colombia, sus leyes y autoridades, su zona, locale o
 * prefijo, sus aseguradoras y siglas sanitarias o fiscales, ni sus ciudades.
 * A diferencia de la guarda de leyes (DX-325), aquí los comentarios también
 * cuentan: un comentario que justifica el código con una ley de un país es lo
 * que vuelve a colar la regla. Los literales se arman por partes para que este
 * fichero no se cite a sí mismo.
 */
const COLOMBIA_TERMS: ReadonlyArray<[string, RegExp]> = [
  ['país', new RegExp('colombi', 'i')],
  [
    'zona o ciudad',
    new RegExp(
      'bogot[aá]|medell[ií]n|barranquilla|antioquia|cundinamarca',
      'i',
    ),
  ],
  ['locale', new RegExp('\\bes-' + 'CO\\b')],
  ['prefijo', new RegExp('(?<![\\w+])\\+' + '57\\b')],
  [
    'ley o autoridad',
    new RegExp(
      [
        '\\b15' + '81\\b',
        '\\b13' + '77\\b',
        'superinten' + 'dencia',
        '83' + '9/2017',
        '19' + '95/1999',
        '48' + '16/2008',
        'decreto\\s+7' + '80',
      ].join('|'),
      'i',
    ),
  ],
  [
    'aseguradora',
    new RegExp(
      '\\b(?:' +
        [
          'fami' + 'sanar',
          'sani' + 'tas',
          'nueva ' + 'eps',
          'su' + 'ra',
          'compen' + 'sar',
          'coo' + 'meva',
          'salud ' + 'total',
        ].join('|') +
        ')\\b',
      'i',
    ),
  ],
  [
    'sigla nacional',
    new RegExp(
      '\\b(?:' +
        [
          'EP' + 'S',
          'RI' + 'PS',
          'CU' + 'PS',
          'RE' + 'PS',
          'DI' + 'AN',
          'NI' + 'T',
        ].join('|') +
        ')\\b',
    ),
  ],
  ['figura legal de un país', new RegExp('acudi' + 'ente', 'i')],
  [
    'identificador interno',
    new RegExp(
      '\\b(?:MUTUA' +
        '_ES|PREPAGADA' +
        '_CO|EPS' +
        '_CO)\\b|[Ii]nsurer' +
        'Eps',
    ),
  ],
  [
    'valor por defecto',
    new RegExp('@default\\("(?:CO' + 'P|America/' + 'Bogota|es-' + 'CO)"\\)'),
  ],
  [
    'medio de pago o banco de un país',
    new RegExp(
      '\\b(?:' +
        [
          'ne' + 'qui',
          'davi' + 'plata',
          'banco' + 'lombia',
          'davi' + 'vienda',
          'efec' + 'ty',
          'balo' + 'to',
        ].join('|') +
        ')\\b',
      'i',
    ),
  ],
];

function colombiaHit(line: string): string | null {
  const hit = COLOMBIA_TERMS.find(([, pattern]) => pattern.test(line));
  return hit ? hit[0] : null;
}

/**
 * Los tests que prueban la migración de datos antiguos tienen que nombrar los
 * valores que traducen (DX-153, DX-326 y la propia 20261110130000). Ninguno
 * más.
 */
const OLD_IDENTIFIER_TESTS = [
  'test/payer-type-migration.int-spec.ts',
  'test/sin-colombia-identifiers-migration.int-spec.ts',
  'test/owner-nosu/migrations-data.owner-spec.ts',
  'test/patient-coverages.int-spec.ts',
].map((path) => join(ROOT, ...path.split('/')));

describe('sin Colombia (DX-323, DX-325)', () => {
  it('architecture: no test, README or doc names a Colombian internal identifier, outside the migration tests', () => {
    const files = [
      ...tsFiles(join(ROOT, 'test')),
      ...tsFiles(SRC).filter((file) => file.endsWith('.spec.ts')),
      join(ROOT, 'README.md'),
      ...allFiles(join(ROOT, 'docs')),
    ].filter(
      (file) =>
        !OLD_IDENTIFIER_TESTS.includes(file) &&
        file !== join(SRC, 'architecture', 'no-location-fallbacks.spec.ts'),
    );
    expect(files.length).toBeGreaterThan(500);
    for (const file of OLD_IDENTIFIER_TESTS)
      expect(existsSync(file)).toBe(true);
    expect(
      offending(files, (line) => colombiaHit(line) === 'identificador interno'),
    ).toEqual([]);
  });

  it('architecture: no production line, comment, schema or reference seed is Colombian', () => {
    const files = [
      ...tsFiles(SRC).filter(
        (file) =>
          isProduction(file) &&
          // Lista generada de TODAS las zonas IANA: referencia mundial.
          file !== IANA_ZONE_NAMES_FILE,
      ),
      join(PRISMA_DIR, 'schema.prisma'),
      // Semilla de referencia y demo (datos, CSV y `seed*.ts`, V1).
      ...demoFiles(),
    ];
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain(join(PRISMA_DIR, 'seed-demo.ts'));
    const hits = files.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, i) => {
          const kind = colombiaHit(line);
          return kind ? [`${relative(ROOT, file)}:${i + 1} (${kind})`] : [];
        }),
    );
    expect(hits).toEqual([]);
  });

  it('the Colombia patterns catch each retired form and skip neutral text', () => {
    for (const line of [
      `// ${'Colom' + 'bia'} (UTC-5)`,
      `  @ApiProperty({ example: 'America/${'Bogo' + 'ta'}' })`,
      ` * 20:00 en ${'Bogo' + 'tá'}`,
      `    example: '${'es-' + 'CO'}',`,
      `  phone: '+${'57'} 300 000 0000',`,
      ` * (${'Ley ' + '1581'} / RGPD)`,
      ` * (${'Dec. ' + '1377'}, art. 6)`,
      ` * ${'Res. ' + '839'}/2017`,
      ` * ${'Res. ' + '1995'}/1999 art. 18`,
      `  @ApiProperty({ example: 'Convenio ${'Su' + 'ra'} ${'EP' + 'S'}' })`,
      `'${'Fami' + 'sanar'}'`,
      `'el código ${'RE' + 'PS'} de la sede'`,
      `  : \`\${clinic.legalName} · ${'NI' + 'T'}/NIF \${clinic.taxId}\``,
      `// el ${'acudi' + 'ente'} se gestiona como responsable`,
      `  timezone String @default("America/${'Bogo' + 'ta'}")`,
      `  currency String @default("${'CO' + 'P'}")`,
      `'${'medel' + 'lín'}'`,
      `  ${'EPS' + '_CO'}`,
      `type: '${'PREPAGADA' + '_CO'}'`,
      `${'MUTUA' + '_ES'},`,
      `  migratedFrom${'Insurer' + 'Eps'}: true,`,
      `UPDATE patients SET "${'insurer' + 'Eps'}" = 'x'`,
      `notes: '${'Pago por ' + 'Ne' + 'qui'}'`,
      `'${'Davi' + 'plata'}'`,
    ]) {
      expect({ line, caught: colombiaHit(line) !== null }).toEqual({
        line,
        caught: true,
      });
    }
    for (const line of [
      `  @ApiProperty({ example: 'UTC' })`,
      `    example: 'es',`,
      `const ZERO = ['COP', 'CLP', 'JPY'];`,
      `  'nit',`,
      `  PUBLIC_SYSTEM`,
      `  migratedFromLegacyInsurer: true,`,
      `const steps = ['EPSILON'];`,
      `  repsHabilitationCode?: never;`,
      `  : \`\${clinic.legalName} · Id. fiscal \${clinic.taxId}\``,
      ` * 20:00 en una sede a UTC−5`,
      `'Tutor legal'`,
      `  timezone String @default("UTC")`,
      `'+00 000 000 0001'`,
      `'surable'`,
      `const steps = 3;`,
      `notes: 'Pago con billetera digital'`,
      `'efectivo'`,
    ]) {
      expect({ line, caught: colombiaHit(line) !== null }).toEqual({
        line,
        caught: false,
      });
    }
  });
});

/**
 * G1 (DX-330, spec §8): el plazo de la HC es de la clínica. Ni una constante
 * de 15 años, ni un texto que lo fije, ni «legal», ni las causales de un país.
 * Los literales se arman por partes para que este fichero no se delate solo.
 */
describe('el plazo de la HC es de la clínica (DX-330)', () => {
  const PRODUCTION = tsFiles(SRC).filter(isProduction);
  const PATIENTS = join(SRC, 'modules', 'patients') + sep;
  const DEMO = join(SRC, '..', 'prisma', 'demo');
  const SCHEMA = join(SRC, '..', 'prisma', 'schema.prisma');
  const FIXED_CONSTANT = 'CLINICAL_RECORD_' + 'RETENTION_YEARS';
  const FIXED_TERM = /\b\d+\s+años\b/;
  const RETENTION_WORD = /atenci[oó]n|retenci[oó]n/;
  const LEGAL_RETENTION = new RegExp('retenci[oó]n ' + 'legal');
  const COUNTRY_GROUNDS = new RegExp('DD\\.\\s?' + 'HH\\.|\\b' + 'DI' + 'H\\b');

  /**
   * Literales de texto de un fichero, sin comentarios y con los trozos unidos
   * por `+` (Prettier parte los textos largos) fundidos en uno.
   */
  const literals = (text: string): { text: string; line: number }[] => {
    const code = text
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
    const joined = code.replace(/(['"`])\s*\+\s*\1/g, '');
    return [
      ...joined.matchAll(
        /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g,
      ),
    ].map((m) => ({
      text: m[0],
      line: joined.slice(0, m.index).split('\n').length,
    }));
  };
  const fixedTermLiteral = (literal: string): boolean =>
    (FIXED_TERM.test(literal) && RETENTION_WORD.test(literal)) ||
    LEGAL_RETENTION.test(literal);
  /** `fichero:línea` de cada literal de `files` que cumple `matches`. */
  const offendingLiterals = (
    files: string[],
    matches: (literal: string) => boolean,
  ): string[] =>
    files.flatMap((file) =>
      literals(readFileSync(file, 'utf8')).flatMap((l) =>
        matches(l.text) ? [`${relative(SRC, file)}:${l.line}`] : [],
      ),
    );
  /** Un texto suelto, como si fuera el único literal de un fichero. */
  const fixedTermText = (line: string): boolean =>
    literals(line).some((l) => fixedTermLiteral(l.text));

  it('G1.1: no production file names the fixed 15-year constant', () => {
    expect(
      offending(PRODUCTION, (line) => line.includes(FIXED_CONSTANT)),
    ).toEqual([]);
  });

  it('G1.2: no patients literal fixes a number of years or says legal retention', () => {
    const patients = PRODUCTION.filter((file) => file.startsWith(PATIENTS));
    expect(offendingLiterals(patients, fixedTermLiteral)).toEqual([]);
  });

  it('G1.3: no production text, demo seed or schema comment names the grounds of a country', () => {
    const demo = existsSync(DEMO) ? tsFiles(DEMO) : [];
    const texts = offendingLiterals([...PRODUCTION, ...demo], (literal) =>
      COUNTRY_GROUNDS.test(literal),
    );
    const schema = readFileSync(SCHEMA, 'utf8')
      .split('\n')
      .flatMap((line, i) =>
        COUNTRY_GROUNDS.test(line) ? [`prisma/schema.prisma:${i + 1}`] : [],
      );
    expect([...texts, ...schema]).toEqual([]);
  });

  it('G1.4: the patterns catch each retired form and skip the clinic term', () => {
    for (const line of [
      `  message: '${'15 ' + 'años'} desde la última atención',`,
      `  summary: 'Historias en ${'retención ' + 'legal'}',`,
    ]) {
      expect({ line, caught: fixedTermText(line) }).toEqual({
        line,
        caught: true,
      });
    }
    for (const line of [
      '  message: `${years} años desde la última atención`,',
      "  reason: 'Vigencia: 12 meses',",
      `  // ${'15 ' + 'años'} de retención: comentario`,
    ]) {
      expect({ line, caught: fixedTermText(line) }).toEqual({
        line,
        caught: false,
      });
    }
    for (const line of [
      `víctimas de violaciones de ${'DD. ' + 'HH./' + 'DI' + 'H'}`,
      `razón ${'DI' + 'H'}`,
    ]) {
      expect({ line, caught: COUNTRY_GROUNDS.test(line) }).toEqual({
        line,
        caught: true,
      });
    }
    expect(COUNTRY_GROUNDS.test('Permanente (nunca se libera)')).toBe(false);
  });
});
