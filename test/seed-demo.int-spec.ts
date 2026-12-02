import { readFileSync, readdirSync } from 'node:fs';
import {
  maintenanceStatus,
  nextMaintenanceOn,
} from '../src/modules/equipment/domain/equipment-rules';
import { join } from 'node:path';
import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  type CountryCode,
  parsePhoneNumberFromString,
} from 'libphonenumber-js/max';
import {
  AppointmentStatus,
  ClinicRole,
  DocumentType,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { AppModule } from '../src/app.module';
import { GetDoctorDashboardUseCase } from '../src/modules/dashboard/application/use-cases/get-doctor-dashboard.use-case';
import { GetPatientUseCase } from '../src/modules/patients/application/use-cases/get-patient.use-case';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { fitsBusinessHours } from '../src/modules/location-schedule/application/business-hours';
import { providerWorksAt } from '../src/modules/provider-schedule/domain/provider-availability';
import {
  DEMO_EMAIL_DOMAIN,
  DEMO_PASSWORD,
  DEMO_SUBDOMAIN,
  DEMO_USERS,
  assertLocalEnvironment,
  seedDemo,
} from '../prisma/seed-demo';
import {
  DEMO_ALFA_PAYER,
  DEMO_COMPARISON_HISTORY,
  DEMO_COVERAGES,
  DEMO_HOLIDAYS,
  DEMO_RETENTION,
  DEMO_LOCATIONS,
  DEMO_MANUAL_RATES,
  DEMO_PATIENTS,
  DEMO_PRESCRIPTION,
  DEMO_PAYERS,
  DEMO_PRESCRIPTION_SETTINGS,
  DEMO_PRICE_LISTS,
  DEMO_QUOTE_FUNNEL,
  DEMO_SCHEDULED_PRODUCTION,
  DEMO_CATALOG_CURRENCY,
  DEMO_PRICES,
  DEMO_PROFESSIONAL_LICENSES,
  DEMO_PROFESSIONAL_SPECIALTIES,
  DEMO_RECALL,
  DEMO_RECALL_APPOINTMENT_TYPES,
  DEMO_SITE_PRICE_LISTS,
  type DemoLocationKey,
} from '../prisma/demo/data';
import { coverageStatus } from '../src/modules/patient-coverages/domain/coverage-rules';
import { demoHolidayRows, isDemoHoliday } from '../prisma/demo/calendar';
import { purgeDemoTenants } from './support/demo-tenant-purge';
import {
  addCivilDays,
  civilDateIn,
  civilWeekday,
} from '../src/shared/time/civil-day';
import { civilDaysSince } from './support/sede-clock';
import { tenantTablesInDeleteOrder } from './support/tenant-purge';
import { hostFor } from './support/tenant-host';
import { PAYER_TYPES } from '../src/modules/payers/domain/payer-type';
import { DOCUMENT_TYPES } from '../src/modules/patients/domain/document-type';
import { createAppValidationPipe } from '../src/shared/validation/app-validation-pipe';

// DX-021-bis: la política por defecto, la que tiene un `seed:demo` real.
process.env.NEW_CLINIC_REQUIRE_ADMIN_MFA = 'true';

// Este spec escribe y BORRA EN DURO: solo puede correr contra una base de test.
for (const key of ['DATABASE_URL', 'DIRECT_URL'] as const) {
  if (!process.env[key]?.includes('_test')) {
    throw new Error(
      `seed-demo.int-spec: ${key} no apunta a una base de test (*_test*); aborto.`,
    );
  }
}

// `raw` (DIRECT_URL, superusuario) es SOLO para inspeccionar y limpiar: ve
// todas las filas saltando la RLS, que es justo lo que hace falta para
// comprobar que el seed no escribió nada fuera del tenant demo. El seed en sí
// corre por DATABASE_URL (rol con RLS), igual que la API.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

type Counts = Record<string, number>;

/**
 * Tablas de clínica que se comparan: todas las del catálogo (DX-396) menos el
 * registro de auditoría y la cola de correo, que crecen o se vacían con cada
 * acción (login, reset, despacho) sin que eso sea duplicar datos de la demo.
 * DX-137: tampoco las sesiones abiertas (`clinic_sessions`) ni los avisos de
 * inicio de sesión nuevo (`session_alerts`): cada login las crea.
 */
const NOT_SEED_DATA = new Set([
  'audit_events',
  'email_outbox',
  'clinic_sessions',
  'session_alerts',
]);

async function seedDataTables(): Promise<string[]> {
  return (await tenantTablesInDeleteOrder(raw)).filter(
    (t) => !NOT_SEED_DATA.has(t),
  );
}

async function countsFor(tenantId: string): Promise<Counts> {
  const out: Counts = {};
  for (const table of await seedDataTables()) {
    const rows = await raw.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM "${table}" WHERE "tenantId" = $1::uuid`,
      tenantId,
    );
    out[table] = rows[0].n;
  }
  return out;
}

/**
 * Filas de OTRAS clínicas. Las de plataforma (`tenantId` NULL, p. ej. los jobs
 * que encola el arranque de la app) no son de ninguna clínica y quedan fuera
 * de los dos recuentos por igual (DX-450-bis): con `NOT (x = ANY(...))` un
 * NULL contaba con la lista vacía y no con la de la demo, y el test fallaba
 * según lo que hubieran dejado otras suites.
 */
async function countsOutside(tenantIds: string[]): Promise<Counts> {
  const out: Counts = {};
  for (const table of await seedDataTables()) {
    const rows = await raw.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM "${table}" WHERE "tenantId" IS NOT NULL AND "tenantId" <> ALL($1::uuid[])`,
      tenantIds,
    );
    out[table] = rows[0].n;
  }
  return out;
}

/** Borra (duro, solo en la base de test) todo tenant demo, vivo o retirado. */
async function purgeDemo(): Promise<void> {
  await purgeDemoTenants(raw);
  await raw.user.deleteMany({ where: { email: FOREIGN_OWNER_EMAIL } });
}

const FOREIGN_OWNER_EMAIL = 'duena@otra-clinica.example.com';

/** Crea (vía superusuario) un tenant ajeno con un ADMIN, opcionalmente con más miembros. */
async function createForeignTenant(
  subdomain: string,
  extraMemberIds: string[] = [],
): Promise<string> {
  const tenant = await raw.tenant.create({
    data: { name: `Ajena ${subdomain}`, subdomain },
  });
  const owner = await raw.user.upsert({
    where: { email: FOREIGN_OWNER_EMAIL },
    update: {},
    create: {
      email: FOREIGN_OWNER_EMAIL,
      passwordHash: 'x',
      fullName: 'Dueña',
    },
  });
  for (const userId of [owner.id, ...extraMemberIds]) {
    await raw.clinicMembership.create({
      data: { tenantId: tenant.id, userId, role: ClinicRole.ADMIN },
    });
  }
  return tenant.id;
}

async function purgeTenant(tenantId: string): Promise<void> {
  await raw.clinicMembership.deleteMany({ where: { tenantId } });
  await raw.tenant.delete({ where: { id: tenantId } });
  await raw.user.deleteMany({ where: { email: FOREIGN_OWNER_EMAIL } });
}

async function liveDemoTenantId(): Promise<string> {
  const tenant = await raw.tenant.findFirstOrThrow({
    where: { subdomain: DEMO_SUBDOMAIN, deletedAt: null },
    select: { id: true },
  });
  return tenant.id;
}

/** DX-335: zona de cada sede de la demo por id: la de su fila de `DEMO_LOCATIONS`. */
async function demoZonesById(tenantId: string): Promise<Map<string, string>> {
  const rows = await raw.location.findMany({
    where: { tenantId },
    select: { id: true, name: true },
  });
  return new Map(
    rows.map((row) => {
      const site = Object.values(DEMO_LOCATIONS).find(
        (l) => l.name === row.name,
      );
      if (!site)
        throw new Error(`Sede sin fila en DEMO_LOCATIONS: ${row.name}`);
      return [row.id, site.timeZone];
    }),
  );
}

/** DX-335: clave de cada sede demo por id, por su nombre. */
async function demoSiteKeysById(
  tenantId: string,
): Promise<Map<string, DemoLocationKey>> {
  const rows = await raw.location.findMany({
    where: { tenantId },
    select: { id: true, name: true },
  });
  return new Map(
    rows.map((row) => {
      const key = (Object.keys(DEMO_LOCATIONS) as DemoLocationKey[]).find(
        (k) => DEMO_LOCATIONS[k].name === row.name,
      );
      if (!key) throw new Error(`Sede sin fila en DEMO_LOCATIONS: ${row.name}`);
      return [row.id, key];
    }),
  );
}

/** DX-335: sede de cada paciente demo por id: la de su fila de `DEMO_PATIENTS`. */
async function demoPatientSitesById(
  tenantId: string,
): Promise<Map<string, DemoLocationKey>> {
  const rows = await raw.patient.findMany({
    where: { tenantId },
    select: { id: true, docNumber: true },
  });
  return new Map(
    rows.map((row) => {
      const demo = DEMO_PATIENTS.find((p) => p.docNumber === row.docNumber);
      if (!demo) throw new Error(`Paciente sin fila demo: ${row.docNumber}`);
      return [row.id, demo.location];
    }),
  );
}

/** DX-015-bis: la lista de recall de la demo, como la ve la administración. */
async function demoRecallList(app: INestApplication<App>): Promise<{
  total: number;
  items: {
    patientId: string;
    recallTypeName: string;
    daysOverdue: number;
    lastContact: { outcome: string } | null;
    attempts: number;
    hiddenUntil: string | null;
  }[];
}> {
  const login = await request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
    .send({ email: DEMO_USERS[0].email, password: DEMO_PASSWORD })
    .expect(201);
  const token = (login.body as { accessToken: string }).accessToken;
  const res = await request(app.getHttpServer())
    // DX-465: el «No contesta» de la demo oculta su Control los días de la
    // sede; con «Incluir contactados» la lista lo trae con su intento.
    .get('/api/v1/recall/due?pageSize=100&includeContacted=true')
    .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  return res.body as Awaited<ReturnType<typeof demoRecallList>>;
}

/** DX-015-bis (D19): «Sin recall configurado» de la demo, como la ve la administración. */
async function demoUnconfiguredList(app: INestApplication<App>): Promise<{
  total: number;
  items: { patientId: string; lastVisitAt: string }[];
}> {
  const login = await request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
    .send({ email: DEMO_USERS[0].email, password: DEMO_PASSWORD })
    .expect(201);
  const token = (login.body as { accessToken: string }).accessToken;
  const res = await request(app.getHttpServer())
    .get('/api/v1/recall/unconfigured?pageSize=100')
    .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  return res.body as Awaited<ReturnType<typeof demoUnconfiguredList>>;
}

