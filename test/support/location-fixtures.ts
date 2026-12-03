import type { PrismaClient } from '@prisma/client';

/**
 * G1 (DX-313): moneda, zona y formato de una sede de test; G1-B (DX-350): y su
 * reloj. Son DATOS DE TEST, no defaults del producto: ningún helper de este
 * fichero acepta que se omita el fixture, y cada llamada nombra el suyo.
 */
export interface RegionalFixture {
  country: string;
  currency: string;
  timeZone: string;
  locale: string;
  hourCycle: 'h12' | 'h23';
  /**
   * DX-329: prefijo telefónico por defecto de la sede (región de
   * libphonenumber-js). Es un dato del fixture, no algo que se deduzca del
   * país: así ninguna sede de test queda sin región (pre-flight I1).
   */
  defaultPhoneRegion: string;
}

/** Conserva las expectativas de los tests anteriores a G1 (VES, zona UTC−4). */
export const REGIONAL_CARACAS_FIXTURE: RegionalFixture = {
  country: 'VE',
  currency: 'VES',
  timeZone: 'America/Caracas',
  locale: 'es-VE',
  hourCycle: 'h23',
  defaultPhoneRegion: 'VE',
};

/**
 * Sede de Madrid: otra región telefónica que la principal, y un país que
 * cabe en la columna legada `ClinicCountry` (CO/ES).
 */
export const REGIONAL_MADRID_FIXTURE: RegionalFixture = {
  country: 'ES',
  currency: 'EUR',
  timeZone: 'Europe/Madrid',
  locale: 'es-ES',
  hourCycle: 'h23',
  defaultPhoneRegion: 'ES',
};

/** Sede de Tokio: un número sin «+» se lee con su región (DX-329). */
export const REGIONAL_TOKYO_FIXTURE: RegionalFixture = {
  country: 'JP',
  currency: 'JPY',
  timeZone: 'Asia/Tokyo',
  locale: 'ja-JP',
  hourCycle: 'h23',
  defaultPhoneRegion: 'JP',
};

/**
 * Sede en Ciudad de México (UTC−6 todo el año desde 2022): con Tokio, dos
 * sedes a 15 horas de distancia (DX-069, horario de atención por sede).
 */
export const REGIONAL_MEXICO_CITY_FIXTURE: RegionalFixture = {
  country: 'MX',
  currency: 'MXN',
  timeZone: 'America/Mexico_City',
  locale: 'es-MX',
  hourCycle: 'h23',
  defaultPhoneRegion: 'MX',
};

/** Sede con reloj de 12 h; un número sin «+» se lee con su región (DX-329). */
export const REGIONAL_NEW_YORK_FIXTURE: RegionalFixture = {
  country: 'US',
  currency: 'USD',
  timeZone: 'America/New_York',
  locale: 'en-US',
  hourCycle: 'h12',
  defaultPhoneRegion: 'US',
};

/** Sede con reloj de 24 h; un número sin «+» se lee con su región (DX-329). */
export const REGIONAL_BERLIN_FIXTURE: RegionalFixture = {
  country: 'DE',
  currency: 'EUR',
  timeZone: 'Europe/Berlin',
  locale: 'de-DE',
  hourCycle: 'h23',
  defaultPhoneRegion: 'DE',
};

/**
 * DX-351: los campos regionales son NOT NULL en la BD; el tipo lo exige
 * también a lo que pase el test (un `null` no compila).
 */
type RegionalOverrides = {
  currency?: string;
  timeZone?: string;
  locale?: string;
  hourCycle?: string;
};

/** `data` de `prisma.location.create`: los valores del fixture más lo que pase el test. */
export function locationData<T extends object>(
  regional: RegionalFixture,
  overrides?: T & RegionalOverrides,
): RegionalFixture & T {
  return { ...regional, ...overrides } as RegionalFixture & T;
}

