// Excepción G5.3 (DX-334): recetas legadas y país de sede anterior a DX-312.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  computePrescriptionHash,
  expectedPrescriptionHash,
  type PrescriptionHashInput,
} from '../src/modules/prescriptions/domain/prescription-hash';
import { generatePrescriptionVerificationCode } from '../src/modules/prescriptions/domain/prescription-verification-code';
import {
  REGIONAL_CARACAS_FIXTURE,
  REGIONAL_MADRID_FIXTURE,
  regionalLocationInsert,
} from './support/location-fixtures';

// DX-373 (fase 2 de DX-312, absorbe DX-364): fuera el último resto de
// `ClinicCountry`. Una BD desechable recibe todas las migraciones ANTERIORES
// y se siembra como la dejaba la fase 1: una sede de Madrid (el trigger le
// pone el país legado ES) y otra de Caracas (NULL), un pagador con país, una
// receta legada CO y una receta única de fase 1 (con el país de su sede y las
// letras apagadas, como las escribía la API anterior). Tras la migración:
//   - no queda trigger, función, columna ni tipo `ClinicCountry`;
//   - el enum se llama `LegacyPrescriptionCountry` y las recetas conservan su
//     país y su hash (v1/v2 y v3);
//   - una receta única nueva entra sin país y sin letras;
//   - la migración tiene la forma pactada.

const DX373 = '20270215150000_dx373_drop_clinic_country';
const ROOT = join(__dirname, '..');

function urlFor(db: string): string {
  const url = new URL(process.env.DIRECT_URL as string);
  url.pathname = `/${db}`;
  return url.toString();
}

function migrateDeploy(dir: string, url: string): void {
  execFileSync(
    join(ROOT, 'node_modules/.bin/prisma'),
    ['migrate', 'deploy', '--schema', join(dir, 'schema.prisma')],
    {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
      stdio: 'pipe',
    },
  );
}

