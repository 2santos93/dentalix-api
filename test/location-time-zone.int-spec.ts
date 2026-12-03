import { ConflictException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import {
  firstLocationWithRows,
  loadLocationZones,
  loadPeriodLocationZones,
  resolveLocationTimeZones,
} from '../src/shared/locations/location-time-zone';
import { resolveReferenceLocation } from '../src/shared/locations/reference-location';
import {
  REGIONAL_CARACAS_FIXTURE,
  REGIONAL_TOKYO_FIXTURE,
  locationData,
  unconfiguredLocationInsert,
} from './support/location-fixtures';

/**
 * GLOBAL-G1 (DX-314): la zona de una sede sale SOLO de `locations."timeZone"`,
 * contra Postgres real con el rol de la app (RLS FORCE). Ni el horario ni el
 * país: una zona que el runtime no reconoce es 409, nunca una zona por
 * defecto. Desde DX-351 la columna es NOT NULL.
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const prisma = new PrismaService(new TenantContextService());
const SUBDOMAINS = ['g1-zone-int', 'g1-zone-int-empty'];

async function cleanup(): Promise<void> {
  const tenants = await raw.tenant.findMany({
    where: { subdomain: { in: SUBDOMAINS } },
    select: { id: true },
  });
  const where = { tenantId: { in: tenants.map((t) => t.id) } };
  await raw.locationScheduleRange.deleteMany({ where });
  await raw.locationSchedule.deleteMany({ where });
  await raw.location.deleteMany({ where });
  await raw.tenant.deleteMany({ where: { subdomain: { in: SUBDOMAINS } } });
}

async function conflictOf(promise: Promise<unknown>): Promise<object> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConflictException);
  return (error as ConflictException).getResponse() as object;
}

describe('zona de la sede: solo Location.timeZone (int, G1)', () => {
  let tenantId: string;
  let emptyTenantId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await cleanup();
    tenantId = (
      await raw.tenant.create({
        data: { name: 'Zonas G1', subdomain: SUBDOMAINS[0] },
      })
    ).id;
    emptyTenantId = (
      await raw.tenant.create({
        data: { name: 'Sin sedes G1', subdomain: SUBDOMAINS[1] },
      })
    ).id;
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
    // La más antigua está desactivada: la principal es la activa más antigua.
    ids.retired = (
      await raw.location.create({
        data: locationData(REGIONAL_CARACAS_FIXTURE, {
          tenantId,
          name: 'Retirada',
          isActive: false,
          createdAt: at(0),
        }),
      })
    ).id;
    ids.auckland = (
      await raw.location.create({
        data: locationData(REGIONAL_TOKYO_FIXTURE, {
          tenantId,
          name: 'Auckland',
          currency: 'NZD',
          timeZone: 'Pacific/Auckland',
          locale: 'en-NZ',
          createdAt: at(1),
        }),
      })
    ).id;
    ids.tokyo = (
      await raw.location.create({
        data: locationData(REGIONAL_TOKYO_FIXTURE, {
          tenantId,
          name: 'Tokio',
          createdAt: at(2),
        }),
      })
    ).id;
    // Tiene horario: la zona sigue siendo la de la sede.
    await raw.locationSchedule.create({
      data: { tenantId, locationId: ids.tokyo },
    });
    ids.corrupt = (
      await raw.location.create({
        data: locationData(REGIONAL_CARACAS_FIXTURE, {
          tenantId,
          name: 'Marte',
          createdAt: at(3),
        }),
      })
    ).id;
    await raw.$executeRaw`
      UPDATE "locations" SET "timeZone" = 'Mars/Olympus' WHERE "id" = ${ids.corrupt}::uuid`;
    ids.legacy = await unconfiguredLocationInsert(
      raw,
      tenantId,
      'Sin configurar',
      REGIONAL_CARACAS_FIXTURE,
    );
    await raw.location.create({
      data: locationData(REGIONAL_CARACAS_FIXTURE, {
        tenantId: emptyTenantId,
        name: 'Inactiva',
        isActive: false,
      }),
    });
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  const inTenant = <T>(
    id: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ) => prisma.runWithTenant(id, fn);

  it('reads Location.timeZone (Asia/Tokyo, Pacific/Auckland)', async () => {
    const zones = await inTenant(tenantId, (tx) =>
      loadLocationZones(tx, tenantId, [ids.tokyo, ids.auckland]),
    );
    expect(zones.zoneOf(ids.tokyo)).toBe('Asia/Tokyo');
    expect(zones.zoneOf(ids.auckland)).toBe('Pacific/Auckland');
  });

  it('corrupt zone raises LOCATION_TIMEZONE_REQUIRED', async () => {
    expect(
      await conflictOf(
        inTenant(tenantId, (tx) =>
          resolveLocationTimeZones(tx, tenantId, [ids.tokyo, ids.corrupt]),
        ),
      ),
    ).toMatchObject({
      code: 'LOCATION_TIMEZONE_REQUIRED',
      locationId: ids.corrupt,
    });
  });

  it('tenant-wide load leaves unconfigured locations out until they have rows', async () => {
    const period = () =>
      inTenant(tenantId, (tx) =>
        loadPeriodLocationZones(
          tx,
          tenantId,
          undefined,
          firstLocationWithRows(tx.locationSchedule, tenantId),
        ),
      );
    // Las dos sedes con zona no reconocida, sin filas: se ignoran.
    const zones = await period();
    expect([...zones.unconfigured].sort()).toEqual(
      [ids.corrupt, ids.legacy].sort(),
    );
    expect(zones.zoneOf(ids.tokyo)).toBe('Asia/Tokyo');
    expect(() => zones.zoneOf(ids.legacy)).toThrow(ConflictException);
    // Con una fila en la tabla de la vista, la sede sin zona es 409.
    await raw.locationSchedule.create({
      data: { tenantId, locationId: ids.legacy },
    });
    try {
      expect(await conflictOf(period())).toMatchObject({
        code: 'LOCATION_TIMEZONE_REQUIRED',
        locationId: ids.legacy,
      });
    } finally {
      await raw.locationSchedule.deleteMany({
        where: { locationId: ids.legacy },
      });
    }
  });

  it('DX-351: the zone column is NOT NULL and has no default', async () => {
    const [column] = await raw.$queryRaw<
      { is_nullable: string; column_default: string | null }[]
    >`SELECT is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'locations'
         AND column_name = 'timeZone'`;
    expect(column).toEqual({ is_nullable: 'NO', column_default: null });
    await expect(
      raw.$executeRaw`UPDATE "locations" SET "timeZone" = NULL WHERE "id" = ${ids.legacy}::uuid`,
    ).rejects.toThrow(/Code: `23502`/);
  });

  it('unknown zone is 409 LOCATION_TIMEZONE_REQUIRED, never Caracas', async () => {
    const row = await raw.location.findUniqueOrThrow({
      where: { id: ids.legacy },
    });
    expect(row).toMatchObject({ country: 'VE', timeZone: 'Mars/Olympus' });
    expect(
      await conflictOf(
        inTenant(tenantId, (tx) =>
          resolveLocationTimeZones(tx, tenantId, [ids.legacy]),
        ),
      ),
    ).toMatchObject({
      code: 'LOCATION_TIMEZONE_REQUIRED',
      locationId: ids.legacy,
    });
  });

  it('unknown id raises LOCATION_TIMEZONE_REQUIRED', async () => {
    const unknown = '00000000-0000-4000-8000-00000000abcd';
    const zoneOf = await inTenant(tenantId, (tx) =>
      resolveLocationTimeZones(tx, tenantId, [ids.tokyo, unknown]),
    );
    expect(zoneOf(ids.tokyo)).toBe('Asia/Tokyo');
    expect(() => zoneOf(unknown)).toThrow(ConflictException);
    // Una sede de otra clínica tampoco se ve (RLS + tenantId explícito).
    const other = await inTenant(emptyTenantId, (tx) =>
      resolveLocationTimeZones(tx, emptyTenantId, [ids.tokyo]),
    );
    expect(() => other(ids.tokyo)).toThrow(ConflictException);
  });

  it('reference location is the active location or the oldest active one', async () => {
    await expect(
      inTenant(tenantId, (tx) =>
        resolveReferenceLocation(tx, tenantId, ids.tokyo),
      ),
    ).resolves.toEqual({
      id: ids.tokyo,
      timeZone: 'Asia/Tokyo',
      currency: 'JPY',
      locale: 'ja-JP',
      hourCycle: 'h23',
    });
    // Sin sede en contexto: la activa más antigua (la retirada no cuenta).
    await expect(
      inTenant(tenantId, (tx) => resolveReferenceLocation(tx, tenantId, null)),
    ).resolves.toEqual({
      id: ids.auckland,
      timeZone: 'Pacific/Auckland',
      currency: 'NZD',
      locale: 'en-NZ',
      hourCycle: 'h23',
    });
  });

  it('clinic without active locations raises LOCATION_REQUIRED', async () => {
    expect(
      await conflictOf(
        inTenant(emptyTenantId, (tx) =>
          resolveReferenceLocation(tx, emptyTenantId, null),
        ),
      ),
    ).toMatchObject({
      code: 'LOCATION_REQUIRED',
      message:
        'La clínica no tiene ninguna sede activa. Crea una en Ajustes → Sedes.',
    });
  });
});