/** Cuerpo de `POST /locations`. */
export function locationBody<T extends object>(
  regional: RegionalFixture,
  overrides?: T,
): RegionalFixture & T {
  return { ...regional, ...overrides } as RegionalFixture & T;
}

/** Cuerpo de `POST /auth/register`: los datos de la clínica más los cinco `location*`. */
export function registerBody<T extends object>(
  regional: RegionalFixture,
  overrides?: T,
): {
  locationCountry: string;
  locationCurrency: string;
  locationTimeZone: string;
  locationLocale: string;
  locationHourCycle: string;
} & T {
  return {
    locationCountry: regional.country,
    locationCurrency: regional.currency,
    locationTimeZone: regional.timeZone,
    locationLocale: regional.locale,
    locationHourCycle: regional.hourCycle,
    ...overrides,
  } as ReturnType<typeof registerBody<T>>;
}

/**
 * Excepción G5.3 (DX-334): columna anterior a DX-312: solo admite CO/ES. País
 * de las sedes que los int de migraciones insertan en una etapa ANTERIOR a
 * DX-312 (sin la columna "countryCode"); no decide nada.
 */
// El enum `ClinicCountry` solo admite CO/ES: un dato de esquema, no un ejemplo.
export const LEGACY_ENUM_COUNTRY = 'CO';

const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** Fragmento para un INSERT crudo: `INSERT INTO locations (…, ${columns}) VALUES (…, ${values})`. */
export function regionalSql(regional: RegionalFixture): {
  columns: string;
  values: string;
} {
  return {
    columns:
      '"countryCode", "currency", "timeZone", "locale", "hourCycle", "defaultPhoneRegion"',
    values: [
      quote(regional.country),
      quote(regional.currency),
      quote(regional.timeZone),
      quote(regional.locale),
      quote(regional.hourCycle),
      quote(regional.defaultPhoneRegion),
    ].join(', '),
  };
}

/**
 * Como `regionalSql`, para una etapa anterior a DX-312: el país va en la
 * columna enum de entonces (`LEGACY_ENUM_COUNTRY`), y sin prefijo telefónico
 * (DX-329 es posterior).
 */
export function legacyEnumRegionalSql(regional: RegionalFixture): {
  columns: string;
  values: string;
} {
  return {
    columns: '"country", "currency", "timeZone", "locale", "hourCycle"',
    values: [
      quote(LEGACY_ENUM_COUNTRY),
      quote(regional.currency),
      quote(regional.timeZone),
      quote(regional.locale),
      quote(regional.hourCycle),
    ].join(', '),
  };
}

/**
 * DX-351: desde la fase 2 de G1 ninguna sede tiene moneda, zona, formato ni
 * reloj NULL (NOT NULL en la BD). Los 409 de sede sin configurar siguen
 * vivos para una zona que este runtime no reconoce
 * (`LOCATION_TIMEZONE_REQUIRED`) y un locale que no soporta
 * (`LOCATION_LOCALE_REQUIRED`): son los valores con los que se prueban.
 */
export const UNKNOWN_TIME_ZONE = 'Mars/Olympus';
/** Etiqueta BCP 47 bien formada que `Intl` no soporta (ver arriba). */
export const UNSUPPORTED_LOCALE = 'zz-ZZ';

/**
 * INSERT crudo de una sede «sin configurar» (DX-351): país, moneda y reloj
 * del fixture, zona que el runtime no reconoce y locale que no soporta, sin
 * revisar. Devuelve el id.
 */
