import { Prisma, PrismaClient } from '@prisma/client';
import {
  callingCodeOf,
  suggestedPhoneRegion,
  type CountryCode,
} from '../src/shared/phone/phone-number';
import {
  REGIONAL_BERLIN_FIXTURE,
  REGIONAL_CARACAS_FIXTURE,
  REGIONAL_NEW_YORK_FIXTURE,
  REGIONAL_TOKYO_FIXTURE,
  UNKNOWN_TIME_ZONE,
  UNSUPPORTED_LOCALE,
  locationData,
  regionalSql,
  setLocationZone,
  unconfiguredLocationInsert,
} from './support/location-fixtures';

// G1 (DX-313): los helpers de test escriben lo que dicen. G1-B (DX-350): el
// reloj va en todos. DX-351: `unconfiguredLocationInsert` deja una sede «sin
// configurar» sin NULL (zona y locale que el runtime no reconoce).
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const SUBDOMAIN = 'g1-fixtures-int';
let tenantId: string;

async function cleanup(): Promise<void> {
  const tenants = await raw.tenant.findMany({
    where: { subdomain: SUBDOMAIN },
    select: { id: true },
  });
  const where = { tenantId: { in: tenants.map((t) => t.id) } };
  await raw.locationSchedule.deleteMany({ where });
  await raw.location.deleteMany({ where });
  await raw.tenant.deleteMany({ where: { subdomain: SUBDOMAIN } });
}

/** Las dos columnas del país (DX-312): la nueva y la antigua, en crudo. */
async function countryColumns(
  id: string,
): Promise<{ countryCode: string; country: string | null }> {
  const [row] = await raw.$queryRaw<
    { countryCode: string; country: string | null }[]
  >`SELECT "countryCode"::text AS "countryCode", "country"::text AS country
      FROM "locations" WHERE "id" = ${id}::uuid`;
  return row;
}

describe('fixtures de sede (G1)', () => {
  beforeAll(async () => {
    await cleanup();
    tenantId = (
      await raw.tenant.create({
        data: { name: SUBDOMAIN, subdomain: SUBDOMAIN },
      })
    ).id;
  });
  afterAll(async () => {
    await cleanup();
    await raw.$disconnect();
  });

  it('locationData escribe los valores del fixture, reloj incluido', async () => {
    const tokyo = await raw.location.create({
      data: locationData(REGIONAL_TOKYO_FIXTURE, { tenantId, name: 'Tokio' }),
    });
    expect(tokyo).toMatchObject({
      currency: 'JPY',
      timeZone: 'Asia/Tokyo',
      locale: 'ja-JP',
      hourCycle: 'h23',
    });
  });

  // DX-312 (R13): cada sede de test lleva el país de su ciudad.
  it('regional fixtures use their real countries', async () => {
    const cases = [
      [REGIONAL_TOKYO_FIXTURE, 'JP'],
      [REGIONAL_NEW_YORK_FIXTURE, 'US'],
      [REGIONAL_BERLIN_FIXTURE, 'DE'],
    ] as const;
    for (const [fixture, code] of cases) {
      expect(fixture.country).toBe(code);
      const location = await raw.location.create({
        data: locationData(fixture, { tenantId, name: `País ${code}` }),
      });
      expect((await countryColumns(location.id)).countryCode).toBe(code);
    }
  });

  // DX-329: la región por defecto de cada fixture es la que se sugiere desde
  // su país, y da el indicativo de un número sin «+».
  it('regional fixtures change the default calling code as their country says', () => {
    const cases = [
      [REGIONAL_NEW_YORK_FIXTURE, '1'],
      [REGIONAL_TOKYO_FIXTURE, '81'],
      [REGIONAL_BERLIN_FIXTURE, '49'],
      [REGIONAL_CARACAS_FIXTURE, '58'],
    ] as const;
    for (const [fixture, callingCode] of cases) {
      expect(suggestedPhoneRegion(fixture.country)).toBe(
        fixture.defaultPhoneRegion,
      );
      expect(callingCodeOf(fixture.defaultPhoneRegion as CountryCode)).toBe(
        callingCode,
      );
    }
  });

  it('regionalSql sirve para un INSERT crudo', async () => {
    const { columns, values } = regionalSql(REGIONAL_CARACAS_FIXTURE);
    await raw.$executeRawUnsafe(
      `INSERT INTO "locations" ("id", "tenantId", "name", ${columns}, "updatedAt")
       VALUES (gen_random_uuid(), '${tenantId}', 'Cruda', ${values}, now())`,
    );
    const row = await raw.location.findFirstOrThrow({
      where: { tenantId, name: 'Cruda' },
    });
    expect(row).toMatchObject({
      currency: 'VES',
      timeZone: 'America/Caracas',
      hourCycle: 'h23',
    });
  });

  // DX-329 (pre-flight I1): ninguna sede de test queda sin prefijo
  // telefónico; la región es un dato del fixture.
  it('locationData and regionalSql write the fixture default phone region', async () => {
    const tokyo = await raw.location.create({
      data: locationData(REGIONAL_TOKYO_FIXTURE, {
        tenantId,
        name: 'Prefijo Prisma',
      }),
    });
    expect(tokyo.defaultPhoneRegion).toBe('JP');
    const { columns, values } = regionalSql(REGIONAL_NEW_YORK_FIXTURE);
    await raw.$executeRawUnsafe(
      `INSERT INTO "locations" ("id", "tenantId", "name", ${columns}, "updatedAt")
       VALUES (gen_random_uuid(), '${tenantId}', 'Prefijo SQL', ${values}, now())`,
    );
    const row = await raw.location.findFirstOrThrow({
      where: { tenantId, name: 'Prefijo SQL' },
    });
    expect(row.defaultPhoneRegion).toBe('US');
    // Ninguno escribe la marca: la región no la decidió la API.
    expect([
      tokyo.defaultPhoneRegionSetAt,
      row.defaultPhoneRegionSetAt,
    ]).toEqual([null, null]);
  });

  it('unconfiguredLocationInsert escribe countryCode y una zona y un locale no reconocidos', async () => {
    const id = await unconfiguredLocationInsert(
      raw,
      tenantId,
      'Sin configurar',
      REGIONAL_NEW_YORK_FIXTURE,
    );
    const row = await raw.location.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      currency: 'USD',
      timeZone: UNKNOWN_TIME_ZONE,
      locale: UNSUPPORTED_LOCALE,
      hourCycle: REGIONAL_NEW_YORK_FIXTURE.hourCycle,
      regionalSettingsReviewedAt: null,
    });
    // Fuera de los dos valores de la columna antigua, el trigger de DX-312 la
    // deja en NULL.
    expect(await countryColumns(id)).toEqual({
      countryCode: REGIONAL_NEW_YORK_FIXTURE.country,
      country: null,
    });
  });

  it('setLocationZone cambia la zona de la sede', async () => {
    const location = await raw.location.create({
      data: locationData(REGIONAL_CARACAS_FIXTURE, { tenantId, name: 'Zona' }),
    });
    await setLocationZone(raw, tenantId, location.id, 'Pacific/Auckland');
    expect(
      (await raw.location.findUniqueOrThrow({ where: { id: location.id } }))
        .timeZone,
    ).toBe('Pacific/Auckland');
  });
});
