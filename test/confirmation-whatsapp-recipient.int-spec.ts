import { prismaWaitlistTransitions } from '../src/modules/waitlist/infrastructure/waitlist-transitions';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/shared/prisma/prisma.service';
import { TenantContextService } from '../src/shared/tenancy/tenant-context.service';
import { PrismaAppointmentConfirmationRepository } from '../src/modules/appointment-confirmations/infrastructure/repositories/prisma-appointment-confirmation.repository';
import { CreateConfirmationLinkUseCase } from '../src/modules/appointment-confirmations/application/use-cases/create-confirmation-link.use-case';
import { resetDatabase } from './support/e2e-fixtures';
import {
  REGIONAL_CARACAS_FIXTURE,
  locationData,
} from './support/location-fixtures';

// DX-565-quater contra Postgres: el wa.me de la confirmación sigue la regla
// de destinatario del WhatsApp (DX-126-ter/DX-203) con los datos que lee el
// repositorio bajo RLS (responsables vivos con su móvil y su baja de
// WhatsApp, revisión de mayoría de edad y mayoría de la clínica). `owner`
// siembra; la app va por PrismaService (rol dentalix_app, con RLS).
const owner = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const tenantContext = new TenantContextService();
const prisma = new PrismaService(tenantContext);
const repo = new PrismaAppointmentConfirmationRepository(
  prisma,
  tenantContext,
  prismaWaitlistTransitions,
);
const useCase = new CreateConfirmationLinkUseCase(repo, tenantContext);

const HOUR = 3_600_000;
const MOM_MOBILE = '+584241112233';
const MINOR_MOBILE = '+584141110011';
const ADULT_MOBILE = '+584145550101';

interface Clinic {
  tenantId: string;
  locationId: string;
  userId: string;
}

async function seedClinic(subdomain: string): Promise<Clinic> {
  const tenant = await owner.tenant.create({
    data: { name: subdomain, subdomain },
  });
  const location = await owner.location.create({
    data: locationData(REGIONAL_CARACAS_FIXTURE, {
      tenantId: tenant.id,
      name: `Sede ${subdomain}`,
    }),
  });
  const user = await owner.user.create({
    data: {
      email: `${subdomain}@int.test`,
      passwordHash: 'x',
      fullName: `Recepción ${subdomain}`,
    },
  });
  await owner.clinicMembership.create({
    data: { tenantId: tenant.id, userId: user.id, role: 'RECEPTION' },
  });
  return { tenantId: tenant.id, locationId: location.id, userId: user.id };
}

async function seedPatient(
  c: Clinic,
  input: { firstName: string; birthDate: string; mobile: string | null },
): Promise<string> {
  const patient = await owner.patient.create({
    data: {
      tenantId: c.tenantId,
      firstName: input.firstName,
      lastName: 'Rojas',
      docNumber: randomUUID().slice(0, 12),
      birthDate: new Date(`${input.birthDate}T00:00:00.000Z`),
      phone: input.mobile,
      phoneE164: input.mobile,
    },
  });
  return patient.id;
}

async function addResponsible(
  c: Clinic,
  patientId: string,
  input: { fullName: string; phoneE164: string | null; isPayer?: boolean },
): Promise<void> {
  await owner.patientResponsibleParty.create({
    data: {
      tenantId: c.tenantId,
      patientId,
      fullName: input.fullName,
      phone: input.phoneE164,
      phoneE164: input.phoneE164,
      relationship: 'MOTHER',
      isPayer: input.isPayer ?? true,
    },
  });
}

let slot = 0;
async function book(c: Clinic, patientId: string): Promise<string> {
  slot += 1;
  const start = new Date(Date.now() + (48 + slot) * HOUR);
  const appointment = await owner.appointment.create({
    data: {
      tenantId: c.tenantId,
      locationId: c.locationId,
      patientId,
      providerId: c.userId,
      start,
      end: new Date(start.getTime() + HOUR / 2),
    },
  });
  return appointment.id;
}

const recipientIn = (c: Clinic, appointmentId: string) =>
  tenantContext.run(c.tenantId, () => useCase.whatsappRecipient(appointmentId));