describe('seed demo (prisma/seed-demo.ts)', () => {
  let app: INestApplication<App>;
  let firstCounts: Counts;
  let outsideBefore: Counts;
  let usersBefore: string[];
  let seededBetween: { start: number; end: number };
  // DX-495: el «hoy» de la primera siembra; el --reset lo reutiliza para que
  // una corrida que cruce la medianoche no feche la demo nueva otro día.
  let seedNow: Date;

  beforeAll(async () => {
    await purgeDemo();
    outsideBefore = await countsOutside([]);
    usersBefore = (await raw.user.findMany({ select: { email: true } })).map(
      (u) => u.email,
    );

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(createAppValidationPipe());
    await app.init();
    await app.listen(0, '127.0.0.1');
  }, 60000);

  afterAll(async () => {
    await app.close();
    await purgeDemo();
    await raw.$disconnect();
  });

  it('se niega a correr con NODE_ENV=production', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(seedDemo({ quiet: true })).rejects.toThrow(/production/);
    } finally {
      process.env.NODE_ENV = previous;
    }
    expect(
      await raw.tenant.count({ where: { subdomain: DEMO_SUBDOMAIN } }),
    ).toBe(0);
  });

  it('se niega si DATABASE_URL apunta a un host que no es local, salvo ALLOW_DEMO_SEED=1', async () => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL =
      'postgresql://dentalix_app:x@db.prod.example.com:5432/dentalix_test?schema=public';
    try {
      await expect(seedDemo({ quiet: true })).rejects.toThrow(/no es local/);
    } finally {
      process.env.DATABASE_URL = previous;
    }
    expect(
      await raw.tenant.count({ where: { subdomain: DEMO_SUBDOMAIN } }),
    ).toBe(0);

    const remote = 'postgresql://u:p@10.0.0.8:5432/x';
    expect(() => assertLocalEnvironment({ DATABASE_URL: remote })).toThrow(
      /no es local/,
    );
    expect(() =>
      assertLocalEnvironment({ DATABASE_URL: remote, ALLOW_DEMO_SEED: '1' }),
    ).not.toThrow();
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      expect(() =>
        assertLocalEnvironment({
          DATABASE_URL: `postgresql://u:p@${host}:5432/x`,
        }),
      ).not.toThrow();
    }
    // ALLOW_DEMO_SEED no levanta la negativa de producción.
    expect(() =>
      assertLocalEnvironment({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/x',
        ALLOW_DEMO_SEED: '1',
      }),
    ).toThrow(/production/);
  });

  it('no toca un tenant `demo` que no creó el seed (ni sin flags ni con --reset)', async () => {
    const foreignId = await createForeignTenant(DEMO_SUBDOMAIN);
    try {
      await expect(seedDemo({ quiet: true })).rejects.toThrow(/no lo creó/);
      await expect(seedDemo({ quiet: true, reset: true })).rejects.toThrow(
        /no lo creó/,
      );
      const tenant = await raw.tenant.findUniqueOrThrow({
        where: { id: foreignId },
      });
      expect(tenant.deletedAt).toBeNull();
      expect(
        await raw.clinicMembership.count({
          where: { tenantId: foreignId, deletedAt: null },
        }),
      ).toBe(1);
    } finally {
      await purgeTenant(foreignId);
    }
  }, 60000);

  it('la primera corrida crea la clínica demo completa', async () => {
    const start = Date.now();
    seedNow = new Date(start);
    const result = await seedDemo({ quiet: true, now: seedNow });
    seededBetween = { start, end: Date.now() };
    expect(result.status).toBe('created');
    expect(result.password).toBe(DEMO_PASSWORD);
    expect(result.users.map((u) => u.email)).toEqual(
      DEMO_USERS.map((u) => u.email),
    );
    const tenantId = await liveDemoTenantId();
    expect(result.tenantId).toBe(tenantId);

    const tenant = await raw.tenant.findUniqueOrThrow({
      where: { id: tenantId },
    });
    expect(tenant.name).toBe('Clínica Demo');
    expect(tenant.primaryColor).not.toBe('#0F5E9C');

    firstCounts = await countsFor(tenantId);
    // DX-335: las dos sedes de la rotación y las dos con dentista propio.
    expect(firstCounts.locations).toBe(4);
    expect(firstCounts.location_schedules).toBe(4);
    // DX-316: cada sede con su calendario de lunes a viernes (trigger) y sus
    // cuatro festivos de ejemplo (R12).
    expect(firstCounts.location_working_calendars).toBe(4);
    expect(firstCounts.location_holidays).toBe(16);
    expect(firstCounts.clinic_memberships).toBe(8);
    // DX-089: «Recepción Norte» y el dentista de cada sede propia tienen
    // sedes; el resto atiende en todas.
    expect(firstCounts.membership_locations).toBe(3);
    // R3: 25 de las sedes de la rotación y 4 por cada sede propia; DX-495:
    // más el de «Sin recall configurado» (D19), fuera de la rotación.
    expect(firstCounts.patients).toBe(34);
    // DX-203: la abuela paga a Sofía y a Mateo; la madre y el padre, contactos.
    expect(firstCounts.patient_responsible_parties).toBe(4);
    // DX-153: 7 pagadores y una cobertura por paciente con aseguradora;
    // DX-105 añade «Empresa Alfa» (8).
    expect(firstCounts.payers).toBe(8);
    // SEC-047: más la cobertura de Empresa Alfa del paciente con ese convenio
    // (asignarlo exige una cobertura viva del pagador).
    expect(firstCounts.patient_coverages).toBe(DEMO_COVERAGES.length + 1);
    // DX-105: dos listas (Sede Norte y Convenio Alfa), sus 5 + 3 precios, dos
    // convenios (Aseguradora Demo −15 % y Empresa Alfa lista) y tres pacientes asignados.
    // R8: más la tarifa de cada sede con dentista propio, con los 26 códigos.
    expect(firstCounts.price_lists).toBe(4);
    expect(firstCounts.price_list_items).toBe(8 + 2 * 26);
    expect(firstCounts.agreements).toBe(2);
    expect(firstCounts.patient_agreements).toBe(3);
    expect(firstCounts.medical_history_versions).toBeGreaterThanOrEqual(8);
    // DX-247: una anamnesis antigua confirmada «Sin cambios hoy».
    expect(firstCounts.medical_history_reviews).toBe(1);
    expect(firstCounts.clinical_entries).toBeGreaterThanOrEqual(10);
    expect(firstCounts.clinical_entry_addenda).toBeGreaterThanOrEqual(1);
    // DX-407: una hoja de sedación completa: checklist, N2O, 1 toma basal,
    // 3 intraoperatorias y la del alta, y el egreso.
    expect(firstCounts.sedation_records).toBe(1);
    expect(firstCounts.sedation_checklists).toBe(1);
    expect(firstCounts.sedation_agent_administrations).toBe(1);
    expect(firstCounts.sedation_vitals).toBe(5);
    expect(firstCounts.sedation_discharges).toBe(1);
    expect(firstCounts.tooth_records).toBeGreaterThanOrEqual(10);
    // DX-120: dentición mixta de la paciente infantil (3 posiciones).
    expect(firstCounts.patient_dentition_events).toBe(3);
    expect(firstCounts.appointments).toBeGreaterThanOrEqual(40);
    expect(firstCounts.treatment_plans).toBeGreaterThanOrEqual(10);
    expect(firstCounts.payments).toBeGreaterThanOrEqual(10);
    expect(firstCounts.payment_plans).toBe(1);
    expect(firstCounts.installments).toBeGreaterThanOrEqual(3);
    expect(firstCounts.inventory_items).toBeGreaterThanOrEqual(8);
    expect(firstCounts.inventory_movements).toBeGreaterThanOrEqual(10);
    // Catálogo por defecto del registro real.
    expect(firstCounts.dental_catalog_items).toBeGreaterThan(50);
    // DX-005: una confirmación pendiente + una "pide llamada".
    expect(firstCounts.appointment_confirmations).toBe(2);
    // DX-037: política v1 y la autorización de cada alta (≥ 2 filas por paciente).
    expect(firstCounts.privacy_policy_versions).toBe(1);
    expect(firstCounts.data_processing_consents).toBeGreaterThanOrEqual(50);
    // DX-006: 3 plantillas y 1 consentimiento firmado.
    expect(firstCounts.consent_templates).toBe(3);
    expect(firstCounts.patient_consents).toBe(1);
    // DX-012: un presupuesto aceptado con firma.
    expect(firstCounts.treatment_plan_acceptances).toBe(1);
    // DX-007: dos exámenes periodontales FINAL del mismo paciente.
    expect(firstCounts.perio_exams).toBe(2);
    expect(firstCounts.perio_site_measures).toBe(2 * 28 * 6);
    // DX-013: 3 plantillas de receta y una receta emitida con 2 medicamentos.
    expect(firstCounts.prescription_templates).toBe(3);
    expect(firstCounts.prescriptions).toBe(1);
    expect(firstCounts.prescription_items).toBe(2);
    // DX-191: implante + pilar de un paciente y otro paciente con el mismo lote.
    expect(firstCounts.patient_implants).toBe(3);
    // DX-017: dos laboratorios con 4 servicios y 3 órdenes (una atrasada).
    expect(firstCounts.dental_labs).toBe(2);
    expect(firstCounts.dental_lab_services).toBe(4);
    expect(firstCounts.dental_lab_orders).toBe(3);
    // DX-566: un control postoperatorio pendiente (la exodoncia hecha del
    // paciente 1), sin intentos.
    expect(firstCounts.post_op_checks).toBe(1);
    // DX-556: cinco prospectos (uno con nota) y ningún motivo propio.
    expect(firstCounts.leads).toBe(5);
    expect(firstCounts.lead_notes).toBe(1);
    expect(firstCounts.lead_reasons).toBe(0);
    expect(firstCounts.post_op_check_attempts).toBe(0);
    // DX-561: el seguimiento automático de presupuestos queda APAGADO en la
    // demo (sin ajustes por sede): sembrar no envía ningún aviso.
    expect(firstCounts.location_quote_follow_up_settings).toBe(0);
    expect(firstCounts.quote_follow_up_messages).toBe(0);
    // DX-170: las 6 plantillas de evolución de ejemplo.
    expect(firstCounts.clinical_note_templates).toBe(6);
    // DX-150: tres gestiones de cobro y un compromiso abierto.
    expect(firstCounts.collection_notes).toBe(3);
    expect(firstCounts.payment_promises).toBe(1);
    // DX-027: un turno cerrado con arqueo (2 líneas) y otro abierto; V1: el
    // abierto con fondo en USD y en VES.
    expect(firstCounts.cash_sessions).toBe(2);
    expect(firstCounts.cash_session_floats).toBe(3);
    expect(firstCounts.cash_session_closings).toBe(1);
    expect(firstCounts.cash_session_closing_lines).toBe(2);
    // DX-274: tres gastos (uno con pago completo, uno parcial, uno pendiente)
    // y la salida de caja menor del turno abierto (4.º gasto con su pago).
    expect(firstCounts.expenses).toBe(4);
    expect(firstCounts.expense_payments).toBe(3);
    // DX-121: 5 tipos de cita con color.
    expect(firstCounts.appointment_types).toBe(5);
    // DX-122: vacaciones y almuerzo; DX-446: 5 huecos «Urgencias»;
    // pendientes del calendario + uno manual.
    expect(firstCounts.schedule_blocks).toBe(7);
    expect(firstCounts.appointment_waitlist).toBeGreaterThanOrEqual(3);
    expect(result.confirmationUrl).toMatch(
      /^http:\/\/demo\.localhost:3001\/confirmar\/[A-Za-z0-9_-]{43}$/,
    );
  }, 120000);

  it('demo payers use generic types and no country', async () => {
    const tenantId = await liveDemoTenantId();
    const rows = await raw.$queryRawUnsafe<
      { name: string; type: string; country: string | null }[]
    >(
      `SELECT name, type::text AS type, country FROM payers WHERE "tenantId" = $1::uuid ORDER BY name`,
      tenantId,
    );
    const demo = [...DEMO_PAYERS, DEMO_ALFA_PAYER];
    expect(rows.map((row) => row.name).sort()).toEqual(
      demo.map((payer) => payer.name).sort(),
    );
    for (const payer of demo) {
      // La demo pide tipos genéricos y la BD los guarda tal cual.
      expect(PAYER_TYPES).toContain(payer.type);
      const row = rows.find((r) => r.name === payer.name);
      expect({
        name: payer.name,
        type: row?.type,
        country: row?.country,
      }).toEqual({
        name: payer.name,
        type: payer.type,
        country: null,
      });
    }
  });

  it('demo prescription is a single-format prescription with words, HC and specialty', async () => {
    const tenantId = await liveDemoTenantId();
    const tenant = await raw.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: {
        prescriptionPrintQuantityInWords: true,
        prescriptionRequireClinicalRecordNumber: true,
        prescriptionValidityDays: true,
      },
    });
    expect({
      printQuantityInWords: tenant.prescriptionPrintQuantityInWords,
      requireClinicalRecordNumber:
        tenant.prescriptionRequireClinicalRecordNumber,
      validityDays: tenant.prescriptionValidityDays,
    }).toEqual(DEMO_PRESCRIPTION_SETTINGS);
    // DX-324: los ajustes los fija el ADMIN por su caso de uso, auditado.
    // DX-540: el aviso de registro de las evoluciones es otro evento de ajustes.
    const settingsEvents = await raw.auditEvent.findMany({
      where: {
        tenantId,
        resourceType: 'CLINIC_SETTINGS',
        metadata: { path: ['reason'], equals: 'PRESCRIPTION_SETTINGS' },
      },
      select: { action: true, actorRole: true, metadata: true },
    });
    expect(settingsEvents).toHaveLength(1);
    expect(settingsEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'UPDATE',
          actorRole: ClinicRole.ADMIN,
          metadata: expect.objectContaining({
            reason: 'PRESCRIPTION_SETTINGS',
          }) as unknown,
        }),
      ]),
    );

    const rx = await raw.prescription.findFirstOrThrow({
      where: { tenantId },
      include: { items: { orderBy: { position: 'asc' } } },
    });
    expect(rx).toMatchObject({
      singleFormat: true,
      printQuantityInWords: true,
      professionalSpecialty:
        DEMO_PROFESSIONAL_SPECIALTIES[DEMO_PRESCRIPTION.dentistIndex],
    });
    expect(rx.clinicalRecordNumber).toMatch(/\S/);
    expect(rx.items.map((item) => item.quantityInWords)).toEqual([
      'veintiuno',
      'nueve',
    ]);
    const memberships = await raw.clinicMembership.findMany({
      where: { tenantId, professionalSpecialty: { not: null } },
      select: {
        professionalSpecialty: true,
        professionalLicense: true,
        user: { select: { email: true } },
      },
    });
    // A69: los cuatro dentistas, también los de las sedes propias, cada uno
    // con su registro (en el orden de los dentistas de `DEMO_USERS`).
    expect(
      memberships.map((m) => [m.user.email, m.professionalLicense]).sort(),
    ).toEqual(
      DEMO_USERS.filter((u) => u.role === ClinicRole.DENTIST)
        .map((u, i) => [u.email, DEMO_PROFESSIONAL_LICENSES[i]])
        .sort(),
    );
    expect(memberships.map((m) => m.professionalSpecialty).sort()).toEqual(
      [...DEMO_PROFESSIONAL_SPECIALTIES].sort(),
    );
  });

  it('the demo clinic keeps the generic document names', async () => {
    // R16 (pre-flight M18) y DX-335: toda clínica empieza sin nombres locales
    // y la demo, que reúne sedes de varios países, no pone ninguno: ni
    // columnas rellenas ni evento de Ajustes que las haya escrito.
    const tenantId = await liveDemoTenantId();
    const tenant = await raw.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: {
        docTypeNameNationalId: true,
        docTypeNamePassport: true,
        docTypeNameResidencePermit: true,
        docTypeNameTaxId: true,
        docTypeNameOther: true,
      },
    });
    expect(tenant).toEqual({
      docTypeNameNationalId: null,
      docTypeNamePassport: null,
      docTypeNameResidencePermit: null,
      docTypeNameTaxId: null,
      docTypeNameOther: null,
    });
    const events = await raw.auditEvent.findMany({
      where: { tenantId, resourceType: 'CLINIC_SETTINGS' },
      select: { metadata: true },
    });
    const meta = events.map((e) => e.metadata as { reason?: string } | null);
    expect(
      meta.filter((m) => m?.reason === 'DOCUMENT_TYPE_NAMES_SETTINGS'),
    ).toEqual([]);
  });

  it('demo patients and contacts use generic types, neutral numbers and no label', async () => {
    // DX-327 (spec §4.9, R14): tipos genéricos, números `DEMO-…`, sin
    // etiqueta libre y sin registro sanitario de un país.
    const tenantId = await liveDemoTenantId();
    const pair = {
      documentType: true,
      docTypeLabel: true,
      docNumber: true,
    } as const;
    const patients = await raw.patient.findMany({
      where: { tenantId },
      select: pair,
    });
    const contacts = await raw.patientResponsibleParty.findMany({
      where: { tenantId, docNumber: { not: null } },
      select: pair,
    });
    expect(patients.length).toBeGreaterThan(10);
    expect(contacts.length).toBeGreaterThan(0);
    for (const row of [...patients, ...contacts]) {
      expect(row.documentType).not.toBeNull();
      const documentType = row.documentType as DocumentType;
      expect({
        docNumber: row.docNumber?.startsWith('DEMO-'),
        documentType: DOCUMENT_TYPES.includes(documentType),
        docTypeLabel: row.docTypeLabel,
      }).toEqual({
        docNumber: true,
        documentType: true,
        docTypeLabel: null,
      });
    }
    const implants = await raw.patientImplant.findMany({
      where: { tenantId },
      select: { sanitaryRegistration: true },
    });
    expect(implants.length).toBeGreaterThan(0);
    expect(
      implants.filter((i) => /INVI[M]A/i.test(i.sanitaryRegistration ?? '')),
    ).toEqual([]);
  });

  it('the demo sets the national document name per location, with none on the clinic (DX-524)', async () => {
    const tenantId = await liveDemoTenantId();
    const locations = await raw.location.findMany({
      where: { tenantId, deletedAt: null },
      select: {
        name: true,
        docTypeNameNationalId: true,
        docTypeNamePassport: true,
        docTypeNameResidencePermit: true,
        docTypeNameTaxId: true,
        docTypeNameOther: true,
      },
    });
    const national = Object.fromEntries(
      locations.map((l) => [l.name, l.docTypeNameNationalId]),
    );
    expect(national).toEqual({
      'Sede principal': 'Cédula de identidad',
      'Sede Norte': 'Cédula de identidad',
      'Sede São Paulo': 'CPF',
      'Sede Londres': null,
    });
    // Solo el documento nacional: los demás tipos siguen heredando.
    for (const l of locations) {
      expect([
        l.docTypeNamePassport,
        l.docTypeNameResidencePermit,
        l.docTypeNameTaxId,
        l.docTypeNameOther,
      ]).toEqual([null, null, null, null]);
    }
  });

  it('every demo location is reviewed and complete (G1)', async () => {
    const tenantId = await liveDemoTenantId();
    const locations = await raw.location.findMany({
      where: { tenantId, deletedAt: null },
    });
    // DX-335: cada sede de la BD es una fila de `DEMO_LOCATIONS`, con su
    // región entera (G1-B: reloj explícito).
    expect(locations.map((l) => l.name).sort()).toEqual(
      Object.values(DEMO_LOCATIONS)
        .map((l) => l.name)
        .sort(),
    );
    for (const location of locations) {
      const site = Object.values(DEMO_LOCATIONS).find(
        (l) => l.name === location.name,
      )!;
      expect({
        name: location.name,
        country: location.country,
        currency: location.currency,
        timeZone: location.timeZone,
        locale: location.locale,
        hourCycle: location.hourCycle,
        phoneRegion: location.defaultPhoneRegion,
      }).toEqual({
        name: site.name,
        country: site.country,
        currency: site.currency,
        timeZone: site.timeZone,
        locale: site.locale,
        hourCycle: site.hourCycle,
        phoneRegion: site.country,
      });
      // El backfill D5 deja esto en NULL: la demo lo fija ella misma.
      expect(location.regionalSettingsReviewedAt).toBeInstanceOf(Date);
    }
    // La demo no depende del barrido por país: no queda ninguna fila que el
    // backfill tuviera que rellenar.
    const [swept] = await raw.$queryRaw<{ n: number }[]>`
      SELECT dx_g1_backfill_location_regional(${tenantId}::uuid)::int AS n`;
    expect(swept.n).toBe(0);
    const [sweptClock] = await raw.$queryRaw<{ n: number }[]>`
      SELECT dx_g1b_backfill_location_hour_cycle(${tenantId}::uuid)::int AS n`;
    expect(sweptClock.n).toBe(0);
    const schedules = await raw.locationSchedule.findMany({
      where: { tenantId },
    });
    const zones = await demoZonesById(tenantId);
    for (const schedule of schedules) {
      expect(schedule.timezone).toBe(zones.get(schedule.locationId));
    }
  });

  it("the demo's main location gets its country as default phone region", async () => {
    const tenantId = await liveDemoTenantId();
    const locations = await raw.location.findMany({
      where: { tenantId, deletedAt: null },
    });
    expect(locations.length).toBeGreaterThan(0);
    const main = locations.find((l) => l.name === 'Sede principal');
    expect(main).toBeDefined();
    expect(main?.defaultPhoneRegion).not.toBeNull();
    expect(main?.defaultPhoneRegion).toBe(main?.country);
    expect(main?.defaultPhoneRegionSetAt).toBeInstanceOf(Date);
    // La sugerencia sale de `createMainLocation`: la demo no nombra la región.
    const demoSources = [
      join(process.cwd(), 'prisma', 'seed-demo.ts'),
      ...readdirSync(join(process.cwd(), 'prisma', 'demo'))
        .filter((file) => file.endsWith('.ts'))
        .map((file) => join(process.cwd(), 'prisma', 'demo', file)),
    ];
    expect(demoSources.length).toBeGreaterThan(1);
    for (const file of demoSources) {
      expect({
        file,
        names: readFileSync(file, 'utf8').includes('defaultPhoneRegion'),
      }).toEqual({ file, names: false });
    }
  });

  it('deja tipos de cita con color y citas demo con tipo (DX-121)', async () => {
    const tenantId = await liveDemoTenantId();
    const types = await raw.appointmentType.findMany({ where: { tenantId } });
    expect(types.every((t) => /^#[0-9A-F]{6}$/.test(t.color))).toBe(true);
    const typed = await raw.appointment.count({
      where: { tenantId, appointmentTypeId: { not: null } },
    });
    expect(typed).toBeGreaterThanOrEqual(10);
  });

  it('deja 3 sillones en la Sede Norte (2 con profesional por defecto) y citas de esa sede con sillón (DX-211)', async () => {
    const tenantId = await liveDemoTenantId();
    const chairs = await raw.chair.findMany({
      where: { tenantId },
      include: { location: { select: { name: true } } },
      orderBy: { sortOrder: 'asc' },
    });
    expect(chairs.map((c) => c.name)).toEqual([
      'Sillón 1',
      'Sillón 2',
      'Sillón 3',
    ]);
    expect(new Set(chairs.map((c) => c.locationId)).size).toBe(1);
    expect(chairs.filter((c) => c.defaultProviderId !== null)).toHaveLength(2);
    const withChair = await raw.appointment.findMany({
      where: { tenantId, chairId: { not: null } },
      select: { locationId: true },
    });
    expect(withChair.length).toBeGreaterThanOrEqual(3);
    expect(withChair.every((a) => a.locationId === chairs[0].locationId)).toBe(
      true,
    );
  });

  it('deja 4 equipos biomédicos con su hoja de vida: al día, próximo, vencido y sin programar (DX-542)', async () => {
    const tenantId = await liveDemoTenantId();
    const equipment = await raw.equipment.findMany({
      where: { tenantId },
      include: {
        location: { select: { timeZone: true } },
        chair: { select: { name: true } },
        maintenances: { where: { voidedAt: null } },
      },
      orderBy: { name: 'asc' },
    });
    expect(equipment).toHaveLength(4);
    expect(equipment.find((e) => e.chair)?.chair?.name).toBe('Sillón 1');
    const statusByName = Object.fromEntries(
      equipment.map((e) => {
        const preventives = e.maintenances
          .filter((m) => m.kind === 'PREVENTIVE')
          .sort((a, b) => b.performedOn.getTime() - a.performedOn.getTime());
        const last = preventives[0];
        const next = nextMaintenanceOn({
          acquiredOn: e.acquiredOn?.toISOString().slice(0, 10) ?? null,
          maintenanceIntervalMonths: e.maintenanceIntervalMonths,
          lastPreventive: last
            ? {
                performedOn: last.performedOn.toISOString().slice(0, 10),
                nextDueOn: last.nextDueOn?.toISOString().slice(0, 10) ?? null,
              }
            : null,
        });
        const sedeDay = civilDateIn(new Date(), e.location.timeZone!);
        return [e.name, maintenanceStatus(next, sedeDay)];
      }),
    );
    expect(statusByName).toEqual({
      'Autoclave clase B': 'UP_TO_DATE',
      'Compresor odontológico': 'UNSCHEDULED',
      'Rayos X periapical': 'DUE_SOON',
      'Unidad dental Sillón 1': 'OVERDUE',
    });
    expect(equipment.every((e) => e.maintenances.length > 0)).toBe(true);
  });

  it('el ADMIN demo ve en «Mi día» la unidad vencida y los rayos X por vencer, y no los al día ni sin programar (DX-543)', async () => {
    const admin = DEMO_USERS.find((u) => u.role === ClinicRole.ADMIN);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .send({ email: admin?.email, password: DEMO_PASSWORD })
      .expect(201);
    const token = (login.body as { accessToken: string }).accessToken;
    const res = await request(app.getHttpServer())
      .get('/api/v1/equipment/maintenance-due')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const body = res.body as {
      items: {
        name: string;
        locationName: string;
        chairName: string | null;
        maintenanceStatus: string;
      }[];
      total: number;
    };
    expect(body.total).toBe(2);
    expect(
      body.items.map((i) => [
        i.name,
        i.locationName,
        i.chairName,
        i.maintenanceStatus,
      ]),
    ).toEqual([
      [
        'Unidad dental Sillón 1',
        DEMO_LOCATIONS.norte.name,
        'Sillón 1',
        'OVERDUE',
      ],
      ['Rayos X periapical', DEMO_LOCATIONS.principal.name, null, 'DUE_SOON'],
    ]);
  });

  it('DX-407: la hoja de sedación de ejemplo va en orden (valoración < checklist < fármaco < tomas intraoperatorias < egreso)', async () => {
    const tenantId = await liveDemoTenantId();
    const sheet = await raw.sedationRecord.findFirstOrThrow({
      where: { tenantId },
      include: {
        checklist: true,
        agents: true,
        vitals: true,
        discharge: true,
      },
    });
    const ms = (d: Date | null | undefined) => {
      if (!d) throw new Error('falta una hora en la hoja de ejemplo');
      return d.getTime();
    };
    const assessed = ms(sheet.assessedAt);
    const checked = ms(sheet.checklist?.checkedAt);
    const agents = sheet.agents.map((a) => ms(a.administeredAt));
    const baseline = sheet.vitals
      .filter((v) => v.phase === 'BASELINE')
      .map((v) => ms(v.takenAt));
    const intra = sheet.vitals
      .filter((v) => v.phase === 'INTRA')
      .map((v) => ms(v.takenAt));
    const discharged = ms(sheet.discharge?.dischargedAt);
    expect(assessed).toBeLessThan(checked);
    // La basal, tras la valoración y antes del primer fármaco.
    for (const t of baseline) {
      expect(t).toBeGreaterThan(assessed);
      expect(t).toBeLessThan(Math.min(...agents));
    }
    expect(Math.min(...agents)).toBeGreaterThan(checked);
    expect(Math.min(...intra)).toBeGreaterThan(Math.max(...agents));
    expect(discharged).toBeGreaterThan(Math.max(...intra));
    // Y todo es pasado respecto del registro (nada «después del egreso»).
    expect(discharged).toBeLessThanOrEqual(sheet.createdAt.getTime());
  });

  it('deja evoluciones redactadas con plantilla y ligadas a su cita atendida (DX-170)', async () => {
    const tenantId = await liveDemoTenantId();
    const entries = await raw.clinicalEntry.findMany({
      where: { tenantId, templateId: { not: null } },
      include: { appointment: true, template: true },
    });
    expect(entries.map((e) => e.template?.name).sort()).toEqual([
      'Profilaxis',
      'Resina',
    ]);
    for (const e of entries) {
      expect(e.appointment).toMatchObject({
        status: 'COMPLETED',
        patientId: e.patientId,
        providerId: e.performedById,
      });
      expect(e.notes).not.toMatch(/\{\{/);
    }
    const resin = entries.find((e) => e.template?.name === 'Resina');
    expect(resin?.notes).toContain('Diente 36, superficie O');
  });

  it('DX-540: aviso de registro activo y cada evolución con el registro de su autor al firmar', async () => {
    const tenantId = await liveDemoTenantId();
    const tenant = await raw.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { clinicalEntryLicenseWarning: true },
    });
    expect(tenant.clinicalEntryLicenseWarning).toBe(true);
    const memberships = await raw.clinicMembership.findMany({
      where: { tenantId, deletedAt: null },
      select: {
        userId: true,
        role: true,
        professionalLicense: true,
        user: { select: { email: true } },
      },
    });
    const licenseOf = new Map(
      memberships.map((m) => [m.userId, m.professionalLicense]),
    );
    const entries = await raw.clinicalEntry.findMany({
      where: { tenantId },
      select: { performedById: true, authorProfessionalLicense: true },
    });
    expect(entries.length).toBeGreaterThan(0);
    // Las licencias se cargan antes de la primera evolución: cada una lleva
    // el registro que su autor tenía al firmar (los dentistas, todos).
    for (const e of entries) {
      expect(e.authorProfessionalLicense).toBe(
        licenseOf.get(e.performedById as string) ?? null,
      );
    }
    expect(entries.some((e) => e.authorProfessionalLicense !== null)).toBe(
      true,
    );
    // Para ver el aviso: el ADMIN demo no tiene registro (README).
    const admin = memberships.find(
      (m) => m.user.email === 'admin@demo.dentalix.app',
    );
    expect(admin).toMatchObject({
      role: ClinicRole.ADMIN,
      professionalLicense: null,
    });
  });

  it('deja las 5 indicaciones postoperatorias de ejemplo, POI-EXO ligada a la exodoncia simple y una entrega impresa de ayer (DX-222)', async () => {
    const tenantId = await liveDemoTenantId();
    const templates = await raw.postOpInstructionTemplate.findMany({
      where: { tenantId },
      include: { links: true },
      orderBy: { code: 'asc' },
    });
    expect(templates.map((t) => t.code)).toEqual([
      'POI-CORDAL',
      'POI-ENDO',
      'POI-EXO',
      'POI-IMPLANTE',
      'POI-PROTESIS',
    ]);
    const exo = templates.find((t) => t.code === 'POI-EXO');
    const exoItems = await raw.dentalCatalogItem.findMany({
      where: {
        tenantId,
        id: {
          in: (exo?.links ?? [])
            .map((l) => l.catalogItemId)
            .filter((id): id is string => id !== null),
        },
      },
    });
    expect(exoItems).toEqual([
      expect.objectContaining({ code: 'CX-EXO-SIMPLE', kind: 'PROCEDURE' }),
    ]);

    const principal = await raw.location.findFirstOrThrow({
      where: { tenantId, name: 'Sede principal' },
    });
    expect(principal.phone).toBe('+58 212 555 0100');

    const deliveries = await raw.postOpInstructionDelivery.findMany({
      where: { tenantId },
      include: { appointment: true },
    });
    expect(deliveries).toHaveLength(1);
    const [delivery] = deliveries;
    expect(delivery).toMatchObject({
      templateId: exo?.id,
      templateCode: 'POI-EXO',
      templateVersion: 1,
      channel: 'PRINT',
      tokenHash: null,
      recipientMasked: null,
    });
    expect(delivery.renderedText).toContain('Clínica Demo');
    expect(delivery.renderedText).not.toMatch(/\{\{/);
    expect(delivery.appointment).toMatchObject({
      status: 'COMPLETED',
      patientId: delivery.patientId,
    });
    // Cita de un día anterior (ayer, o el último día con consulta): empezó
    // antes de la medianoche de hoy en la sede (Caracas, UTC−4 fijo).
    const CARACAS_MS = 4 * 3_600_000;
    const wall = new Date(Date.now() - CARACAS_MS);
    const todayStart =
      Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate()) +
      CARACAS_MS;
    expect(delivery.appointment.start.getTime()).toBeLessThan(todayStart);
    await expect(
      raw.auditEvent.count({
        where: {
          tenantId,
          resourceType: 'POSTOP_DELIVERY',
          resourceId: delivery.id,
        },
      }),
    ).resolves.toBe(1);
  });

  it('deja una anamnesis por enlace enviada y pendiente de revisión en la sede principal (DX-099)', async () => {
    const tenantId = await liveDemoTenantId();
    const submissions = await raw.medicalHistorySubmission.findMany({
      where: { tenantId },
      include: { patient: true, location: true },
    });
    expect(submissions).toHaveLength(1);
    const [submission] = submissions;
    expect(submission).toMatchObject({
      status: 'SUBMITTED',
      resultingVersionId: null,
      reviewedById: null,
    });
    expect(submission.patient.firstName).toBe('Natalia');
    expect(submission.location.name).toBe('Sede principal');
    expect(submission.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    // La HC de la paciente no cambia hasta que el doctor la acepte.
    const versions = await raw.medicalHistoryVersion.findMany({
      where: { tenantId, patientId: submission.patientId },
    });
    expect(versions.map((v) => v.source)).toEqual(['STAFF']);
    // Crear el enlace (recepción) y el envío (la paciente, sin actor).
    const events = await raw.auditEvent.findMany({
      where: {
        tenantId,
        resourceType: 'MEDICAL_HISTORY_SUBMISSION',
        resourceId: submission.id,
      },
      orderBy: { occurredAt: 'asc' },
    });
    expect(
      events.map((e) => [e.action, (e.metadata as { reason?: string }).reason]),
    ).toEqual([
      ['CREATE', 'ANAMNESIS_LINK_CREATED'],
      ['UPDATE', 'ANAMNESIS_SUBMITTED'],
    ]);
  });

  it('DX-569: Pago móvil y Transferencia en el enlace de pago, con datos para pagar, y un pago reportado pendiente', async () => {
    const tenantId = await liveDemoTenantId();
    const offered = await raw.clinicPaymentMethod.findMany({
      where: { tenantId, allowInPaymentLink: true },
      include: { instructions: true },
      orderBy: { name: 'asc' },
    });
    expect(offered.map((m) => m.name)).toEqual(['Pago móvil', 'Transferencia']);
    for (const method of offered) {
      expect(method.instructions).toHaveLength(1);
      expect(method.instructions[0].locationId).toBeNull();
    }
    const reports = await raw.paymentReport.findMany({
      where: { tenantId },
      include: { link: true, paymentMethod: true },
    });
    expect(reports).toHaveLength(1);
    const [report] = reports;
    expect(report).toMatchObject({
      status: 'PENDING',
      currency: 'VES',
      reference: '000123456789',
      proofKey: null,
    });
    expect(report.paymentMethod.name).toBe('Pago móvil');
    expect(report.link.usedAt).not.toBeNull();
    expect(report.link.currency).toBe('USD');
    expect(Number(report.link.amount)).toBe(40);
    // El reporte público queda auditado sin actor, origen PUBLIC_LINK.
    const event = await raw.auditEvent.findFirst({
      where: {
        tenantId,
        resourceType: 'PAYMENT_REPORT',
        resourceId: report.id,
      },
    });
    expect(event).toMatchObject({ action: 'CREATE', actorUserId: null });
    expect(event?.metadata).toMatchObject({
      origin: 'PUBLIC_LINK',
      reason: 'PAYMENT_REPORT_SUBMITTED',
    });
  });

  it('deja «Urgencias» 15:00–15:30 reservado para «Consulta de urgencia» los próximos 5 días laborables, liberado a las 11:00 (DX-446)', async () => {
    const tenantId = await liveDemoTenantId();
    const urgent = await raw.appointmentType.findFirstOrThrow({
      where: { tenantId, name: 'Consulta de urgencia' },
    });
    expect(urgent.isUrgent).toBe(true);
    const reserved = await raw.scheduleBlock.findMany({
      where: { tenantId, kind: 'RESERVED', deletedAt: null },
      orderBy: { start: 'asc' },
    });
    expect(reserved).toHaveLength(5);
    for (const block of reserved) {
      expect(block).toMatchObject({
        reservedForTypeIds: [urgent.id],
        releaseAtMinute: 660,
        allowsBooking: false,
        note: 'Urgencias',
      });
      expect(block.end.getTime() - block.start.getTime()).toBe(30 * 60_000);
      // 15:00 de Caracas (UTC−4) = 19:00 UTC.
      expect(block.start.getUTCHours()).toBe(19);
      expect([0, 6]).not.toContain(
        new Date(block.start.getTime() - 4 * 3_600_000).getUTCDay(),
      );
      // DX-471: dentro del reservado no hay ninguna cita viva de otro tipo
      // (la QA de DX-446 vio una «Limpieza» el 04/11 a las 15:00). Salvo el
      // de hoy si la semilla corrió tras liberarse (11:00 de Caracas = 15:00
      // UTC): ya admite cualquier cita, p. ej. las de «En clínica», que se
      // ponen alrededor de la hora actual (la CI de las 15:16 vio una).
      const releasedAt = new Date(block.start);
      releasedAt.setUTCHours(15, 0, 0, 0);
      if (seedNow.getTime() >= releasedAt.getTime()) continue;
      const inside = await raw.appointment.findMany({
        where: {
          tenantId,
          providerId: block.providerId as string,
          deletedAt: null,
          status: { notIn: ['CANCELLED', 'NO_SHOW'] },
          start: { lt: block.end },
          end: { gt: block.start },
        },
        select: {
          appointmentTypeId: true,
          reason: true,
          start: true,
          status: true,
          wantsEarlier: true,
        },
      });
      expect(inside.filter((a) => a.appointmentTypeId !== urgent.id)).toEqual(
        [],
      );
    }
  });

  it('deja un bloqueo de vacaciones, uno de almuerzo y 3 pendientes abiertos (DX-122)', async () => {
    const tenantId = await liveDemoTenantId();
    // Los reservados de DX-446 tienen su propio caso.
    const blocks = await raw.scheduleBlock.findMany({
      where: { tenantId, kind: { not: 'RESERVED' } },
      orderBy: { start: 'asc' },
    });
    expect(blocks.map((b) => [b.kind, b.allowsBooking])).toEqual([
      ['LUNCH', true],
      ['VACATION', false],
    ]);
    // Las vacaciones no pisan ninguna cita viva de la dentista.
    const vacation = blocks[1];
    await expect(
      raw.appointment.count({
        where: {
          tenantId,
          providerId: vacation.providerId!,
          deletedAt: null,
          status: { not: 'CANCELLED' },
          start: { lt: vacation.end },
          end: { gt: vacation.start },
        },
      }),
    ).resolves.toBe(0);
    const open = await raw.appointmentWaitlistEntry.findMany({
      where: { tenantId, status: 'OPEN' },
    });
    expect(open).toHaveLength(3);
    // Revisión H2: ningún paciente sale dos veces en la lista.
    expect(new Set(open.map((e) => e.patientId)).size).toBe(3);
    expect(open.filter((e) => e.sourceAppointmentId === null)).toEqual([
      expect.objectContaining({ priority: 'URGENT' }),
    ]);
  });

  it('deja la rotación de la segunda dentista en dos sedes, una excepción y sus citas dentro (DX-233)', async () => {
    const tenantId = await liveDemoTenantId();
    const schedules = await raw.providerSchedule.findMany({
      where: { tenantId, deletedAt: null },
      include: {
        location: { select: { name: true } },
        ranges: { where: { deletedAt: null } },
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(new Set(schedules.map((s) => s.providerId)).size).toBe(1);
    const weekdays = Object.fromEntries(
      schedules.map((s) => [
        s.location.name,
        [...new Set(s.ranges.map((r) => r.weekday))].sort(),
      ]),
    );
    expect(weekdays).toEqual({
      'Sede principal': [1, 3, 5],
      'Sede Norte': [2, 4],
    });
    const overrides = await raw.providerScheduleOverride.findMany({
      where: { tenantId, deletedAt: null },
      include: { ranges: { where: { deletedAt: null } } },
    });
    expect(overrides).toHaveLength(2);
    expect(new Set(overrides.map((o) => o.date.toISOString())).size).toBe(1);
    expect(overrides.map((o) => o.ranges.length).sort()).toEqual([0, 1]);
    await expect(
      raw.auditEvent.count({
        where: { tenantId, resourceType: 'PROVIDER_SCHEDULE' },
      }),
    ).resolves.toBe(3);

    // Las citas de la rotación (salvo las de «En clínica» de hoy, mejor
    // esfuerzo) caen en su horario.
    const providerId = schedules[0].providerId;
    const snapshot = {
      providerId,
      configured: true,
      weekly: schedules.flatMap((s) =>
        s.ranges.map((r) => ({
          locationId: s.locationId,
          weekday: r.weekday,
          startMinute: r.startMinute,
          endMinute: r.endMinute,
        })),
      ),
      overrides: [],
    };
    // «Hoy» es el día civil de la sede de la cita (su zona), no el del
    // proceso (DX-251).
    const zones = await demoZonesById(tenantId);
    const zoneOf = (locationId: string) => zones.get(locationId)!;
    const theirs = await raw.appointment.findMany({
      where: { tenantId, providerId, deletedAt: null },
    });
    expect(theirs.length).toBeGreaterThan(0);
    const outside = theirs.filter(
      (a) =>
        civilDateIn(a.start, zoneOf(a.locationId)) !==
          civilDateIn(new Date(), zoneOf(a.locationId)) &&
        !providerWorksAt(
          snapshot,
          a.locationId,
          a.start,
          a.end,
          zoneOf(a.locationId),
        ),
    );
    expect(outside).toEqual([]);
  });

  it('la sede principal tiene recordatorios por email activos a 48 h y 2 h (DX-026)', async () => {
    const tenantId = await liveDemoTenantId();
    const settings = await raw.locationReminderSettings.findMany({
      where: { tenantId },
      include: { location: { select: { name: true } } },
    });
    expect(
      settings.map((s) => [s.location.name, s.enabled, s.leadHours]),
    ).toEqual([['Sede principal', true, [48, 2]]]);
  });

  it('deja una cita futura con confirmación pendiente y otra que pide llamada (DX-005)', async () => {
    const tenantId = await liveDemoTenantId();
    const confirmations = await raw.appointmentConfirmation.findMany({
      where: { tenantId },
      include: { appointment: true },
      orderBy: [{ appointmentStart: 'asc' }, { id: 'asc' }],
    });
    expect(confirmations).toHaveLength(2);
    // Las dos primeras citas pueden empezar a la vez (dos odontólogos): se
    // eligen por su respuesta, no por su posición.
    const pending = confirmations.find((c) => c.response === null);
    const callMe = confirmations.find((c) => c.response === 'CALL_ME');
    if (!pending || !callMe) {
      throw new Error('falta la confirmación pendiente o la que pide llamada');
    }
    // La pendiente es la primera cita próxima (empatada o antes).
    expect(pending.appointmentStart.getTime()).toBeLessThanOrEqual(
      callMe.appointmentStart.getTime(),
    );

    expect(pending.respondedAt).toBeNull();
    expect(pending.appointment.status).toBe('SCHEDULED');
    expect(pending.appointment.confirmationSentAt).not.toBeNull();
    expect(pending.appointment.start.getTime()).toBeGreaterThan(Date.now());

    expect(callMe.response).toBe('CALL_ME');
    expect(callMe.appointment.status).toBe('SCHEDULED');
    expect(callMe.appointment.callbackRequestedAt).not.toBeNull();
  });

  it('cada paciente tiene su autorización versionada y uno revocó MARKETING (DX-037)', async () => {
    const tenantId = await liveDemoTenantId();
    const policy = await raw.privacyPolicyVersion.findFirstOrThrow({
      where: { tenantId },
    });
    expect(policy.version).toBe(1);
    const patients = await raw.patient.findMany({
      where: { tenantId },
      include: { dataProcessingConsents: true },
    });
    for (const patient of patients) {
      const scopes = patient.dataProcessingConsents.map((c) => c.scope);
      expect(scopes).toEqual(
        expect.arrayContaining(['GENERAL', 'SENSITIVE_HEALTH']),
      );
      expect(
        patient.dataProcessingConsents.every(
          (c) => c.channel === 'IN_PERSON' && c.policyVersionId === policy.id,
        ),
      ).toBe(true);
      // Resumen deprecado coherente con la fila GENERAL.
      expect(patient.dataConsentAccepted).toBe(true);
      expect(patient.dataConsentPolicyVersion).toBe('v1');
    }
    const revoked = patients.filter((p) =>
      p.dataProcessingConsents.some(
        (c) => c.scope === 'MARKETING' && !c.granted,
      ),
    );
    expect(revoked).toHaveLength(1);
  });

  it('reparte los roles pedidos con la contraseña documentada', async () => {
    const tenantId = await liveDemoTenantId();
    const memberships = await raw.clinicMembership.findMany({
      where: { tenantId, deletedAt: null },
      include: { user: true },
    });
    const byEmail = Object.fromEntries(
      memberships.map((m) => [m.user.email, m.role]),
    );
    expect(byEmail).toEqual(
      Object.fromEntries(DEMO_USERS.map((u) => [u.email, u.role])),
    );
    expect(byEmail[`admin@${DEMO_EMAIL_DOMAIN}`]).toBe('ADMIN');
  });

  it('la recepción de la Sede Norte queda restringida a esa sede (DX-089)', async () => {
    const tenantId = await liveDemoTenantId();
    const norte = await raw.location.findFirstOrThrow({
      where: { tenantId, name: 'Sede Norte', deletedAt: null },
      select: { id: true },
    });
    const rows = await raw.membershipLocation.findMany({
      where: { tenantId },
      select: {
        location: { select: { name: true } },
        membership: { select: { user: { select: { email: true } } } },
      },
    });
    // D7: también el dentista de cada sede propia, restringido a la suya.
    expect(
      rows.map((r) => [r.membership.user.email, r.location.name]).sort(),
    ).toEqual(
      DEMO_USERS.flatMap((u) =>
        (u.locations ?? []).map((key) => [u.email, DEMO_LOCATIONS[key].name]),
      ).sort(),
    );

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .send({
        email: `recepcion.norte@${DEMO_EMAIL_DOMAIN}`,
        password: DEMO_PASSWORD,
      })
      .expect(201);
    const token = (login.body as { accessToken: string }).accessToken;
    const claims = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
    ) as { role: string; loc?: string[] };
    expect(claims.role).toBe(ClinicRole.RECEPTION);
    expect(claims.loc).toEqual([norte.id]);

    const res = await request(app.getHttpServer())
      .get('/api/v1/locations')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((res.body as { id: string }[]).map((l) => l.id)).toEqual([norte.id]);

    // La recepción de siempre no se tocó: sin filas, atiende en todas.
    const paola = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .send({
        email: `recepcion@${DEMO_EMAIL_DOMAIN}`,
        password: DEMO_PASSWORD,
      })
      .expect(201);
    const paolaToken = (paola.body as { accessToken: string }).accessToken;
    const paolaClaims = JSON.parse(
      Buffer.from(paolaToken.split('.')[1], 'base64url').toString('utf8'),
    ) as { loc?: string[] };
    expect(paolaClaims.loc).toBeUndefined();
  });

  it('DX-279: política de cancelación en la sede principal y una paciente con inasistencias y una cancelación tardía', async () => {
    const tenantId = await liveDemoTenantId();
    const policies = await raw.cancellationPolicyVersion.findMany({
      where: { tenantId },
      include: { location: { select: { name: true } } },
    });
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatchObject({
      version: 1,
      noticeHours: 24,
      currency: 'USD',
    });
    const late = await raw.appointment.findMany({
      where: { tenantId, lateCancellation: true },
    });
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({
      status: 'CANCELLED',
      cancelledByKind: 'STAFF_FOR_PATIENT',
      noticeMinutes: 300,
      locationId: policies[0].locationId,
    });
    const noShows = await raw.appointment.count({
      where: {
        tenantId,
        patientId: late[0].patientId,
        status: 'NO_SHOW',
        noShowMarkedAt: { not: null },
      },
    });
    expect(noShows).toBeGreaterThanOrEqual(2);
    // DX-291: las incidencias tienen la política comunicada (se pueden cobrar).
    const communicated = await raw.appointment.count({
      where: {
        tenantId,
        patientId: late[0].patientId,
        policyVersionId: policies[0].id,
        OR: [{ status: 'NO_SHOW' }, { lateCancellation: true }],
      },
    });
    expect(communicated).toBe(3);
    // DX-321: sus incidencias se pueden cobrar, y la inasistencia de otro
    // paciente con la política comunicada también.
    const chargeable = await raw.appointment.findMany({
      where: {
        tenantId,
        status: 'NO_SHOW',
        policyVersionId: policies[0].id,
        patientId: { not: late[0].patientId },
      },
      select: { patientId: true },
    });
    expect(chargeable).toHaveLength(1);
    // Las cancelaciones del calendario llevan origen y motivo, y no son tardías.
    const cancelled = await raw.appointment.findMany({
      where: { tenantId, status: 'CANCELLED', lateCancellation: false },
    });
    expect(cancelled.length).toBeGreaterThan(0);
    expect(cancelled.every((a) => a.cancelReasonCode !== null)).toBe(true);
  });

  it('las citas cubren semana pasada/actual/próxima, varios estados, sedes y dentistas, dentro del horario', async () => {
    const tenantId = await liveDemoTenantId();
    const appointments = await raw.appointment.findMany({
      where: { tenantId, deletedAt: null },
    });
    const statuses = new Set(appointments.map((a) => a.status));
    for (const s of [
      'SCHEDULED',
      'CONFIRMED',
      'COMPLETED',
      'CANCELLED',
      'NO_SHOW',
    ]) {
      expect(statuses).toContain(s);
    }
    // R3: las cuatro sedes, cada una con sus dentistas.
    expect(new Set(appointments.map((a) => a.locationId)).size).toBe(4);
    expect(new Set(appointments.map((a) => a.providerId)).size).toBe(4);

    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    expect(appointments.some((a) => a.start.getTime() < now - 2 * day)).toBe(
      true,
    );
    expect(appointments.some((a) => a.start.getTime() > now + 2 * day)).toBe(
      true,
    );
    // Fuera del calendario de ±15 días solo queda la historia de «Comparar
    // sedes» (DX-014): citas ATENDIDAS de su día del mes anterior. DX-495: y
    // la visita ATENDIDA de «Sin recall configurado» (D19), ~45 días atrás.
    const outsideCalendar = appointments.filter(
      (a) =>
        a.start.getTime() <= now - 15 * day ||
        a.start.getTime() >= now + 15 * day,
    );
    const comparisonVisit = (a: (typeof appointments)[number]) =>
      a.reason === DEMO_COMPARISON_HISTORY.reason &&
      a.start.getTime() >= now - 35 * day;
    const unconfiguredVisit = (a: (typeof appointments)[number]) =>
      a.reason === DEMO_RECALL.unconfigured.reason &&
      a.start.getTime() < now - (DEMO_RECALL.unconfigured.daysAgo - 1) * day &&
      a.start.getTime() > now - (DEMO_RECALL.unconfigured.daysAgo + 15) * day;
    expect(
      outsideCalendar.filter(
        (a) =>
          a.status !== 'COMPLETED' ||
          !(comparisonVisit(a) || unconfiguredVisit(a)),
      ),
    ).toEqual([]);

    const schedules = await raw.locationSchedule.findMany({
      where: { tenantId, deletedAt: null },
      include: { ranges: { where: { deletedAt: null } } },
    });
    const hoursByLocation = new Map(
      schedules.map((s) => [
        s.locationId,
        { timezone: s.timezone, ranges: s.ranges },
      ]),
    );
    for (const a of appointments) {
      const hours = hoursByLocation.get(a.locationId);
      expect(hours).toBeDefined();
      expect(fitsBusinessHours(a.start, a.end, hours ?? null)).toBe(true);
    }
  });

  it('los cobros de los turnos demo usan el instante de la siembra, también antes del mediodía', async () => {
    const tenantId = await liveDemoTenantId();
    const payments = await raw.payment.findMany({
      where: { tenantId, cashSessionId: { not: null } },
      select: { paidAt: true, currency: true },
    });
    // Tres en USD y, en el turno abierto, uno en efectivo en bolívares (V1).
    expect(payments).toHaveLength(4);
    expect(payments.filter((p) => p.currency === 'VES')).toHaveLength(1);
    for (const payment of payments) {
      expect(payment.paidAt.getTime()).toBeGreaterThanOrEqual(
        seededBetween.start,
      );
      expect(payment.paidAt.getTime()).toBeLessThanOrEqual(seededBetween.end);
    }
  });

  it('los gastos demo: pagado, parcial vencido, pendiente y una salida en el turno abierto (DX-274)', async () => {
    const tenantId = await liveDemoTenantId();
    const expenses = await raw.expense.findMany({
      where: { tenantId },
      include: { payments: true },
      orderBy: { invoiceDate: 'asc' },
    });
    expect(expenses.map((e) => e.category)).toEqual([
      'Mantenimiento',
      'Alquiler',
      'Laboratorio',
      'Mensajería',
    ]);
    const paid = (e: (typeof expenses)[number]) =>
      e.payments.reduce((sum, p) => sum + Number(p.amount), 0);
    const [maintenance, rent, lab, courier] = expenses;
    expect(paid(rent)).toBe(Number(rent.amount));
    expect(paid(maintenance)).toBeGreaterThan(0);
    expect(paid(maintenance)).toBeLessThan(Number(maintenance.amount));
    expect(maintenance.dueDate!.getTime()).toBeLessThan(Date.now());
    expect(paid(lab)).toBe(0);
    expect(lab.dueDate!.getTime()).toBeGreaterThan(Date.now());

    // La salida de caja está en el turno ABIERTO; los demás pagos, fuera de caja.
    const open = await raw.cashSession.findFirstOrThrow({
      where: { tenantId, status: 'OPEN' },
    });
    expect(courier.payments).toHaveLength(1);
    expect(courier.payments[0]).toMatchObject({
      cashSessionId: open.id,
      method: 'CASH',
    });
    expect(
      [maintenance, rent, lab]
        .flatMap((e) => e.payments)
        .map((p) => p.cashSessionId),
    ).toEqual([null, null]);

    // El arqueo cerrado de la mañana no se tocó: su diferencia sigue siendo la sembrada.
    const closing = await raw.cashSessionClosingLine.findFirstOrThrow({
      where: { tenantId, method: 'CASH' },
    });
    expect(Number(closing.difference)).toBe(-2);
  });

  it('planes, pagos, plan de pagos e inventario son coherentes', async () => {
    const tenantId = await liveDemoTenantId();
    const plans = await raw.treatmentPlan.findMany({
      where: { tenantId },
      include: { items: true },
    });
    expect(new Set(plans.map((p) => p.status)).size).toBeGreaterThanOrEqual(3);
    expect(new Set(plans.flatMap((p) => p.items.map((i) => i.status)))).toEqual(
      new Set(['PROPOSED', 'ACCEPTED', 'DONE']),
    );
    // Cada plan, en la moneda de la sede de su paciente (los de «Comparar
    // sedes» son de pacientes de la sede de su visita): USD en las sedes de
    // la rotación, también en la Norte; BRL y GBP en las sedes propias.
    expect(plans.length).toBeGreaterThan(0);
    const patientSites = await demoPatientSitesById(tenantId);
    for (const plan of plans) {
      const site = patientSites.get(plan.patientId)!;
      expect({ plan: plan.notes, site, currency: plan.currency }).toEqual({
        plan: plan.notes,
        site,
        currency: DEMO_LOCATIONS[site].currency,
      });
    }

    const payments = await raw.payment.findMany({
      where: { tenantId, deletedAt: null },
    });
    const sixtyDaysAgo = Date.now() - 61 * 24 * 60 * 60 * 1000;
    // DX-375 / V1: los abonos en otra moneda son en bolívares sobre planes en
    // USD (dos «Pago móvil», uno en efectivo de hoy y el cobro en Bs. de la
    // caja abierta), y todos congelan la tasa MANUAL de su día (ninguno «sin
    // tasa»): VES por USD = 250 − 0,5 × (días atrás − 1), 250 hoy y ayer.
    const foreign = payments.filter(
      (p) => p.currency !== p.exchangeRateCurrency,
    );
    expect(foreign).toHaveLength(4);
    // Las tasas son de la clínica: se cuentan desde el «hoy» de la principal,
    // y el día de cada abono es el de su sede.
    const zones = await demoZonesById(tenantId);
    // DX-460: el «hoy» es el de la SIEMBRA, no el de este test: la siembra
    // puede haber cruzado la medianoche de la principal (uno o dos días
    // civiles, sede-clock) y este test corre después. Lo da manualSince
    // (= hoy − 60) y tiene que ser uno de esos días.
    const settings = await raw.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { exchangeRateSource: true, manualExchangeRatesSince: true },
    });
    expect(settings.exchangeRateSource).toBe('MANUAL');
    const today = addCivilDays(
      settings.manualExchangeRatesSince!.toISOString().slice(0, 10),
      60,
    );
    expect(
      civilDaysSince(
        (seededBetween.end - seededBetween.start) / 60_000,
        DEMO_LOCATIONS.principal.timeZone,
        new Date(seededBetween.end),
      ),
    ).toContain(today);
    for (const p of foreign) {
      expect(p).toMatchObject({
        currency: 'VES',
        exchangeRateCurrency: 'USD',
        exchangeRateSource: 'MANUAL',
      });
      const day = p.exchangeRateDate!.toISOString().slice(0, 10);
      expect(day).toBe(civilDateIn(p.paidAt, zones.get(p.locationId)!));
      const daysAgo = Math.round(
        (Date.parse(today) - Date.parse(day)) / 86_400_000,
      );
      expect(Number(p.exchangeRateFrom)).toBe(
        250 - 0.5 * Math.max(0, daysAgo - 1),
      );
      expect(Number(p.exchangeRateTo)).toBe(1);
      // Importes exactos: un número entero de USD a la tasa del día.
      const usd = Number(p.amount) / Number(p.exchangeRateFrom);
      expect(Math.abs(usd - Math.round(usd))).toBeLessThan(1e-9);
    }
    expect(
      foreign
        .map((p) => Math.round(Number(p.amount) / Number(p.exchangeRateFrom)))
        .sort((a, b) => a - b),
    ).toEqual([10, 45, 130, 300]);
    // Por moneda: la tasa VES del «hoy» de la principal es 250 (el resto de
    // la cobertura, en «manual rates cover every non-USD currency…»).
    const rates = await raw.manualExchangeRate.findMany({
      where: { tenantId },
      orderBy: { date: 'asc' },
    });
    expect(new Set(rates.map((r) => r.currency))).toEqual(
      new Set(Object.keys(DEMO_MANUAL_RATES)),
    );
    const vesToday = rates.find(
      (r) =>
        r.currency === 'VES' && r.date.toISOString().slice(0, 10) === today,
    );
    expect(Number(vesToday!.rate)).toBe(250);
    expect(
      payments.every(
        (p) =>
          p.paidAt.getTime() >= sixtyDaysAgo &&
          p.paidAt.getTime() <= Date.now(),
      ),
    ).toBe(true);
    expect(new Set(payments.map((p) => p.locationId)).size).toBe(4);
    expect(new Set(payments.map((p) => p.method)).size).toBeGreaterThanOrEqual(
      3,
    );
    // Ningún plan cobra más de lo facturable (ítems ACCEPTED|DONE), salvo el
    // que deja DX-051 con 60 de más para enseñar lo «sin imputar».
    const overpaid = plans.filter((plan) => {
      const billable = plan.items
        .filter((i) => i.status !== 'PROPOSED')
        .reduce((s, i) => s + Number(i.price) - Number(i.discount), 0);
      // En la moneda del plan: un abono en ella suma tal cual, y uno en otra
      // (VES sobre un plan en USD) se convierte con su tasa congelada.
      const paid = payments
        .filter((p) => p.treatmentPlanId === plan.id)
        .reduce(
          (s, p) =>
            s +
            (p.currency === plan.currency
              ? Number(p.amount)
              : (Number(p.amount) * Number(p.exchangeRateTo)) /
                Number(p.exchangeRateFrom)),
          0,
        );
      expect({ plan: plan.notes, paid: Number.isFinite(paid) }).toEqual({
        plan: plan.notes,
        paid: true,
      });
      return paid > billable;
    });
    expect(overpaid.map((plan) => plan.notes)).toEqual(['Resinas en molares.']);

    const paymentPlan = await raw.paymentPlan.findFirstOrThrow({
      where: { tenantId },
      include: { installments: true },
    });
    expect(paymentPlan.status).toBe('ACTIVE');
    expect(paymentPlan.installments).toHaveLength(
      paymentPlan.installmentsCount,
    );

    const lowStock = await raw.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM (
         SELECT i.id, i."minStock",
           COALESCE(SUM(CASE m.type WHEN 'OUT' THEN -m.quantity ELSE m.quantity END), 0) AS stock
         FROM inventory_items i
         LEFT JOIN inventory_movements m ON m."itemId" = i.id
         WHERE i."tenantId" = $1::uuid AND i."deletedAt" IS NULL
         GROUP BY i.id, i."minStock"
       ) s WHERE s.stock < s."minStock"`,
      tenantId,
    );
    expect(lowStock[0].n).toBeGreaterThanOrEqual(2);
    const items = await raw.inventoryItem.findMany({ where: { tenantId } });
    expect(new Set(items.map((i) => i.locationId)).size).toBe(2);
  });

  it('DX-078: dos proveedores y lotes de lidocaína, uno caducado y otro que caduca en 20 días', async () => {
    const tenantId = await liveDemoTenantId();
    const suppliers = await raw.inventorySupplier.findMany({
      where: { tenantId, deletedAt: null },
    });
    expect(suppliers).toHaveLength(2);
    const lots = await raw.inventoryLot.findMany({
      where: { tenantId, item: { sku: 'ANE-LID-2' } },
      orderBy: { expiresOn: 'asc' },
    });
    // La siembra puede cruzar la medianoche: el «hoy» del inicio o del final.
    const todays = [seededBetween.start, seededBetween.end].map((t) =>
      civilDateIn(new Date(t), DEMO_LOCATIONS.principal.timeZone),
    );
    const day = (d: Date) => d.toISOString().slice(0, 10);
    expect(lots.map((l) => l.lotNumber)).toEqual([
      'LD-2405',
      'LD-2411',
      'LD-2502',
    ]);
    expect(todays.map((t) => addCivilDays(t, -15))).toContain(
      day(lots[0].expiresOn),
    );
    expect(todays.map((t) => addCivilDays(t, 20))).toContain(
      day(lots[1].expiresOn),
    );
    // El caducado conserva su stock (se retira eligiéndolo); la salida FEFO
    // salió del que caduca en 20 días.
    expect(lots.map((l) => l.quantity.toNumber())).toEqual([12, 22, 40]);
    const priced = await raw.inventoryItem.count({
      where: { tenantId, unitCost: { not: null }, supplierId: { not: null } },
    });
    expect(priced).toBeGreaterThanOrEqual(4);
  });

  it('manual rates cover every non-USD currency up to the most advanced location today', async () => {
    const tenantId = await liveDemoTenantId();
    const rates = await raw.manualExchangeRate.findMany({
      where: { tenantId },
      orderBy: { date: 'asc' },
    });
    // La siembra puede cruzar la medianoche de una sede: vale el «hoy» más
    // adelantado del inicio o del final de la siembra.
    const latestToday = (t: number) =>
      Object.values(DEMO_LOCATIONS)
        .map((l) => civilDateIn(new Date(t), l.timeZone))
        .sort()
        .at(-1)!;
    const accepted = [
      latestToday(seededBetween.start),
      latestToday(seededBetween.end),
    ];
    for (const currency of ['VES', 'BRL', 'GBP']) {
      const days = rates
        .filter((r) => r.currency === currency)
        .map((r) => r.date.toISOString().slice(0, 10));
      expect({ currency, count: [61, 62].includes(days.length) }).toEqual({
        currency,
        count: true,
      });
      expect({ currency, last: accepted.includes(days.at(-1)!) }).toEqual({
        currency,
        last: true,
      });
    }
  });

  it('new-site plans use their location currency and their own price list', async () => {
    const tenantId = await liveDemoTenantId();
    const patientSites = await demoPatientSitesById(tenantId);
    const plans = await raw.treatmentPlan.findMany({
      where: { tenantId },
      include: { items: { where: { deletedAt: null } } },
    });
    const lists = await raw.priceList.findMany({
      where: { tenantId, deletedAt: null },
      select: { name: true, currency: true, active: true },
    });
    for (const spec of DEMO_SITE_PRICE_LISTS) {
      expect(lists.find((l) => l.name === spec.name)).toMatchObject({
        currency: spec.currency,
        active: true,
      });
    }
    for (const key of ['saoPaulo', 'londres'] as const) {
      const sitePlans = plans.filter(
        (p) => patientSites.get(p.patientId) === key,
      );
      expect({ key, plans: sitePlans.length > 0 }).toEqual({
        key,
        plans: true,
      });
      for (const plan of sitePlans) {
        expect({ key, currency: plan.currency }).toEqual({
          key,
          currency: DEMO_LOCATIONS[key].currency,
        });
        for (const item of plan.items) {
          expect({ key, item: item.id, source: item.priceSource }).toEqual({
            key,
            item: item.id,
            source: 'PRICE_LIST',
          });
        }
      }
    }
    // PF8: ningún ítem de un plan en otra moneda sale del catálogo, que no
    // tiene moneda.
    for (const plan of plans.filter((p) => p.currency !== 'USD')) {
      for (const item of plan.items) {
        expect({ item: item.id, source: item.priceSource }).not.toEqual({
          item: item.id,
          source: 'CATALOG',
        });
      }
    }
  });

  it('every demo plan item is priced from a list of its plan currency', async () => {
    const tenantId = await liveDemoTenantId();
    const items = await raw.treatmentPlanItem.findMany({
      where: { tenantId, deletedAt: null },
      select: {
        id: true,
        price: true,
        catalogItemId: true,
        plan: { select: { currency: true } },
      },
    });
    const codes = new Map(
      (
        await raw.dentalCatalogItem.findMany({
          where: { tenantId },
          select: { id: true, code: true },
        })
      ).map((c) => [c.id, c.code]),
    );
    // Los precios válidos de cada código en cada moneda: el catálogo (USD) y
    // las listas de la demo. Un ítem fuera de ellos es un resto de otra moneda.
    const lists: { currency: string; prices: Record<string, number> }[] = [
      { currency: DEMO_LOCATIONS.principal.currency, prices: DEMO_PRICES },
      ...DEMO_PRICE_LISTS,
      ...DEMO_SITE_PRICE_LISTS,
    ];
    expect(items.length).toBeGreaterThan(0);
    const offenders = items.filter((item) => {
      const code = codes.get(item.catalogItemId)!;
      return !lists.some(
        (l) =>
          l.currency === item.plan.currency &&
          (l.prices as Record<string, number | undefined>)[code] ===
            Number(item.price),
      );
    });
    expect(
      offenders.map((o) => ({
        code: codes.get(o.catalogItemId),
        currency: o.plan.currency,
        price: Number(o.price),
      })),
    ).toEqual([]);
  });

  it('DX-502-bis: the demo catalog is in USD, so every new plan item with a catalog price freezes USD and the quote can show its list price', async () => {
    const tenantId = await liveDemoTenantId();
    // El catálogo de la demo (DEMO_PRICES) está en la moneda de la principal.
    expect(DEMO_CATALOG_CURRENCY).toBe('USD');
    expect(DEMO_CATALOG_CURRENCY).toBe(DEMO_LOCATIONS.principal.currency);
    const tenant = await raw.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { catalogCurrency: true },
    });
    expect(tenant.catalogCurrency).toBe('USD');

    const items = await raw.treatmentPlanItem.findMany({
      where: { tenantId, deletedAt: null },
      select: {
        basePrice: true,
        catalogCurrency: true,
        plan: { select: { currency: true } },
      },
    });
    const priced = items.filter((i) => i.basePrice !== null);
    expect(priced.length).toBeGreaterThan(0);
    // Con sedes en USD, BRL y GBP no hay moneda común: sin la moneda fijada
    // quedarían todos sin ella y el presupuesto ocultaría el precio de lista.
    expect(priced.filter((i) => i.catalogCurrency !== 'USD')).toEqual([]);
    // Sin precio de catálogo, sin moneda del catálogo (DX-502).
    expect(
      items.filter((i) => i.basePrice === null && i.catalogCurrency !== null),
    ).toEqual([]);
    // Los planes en USD tienen el precio de lista en su moneda.
    expect(
      priced.filter((i) => i.plan.currency === 'USD').length,
    ).toBeGreaterThan(0);
  });

  it('every payment of a solo site is dated on a day its location is open, never a holiday', async () => {
    const tenantId = await liveDemoTenantId();
    const siteKeys = await demoSiteKeysById(tenantId);
    const payments = await raw.payment.findMany({
      where: { tenantId, deletedAt: null },
      select: { locationId: true, paidAt: true },
    });
    const solo = payments.filter((p) =>
      ['saoPaulo', 'londres'].includes(siteKeys.get(p.locationId)!),
    );
    expect(solo.length).toBeGreaterThan(0);
    const offenders = solo.flatMap((p) => {
      const key = siteKeys.get(p.locationId)!;
      const day = civilDateIn(p.paidAt, DEMO_LOCATIONS[key].timeZone);
      const open = DEMO_LOCATIONS[key].schedule!.some(
        (r) => r.weekday === civilWeekday(day),
      );
      const holiday = [seededBetween.start, seededBetween.end].some((t) =>
        isDemoHoliday(new Date(t), key, day),
      );
      return open && !holiday ? [] : [{ key, day, open, holiday }];
    });
    expect(offenders).toEqual([]);
  });

  it('the doctor dashboard converts every currency without a missing rate', async () => {
    const tenantId = await liveDemoTenantId();
    const today = civilDateIn(new Date(), DEMO_LOCATIONS.principal.timeZone);
    // Un abono sin tasa no lanza: se salta con este aviso y no suma.
    const warn = jest.spyOn(Logger.prototype, 'warn');
    try {
      const dashboard = await app
        .get(TenantContextService)
        .run(tenantId, undefined, () =>
          app.get(GetDoctorDashboardUseCase).execute({
            from: addCivilDays(today, -30),
            to: addCivilDays(today, 1),
            currency: 'USD',
          }),
        );
      expect(Object.keys(dashboard.incomes.byCurrency)).toEqual(
        expect.arrayContaining(['USD', 'BRL', 'GBP']),
      );
      expect(dashboard.incomes.totalConverted).toBeGreaterThan(0);
      expect(
        warn.mock.calls.filter(([message]) =>
          String(message).includes('no rate'),
        ),
      ).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("every stored demo phone is valid for its patient's location region", async () => {
    const tenantId = await liveDemoTenantId();
    const patients = await raw.patient.findMany({
      where: { tenantId },
      select: { docNumber: true, phone: true },
    });
    expect(patients).toHaveLength(DEMO_PATIENTS.length);
    for (const row of patients) {
      const demo = DEMO_PATIENTS.find((p) => p.docNumber === row.docNumber)!;
      const region = DEMO_LOCATIONS[demo.location].country;
      const parsed = parsePhoneNumberFromString(
        row.phone ?? '',
        region as CountryCode,
      );
      expect({ doc: row.docNumber, valid: parsed?.isValid() ?? false }).toEqual(
        { doc: row.docNumber, valid: true },
      );
      // El extranjero de la demo conserva su prefijo.
      if (row.docNumber !== 'DEMO-P01') {
        expect({ doc: row.docNumber, country: parsed?.country }).toEqual({
          doc: row.docNumber,
          country: region,
        });
      }
    }
    const locations = await raw.location.findMany({
      where: { tenantId, deletedAt: null, phone: { not: null } },
      select: { name: true, phone: true },
    });
    expect(locations.length).toBeGreaterThan(0);
    for (const row of locations) {
      const site = Object.values(DEMO_LOCATIONS).find(
        (l) => l.name === row.name,
      )!;
      const parsed = parsePhoneNumberFromString(
        row.phone!,
        site.country as CountryCode,
      );
      expect({
        name: row.name,
        valid: parsed?.isValid() ?? false,
        country: parsed?.country,
      }).toEqual({ name: row.name, valid: true, country: site.country });
    }
  });

  it('DX-051: los abonos de la demo quedan imputados, uno fijado a mano, un plan con importe sin imputar y la cola vacía', async () => {
    const tenantId = await liveDemoTenantId();
    expect(
      await raw.paymentAllocation.count({ where: { tenantId } }),
    ).toBeGreaterThan(0);
    expect(
      await raw.paymentPlanAmount.count({ where: { tenantId, manual: true } }),
    ).toBeGreaterThanOrEqual(1);
    expect(
      await raw.paymentAllocation.count({
        where: { tenantId, source: 'MANUAL' },
      }),
    ).toBeGreaterThanOrEqual(1);

    // Por plan: Σ imputado + sin imputar = Σ bases de los abonos vivos.
    const perPlan = await raw.$queryRawUnsafe<
      { planId: string; base: string; allocated: string }[]
    >(
      `SELECT b."treatmentPlanId" AS "planId", SUM(b.amount)::text AS base,
              COALESCE((SELECT SUM(a.amount) FROM payment_allocations a
                         WHERE a."tenantId" = b."tenantId"
                           AND a."treatmentPlanId" = b."treatmentPlanId"), 0)::text AS allocated
         FROM payment_plan_amounts b
         JOIN payments p ON p."tenantId" = b."tenantId" AND p.id = b."paymentId"
        WHERE b."tenantId" = $1::uuid AND p."deletedAt" IS NULL
        GROUP BY b."tenantId", b."treatmentPlanId"`,
      tenantId,
    );
    const unallocated = perPlan.filter(
      (row) => Number(row.base) - Number(row.allocated) > 0,
    );
    expect(unallocated.length).toBeGreaterThanOrEqual(1);
    expect(
      perPlan.every((row) => Number(row.allocated) <= Number(row.base)),
    ).toBe(true);

    expect(
      await raw.planAllocationRebalanceRequest.count({ where: { tenantId } }),
    ).toBe(0);
  });

  it('DX-014: las cuatro sedes tienen actividad en el mes anterior y en el actual', async () => {
    const tenantId = await liveDemoTenantId();
    const zones = await demoZonesById(tenantId);
    const schedules = await raw.locationSchedule.findMany({
      where: { tenantId, deletedAt: null },
      include: { ranges: { where: { deletedAt: null } } },
    });
    // Días de la semana con tramo en el horario de cada sede.
    const openWeekdays = new Map(
      schedules.map((s) => [
        s.locationId,
        new Set(s.ranges.map((r) => r.weekday)),
      ]),
    );
    const siteKeys = await demoSiteKeysById(tenantId);
    // Meses civiles de la sede: su zona y su horario (PF5).
    const monthsAt = (id: string): string[] => {
      const zone = zones.get(id)!;
      const key = siteKeys.get(id)!;
      const open = openWeekdays.get(id)!;
      const today = civilDateIn(new Date(), zone);
      const [y, m, d] = today.split('-').map(Number);
      const current = today.slice(0, 7);
      const previous = civilDateIn(
        new Date(Date.UTC(y, m - 2, 15, 12)),
        zone,
      ).slice(0, 7);
      // El mes actual solo se siembra si hay un día abierto de la sede antes
      // de hoy en el mes.
      // Un festivo de la sede cuenta como cerrado (R12).
      const openDayBefore = Array.from(
        { length: d - 1 },
        (_, i) => new Date(Date.UTC(y, m - 1, i + 1)),
      ).some(
        (date) =>
          open.has(date.getUTCDay()) &&
          !isDemoHoliday(new Date(), key, date.toISOString().slice(0, 10)),
      );
      return openDayBefore ? [previous, current] : [previous];
    };

    const locations = await raw.location.findMany({
      where: { tenantId, deletedAt: null },
      select: { id: true },
    });
    expect(locations).toHaveLength(Object.keys(DEMO_LOCATIONS).length);
    const [appointments, payments, items] = await Promise.all([
      raw.appointment.findMany({
        where: { tenantId, status: 'COMPLETED', deletedAt: null },
        select: { locationId: true, start: true },
      }),
      raw.payment.findMany({
        where: { tenantId, deletedAt: null },
        select: { locationId: true, paidAt: true },
      }),
      raw.treatmentPlanItem.findMany({
        where: { tenantId, status: 'DONE', completedAt: { not: null } },
        select: { performedLocationId: true, completedAt: true },
      }),
    ]);
    for (const { id } of locations) {
      const zone = zones.get(id)!;
      const month = (at: Date): string => civilDateIn(at, zone).slice(0, 7);
      for (const wanted of monthsAt(id)) {
        const where = `${wanted} en ${id}`;
        expect({
          where,
          completed: appointments.some(
            (a) => a.locationId === id && month(a.start) === wanted,
          ),
          paid: payments.some(
            (p) => p.locationId === id && month(p.paidAt) === wanted,
          ),
          done: items.some(
            (i) =>
              i.performedLocationId === id &&
              i.completedAt !== null &&
              month(i.completedAt) === wanted,
          ),
        }).toEqual({ where, completed: true, paid: true, done: true });
      }
    }
  });

  it('holidays per location and no appointment on a holiday', async () => {
    const tenantId = await liveDemoTenantId();
    const siteKeys = await demoSiteKeysById(tenantId);
    const holidays = await raw.locationHoliday.findMany({
      where: { tenantId, deletedAt: null },
    });
    for (const [id, key] of siteKeys) {
      const mine = holidays.filter((h) => h.locationId === id);
      expect({ key, names: mine.map((h) => h.name).sort() }).toEqual({
        key,
        names: DEMO_HOLIDAYS[key].map((h) => h.name).sort(),
      });
      expect(mine.filter((h) => !h.recurring).map((h) => h.name)).toEqual([
        'Cierre por mantenimiento',
      ]);
      // El cierre guardado es el que ven los planificadores (`demoHolidayRows`).
      const closure = mine.find((h) => !h.recurring)!;
      expect(
        [seededBetween.start, seededBetween.end].map(
          (t) =>
            demoHolidayRows(new Date(t), key).find((h) => !h.recurring)!.date,
        ),
      ).toContain(closure.date.toISOString().slice(0, 10));
    }
    // Ninguna cita, de ningún estado, cae en un festivo de su sede. Los
    // festivos se miran con el «hoy» de los dos extremos de la corrida.
    const appointments = await raw.appointment.findMany({
      where: { tenantId, deletedAt: null },
      select: { locationId: true, start: true },
    });
    expect(appointments.length).toBeGreaterThan(0);
    const zones = await demoZonesById(tenantId);
    const onHoliday = appointments.filter((a) => {
      const day = civilDateIn(a.start, zones.get(a.locationId)!);
      const key = siteKeys.get(a.locationId)!;
      return [seededBetween.start, seededBetween.end].some((t) =>
        isDemoHoliday(new Date(t), key, day),
      );
    });
    expect(onHoliday).toEqual([]);
  });

  it("coverage pending and expired are relative to the patient's location today", async () => {
    const tenantId = await liveDemoTenantId();
    const stored = async (index: number) => {
      const patient = await raw.patient.findFirstOrThrow({
        where: { tenantId, docNumber: DEMO_PATIENTS[index].docNumber },
      });
      const coverage = await raw.patientCoverage.findFirstOrThrow({
        where: {
          tenantId,
          patientId: patient.id,
          memberNumber: DEMO_COVERAGES.find((c) => c.patientIndex === index)!
            .memberNumber,
        },
      });
      return {
        validFrom: coverage.validFrom?.toISOString().slice(0, 10) ?? null,
        validTo: coverage.validTo?.toISOString().slice(0, 10) ?? null,
        zone: DEMO_LOCATIONS[DEMO_PATIENTS[index].location].timeZone,
      };
    };
    // «hoy» de la sede en cualquiera de los dos extremos de la corrida.
    const todays = (zone: string) =>
      [seededBetween.start, seededBetween.end].map((t) =>
        civilDateIn(new Date(t), zone),
      );
    const expired = await stored(3);
    expect(expired.validFrom).toBeNull();
    expect(todays(expired.zone).map((d) => addCivilDays(d, -30))).toContain(
      expired.validTo,
    );
    const pending = await stored(7);
    expect(pending.validTo).toBeNull();
    expect(todays(pending.zone).map((d) => addCivilDays(d, 45))).toContain(
      pending.validFrom,
    );
    // La ficha los lee como «vencida» y «pendiente» en la sede del paciente.
    expect(coverageStatus(expired, todays(expired.zone)[1])).toBe('EXPIRED');
    expect(coverageStatus(pending, todays(pending.zone)[1])).toBe(
      'NOT_STARTED',
    );
  });

  it('retention extension on two patients', async () => {
    const tenantId = await liveDemoTenantId();
    for (const spec of DEMO_RETENTION) {
      const patient = await raw.patient.findFirstOrThrow({
        where: {
          tenantId,
          docNumber: DEMO_PATIENTS[spec.patientIndex].docNumber,
        },
      });
      expect(patient.retentionExtended).toBe(spec.value);
      const actions = await raw.patientRetentionAction.findMany({
        where: { tenantId, patientId: patient.id },
      });
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        kind: 'EXTENSION_CHANGED',
        newExtension: spec.value,
        reason: spec.reason,
      });
    }
    expect(
      await raw.patient.count({
        where: { tenantId, retentionExtended: { not: 'NONE' } },
      }),
    ).toBe(DEMO_RETENTION.length);
  });

  it('DX-330: the demo stays on the platform minimum, with no floors', async () => {
    const tenantId = await liveDemoTenantId();
    const clinic = await raw.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { clinicalRecordRetentionYears: true },
    });
    expect(clinic.clinicalRecordRetentionYears).toBe(15);
    expect(
      await raw.patient.count({
        where: { tenantId, retentionFloorUntil: { not: null } },
      }),
    ).toBe(0);

    const spec = DEMO_RETENTION.find((r) => r.value === 'DOUBLE');
    const stored = await raw.patient.findFirstOrThrow({
      where: {
        tenantId,
        docNumber: DEMO_PATIENTS[spec!.patientIndex].docNumber,
      },
    });
    const patient = await app
      .get(TenantContextService)
      .run(tenantId, () => app.get(GetPatientUseCase).execute(stored.id));
    expect(patient.clinicRetentionYears).toBe(15);
    expect(patient.retentionFromPreviousTerm).toBe(false);
    const last = stored.lastAttentionAt!;
    expect(patient.retentionUntil?.slice(0, 4)).toBe(
      String(last.getUTCFullYear() + 30),
    );
  });

  it('DX-012: un presupuesto presentable (borrador con descuento) y otro aceptado con firma', async () => {
    const tenantId = await liveDemoTenantId();
    const acceptance = await raw.treatmentPlanAcceptance.findFirstOrThrow({
      where: { tenantId },
      include: { plan: { include: { items: true } } },
    });
    expect(acceptance.plan.status).toBe('ACCEPTED');
    expect(acceptance.plan.items.every((i) => i.status === 'ACCEPTED')).toBe(
      true,
    );
    expect(acceptance.signature.startsWith('iVBORw0KGgo')).toBe(true);
    expect(acceptance.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const presentable = await raw.treatmentPlan.findMany({
      where: {
        tenantId,
        status: 'DRAFT',
        acceptance: null,
        items: { some: { discount: { gt: 0 } } },
      },
    });
    expect(presentable.length).toBeGreaterThanOrEqual(1);
  });

  it('DX-050: los realizados quedan atribuidos (quién, sede, fecha) en las cuatro sedes, y uno «Sin atribuir»', async () => {
    const tenantId = await liveDemoTenantId();
    const done = await raw.treatmentPlanItem.findMany({
      where: { tenantId, status: 'DONE', deletedAt: null },
      include: {
        performedByMembership: { select: { role: true } },
        performedLocation: { select: { name: true } },
      },
    });
    const attributed = done.filter((i) => i.performedById !== null);
    const unattributed = done.filter((i) => i.performedById === null);
    expect(unattributed).toHaveLength(1);
    expect(unattributed[0]).toMatchObject({
      performedLocationId: null,
      completedAt: null,
    });
    expect(attributed.length).toBe(done.length - 1);
    for (const item of attributed) {
      expect(item.performedByMembership?.role).toBe('DENTIST');
      expect(item.completedAt).not.toBeNull();
      expect(item.completedAt!.getTime()).toBeLessThanOrEqual(Date.now());
    }
    expect(new Set(attributed.map((i) => i.performedLocation?.name)).size).toBe(
      4,
    );
    expect(new Set(attributed.map((i) => i.performedById)).size).toBe(4);
  });

  it('DX-040: un grupo A/B presentado hace más de 7 días, sin cita futura, sale en «Presupuestos por seguir»', async () => {
    const tenantId = await liveDemoTenantId();
    const options = await raw.treatmentPlan.findMany({
      where: { tenantId, optionGroupId: { not: null } },
      include: { items: { where: { deletedAt: null } } },
      orderBy: { optionLabel: 'asc' },
    });
    expect(options.map((p) => p.optionLabel)).toEqual([
      'Opción A: implante',
      'Opción B: puente fijo',
    ]);
    expect(new Set(options.map((p) => p.optionGroupId)).size).toBe(1);
    expect(new Set(options.map((p) => p.patientId)).size).toBe(1);
    expect(options.map((p) => p.items.length)).toEqual([2, 3]);
    for (const option of options) {
      expect(option.status).toBe('PRESENTED');
      expect(Date.now() - (option.presentedAt?.getTime() ?? 0)).toBeGreaterThan(
        7 * 24 * 60 * 60 * 1000,
      );
    }
    const future = await raw.appointment.count({
      where: {
        tenantId,
        patientId: options[0].patientId,
        deletedAt: null,
        start: { gt: new Date() },
      },
    });
    expect(future).toBe(0);

    const reception = DEMO_USERS.find((u) => u.role === ClinicRole.RECEPTION);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .send({ email: reception?.email, password: DEMO_PASSWORD })
      .expect(201);
    const token = (login.body as { accessToken: string }).accessToken;
    const res = await request(app.getHttpServer())
      .get('/api/v1/treatment-plans/pending-follow-up')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(
      (res.body as { items: { planId: string }[] }).items
        .map((i) => i.planId)
        .sort(),
    ).toEqual(options.map((p) => p.id).sort());
  });

  it('DX-558: el embudo de presupuestos de la demo no sale vacío (aceptado, rechazos con motivo y el A/B pendiente)', async () => {
    const admin = DEMO_USERS.find((u) => u.role === ClinicRole.ADMIN);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .send({ email: admin?.email, password: DEMO_PASSWORD })
      .expect(201);
    const token = (login.body as { accessToken: string }).accessToken;
    const today = civilDateIn(new Date(), DEMO_LOCATIONS.principal.timeZone);
    const res = await request(app.getHttpServer())
      .get('/api/v1/reports/quote-funnel')
      .query({ from: addCivilDays(today, -60), to: today })
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const body = res.body as {
      currency: string | null;
      steps: { key: string; count: number }[];
      outcomes: Record<string, { count: number }>;
      rejectionReasons: { reason: string; count: number }[];
      medianDaysToAccept: number | null;
    };
    expect(body.currency).toBe(DEMO_CATALOG_CURRENCY);
    const presented = body.steps.find((s) => s.key === 'PRESENTED')!.count;
    expect(presented).toBeGreaterThanOrEqual(DEMO_QUOTE_FUNNEL.length + 1);
    expect(body.steps.find((s) => s.key === 'ACCEPTED')!.count).toBeGreaterThan(
      0,
    );
    expect(body.outcomes.pending.count).toBeGreaterThan(0);
    expect(body.rejectionReasons.map((r) => r.reason).sort()).toEqual([
      'FEAR',
      'PRICE',
    ]);
    expect(body.medianDaysToAccept).not.toBeNull();
  });

  it('DX-567: la producción agendada de la demo no sale vacía (citas futuras con tratamiento ligado y sin él)', async () => {
    const admin = DEMO_USERS.find((u) => u.role === ClinicRole.ADMIN);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .send({ email: admin?.email, password: DEMO_PASSWORD })
      .expect(201);
    const token = (login.body as { accessToken: string }).accessToken;
    const today = civilDateIn(new Date(), DEMO_LOCATIONS.principal.timeZone);
    const res = await request(app.getHttpServer())
      .get('/api/v1/reports/scheduled-production')
      .query({ from: today, to: addCivilDays(today, 30) })
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const body = res.body as {
      currency: string | null;
      totals: {
        scheduledAmount: number | null;
        appointments: number;
        appointmentsWithoutItems: number;
      };
      byDayAndProfessional: { scheduledAmount: number | null }[];
      forecast: { producedToDate: number | null };
    };
    expect(body.currency).toBe(DEMO_CATALOG_CURRENCY);
    expect(body.totals.scheduledAmount).toBeGreaterThan(0);
    expect(body.totals.appointmentsWithoutItems).toBeGreaterThan(0);
    expect(
      body.byDayAndProfessional.filter((r) => (r.scheduledAmount ?? 0) > 0)
        .length,
    ).toBeGreaterThanOrEqual(DEMO_SCHEDULED_PRODUCTION.length);
    expect(body.forecast.producedToDate).not.toBeNull();
  });

  it('el estado de cuenta demo enseña saldo y una cuota vencida (DX-011)', async () => {
    const tenantId = await liveDemoTenantId();
    const paymentPlan = await raw.paymentPlan.findFirstOrThrow({
      where: { tenantId },
      select: { patientId: true },
    });
    const reception = DEMO_USERS.find((u) => u.role === ClinicRole.RECEPTION);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .send({ email: reception?.email, password: DEMO_PASSWORD })
      .expect(201);
    const token = (login.body as { accessToken: string }).accessToken;

    const res = await request(app.getHttpServer())
      .get(`/api/v1/patients/${paymentPlan.patientId}/account-statement`)
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const body = res.body as {
      summary: { currency: string; balance: number; overdueCount: number }[];
    };
    const usd = body.summary.find((s) => s.currency === 'USD');
    expect(usd?.balance).toBeGreaterThan(0);
    expect(usd?.overdueCount).toBeGreaterThanOrEqual(1);
  });

  it('una segunda corrida no duplica nada', async () => {
    const result = await seedDemo({ quiet: true });
    expect(result.status).toBe('skipped');
    const tenantId = await liveDemoTenantId();
    expect(result.tenantId).toBe(tenantId);
    expect(await countsFor(tenantId)).toEqual(firstCounts);
    expect(
      await raw.tenant.count({ where: { subdomain: DEMO_SUBDOMAIN } }),
    ).toBe(1);
  }, 120000);

  it('no escribe nada fuera del tenant demo', async () => {
    const demoIds = (
      await raw.tenant.findMany({
        where: { subdomain: DEMO_SUBDOMAIN },
        select: { id: true },
      })
    ).map((t) => t.id);
    expect(await countsOutside(demoIds)).toEqual(outsideBefore);

    const newUsers = (await raw.user.findMany({ select: { email: true } }))
      .map((u) => u.email)
      .filter((e) => !usersBefore.includes(e));
    expect(newUsers.sort()).toEqual(DEMO_USERS.map((u) => u.email).sort());
  });

  it('las filas de plataforma (tenantId NULL) no cambian el recuento de fuera de la demo', async () => {
    // DX-450-bis: el recuento sin lista (antes del seed) y el de la lista de la
    // demo (después) deben tratar igual un job de plataforma; runAt lejano para
    // que ningún worker lo tome mientras existe.
    const job = await raw.job.create({
      data: {
        name: 'test.dx450bis',
        tenantId: null,
        runAt: new Date(Date.now() + 365 * 24 * 3600 * 1000),
      },
    });
    try {
      const demoIds = (
        await raw.tenant.findMany({
          where: { subdomain: DEMO_SUBDOMAIN },
          select: { id: true },
        })
      ).map((t) => t.id);
      expect(demoIds.length).toBeGreaterThan(0);
      expect((await countsOutside(demoIds)).jobs).toBe(
        (await countsOutside([])).jobs -
          (await raw.job.count({ where: { tenantId: { in: demoIds } } })),
      );
    } finally {
      await raw.job.delete({ where: { id: job.id } });
    }
  });

  it('todos los usuarios demo inician sesión en demo.localhost con la contraseña documentada', async () => {
    for (const user of DEMO_USERS) {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
        .send({ email: user.email, password: DEMO_PASSWORD })
        .expect(201);
      expect((res.body as { accessToken: string }).accessToken).toBeDefined();
    }
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .send({ email: DEMO_USERS[0].email, password: 'otra-cosa' })
      .expect(401);
  });

  it('DX-015-bis: la lista de recall no sale vacía: una profilaxis de hace ~7 meses, un Control fijado con «No contesta»; el vencido con cita no sale', async () => {
    const tenantId = await liveDemoTenantId();
    const recalls = await raw.patientRecall.findMany({
      where: { tenantId },
      include: { recallType: { select: { name: true } } },
    });
    // La profilaxis vieja: la creó el procedimiento, con la fecha de la visita.
    const prophylaxis = recalls.find(
      (r) =>
        r.source === 'PROCEDURE' &&
        r.recallType.name === 'Higiene' &&
        r.lastDoneAt < new Date(Date.now() - 180 * 86_400_000),
    );
    expect(prophylaxis).toBeDefined();
    const checkup = recalls.find(
      (r) => r.source === 'MANUAL' && r.kind === 'CHECKUP',
    );
    expect(checkup).toBeDefined();
    // Los realizados de la demo (con fecha retrocedida) dan la base de su
    // recall: ninguno se queda con la fecha de hoy de cuando se marcaron.
    const items = await raw.treatmentPlanItem.findMany({
      where: {
        id: {
          in: recalls.flatMap((r) =>
            r.lastDoneItemId ? [r.lastDoneItemId] : [],
          ),
        },
      },
      select: { id: true, completedAt: true, performedLocationId: true },
    });
    const zones = await demoZonesById(tenantId);
    for (const r of recalls.filter((x) => x.lastDoneItemId)) {
      const item = items.find((i) => i.id === r.lastDoneItemId);
      if (!item?.completedAt || !item.performedLocationId) continue;
      expect({ recall: r.id, base: civilDateIn(r.lastDoneAt, 'UTC') }).toEqual({
        recall: r.id,
        base: civilDateIn(
          item.completedAt,
          zones.get(item.performedLocationId)!,
        ),
      });
    }

    const list = await demoRecallList(app);
    expect(list.total).toBeGreaterThanOrEqual(2);
    const row = (patientId: string, recallTypeName: string) =>
      list.items.find(
        (i) => i.patientId === patientId && i.recallTypeName === recallTypeName,
      );
    expect(row(prophylaxis!.patientId, 'Higiene')?.daysOverdue).toBeGreaterThan(
      0,
    );
    expect(row(checkup!.patientId, 'Control')).toMatchObject({
      lastContact: { outcome: 'NO_ANSWER' },
      attempts: 1,
      hiddenUntil: expect.any(String) as string,
    });
    // La Higiene vencida de quien ya tiene cita no está en la lista.
    const booked = recalls.find(
      (r) => r.source === 'MANUAL' && r.kind === 'HYGIENE',
    );
    expect(booked).toBeDefined();
    expect(booked!.dueAt.getTime()).toBeLessThan(Date.now());
    expect(list.items.map((i) => i.patientId)).not.toContain(booked!.patientId);

    // D19: «Sin recall configurado» no sale vacía: un atendido sin recall ni
    // cita futura. DX-495: el paciente propio del ejemplo, fuera de la
    // rotación, con su única cita atendida ~45 días atrás, sea cual sea la
    // fecha de la siembra.
    const unconfigured = await demoUnconfiguredList(app);
    expect(unconfigured.total).toBeGreaterThanOrEqual(1);
    const withRecall = new Set(
      recalls.filter((r) => r.active).map((r) => r.patientId),
    );
    for (const item of unconfigured.items) {
      expect(withRecall.has(item.patientId)).toBe(false);
    }
    const own = await raw.patient.findFirstOrThrow({
      where: {
        tenantId,
        docNumber:
          DEMO_PATIENTS[DEMO_RECALL.unconfigured.patientIndex].docNumber,
      },
      select: { id: true },
    });
    expect(unconfigured.items.map((i) => i.patientId)).toContain(own.id);
    const ownVisits = await raw.appointment.findMany({
      where: { tenantId, patientId: own.id, deletedAt: null },
      select: { status: true, start: true },
    });
    expect(ownVisits.map((a) => a.status)).toEqual([
      AppointmentStatus.COMPLETED,
    ]);
    const daysAgo = (Date.now() - ownVisits[0].start.getTime()) / 86_400_000;
    expect(daysAgo).toBeGreaterThan(DEMO_RECALL.unconfigured.daysAgo - 1);
    expect(daysAgo).toBeLessThan(DEMO_RECALL.unconfigured.daysAgo + 15);
  });

  it('DX-015-bis (D20): Higiene se agenda como «Limpieza» y Control como «Valoración», enlazados por el ADMIN (auditado)', async () => {
    const tenantId = await liveDemoTenantId();
    const types = await raw.recallType.findMany({
      where: { tenantId, deletedAt: null },
      select: {
        id: true,
        systemKey: true,
        appointmentType: {
          select: { name: true, active: true, deletedAt: true },
        },
      },
    });
    const linked: Record<string, unknown> = {};
    for (const t of types) {
      // Uno sin systemKey enlazado saldría como «null» y rompería la igualdad.
      if (t.appointmentType !== null) {
        linked[String(t.systemKey)] = t.appointmentType;
      }
    }
    expect(linked).toEqual(
      Object.fromEntries(
        Object.entries(DEMO_RECALL_APPOINTMENT_TYPES).map(([key, name]) => [
          key,
          { name, active: true, deletedAt: null },
        ]),
      ),
    );
    expect(DEMO_RECALL_APPOINTMENT_TYPES).toEqual({
      HYGIENE: 'Limpieza',
      CHECKUP: 'Valoración',
    });
    const events = await raw.auditEvent.findMany({
      where: {
        tenantId,
        resourceType: 'RECALL_TYPE',
        metadata: { path: ['reason'], equals: 'RECALL_TYPE_UPDATED' },
      },
      select: { resourceId: true, actorRole: true, metadata: true },
    });
    const ids = types.filter((t) => t.appointmentType).map((t) => t.id);
    expect(events.map((e) => e.resourceId).sort()).toEqual([...ids].sort());
    for (const e of events) {
      expect(e.actorRole).toBe(ClinicRole.ADMIN);
      expect(e.metadata).toMatchObject({
        changedFields: ['appointmentTypeId'],
      });
    }
  });

  it('--reset aborta sin escribir si un usuario demo es miembro vivo de otra clínica', async () => {
    const demoId = await liveDemoTenantId();
    const dentist = await raw.user.findFirstOrThrow({
      where: { email: DEMO_USERS[1].email, deletedAt: null },
    });
    const otherId = await createForeignTenant('otra-clinica', [dentist.id]);
    try {
      await expect(seedDemo({ quiet: true, reset: true })).rejects.toThrow(
        /otra-clinica/,
      );
      expect(await liveDemoTenantId()).toBe(demoId);
      expect(
        await raw.user.count({
          where: {
            email: { endsWith: `@${DEMO_EMAIL_DOMAIN}` },
            deletedAt: null,
          },
        }),
      ).toBe(DEMO_USERS.length);
      expect(await countsFor(demoId)).toEqual(firstCounts);
    } finally {
      await purgeTenant(otherId);
    }
  }, 60000);

  it('--reset retira la demo anterior en blando y la reconstruye igual', async () => {
    const oldId = await liveDemoTenantId();
    const result = await seedDemo({ quiet: true, reset: true, now: seedNow });
    expect(result.status).toBe('rebuilt');
    const newId = await liveDemoTenantId();
    expect(newId).not.toBe(oldId);
    expect(result.tenantId).toBe(newId);

    const old = await raw.tenant.findUniqueOrThrow({ where: { id: oldId } });
    expect(old.deletedAt).not.toBeNull();
    // Las citas dependen del día (si la corrida cruza la medianoche cambia la
    // ventana), así que se comparan aparte y con margen.
    // Las filas de imputación tampoco: a igual fecha de realización, el ítem
    // se elige por `id` (uuid aleatorio), y de ello depende en cuántas filas se
    // parte un abono. Lo imputado en total sí es el mismo.
    const {
      appointments: newAppointments,
      payment_allocations: newAllocations,
      payment_allocation_movements: newMovements,
      ...rebuilt
    } = await countsFor(newId);
    const {
      appointments: firstAppointments,
      payment_allocations: firstAllocations,
      payment_allocation_movements: firstMovements,
      ...first
    } = firstCounts;
    expect(firstAppointments).toBeGreaterThan(0);
    expect(rebuilt).toEqual(first);
    expect(newAppointments).toBeGreaterThanOrEqual(40);
    expect(newAllocations).toBeGreaterThan(0);
    expect(newMovements).toBeGreaterThanOrEqual(newAllocations);
    expect(firstAllocations).toBeGreaterThan(0);
    expect(firstMovements).toBeGreaterThanOrEqual(firstAllocations);
    const allocatedIn = async (tenantId: string) =>
      (
        await raw.paymentAllocation.aggregate({
          where: { tenantId },
          _sum: { amount: true },
        })
      )._sum.amount?.toString();
    expect(await allocatedIn(newId)).toBe(await allocatedIn(oldId));
    // DX-015-bis: la demo reconstruida también trae su lista de recall.
    expect((await demoRecallList(app)).total).toBeGreaterThanOrEqual(2);

    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Tenant-Host', hostFor(DEMO_SUBDOMAIN))
      .send({ email: DEMO_USERS[0].email, password: DEMO_PASSWORD })
      .expect(201);
  }, 120000);
});