export async function unconfiguredLocationInsert(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  tenantId: string,
  name: string,
  regional: RegionalFixture,
): Promise<string> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    INSERT INTO "locations" ("id", "tenantId", "name", "countryCode", "currency",
                             "timeZone", "locale", "hourCycle", "updatedAt")
    VALUES (gen_random_uuid(), ${tenantId}::uuid, ${name}, ${regional.country},
            ${regional.currency}, ${UNKNOWN_TIME_ZONE}, ${UNSUPPORTED_LOCALE},
            ${regional.hourCycle}, now())
    RETURNING "id"`;
  return rows[0].id;
}

/**
 * INSERT crudo con moneda, zona y formato y SIN reloj: lo que hacía una
 * réplica de G1 (anterior a G1-B) al crear una sede. Deja `hourCycle` en NULL
 * y `regionalSettingsReviewedAt` sin poner. Solo para los int de migración
 * sobre una BD desechable en una etapa anterior a DX-351 (después, el reloj
 * es NOT NULL). Devuelve el id.
 */
export async function g1LocationInsert(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  tenantId: string,
  name: string,
  regional: RegionalFixture,
): Promise<string> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    INSERT INTO "locations" ("id", "tenantId", "name", "countryCode", "currency",
                             "timeZone", "locale", "updatedAt")
    VALUES (gen_random_uuid(), ${tenantId}::uuid, ${name}, ${regional.country},
            ${regional.currency}, ${regional.timeZone}, ${regional.locale}, now())
    RETURNING "id"`;
  return rows[0].id;
}

/**
 * INSERT crudo de una sede con TODOS los datos regionales (país, moneda, zona,
 * formato, reloj y, salvo `phoneRegion: false`, prefijo telefónico de
 * DX-329). Para los int de migración sobre una BD desechable migrada solo
 * hasta cierta fecha: `db.location.create` insertaría columnas de sede
 * posteriores (p. ej. `receiptLegendOverride` de DX-515) aunque no se pidan.
 * Devuelve el id.
 */
export async function regionalLocationInsert(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  tenantId: string,
  name: string,
  regional: RegionalFixture,
  { phoneRegion = true }: { phoneRegion?: boolean } = {},
): Promise<string> {
  const rows = phoneRegion
    ? await prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO "locations" ("id", "tenantId", "name", "countryCode", "currency",
                                 "timeZone", "locale", "hourCycle",
                                 "defaultPhoneRegion", "updatedAt")
        VALUES (gen_random_uuid(), ${tenantId}::uuid, ${name}, ${regional.country},
                ${regional.currency}, ${regional.timeZone}, ${regional.locale},
                ${regional.hourCycle}, ${regional.defaultPhoneRegion}, now())
        RETURNING "id"`
    : await prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO "locations" ("id", "tenantId", "name", "countryCode", "currency",
                                 "timeZone", "locale", "hourCycle", "updatedAt")
        VALUES (gen_random_uuid(), ${tenantId}::uuid, ${name}, ${regional.country},
                ${regional.currency}, ${regional.timeZone}, ${regional.locale},
                ${regional.hourCycle}, now())
        RETURNING "id"`;
  return rows[0].id;
}

/**
 * Como `g1LocationInsert`, para una etapa anterior a DX-312: el país va en la
 * columna enum de entonces (`LEGACY_ENUM_COUNTRY`).
 */
export async function legacyEnumG1LocationInsert(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  tenantId: string,
  name: string,
  regional: RegionalFixture,
): Promise<string> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    INSERT INTO "locations" ("id", "tenantId", "name", "country", "currency",
                             "timeZone", "locale", "updatedAt")
    VALUES (gen_random_uuid(), ${tenantId}::uuid, ${name},
            ${LEGACY_ENUM_COUNTRY}::"ClinicCountry", ${regional.currency},
            ${regional.timeZone}, ${regional.locale}, now())
    RETURNING "id"`;
  return rows[0].id;
}

/** Cambia la zona de una sede (la única fuente de su zona, R4). */
export async function setLocationZone(
  prisma: Pick<PrismaClient, '$executeRaw'>,
  tenantId: string,
  locationId: string,
  zone: string,
): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "locations" SET "timeZone" = ${zone}
    WHERE "id" = ${locationId}::uuid AND "tenantId" = ${tenantId}::uuid`;
}