describe('DX-565-quater: destinatario del wa.me de la confirmación (int)', () => {
  let a: Clinic;
  let b: Clinic;

  beforeAll(async () => {
    await resetDatabase(owner);
    a = await seedClinic('dx565quater-int-a');
    b = await seedClinic('dx565quater-int-b');
  });

  afterAll(async () => {
    await resetDatabase(owner);
    await owner.$disconnect();
    await prisma.$disconnect();
  });

  it('1. paciente adulto: su móvil, como siempre', async () => {
    const adult = await seedPatient(a, {
      firstName: 'Ana María',
      birthDate: '1985-01-01',
      mobile: ADULT_MOBILE,
    });
    expect(await recipientIn(a, await book(a, adult))).toEqual({
      recipientKind: 'PATIENT',
      name: 'Ana',
      phone: ADULT_MOBILE.slice(1),
      missing: null,
    });
  });

  it('2. menor con responsable de avisos con móvil: el del responsable', async () => {
    const minor = await seedPatient(a, {
      firstName: 'Sofía',
      birthDate: '2016-04-10',
      mobile: MINOR_MOBILE,
    });
    await addResponsible(a, minor, {
      fullName: 'María González',
      phoneE164: MOM_MOBILE,
    });
    expect(await recipientIn(a, await book(a, minor))).toEqual({
      recipientKind: 'RESPONSIBLE',
      name: 'María',
      phone: MOM_MOBILE.slice(1),
      missing: null,
    });
  });

  it('3. menor con responsable sin móvil: sin enlace (RESPONSIBLE_NO_MOBILE), nunca el móvil del menor', async () => {
    const minor = await seedPatient(a, {
      firstName: 'Mateo',
      birthDate: '2017-03-03',
      mobile: MINOR_MOBILE,
    });
    await addResponsible(a, minor, {
      fullName: 'Carmen Díaz',
      phoneE164: null,
    });
    expect(await recipientIn(a, await book(a, minor))).toEqual({
      recipientKind: 'RESPONSIBLE',
      name: 'Carmen',
      phone: null,
      missing: 'RESPONSIBLE_NO_MOBILE',
    });
  });

  it('4. menor sin responsable: el móvil de su ficha; sin él, NO_MOBILE', async () => {
    const withMobile = await seedPatient(a, {
      firstName: 'Luis',
      birthDate: '2018-02-11',
      mobile: MINOR_MOBILE,
    });
    expect(await recipientIn(a, await book(a, withMobile))).toEqual({
      recipientKind: 'PATIENT',
      name: 'Luis',
      phone: MINOR_MOBILE.slice(1),
      missing: null,
    });
    const without = await seedPatient(a, {
      firstName: 'Elena',
      birthDate: '2018-05-11',
      mobile: null,
    });
    expect(await recipientIn(a, await book(a, without))).toEqual({
      recipientKind: 'PATIENT',
      name: 'Elena',
      phone: null,
      missing: 'NO_MOBILE',
    });
  });

  it('un responsable retirado no cuenta; el que es paciente da el móvil de su ficha', async () => {
    const minor = await seedPatient(a, {
      firstName: 'Irene',
      birthDate: '2016-08-08',
      mobile: MINOR_MOBILE,
    });
    await owner.patientResponsibleParty.create({
      data: {
        tenantId: a.tenantId,
        patientId: minor,
        fullName: 'Retirada',
        phone: '+584120000001',
        phoneE164: '+584120000001',
        relationship: 'MOTHER',
        isPayer: true,
        deletedAt: new Date(),
      },
    });
    const dad = await seedPatient(a, {
      firstName: 'Jorge',
      birthDate: '1980-01-01',
      mobile: '+584169998877',
    });
    await owner.patient.update({
      where: { id: dad },
      data: { contactChannel: 'WHATSAPP' },
    });
    await owner.patientResponsibleParty.create({
      data: {
        tenantId: a.tenantId,
        patientId: minor,
        responsiblePatientId: dad,
        relationship: 'FATHER',
        isPayer: false,
      },
    });
    expect(await recipientIn(a, await book(a, minor))).toEqual({
      recipientKind: 'RESPONSIBLE',
      name: 'Jorge',
      phone: '584169998877',
      missing: null,
    });
  });

  it('aislamiento (RLS): la cita de A pedida desde B no existe', async () => {
    const minor = await seedPatient(a, {
      firstName: 'Paula',
      birthDate: '2016-01-01',
      mobile: MINOR_MOBILE,
    });
    await addResponsible(a, minor, {
      fullName: 'María González',
      phoneE164: MOM_MOBILE,
    });
    const appointment = await book(a, minor);
    expect(await recipientIn(b, appointment)).toBeNull();
    await expect(
      tenantContext.run(b.tenantId, () => repo.findWhatsappNotice(appointment)),
    ).resolves.toBeNull();
  });
});
