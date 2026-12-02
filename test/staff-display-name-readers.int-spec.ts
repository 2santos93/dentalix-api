import { randomUUID } from 'node:crypto';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaContingencyAgendaRepository } from '../src/modules/contingency-agenda/infrastructure/prisma-contingency-agenda.repository';
import { PrismaPerioExamRepository } from '../src/modules/periodontal/infrastructure/repositories/prisma-perio-exam.repository';
import { DEFAULT_PERIO_THRESHOLDS } from '../src/modules/periodontal/domain/perio-measures';
import { PrismaSignatureRequestRepository } from '../src/modules/signature-requests/infrastructure/prisma-signature-request.repository';
import { PrismaPatientDocumentRepository } from '../src/modules/patient-documents/infrastructure/repositories/prisma-patient-document.repository';
import { PrismaCommissionRepository } from '../src/modules/commissions/infrastructure/prisma-commission.repository';
import { PrismaExpenseRepository } from '../src/modules/expenses/infrastructure/repositories/prisma-expense.repository';
import { PrismaLeadRepository } from '../src/modules/leads/infrastructure/prisma-lead.repository';
import { PrismaPrescriptionRepository } from '../src/modules/prescriptions/infrastructure/repositories/prisma-prescription.repository';
import { PrismaAuditEventRepository } from '../src/modules/audit/infrastructure/prisma-audit-event.repository';
import { purgeTenants } from './support/tenant-purge';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

/**
 * SEC-015-bis: fuera del módulo staff, el miembro de la clínica sale con su
 * nombre VISIBLE en la clínica de la consulta (`displayName`) y, sin él, con
 * el de la cuenta (`users.fullName`). Una lectura por bloque (agenda, clínico,
 * documentos, finanzas, otros), con SQL crudo y con Prisma, como
 * `dentalix_app` bajo la RLS FORCE. La misma persona trabaja en otra clínica
 * con otro nombre visible: nunca se cuela.
 */
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const RUN = randomUUID().slice(0, 8);
const EMAIL_DOMAIN = `@sec015bis-${RUN}.test`;

/** Con nombre visible en A (y otro distinto en B). */
const MARIA_ACCOUNT = 'María Rondón';
const MARIA_IN_A = 'Dra. María Rondón';
const MARIA_IN_B = 'María R. (otra clínica)';
/** Sin nombre visible en A (sí en B): en A sale el de la cuenta. */
const LUIS_ACCOUNT = 'Luis Pérez';
const LUIS_IN_B = 'Dr. Luis Pérez (otra clínica)';
/** Recepción con nombre visible; administradora sin él (dueñas de leads). */
const ANA_ACCOUNT = 'Ana Gil';
const ANA_IN_A = 'Lcda. Ana Gil';
const ROSA_ACCOUNT = 'Rosa Medina';

/** 10:00 en Caracas (UTC−4) de un día lejano. */
const DAY_START = new Date('2031-06-10T14:00:00.000Z');
const MIN = 60_000;