/** Las sentencias de la migración, sin comentarios ni espacios de más. */
function statements(name: string): string[] {
  return readFileSync(
    join(ROOT, 'prisma/migrations', name, 'migration.sql'),
    'utf8',
  )
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const T = '00000000-0000-4000-8000-000000373a00';
const U_DR = '00000000-0000-4000-8000-000000373a01';
const P = '00000000-0000-4000-8000-000000373a02';
const PAYER = '00000000-0000-4000-8000-000000373a03';
const RX_LEGACY = '00000000-0000-4000-8000-000000373a10';
const RX_PHASE1 = '00000000-0000-4000-8000-000000373a11';
const RX_NEW = '00000000-0000-4000-8000-000000373a12';

const item = (quantityInWords: string | null) => ({
  position: 1,
  activeIngredient: 'Amoxicilina',
  brandName: null,
  concentration: '500 mg',
  pharmaceuticalForm: 'Cápsula',
  route: 'Oral',
  dose: '1 cápsula',
  frequency: 'Cada 8 horas',
  durationDays: 7,
  totalQuantity: 21,
  quantityUnit: 'cápsulas',
  quantityInWords,
  packages: null,
  instructions: null,
});

const base = (locationId: string) => ({
  locationId,
  issuedAt: new Date('2027-02-10T15:00:00.000Z'),
  dispensationDate: '2027-02-10',
  validUntil: '2027-03-11',
  patientId: P,
  patientName: 'Paciente Prueba',
  patientDocument: null,
  patientBirthYear: null,
  professionalId: U_DR,
  professionalName: 'Dra. Prueba',
  professionalLicense: 'RM-1',
  professionalEmail: null,
  clinicName: 'Clínica DX-373',
  locationName: 'Sede',
  locationAddress: null,
  notes: null,
  allergyOverride: false,
  allergyMatches: [],
  safetyRulesVersion: '2026-10-24',
  safetyAlerts: [],
  safetyOverrideReason: null,
});

type Content = PrescriptionHashInput & { locationId: string };

const lit = (v: string | number | boolean | null): string =>
  v === null
    ? 'NULL'
    : typeof v === 'string'
      ? `'${v.replace(/'/g, "''")}'`
      : String(v);

/** Receta y medicamento en una sentencia (el trigger exige la misma transacción). */
function insertRx(
  id: string,
  c: Content,
  country: 'CO' | 'ES' | null,
  enumName: string,
): string {
  const [i] = c.items;
  const single = c.singleFormat === true;
  return `WITH rx AS (
    INSERT INTO "prescriptions" ("id","tenantId","locationId","patientId","professionalId",
      "country","singleFormat","printQuantityInWords","issuedAt","dispensationDate",
      "validUntil","patientName","patientDocument","patientBirthYear","clinicalRecordNumber",
      "professionalName","professionalLicense","professionalEmail","clinicName",
      "locationName","locationAddress","notes","allergyOverride","allergyMatches",
      "safetyRulesVersion","safetyAlerts","safetyOverrideReason","contentHash",
      "verificationCode")
    VALUES ('${id}','${T}','${c.locationId}','${c.patientId}','${c.professionalId}',
      ${country === null ? 'NULL' : `'${country}'::"${enumName}"`}, ${single},
      ${single ? lit(c.printQuantityInWords ?? null) : 'NULL'},
      '${c.issuedAt.toISOString()}','${c.dispensationDate}','${c.validUntil}',
      ${lit(c.patientName)},${lit(c.patientDocument)},${lit(c.patientBirthYear)},
      ${lit(c.clinicalRecordNumber)},${lit(c.professionalName)},${lit(c.professionalLicense)},
      ${lit(c.professionalEmail)},${lit(c.clinicName)},${lit(c.locationName)},
      ${lit(c.locationAddress)},${lit(c.notes)},${c.allergyOverride},'[]'::jsonb,
      ${lit(c.safetyRulesVersion)},'[]'::jsonb,${lit(c.safetyOverrideReason)},
      '${computePrescriptionHash(c)}','${generatePrescriptionVerificationCode()}')
    RETURNING "id", "tenantId")
  INSERT INTO "prescription_items" ("id","tenantId","prescriptionId","position",
    "activeIngredient","brandName","concentration","pharmaceuticalForm","route","dose",
    "frequency","durationDays","totalQuantity","quantityUnit","quantityInWords",
    "packages","instructions")
  SELECT gen_random_uuid(), rx."tenantId", rx."id", ${i.position},
    ${lit(i.activeIngredient)},${lit(i.brandName)},${lit(i.concentration)},
    ${lit(i.pharmaceuticalForm)},${lit(i.route)},${lit(i.dose)},
    ${lit(i.frequency)},${i.durationDays},${i.totalQuantity},
    ${lit(i.quantityUnit)},${lit(i.quantityInWords)},${lit(i.packages)},
    ${lit(i.instructions)}
    FROM rx`;
}

describe('DX-373 · fuera ClinicCountry (int)', () => {
  const admin = new PrismaClient<Prisma.PrismaClientOptions>({
    datasources: { db: { url: process.env.DIRECT_URL } },
  });
  let db: string;
  let dir: string;
  let target: PrismaClient;
  let madrid: string;
  let caracas: string;
  let all: string[];

  const copy = (name: string): void =>
    cpSync(
      join(ROOT, 'prisma/migrations', name),
      join(dir, 'migrations', name),
      {
        recursive: true,
      },
    );

  async function scalar<V>(sql: string): Promise<V> {
    const rows = await target.$queryRawUnsafe<{ v: V }[]>(sql);
    return rows[0]?.v;
  }

  beforeAll(async () => {
    db = `dx373_mig_${process.pid}_${Date.now()}`;
    await admin.$executeRawUnsafe(`CREATE DATABASE "${db}"`);
    dir = mkdtempSync(join(tmpdir(), 'dx373-'));
    cpSync(join(ROOT, 'prisma/schema.prisma'), join(dir, 'schema.prisma'));
    cpSync(
      join(ROOT, 'prisma/migrations/migration_lock.toml'),
      join(dir, 'migrations/migration_lock.toml'),
    );
    all = readdirSync(join(ROOT, 'prisma/migrations')).filter(
      (name) => !name.endsWith('.toml'),
    );
    for (const name of all.filter((n) => n < DX373)) copy(name);
    migrateDeploy(dir, urlFor(db));
    target = new PrismaClient<Prisma.PrismaClientOptions>({
      datasources: { db: { url: urlFor(db) } },
    });

    // Fase 1: como la dejaba la API anterior a DX-373.
    await target.$executeRawUnsafe(
      `INSERT INTO "tenants" ("id","name","subdomain","updatedAt")
       VALUES ('${T}','Clínica DX-373','dx373-mig',now())`,
    );
    await target.$executeRawUnsafe(
      `INSERT INTO "users" ("id","email","passwordHash","fullName","updatedAt")
       VALUES ('${U_DR}','dr@dx373.test','x','Dra. Prueba',now())`,
    );
    await target.$executeRawUnsafe(
      `INSERT INTO "patients" ("id","tenantId","firstName","lastName","updatedAt")
       VALUES ('${P}','${T}','Paciente','Prueba',now())`,
    );
    madrid = await regionalLocationInsert(
      target,
      T,
      'Sede Madrid',
      REGIONAL_MADRID_FIXTURE,
    );
    caracas = await regionalLocationInsert(
      target,
      T,
      'Sede Caracas',
      REGIONAL_CARACAS_FIXTURE,
    );
    await target.$executeRawUnsafe(
      `INSERT INTO "payers" ("id","tenantId","name","type","country","updatedAt")
       VALUES ('${PAYER}','${T}','Plan Sur','PUBLIC_SYSTEM','ES',now())`,
    );
    const legacy: Content = {
      ...base(caracas),
      country: 'CO',
      clinicalRecordNumber: 'HC-1',
      items: [item('veintiuno')],
    };
    await target.$executeRawUnsafe(
      insertRx(RX_LEGACY, legacy, 'CO', 'ClinicCountry'),
    );
    // Receta única de fase 1: país de su sede (ES) y letras apagadas pero
    // escritas; la v3 no sella ninguno de los dos.
    const phase1: Content = {
      ...base(madrid),
      singleFormat: true,
      printQuantityInWords: false,
      clinicalRecordNumber: null,
      safetyAlerts: [],
      items: [item('veintiuno')],
    };
    await target.$executeRawUnsafe(
      insertRx(RX_PHASE1, phase1, 'ES', 'ClinicCountry'),
    );

    const before = await scalar<string>(
      `SELECT string_agg("name" || '=' || coalesce("country"::text, '-'), ','
                ORDER BY "name") AS v FROM "locations"`,
    );
    expect(before).toBe('Sede Caracas=-,Sede Madrid=ES');

    copy(DX373);
    migrateDeploy(dir, urlFor(db));
  }, 300_000);

  afterAll(async () => {
    await target?.$disconnect();
    await admin.$executeRawUnsafe(
      `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`,
    );
    rmSync(dir, { recursive: true, force: true });
    await admin.$disconnect();
  }, 60_000);

  it('no trigger, function, column or ClinicCountry type is left', async () => {
    expect(
      await scalar<number>(
        `SELECT ((SELECT count(*) FROM pg_trigger
                   WHERE tgname IN ('locations_country_code',
                                    'pending_registrations_location_country_code'))
               + (SELECT count(*) FROM pg_proc
                   WHERE proname IN ('dx_location_country_code_sync',
                                     'dx_pending_registration_country_code_sync',
                                     'dx_legacy_clinic_country'))
               + (SELECT count(*) FROM information_schema.columns
                   WHERE table_schema = 'public'
                     AND ((table_name = 'locations' AND column_name = 'country')
                       OR (table_name = 'pending_registrations'
                           AND column_name = 'locationCountry')
                       OR (table_name = 'payers' AND column_name = 'country')))
               + (SELECT count(*) FROM pg_type WHERE typname = 'ClinicCountry'))::int
               AS v`,
      ),
    ).toBe(0);
  });

  it('the enum is LegacyPrescriptionCountry, used only by prescriptions.country', async () => {
    expect(
      await scalar<string>(
        `SELECT string_agg(table_name || '.' || column_name || '=' || is_nullable,
                           ',' ORDER BY table_name, column_name) AS v
           FROM information_schema.columns
          WHERE table_schema = 'public' AND udt_name = 'LegacyPrescriptionCountry'`,
      ),
    ).toBe('prescriptions.country=YES');
    expect(
      await scalar<string>(
        `SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) AS v
           FROM pg_enum
          WHERE enumtypid = '"LegacyPrescriptionCountry"'::regtype`,
      ),
    ).toBe('CO,ES');
    // Los CHECK de las recetas legadas siguen, ahora sobre el tipo renombrado.
    expect(
      await scalar<string>(
        `SELECT string_agg(conname, ',' ORDER BY conname) AS v FROM pg_constraint
          WHERE conrelid = 'public.prescriptions'::regclass
            AND conname IN ('prescriptions_legacy_country_present_check',
                            'prescriptions_legacy_country_fields_check')`,
      ),
    ).toBe(
      'prescriptions_legacy_country_fields_check,prescriptions_legacy_country_present_check',
    );
  });

  it('locations, payers and prescriptions keep their rows and data', async () => {
    expect(
      await scalar<string>(
        `SELECT string_agg("name" || '=' || "countryCode", ',' ORDER BY "name") AS v
           FROM "locations"`,
      ),
    ).toBe(
      `Sede Caracas=${REGIONAL_CARACAS_FIXTURE.country},Sede Madrid=${REGIONAL_MADRID_FIXTURE.country}`,
    );
    expect(
      await scalar<string>(
        `SELECT "name" || ':' || "type"::text AS v FROM "payers" WHERE "id" = '${PAYER}'`,
      ),
    ).toBe('Plan Sur:PUBLIC_SYSTEM');
    const rows = await target.prescription.findMany({
      where: { id: { in: [RX_LEGACY, RX_PHASE1] } },
      include: { items: true },
      orderBy: { id: 'asc' },
    });
    expect(
      rows.map((r) => ({
        id: r.id,
        country: r.country,
        words: r.items.map((i) => i.quantityInWords),
      })),
    ).toEqual([
      { id: RX_LEGACY, country: 'CO', words: ['veintiuno'] },
      { id: RX_PHASE1, country: 'ES', words: ['veintiuno'] },
    ]);
    // Lo que hace GetPrescriptionUseCase: el hash que debería tener la fila.
    for (const row of rows) {
      const stored = {
        ...row,
        dispensationDate: row.dispensationDate.toISOString().slice(0, 10),
        validUntil: row.validUntil.toISOString().slice(0, 10),
        allergyMatches: [],
        safetyAlerts: [],
        clinicFiscal: null,
        items: row.items.map(
          ({ id: _i, tenantId: _t, prescriptionId: _p, ...it }) => it,
        ),
      };
      expect({ id: row.id, hash: expectedPrescriptionHash(stored) }).toEqual({
        id: row.id,
        hash: row.contentHash,
      });
    }
  });

  it('a new single-format prescription goes in with no country and no words', async () => {
    const fresh: Content = {
      ...base(madrid),
      singleFormat: true,
      printQuantityInWords: false,
      clinicalRecordNumber: null,
      safetyAlerts: [],
      items: [item(null)],
    };
    await target.$executeRawUnsafe(
      insertRx(RX_NEW, fresh, null, 'LegacyPrescriptionCountry'),
    );
    const row = await target.prescription.findUniqueOrThrow({
      where: { id: RX_NEW },
      include: { items: true },
    });
    expect({
      country: row.country,
      words: row.items.map((i) => i.quantityInWords),
    }).toEqual({ country: null, words: [null] });
    // Mismo hash v3 que con las letras escritas: el ajuste apagado no las sella.
    expect(row.contentHash).toBe(
      computePrescriptionHash({ ...fresh, items: [item('veintiuno')] }),
    );
    // Una legada sigue necesitando su país.
    await expect(
      target.$executeRawUnsafe(
        insertRx(
          '00000000-0000-4000-8000-000000373a13',
          {
            ...base(madrid),
            country: 'CO',
            clinicalRecordNumber: 'HC-2',
            items: [item('veintiuno')],
          },
          null,
          'LegacyPrescriptionCountry',
        ),
      ),
    ).rejects.toThrow(/prescriptions_legacy_country_present_check/);
  });

  it('migration shape: lock_timeout first and only the agreed statements', () => {
    expect(statements(DX373)).toEqual([
      `SET LOCAL lock_timeout = '5s'`,
      'DROP TRIGGER "locations_country_code" ON "locations"',
      'DROP TRIGGER "pending_registrations_location_country_code" ON "pending_registrations"',
      'DROP FUNCTION public.dx_location_country_code_sync()',
      'DROP FUNCTION public.dx_pending_registration_country_code_sync()',
      'DROP FUNCTION public.dx_legacy_clinic_country(text)',
      'ALTER TABLE "locations" DROP COLUMN "country"',
      'ALTER TABLE "pending_registrations" DROP COLUMN "locationCountry"',
      'ALTER TABLE "payers" DROP COLUMN "country"',
      'ALTER TYPE "ClinicCountry" RENAME TO "LegacyPrescriptionCountry"',
      'ALTER TABLE "prescription_items" ALTER COLUMN "quantityInWords" DROP NOT NULL',
    ]);
  });

  it('locations, payers and prescriptions keep FORCE row level security', async () => {
    expect(
      await scalar<string>(
        `SELECT string_agg(relname || '=' || relforcerowsecurity::text, ','
                  ORDER BY relname) AS v
           FROM pg_class
          WHERE oid IN ('public.locations'::regclass, 'public.payers'::regclass,
                        'public.prescriptions'::regclass,
                        'public.prescription_items'::regclass)`,
      ),
    ).toBe(
      'locations=true,payers=true,prescription_items=true,prescriptions=true',
    );
  });
});