describe('SEC-015-bis · el personal sale con su nombre visible en la clínica (int, RLS FORCE)', () => {
  const tenantContext = new TenantContextService();
  const prisma = new PrismaService(tenantContext);
  const inA = <T>(fn: () => Promise<T>): Promise<T> =>
    tenantContext.run(tenantA, fn);

  let tenantA: string;
  let tenantB: string;
  let locationA: string;
  let patientA: string;
  let maria: string;
  let luis: string;
  let ana: string;
  let rosa: string;

  async function newUser(name: string, fullName: string): Promise<string> {
    const user = await raw.user.create({
      data: { email: `${name}${EMAIL_DOMAIN}`, passwordHash: 'x', fullName },
      select: { id: true },
    });
    return user.id;
  }

  async function member(
    tenantId: string,
    userId: string,
    role: ClinicRole,
    displayName: string | null,
  ): Promise<void> {
    await raw.clinicMembership.create({
      data: { tenantId, userId, role, displayName },
    });
  }

  beforeAll(async () => {
    await prisma.onModuleInit();
    [tenantA, tenantB] = await Promise.all(
      ['a', 'b'].map(async (k) => {
        const t = await raw.tenant.create({
          data: {
            name: `Clínica SEC-015-bis ${k}`,
            subdomain: `sec015bis-${k}-${RUN}`,
          },
          select: { id: true },
        });
        return t.id;
      }),
    );
    maria = await newUser('maria', MARIA_ACCOUNT);
    luis = await newUser('luis', LUIS_ACCOUNT);
    ana = await newUser('ana', ANA_ACCOUNT);
    rosa = await newUser('rosa', ROSA_ACCOUNT);
    await member(tenantA, maria, ClinicRole.DENTIST, MARIA_IN_A);
    await member(tenantA, luis, ClinicRole.DENTIST, null);
    await member(tenantA, ana, ClinicRole.RECEPTION, ANA_IN_A);
    await member(tenantA, rosa, ClinicRole.ADMIN, null);
    await member(tenantB, maria, ClinicRole.DENTIST, MARIA_IN_B);
    await member(tenantB, luis, ClinicRole.DENTIST, LUIS_IN_B);

    const location = await raw.location.create({
      data: locationData(REGIONAL_CARACAS_FIXTURE, {
        tenantId: tenantA,
        name: 'Chacao',
      }),
      select: { id: true },
    });
    locationA = location.id;
    const patient = await raw.patient.create({
      data: { tenantId: tenantA, firstName: 'Carmen', lastName: 'Rodríguez' },
      select: { id: true },
    });
    patientA = patient.id;
  });

  afterAll(async () => {
    await purgeTenants(raw, [tenantA, tenantB]);
    await raw.user.deleteMany({
      where: { email: { endsWith: EMAIL_DOMAIN } },
    });
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  describe('agenda', () => {
    it('agenda de contingencia (SQL crudo): visible de A o, sin él, el de la cuenta', async () => {
      for (const [i, providerId] of [maria, luis].entries()) {
        const start = new Date(DAY_START.getTime() + i * 60 * MIN);
        await raw.appointment.create({
          data: {
            tenantId: tenantA,
            locationId: locationA,
            patientId: patientA,
            providerId,
            start,
            end: new Date(start.getTime() + 30 * MIN),
          },
        });
      }
      const repo = new PrismaContingencyAgendaRepository(prisma, tenantContext);
      const rows = await inA(() =>
        repo.listAppointments(
          locationA,
          DAY_START,
          new Date(DAY_START.getTime() + 24 * 60 * MIN),
        ),
      );
      expect(rows.map((r) => r.professionalName)).toEqual([
        MARIA_IN_A,
        LUIS_ACCOUNT,
      ]);
    });
  });

  describe('clínico', () => {
    it('periodontograma: resumen (SQL crudo) y examen (Prisma)', async () => {
      const repo = new PrismaPerioExamRepository(prisma, tenantContext);
      await raw.perioExam.create({
        data: {
          tenantId: tenantA,
          patientId: patientA,
          providerId: luis,
          examDate: new Date('2031-06-01T00:00:00.000Z'),
        },
      });
      await raw.perioExam.create({
        data: {
          tenantId: tenantA,
          patientId: patientA,
          providerId: maria,
          examDate: new Date('2031-06-02T00:00:00.000Z'),
        },
      });
      const summaries = await inA(() =>
        repo.listSummaries(patientA, 10, DEFAULT_PERIO_THRESHOLDS),
      );
      expect(summaries.map((s) => s.providerName)).toEqual([
        MARIA_IN_A,
        LUIS_ACCOUNT,
      ]);
      const latest = await inA(() => repo.findLatest(patientA));
      expect(latest?.providerName).toBe(MARIA_IN_A);
    });
  });

  describe('documentos', () => {
    it('firma remota: los profesionales, con el visible y ordenados por él', async () => {
      const repo = new PrismaSignatureRequestRepository(prisma, tenantContext);
      const pros = await inA(() => repo.listProfessionals());
      const ours = pros.filter((p) => [maria, luis].includes(p.id));
      expect(ours.map((p) => p.fullName)).toEqual([MARIA_IN_A, LUIS_ACCOUNT]);
      expect(await inA(() => repo.findProfessional(maria))).toMatchObject({
        id: maria,
        fullName: MARIA_IN_A,
      });
      expect(await inA(() => repo.findProfessional(luis))).toMatchObject({
        id: luis,
        fullName: LUIS_ACCOUNT,
      });
    });

    it('documentos del paciente: autor con el visible de esta clínica', async () => {
      const repo = new PrismaPatientDocumentRepository(prisma, tenantContext);
      const names = await inA(() => repo.userNames([maria, luis]));
      expect(names.get(maria)).toBe(MARIA_IN_A);
      expect(names.get(luis)).toBe(LUIS_ACCOUNT);
    });
  });

  describe('finanzas', () => {
    it('comisiones: el profesional, con el visible o el de la cuenta', async () => {
      const repo = new PrismaCommissionRepository(prisma, tenantContext);
      expect(await inA(() => repo.findProfessional(maria))).toMatchObject({
        name: MARIA_IN_A,
      });
      expect(await inA(() => repo.findProfessional(luis))).toMatchObject({
        name: LUIS_ACCOUNT,
      });
    });

    it('gastos: quien registró, con el visible de esta clínica', async () => {
      const repo = new PrismaExpenseRepository(prisma, tenantContext);
      const names = await inA(() => repo.userNames([maria, luis]));
      expect(names.get(maria)).toBe(MARIA_IN_A);
      expect(names.get(luis)).toBe(LUIS_ACCOUNT);
    });

    it('desde la otra clínica, cada una ve su propio nombre visible', async () => {
      const repo = new PrismaExpenseRepository(prisma, tenantContext);
      const names = await tenantContext.run(tenantB, () =>
        repo.userNames([maria, luis]),
      );
      expect(names.get(maria)).toBe(MARIA_IN_B);
      expect(names.get(luis)).toBe(LUIS_IN_B);
    });
  });

  describe('recetas y auditoría (tras DX-112)', () => {
    it('receta: el profesional que se congela al emitir es el visible o el de la cuenta', async () => {
      const repo = new PrismaPrescriptionRepository(prisma, tenantContext);
      const forMaria = await inA(() => repo.loadIssuer(maria));
      const forLuis = await inA(() => repo.loadIssuer(luis));
      expect(forMaria.professional.name).toBe(MARIA_IN_A);
      expect(forLuis.professional.name).toBe(LUIS_ACCOUNT);
    });

    it('auditoría: el actor sale con su nombre visible en la clínica del registro', async () => {
      const repo = new PrismaAuditEventRepository(prisma);
      const occurred = new Date();
      for (const userId of [maria, luis]) {
        await repo.insert({
          tenantId: tenantA,
          locationId: null,
          actor: { kind: 'user', userId, role: ClinicRole.DENTIST },
          action: 'VIEW',
          resourceType: 'PATIENT',
          resourceId: patientA,
          patient: null,
          requestId: null,
          ip: null,
          userAgent: null,
          metadata: {},
        });
      }
      const events = await repo.list(
        tenantA,
        {
          from: new Date(occurred.getTime() - 60 * MIN),
          to: new Date(occurred.getTime() + 60 * MIN),
        },
        null,
        50,
      );
      const nameOf = (id: string) =>
        events.find((e) => e.actor?.id === id)?.actor?.fullName;
      expect(nameOf(maria)).toBe(MARIA_IN_A);
      expect(nameOf(luis)).toBe(LUIS_ACCOUNT);
    });
  });

  describe('otros', () => {
    it('leads: responsables (Prisma) e informe por responsable (SQL crudo)', async () => {
      for (const [i, ownerId] of [ana, rosa].entries()) {
        await raw.lead.create({
          data: {
            tenantId: tenantA,
            locationId: locationA,
            fullName: `Interesado ${i}`,
            phone: `+58 412-555-01${i}${i}`,
            phoneE164: `+58412555010${i}`,
            channel: 'WHATSAPP',
            ownerId,
            createdById: rosa,
          },
        });
      }
      const repo = new PrismaLeadRepository(prisma, tenantContext);
      const owners = await inA(() => repo.owners());
      expect(owners.map((o) => o.fullName)).toEqual([ANA_IN_A, ROSA_ACCOUNT]);
      const report = await inA(() =>
        repo.report({ locationIds: [locationA] }, 'owner'),
      );
      const labels = new Map(report.map((r) => [r.key, r.label]));
      expect(labels.get(ana)).toBe(ANA_IN_A);
      expect(labels.get(rosa)).toBe(ROSA_ACCOUNT);
      const listed = await inA(() =>
        repo.list({ locationIds: [locationA] }, { page: 1, pageSize: 10 }),
      );
      expect(new Set(listed.rows.map((l) => l.ownerName))).toEqual(
        new Set([ANA_IN_A, ROSA_ACCOUNT]),
      );
    });
  });
});
