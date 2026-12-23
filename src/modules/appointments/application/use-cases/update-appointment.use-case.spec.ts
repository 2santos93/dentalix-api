import { NOT_ATTENDING_MESSAGE } from '../../../staff/domain/attending';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AppointmentStatus, Prisma } from '@prisma/client';
import { InMemoryScheduleBlockRepository } from '../../../schedule-blocks/application/__fixtures__/in-memory-schedule-blocks';
import type { ScheduleBlockRepository } from '../../../schedule-blocks/domain/ports/schedule-block-repository.port';
import { UpdateAppointmentUseCase } from './update-appointment.use-case';
import { Appointment } from '../../domain/entities/appointment.entity';
import {
  AppointmentRepository,
  UpdateAppointmentRepoInput,
} from '../../domain/ports/appointment-repository.port';
import type {
  LocationHolidays,
  LocationScheduleRepository,
} from '../../../location-schedule/domain/ports/location-schedule-repository.port';
import { InMemoryAppointmentRepository } from './__fixtures__/in-memory-appointment.repository';
import { InMemoryWaitlistRepository } from '../../../waitlist/application/__fixtures__/in-memory-waitlist';
import type { StaffRepository } from '../../../staff/domain/ports/staff-repository.port';
import type { LocationRepository } from '../../../locations/domain/ports/location-repository.port';
import type { BusinessHours } from '../../../location-schedule/application/business-hours';
import type { RecordAuditEventUseCase } from '../../../audit/application/record-audit-event.use-case';
import type { AuditEventDraft } from '../../../audit/domain/audit-event';
import type { AppointmentAuditContext } from './update-appointment.use-case';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { PROVIDER_NOT_AT_LOCATION_MESSAGE } from '../../../staff/domain/provider-location';
import { inMemoryAvailability } from '../../../provider-schedule/application/__fixtures__/availability';
import {
  SCHEDULE_BLOCKED_RACE_MESSAGE,
  ScheduleBlockedRaceError,
} from '../../../schedule-blocks/domain/schedule-block-rules';
import type { ChairAssignmentService } from '../chair-assignment';
import {
  addCivilDays,
  civilWeekday,
  zonedWallTime,
} from '../../../../shared/time/civil-day';

/** DX-279: cancelar desde la agenda exige origen y motivo. */
const FOR_PATIENT = {
  byKind: 'STAFF_FOR_PATIENT',
  reasonCode: 'ILLNESS',
} as const;

// Todas las horas de los fixtures son un `HH:MM` fijo sobre un día que SIEMPRE
// está en el FUTURO respecto de la corrida, porque Create/UpdateAppointment
// ahora rechazan un `start` en el pasado. Anclar el día (en vez de hardcodear
// una fecha) mantiene intactas las relaciones de solape entre los literales de
// abajo y evita que el spec se podra al pasar esa fecha.
const ANCHOR_DAY = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 10);
function at(time: string): Date {
  return new Date(`${ANCHOR_DAY}T${time}:00.000Z`);
}

function fakeAppointment(overrides: Partial<Appointment> = {}): Appointment {
  return {
    id: 'a1',
    tenantId: 't1',
    locationId: 'loc1',
    patientId: 'p1',
    patientFirstName: null,
    patientLastName: null,
    providerId: 'prov1',
    start: at('10:00'),
    end: at('10:30'),
    status: AppointmentStatus.SCHEDULED,
    reason: null,
    notes: null,
    createdById: null,
    appointmentTypeId: null,
    appointmentType: null,
    confirmationSentAt: null,
    callbackRequestedAt: null,
    whatsappReplyAt: null,
    whatsappAssistantAt: null,
    whatsappReplyText: null,
    wantsEarlier: false,
    earlierWindow: null,
    earlierRequestedAt: null,
    arrivedAt: null,
    seatedAt: null,
    readyForCheckoutAt: null,
    cancelledAt: null,
    cancelledByKind: null,
    cancelReasonCode: null,
    cancelReasonText: null,
    noticeMinutes: null,
    lateCancellation: null,
    noShowMarkedAt: null,
    policyVersionId: null,
    triageFlags: [],
    triageNote: null,
    walkIn: false,
    overbooked: false,
    chairId: null,
    chair: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/**
 * Los dobles de `update` de este spec devuelven la cita; el puerto devuelve
 * además la entrada de pendientes creada (DX-122), que aquí no se crea.
 */
type RepoOverrides = Partial<Omit<AppointmentRepository, 'update'>> & {
  update?: (
    id: string,
    patch: UpdateAppointmentRepoInput,
  ) => Promise<Appointment>;
};

function makeRepo(overrides: RepoOverrides = {}): AppointmentRepository {
  const { update, ...rest } = overrides;
  return {
    resolveWriteLocationId: () => Promise.resolve('loc1'),
    findPlanItemsReservedElsewhere: () => Promise.resolve(new Map()),
    claimPlanItem: () =>
      Promise.reject(new Error('not implemented in this fake')),
    create: (): Promise<Appointment> =>
      Promise.reject(new Error('not implemented in this fake')),
    findById: (): Promise<Appointment | null> => Promise.resolve(null),
    listByRange: (): Promise<Appointment[]> => Promise.resolve([]),
    listUpcoming: (): Promise<Appointment[]> => Promise.resolve([]),
    findOverlapping: (): Promise<Appointment[]> => Promise.resolve([]),
    findOverlappingForPatient: (): Promise<Appointment[]> =>
      Promise.resolve([]),
    findOverlappingForChair: (): Promise<Appointment[]> => Promise.resolve([]),
    undoArrival: () => Promise.resolve(null),
    listInClinic: () => Promise.resolve([]),
    listCompletedFlow: () => Promise.resolve([]),
    currentCancellationPolicy: () => Promise.resolve(null),
    ...rest,
    update: (id: string, patch: UpdateAppointmentRepoInput) =>
      update
        ? update(id, patch).then((appointment) => ({
            appointment,
            waitlistEntryId: null,
            reopenedWaitlistEntryId: null,
            resolvedWaitlistEntryId: null,
          }))
        : Promise.reject(new Error('not implemented in this fake')),
  };
}

// Bloqueos (DX-122): por defecto la agenda no tiene ninguno.
function makeBlocks(
  repo: InMemoryScheduleBlockRepository = new InMemoryScheduleBlockRepository(),
): ScheduleBlockRepository {
  return repo;
}

// Doble del horario de la sede: por defecto SIN horario configurado (null), que
// el dominio interpreta como "sin restricción" — así los tests existentes siguen
// probando lo suyo sin que el horario interfiera. Los tests del horario lo pasan.
function makeSchedule(
  hours: unknown = null,
  format: { locale: string | null; hourCycle: string | null } = {
    locale: 'de-DE',
    hourCycle: 'h23',
  },
  // DX-263-bis: por defecto la sede no tiene festivos.
  holidays: LocationHolidays = { timeZone: null, holidays: [] },
): LocationScheduleRepository {
  return {
    findByLocation: (): Promise<never> =>
      Promise.resolve(hours) as Promise<never>,
    findForCurrentLocation: (): Promise<never> =>
      Promise.resolve(hours) as Promise<never>,
    // DX-354: la sede del doble, de 24 h salvo que el test cambie `format`.
    formatSourceOf: (locationId = 'loc-1') =>
      Promise.resolve({ id: locationId, ...format }),
    replaceForCurrentLocation: (): Promise<never> =>
      Promise.reject(new Error('not implemented in this fake')),
    holidaysOf: () => Promise.resolve(holidays),
  };
}

// Doble del personal: por defecto cualquier profesional SÍ es de la clínica.
// `known` acota los ids que existen (para el 404 de mover a un desconocido).
function makeStaff(known?: string[]): StaffRepository {
  return {
    findById: (userId: string): Promise<never> =>
      Promise.resolve(
        !known || known.includes(userId) ? { userId, role: 'DENTIST' } : null,
      ) as Promise<never>,
  } as unknown as StaffRepository;
}

// Doble de las sedes (DX-200): la zona con la que se decide qué día es hoy.
function makeLocations(isActive = true): LocationRepository {
  return {
    findById: (id: string) =>
      Promise.resolve({ id, timeZone: 'America/Caracas', isActive }),
  } as unknown as LocationRepository;
}

// Doble de la auditoría que guarda lo que recibe.
function makeAudit(drafts: AuditEventDraft[] = []): RecordAuditEventUseCase {
  return {
    record: (draft: AuditEventDraft): Promise<void> => {
      drafts.push(draft);
      return Promise.resolve();
    },
  } as unknown as RecordAuditEventUseCase;
}

describe('UpdateAppointmentUseCase', () => {
  it('throws NotFoundException when the appointment does not exist (or belongs to another tenant)', async () => {
    const repo = makeRepo({
      findById: (): Promise<Appointment | null> => Promise.resolve(null),
      update: (): Promise<Appointment> =>
        Promise.reject(new Error('update should not be called')),
    });
    const uc = new UpdateAppointmentUseCase(
      repo,
      makeSchedule(),
      makeStaff(),
      makeAudit(),
      makeBlocks(),
      makeLocations(),
      new TenantContextService(),
      inMemoryAvailability(),
    );

    await expect(
      uc.execute('missing-id', { status: AppointmentStatus.CONFIRMED }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('changes status without touching overlap checks when start/end are not in the patch', async () => {
    const existing = fakeAppointment();
    const updated = fakeAppointment({ status: AppointmentStatus.CONFIRMED });
    let overlapChecked = false;
    let receivedPatch: UpdateAppointmentRepoInput | undefined;
    const repo = makeRepo({
      findById: (id: string): Promise<Appointment | null> =>
        Promise.resolve(id === existing.id ? existing : null),
      findOverlapping: (): Promise<Appointment[]> => {
        overlapChecked = true;
        return Promise.resolve([]);
      },
      update: (
        _id: string,
        patch: UpdateAppointmentRepoInput,
      ): Promise<Appointment> => {
        receivedPatch = patch;
        return Promise.resolve(updated);
      },
    });
    const uc = new UpdateAppointmentUseCase(
      repo,
      makeSchedule(),
      makeStaff(),
      makeAudit(),
      makeBlocks(),
      makeLocations(),
      new TenantContextService(),
      inMemoryAvailability(),
    );

    const result = await uc.execute(existing.id, {
      status: AppointmentStatus.CONFIRMED,
    });

    expect(result).toEqual({
      ...updated,
      warnings: [],
      warningCodes: [],
      planItemsReservedElsewhere: [],
    });
    // DX-005: un cambio de estado limpia los indicadores del enlace de confirmación.
    expect(receivedPatch).toEqual({
      status: AppointmentStatus.CONFIRMED,
      confirmationSentAt: null,
      callbackRequestedAt: null,
      whatsappReplyAt: null,
      whatsappReplyText: null,
      // DX-200: el cambio va condicionado al estado leído.
      expectStatus: AppointmentStatus.SCHEDULED,
    });
    expect(overlapChecked).toBe(false);
  });

  it('SEC-014: en una sede desactivada no se reagenda (400 sin escribir); editar notas sí', async () => {
    const existing = fakeAppointment();
    let writes = 0;
    const repo = makeRepo({
      findById: (id: string): Promise<Appointment | null> =>
        Promise.resolve(id === existing.id ? existing : null),
      findOverlapping: (): Promise<Appointment[]> => Promise.resolve([]),
      update: (): Promise<Appointment> => {
        writes += 1;
        return Promise.resolve(existing);
      },
    });
    const uc = new UpdateAppointmentUseCase(
      repo,
      makeSchedule(),
      makeStaff(),
      makeAudit(),
      makeBlocks(),
      makeLocations(false),
      new TenantContextService(),
      inMemoryAvailability(),
    );
    const err = await uc
      .execute(existing.id, { start: at('14:00'), end: at('14:30') })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      code: 'LOCATION_INACTIVE',
    });
    expect(writes).toBe(0);
    await uc.execute(existing.id, {
      notes: 'Paciente avisado del cierre de la sede',
    });
    expect(writes).toBe(1);
  });

  it('reschedules (start/end) and re-checks overlap EXCLUDING its own id', async () => {
    const existing = fakeAppointment();
    const newStart = at('14:00');
    const newEnd = at('14:30');
    const updated = fakeAppointment({ start: newStart, end: newEnd });
    let overlapArgs:
      | { providerId: string; start: Date; end: Date; excludeId?: string }
      | undefined;
    const repo = makeRepo({
      findById: (id: string): Promise<Appointment | null> =>
        Promise.resolve(id === existing.id ? existing : null),
      findOverlapping: (
        providerId: string,
        start: Date,
        end: Date,
        excludeId?: string,
      ): Promise<Appointment[]> => {
        overlapArgs = { providerId, start, end, excludeId };
        return Promise.resolve([]);
      },
      update: (): Promise<Appointment> => Promise.resolve(updated),
    });
    const uc = new UpdateAppointmentUseCase(
      repo,
      makeSchedule(),
      makeStaff(),
      makeAudit(),
      makeBlocks(),
      makeLocations(),
      new TenantContextService(),
      inMemoryAvailability(),
    );

    const result = await uc.execute(existing.id, {
      start: newStart,
      end: newEnd,
    });

    expect(result).toEqual({
      ...updated,
      warnings: [],
      warningCodes: [],
      planItemsReservedElsewhere: [],
    });
    expect(overlapArgs).toEqual({
      providerId: existing.providerId,
      start: newStart,
      end: newEnd,
      excludeId: existing.id,
    });
  });

  it('rejects reschedule with ConflictException when the re-check (excluding self) finds another overlapping appointment', async () => {
    const existing = fakeAppointment();
    const other = fakeAppointment({ id: 'a-other' });
    const repo = makeRepo({
      findById: (id: string): Promise<Appointment | null> =>
        Promise.resolve(id === existing.id ? existing : null),
      findOverlapping: (): Promise<Appointment[]> => Promise.resolve([other]),
      update: (): Promise<Appointment> =>
        Promise.reject(new Error('update should not be called on conflict')),
    });
    const uc = new UpdateAppointmentUseCase(
      repo,
      makeSchedule(),
      makeStaff(),
      makeAudit(),
      makeBlocks(),
      makeLocations(),
      new TenantContextService(),
      inMemoryAvailability(),
    );

    await expect(
      uc.execute(existing.id, {
        start: at('14:00'),
        end: at('14:30'),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects reschedule with BadRequestException when the resulting end <= start (only end provided, before existing start)', async () => {
    const existing = fakeAppointment();
    const repo = makeRepo({
      findById: (id: string): Promise<Appointment | null> =>
        Promise.resolve(id === existing.id ? existing : null),
      update: (): Promise<Appointment> =>
        Promise.reject(new Error('update should not be called')),
    });
    const uc = new UpdateAppointmentUseCase(
      repo,
      makeSchedule(),
      makeStaff(),
      makeAudit(),
      makeBlocks(),
      makeLocations(),
      new TenantContextService(),
      inMemoryAvailability(),
    );

    await expect(
      uc.execute(existing.id, {
        end: new Date(existing.start.getTime() - 1000),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // These cases go through InMemoryAppointmentRepository's REAL filtering
  // (not a canned findOverlapping stub), so they would fail if the
  // self-exclusion (`excludeId`) or the overlap math regressed.
  describe('overlap enforcement (real in-memory filtering)', () => {
    it('self-exclusion: rescheduling to a slot that only overlaps its own current slot succeeds', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({
        providerId: 'prov1',
        start: at('10:00'),
        end: at('11:00'),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      // Shift by 15 minutes — the new window still overlaps the row's OWN
      // current [10:00,11:00) slot, so if `excludeId` were not applied this
      // would incorrectly self-conflict.
      const result = await uc.execute(existing.id, {
        start: at('10:15'),
        end: at('11:15'),
      });

      expect(result.start).toEqual(at('10:15'));
      expect(result.end).toEqual(at('11:15'));
    });

    it('self-exclusion does not hide a genuine overlap with a DIFFERENT active appointment', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({
        providerId: 'prov1',
        start: at('10:00'),
        end: at('11:00'),
      });
      repo.seed({
        providerId: 'prov1',
        start: at('14:00'),
        end: at('15:00'),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(
        uc.execute(existing.id, {
          start: at('14:30'),
          end: at('15:30'),
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('a CANCELLED appointment does not block a reschedule into its former slot', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({
        id: 'to-reschedule',
        providerId: 'prov1',
        start: at('09:00'),
        end: at('09:30'),
      });
      repo.seed({
        providerId: 'prov1',
        start: at('14:00'),
        end: at('15:00'),
        status: AppointmentStatus.CANCELLED,
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      const result = await uc.execute(existing.id, {
        start: at('14:30'),
        end: at('15:30'),
      });

      expect(result.start).toEqual(at('14:30'));
    });
  });

  describe('DB exclusion-constraint backstop (23P01 → 409)', () => {
    // Shape Prisma raises from an ORM update hitting the EXCLUDE constraint:
    // PrismaClientUnknownRequestError, no code/meta, SQLSTATE in the message.
    function ormExclusionError(): Prisma.PrismaClientUnknownRequestError {
      return new Prisma.PrismaClientUnknownRequestError(
        'Invalid `tx.appointment.update()` ... code: "23P01", message: ' +
          '"conflicting key value violates exclusion constraint ' +
          '\\"appointments_no_overlap_per_provider\\""',
        { clientVersion: '6.19.3' },
      );
    }

    it('maps an overlapping RESCHEDULE that slips past the pre-check to 409', async () => {
      const existing = fakeAppointment();
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> => Promise.resolve(existing),
        findOverlapping: (): Promise<Appointment[]> => Promise.resolve([]),
        findOverlappingForPatient: (): Promise<Appointment[]> =>
          Promise.resolve([]),
        findOverlappingForChair: (): Promise<Appointment[]> =>
          Promise.resolve([]), // pre-check passes
        update: (): Promise<Appointment> => Promise.reject(ormExclusionError()),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(
        uc.execute('a1', {
          start: at('11:00'),
          end: at('11:30'),
        }),
      ).rejects.toThrow('El profesional ya tiene una cita en ese horario');
      // DX-509-bis: el 409 de solape lleva su código (la web ofrece hueco).
      const error = await uc
        .execute('a1', { start: at('11:00'), end: at('11:30') })
        .catch((e: ConflictException) => e);
      expect((error as ConflictException).getResponse()).toEqual(
        expect.objectContaining({
          code: 'APPOINTMENT_OVERLAP',
          scope: 'provider',
        }),
      );
    });

    it('maps an UN-CANCEL into a slot taken meanwhile to 409 (the pre-check passed, the EXCLUDE decides)', async () => {
      // DX-267-bis: reactivar ya corre el pre-check de solape (libre aquí);
      // si otra cita entra entre el pre-check y la escritura, el backstop
      // 23P01 sigue dando el 409 con su código.
      const existing = fakeAppointment({ status: AppointmentStatus.CANCELLED });
      let overlapChecked = false;
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> => Promise.resolve(existing),
        findOverlapping: (): Promise<Appointment[]> => {
          overlapChecked = true;
          return Promise.resolve([]);
        },
        update: (): Promise<Appointment> => Promise.reject(ormExclusionError()),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      const error = await uc
        .execute('a1', { status: AppointmentStatus.SCHEDULED })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual(
        expect.objectContaining({ code: 'APPOINTMENT_OVERLAP' }),
      );
      expect(overlapChecked).toBe(true);
    });

    it('does NOT swallow unrelated update errors (rethrows as-is)', async () => {
      const boom = new Prisma.PrismaClientUnknownRequestError(
        'some other db failure',
        {
          clientVersion: '6.19.3',
        },
      );
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> =>
          Promise.resolve(fakeAppointment()),
        findOverlapping: (): Promise<Appointment[]> => Promise.resolve([]),
        findOverlappingForPatient: (): Promise<Appointment[]> =>
          Promise.resolve([]),
        findOverlappingForChair: (): Promise<Appointment[]> =>
          Promise.resolve([]),
        undoArrival: () => Promise.resolve(null),
        listInClinic: () => Promise.resolve([]),
        listCompletedFlow: () => Promise.resolve([]),
        currentCancellationPolicy: () => Promise.resolve(null),
        update: (): Promise<Appointment> => Promise.reject(boom),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(uc.execute('a1', { notes: 'x' })).rejects.toBe(boom);
    });
  });

  describe('solape del paciente al reagendar', () => {
    it('rechaza mover la cita a un horario donde el paciente ya tiene otra', async () => {
      const existing = fakeAppointment({
        patientId: 'p1',
        providerId: 'prov1',
      });
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> => Promise.resolve(existing),
        findOverlapping: (): Promise<Appointment[]> => Promise.resolve([]),
        // El paciente ya tiene otra cita (con otro profesional) en el destino.
        findOverlappingForPatient: (): Promise<Appointment[]> =>
          Promise.resolve([
            fakeAppointment({ id: 'other', providerId: 'prov2' }),
          ]),
        update: (): Promise<Appointment> =>
          Promise.reject(new Error('update should not be called')),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(
        uc.execute('a1', { start: at('14:00'), end: at('14:30') }),
      ).rejects.toThrow('El paciente ya tiene otra cita en ese horario');
    });
  });

  describe('DX-263-bis: festivos de la sede al mover', () => {
    // El día de ANCHOR_DAY + 1 es festivo puntual en la sede de la cita.
    const holidayDay = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const calendar = {
      timeZone: 'America/Caracas',
      holidays: [{ date: holidayDay, name: 'Carnaval', recurring: false }],
    };
    // 10:00 de Caracas = 14:00Z.
    const onHoliday = new Date(`${holidayDay}T14:00:00.000Z`);

    function makeUc(existing: Appointment, update = jest.fn()) {
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> => Promise.resolve(existing),
        update,
      });
      return new UpdateAppointmentUseCase(
        repo,
        makeSchedule(undefined, undefined, calendar),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );
    }

    it('mover (o arrastrar) a un festivo es 409 LOCATION_HOLIDAY con su nombre, sin escribir', async () => {
      const update = jest.fn();
      const uc = makeUc(fakeAppointment(), update);
      const err = await uc
        .execute('a1', {
          start: onHoliday,
          end: new Date(onHoliday.getTime() + 30 * 60_000),
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: 'LOCATION_HOLIDAY',
        message:
          'Ese día la sede está cerrada por festivo («Carnaval»): elige otro día.',
        holiday: { date: holidayDay, name: 'Carnaval' },
      });
      expect(update).not.toHaveBeenCalled();
    });

    it('reactivar una cancelada que quedó en un festivo creado después: 409', async () => {
      const uc = makeUc(
        fakeAppointment({
          status: AppointmentStatus.CANCELLED,
          start: onHoliday,
          end: new Date(onHoliday.getTime() + 30 * 60_000),
        }),
      );
      const err = await uc
        .execute('a1', { status: AppointmentStatus.SCHEDULED })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: 'LOCATION_HOLIDAY',
      });
    });

    it('con el paciente ya en la clínica, moverla dentro de ese mismo día no lo mira (la sede está abierta)', async () => {
      const existing = fakeAppointment({
        status: AppointmentStatus.ARRIVED,
        start: onHoliday,
        end: new Date(onHoliday.getTime() + 30 * 60_000),
      });
      const later = new Date(onHoliday.getTime() + 60 * 60_000);
      const update = jest.fn().mockResolvedValue({
        ...existing,
        start: later,
        end: new Date(later.getTime() + 30 * 60_000),
      });
      const uc = makeUc(existing, update);
      await uc.execute('a1', {
        start: later,
        end: new Date(later.getTime() + 30 * 60_000),
      });
      expect(update).toHaveBeenCalled();
    });

    it('cambiar solo notas de una cita que ya está en un festivo no lo mira', async () => {
      const existing = fakeAppointment({
        start: onHoliday,
        end: new Date(onHoliday.getTime() + 30 * 60_000),
      });
      const uc = makeUc(
        existing,
        jest.fn().mockResolvedValue({ ...existing, notes: 'x' }),
      );
      await expect(uc.execute('a1', { notes: 'x' })).resolves.toBeDefined();
    });
  });

  describe('no reagendar al pasado', () => {
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    it('rechaza mover una cita a un instante que ya pasó', async () => {
      const existing = fakeAppointment();
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> => Promise.resolve(existing),
        update: (): Promise<Appointment> =>
          Promise.reject(new Error('update should not be called')),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(
        uc.execute('a1', {
          start: anHourAgo,
          end: new Date(anHourAgo.getTime() + 30 * 60 * 1000),
        }),
      ).rejects.toThrow('No se puede reagendar una cita al pasado');
    });

    // El matiz que hace usable la agenda: una cita que YA pasó se sigue
    // pudiendo cerrar (completar/cancelar) o editar. La validación de pasado
    // vive solo en la rama de reschedule, así que un patch sin start/end pasa.
    it('PERMITE completar una cita que ya pasó (patch de solo estado)', async () => {
      const past = fakeAppointment({
        start: anHourAgo,
        end: new Date(anHourAgo.getTime() + 30 * 60 * 1000),
      });
      let received: UpdateAppointmentRepoInput | undefined;
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> => Promise.resolve(past),
        update: (
          _id: string,
          patch: UpdateAppointmentRepoInput,
        ): Promise<Appointment> => {
          received = patch;
          return Promise.resolve({
            ...past,
            status: AppointmentStatus.COMPLETED,
          });
        },
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      const result = await uc.execute('a1', {
        status: AppointmentStatus.COMPLETED,
      });

      expect(result.status).toBe(AppointmentStatus.COMPLETED);
      expect(received).toEqual({
        status: AppointmentStatus.COMPLETED,
        confirmationSentAt: null,
        callbackRequestedAt: null,
        whatsappReplyAt: null,
        whatsappReplyText: null,
        expectStatus: AppointmentStatus.SCHEDULED,
      });
    });

    it('PERMITE editar las notas de una cita que ya pasó', async () => {
      const past = fakeAppointment({
        start: anHourAgo,
        end: new Date(anHourAgo.getTime() + 30 * 60 * 1000),
      });
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> => Promise.resolve(past),
        update: (): Promise<Appointment> =>
          Promise.resolve({ ...past, notes: 'El paciente asistió' }),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      const result = await uc.execute('a1', { notes: 'El paciente asistió' });

      expect(result.notes).toBe('El paciente asistió');
    });
  });

  // DX-005: los indicadores "confirmación pendiente" y "pide llamada" se
  // refieren a la cita TAL COMO ERA cuando se envió el enlace. Si recepción la
  // reagenda o le cambia el estado a mano, ya no aplican.
  describe('indicadores de confirmación por enlace', () => {
    const SENT = new Date('2026-01-02T00:00:00.000Z');

    it('cambiar el estado limpia confirmationSentAt y callbackRequestedAt', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({
        start: at('10:00'),
        end: at('10:30'),
        confirmationSentAt: SENT,
        callbackRequestedAt: SENT,
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      const result = await uc.execute(existing.id, {
        status: AppointmentStatus.CONFIRMED,
      });

      expect(result.confirmationSentAt).toBeNull();
      expect(result.callbackRequestedAt).toBeNull();
    });

    it('reagendar también los limpia', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({
        start: at('10:00'),
        end: at('10:30'),
        confirmationSentAt: SENT,
        callbackRequestedAt: SENT,
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      const result = await uc.execute(existing.id, {
        start: at('12:00'),
        end: at('12:30'),
      });

      expect(result.confirmationSentAt).toBeNull();
      expect(result.callbackRequestedAt).toBeNull();
    });

    it('editar solo notas/motivo los conserva', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({
        start: at('10:00'),
        end: at('10:30'),
        confirmationSentAt: SENT,
        callbackRequestedAt: SENT,
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      const result = await uc.execute(existing.id, {
        notes: 'Trae radiografía',
      });

      expect(result.confirmationSentAt).toEqual(SENT);
      expect(result.callbackRequestedAt).toEqual(SENT);
    });
  });

  // DX-121: mover una cita a otra hora y/o a otro profesional («Mover a…» y el
  // arrastre de la vista Día usan este mismo PATCH).
  describe('mover a otro profesional (DX-121)', () => {
    const PROV2 = 'prov2';
    const ctx: AppointmentAuditContext = {
      tenantId: 't1',
      locationId: null,
      actor: { userId: 'u-recepcion', role: 'RECEPTION' },
      requestId: 'req-1',
      ip: '127.0.0.1',
      userAgent: 'jest',
    };

    it('mueve la cita y comprueba el solape contra el profesional NUEVO', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      repo.seed({
        patientId: 'p2',
        providerId: PROV2,
        start: at('10:00'),
        end: at('10:30'),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(
        uc.execute(existing.id, { providerId: PROV2 }),
      ).rejects.toThrow('El profesional ya tiene una cita en ese horario');

      const moved = await uc.execute(existing.id, {
        providerId: PROV2,
        start: at('11:00'),
        end: at('11:30'),
      });
      expect(moved).toMatchObject({ providerId: PROV2, start: at('11:00') });
    });

    it('404 si el profesional nuevo no es de la clínica', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(['prov1']),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );
      await expect(
        uc.execute(existing.id, { providerId: 'intruso' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('cambiar solo de profesional (misma hora) también anula el enlace de confirmación', async () => {
      const existing = fakeAppointment({
        confirmationSentAt: new Date('2026-01-02T00:00:00.000Z'),
      });
      let receivedPatch: UpdateAppointmentRepoInput | undefined;
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> => Promise.resolve(existing),
        update: (
          _id: string,
          patch: UpdateAppointmentRepoInput,
        ): Promise<Appointment> => {
          receivedPatch = patch;
          return Promise.resolve(fakeAppointment({ providerId: PROV2 }));
        },
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await uc.execute(existing.id, { providerId: PROV2 });

      expect(receivedPatch).toMatchObject({
        providerId: PROV2,
        confirmationSentAt: null,
        callbackRequestedAt: null,
        whatsappReplyAt: null,
        whatsappReplyText: null,
        revokeConfirmations: true,
      });
    });

    it('fuera del horario de la sede DE LA CITA responde 422 y no escribe', async () => {
      const existing = fakeAppointment();
      // La sede atiende solo OTRO día de la semana: ese día está cerrado.
      const otherDay = (at('12:00').getUTCDay() + 1) % 7;
      const hours: BusinessHours = {
        timezone: 'UTC',
        ranges: [{ weekday: otherDay, startMinute: 480, endMinute: 1080 }],
      };
      const asked: string[] = [];
      const schedule = {
        ...makeSchedule(),
        findByLocation: (locationId: string): Promise<BusinessHours> => {
          asked.push(locationId);
          return Promise.resolve(hours);
        },
      } as LocationScheduleRepository;
      const repo = makeRepo({
        findById: (): Promise<Appointment | null> => Promise.resolve(existing),
        update: (): Promise<Appointment> =>
          Promise.reject(new Error('update should not be called')),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        schedule,
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(
        uc.execute(existing.id, { start: at('12:00'), end: at('12:30') }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(asked).toEqual(['loc1']);
    });

    it('audita el movimiento con la hora y el profesional antes y después', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      const drafts: AuditEventDraft[] = [];
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(drafts),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await uc.execute(
        existing.id,
        { providerId: PROV2, start: at('11:00'), end: at('11:30') },
        ctx,
      );

      expect(drafts).toHaveLength(1);
      expect(drafts[0]).toMatchObject({
        tenantId: 't1',
        action: 'UPDATE',
        resourceType: 'APPOINTMENT',
        resourceId: existing.id,
        patient: { kind: 'patient', id: existing.patientId },
        actor: { kind: 'user', userId: 'u-recepcion', role: 'RECEPTION' },
        metadata: {
          reason: 'APPOINTMENT_MOVED',
          move: {
            from: {
              start: at('10:00').toISOString(),
              end: at('10:30').toISOString(),
              providerId: 'prov1',
            },
            to: {
              start: at('11:00').toISOString(),
              end: at('11:30').toISOString(),
              providerId: PROV2,
            },
          },
        },
      });
    });

    it('no audita un cambio de estado ni un movimiento rechazado', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      repo.seed({ patientId: 'p9', start: at('11:00'), end: at('11:30') });
      const drafts: AuditEventDraft[] = [];
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(drafts),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await uc.execute(
        existing.id,
        { status: AppointmentStatus.CONFIRMED },
        ctx,
      );
      await expect(
        uc.execute(existing.id, { start: at('11:00'), end: at('11:30') }, ctx),
      ).rejects.toBeInstanceOf(ConflictException);

      expect(drafts).toHaveLength(0);
    });
  });

  // DX-122: bloqueos de agenda al mover, y «Pendientes por agendar» al
  // cancelar o marcar no-show.
  describe('bloqueos y pendientes (DX-122)', () => {
    const ctx: AppointmentAuditContext = {
      tenantId: 't1',
      locationId: null,
      actor: { userId: 'u-rec', role: 'RECEPTION' },
      requestId: 'req-1',
      ip: '127.0.0.1',
      userAgent: 'jest',
    };

    function vacation(
      blocks: InMemoryScheduleBlockRepository,
      providerId = 'prov1',
    ) {
      return blocks.seed({
        providerId,
        locationId: null,
        start: at('08:00'),
        end: at('20:00'),
        allowsBooking: false,
      });
    }

    it('mover a un horario bloqueado del profesional: 409 en español y nada cambia', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({ start: at('07:00'), end: at('07:30') });
      const blocks = new InMemoryScheduleBlockRepository();
      vacation(blocks);
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(blocks),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(
        uc.execute(existing.id, { start: at('10:00'), end: at('10:30') }),
      ).rejects.toThrow(
        /La agenda del profesional está bloqueada \(Vacaciones\)/,
      );
      await expect(repo.findById(existing.id)).resolves.toMatchObject({
        start: at('07:00'),
      });
    });

    it('mover a OTRO profesional que está de vacaciones también da 409', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      const blocks = new InMemoryScheduleBlockRepository();
      vacation(blocks, 'prov2');
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(blocks),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(
        uc.execute(existing.id, { providerId: 'prov2' }),
      ).rejects.toThrow(ConflictException);
    });

    it('un bloqueo que deja agendar (almuerzo): mueve y devuelve el aviso', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      const blocks = new InMemoryScheduleBlockRepository();
      blocks.seed({
        providerId: null,
        locationId: 'loc1',
        kind: 'LUNCH',
        allowsBooking: true,
        start: at('18:00'),
        end: at('19:00'),
      });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(blocks),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      const result = await uc.execute(existing.id, {
        start: at('18:00'),
        end: at('18:30'),
      });
      expect(result.start).toEqual(at('18:00'));
      expect(result.warnings).toEqual([
        'La cita cae en un bloqueo que permite agendar: Almuerzo (14:00–15:00).',
      ]);
    });

    it('cambiar solo el estado dentro de un bloqueo no se rechaza', async () => {
      const repo = new InMemoryAppointmentRepository();
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      const blocks = new InMemoryScheduleBlockRepository();
      vacation(blocks);
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(blocks),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await expect(
        uc.execute(existing.id, { status: AppointmentStatus.CONFIRMED }),
      ).resolves.toMatchObject({ status: AppointmentStatus.CONFIRMED });
    });

    it('cancelar y luego marcar no-show deja UNA sola entrada OPEN, auditada una vez', async () => {
      const waitlist = new InMemoryWaitlistRepository();
      const repo = new InMemoryAppointmentRepository(waitlist);
      const existing = repo.seed({
        patientId: 'p9',
        start: at('10:00'),
        end: at('10:45'),
      });
      const drafts: AuditEventDraft[] = [];
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(drafts),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await uc.execute(
        existing.id,
        { status: AppointmentStatus.CANCELLED, cancellation: FOR_PATIENT },
        ctx,
      );
      await uc.execute(existing.id, { status: AppointmentStatus.NO_SHOW }, ctx);

      expect(waitlist.rows).toHaveLength(1);
      expect(waitlist.rows[0]).toMatchObject({
        status: 'OPEN',
        patientId: 'p9',
        sourceAppointmentId: existing.id,
        providerId: 'prov1',
        durationMinutes: 45,
        createdById: 'u-rec',
      });
      const created = drafts.filter((d) => d.resourceType === 'WAITLIST_ENTRY');
      expect(created).toEqual([
        expect.objectContaining({
          action: 'CREATE',
          resourceId: waitlist.rows[0].id,
          patient: { kind: 'patient', id: 'p9' },
          metadata: { reason: 'WAITLIST_FROM_APPOINTMENT' },
        }),
      ]);
    });

    it('confirmar, completar o reagendar no crean pendientes', async () => {
      const waitlist = new InMemoryWaitlistRepository();
      const repo = new InMemoryAppointmentRepository(waitlist);
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await uc.execute(existing.id, { status: AppointmentStatus.CONFIRMED });
      await uc.execute(existing.id, { start: at('11:00'), end: at('11:30') });
      await uc.execute(existing.id, { status: AppointmentStatus.COMPLETED });
      expect(waitlist.rows).toHaveLength(0);
    });
  });

  describe('reactivar una cita cancelada (DX-122, revisión H1)', () => {
    const ctx: AppointmentAuditContext = {
      tenantId: 't1',
      locationId: null,
      actor: { userId: 'u-rec', role: 'RECEPTION' },
      requestId: 'req-1',
      ip: null,
      userAgent: null,
    };

    it.each([
      AppointmentStatus.SCHEDULED,
      AppointmentStatus.CONFIRMED,
      AppointmentStatus.COMPLETED,
    ])(
      'CANCELLED → %s cierra la entrada OPEN con la propia cita y lo audita',
      async (status) => {
        const waitlist = new InMemoryWaitlistRepository();
        const repo = new InMemoryAppointmentRepository(waitlist);
        const existing = repo.seed({
          patientId: 'p9',
          start: at('10:00'),
          end: at('10:30'),
        });
        const drafts: AuditEventDraft[] = [];
        const uc = new UpdateAppointmentUseCase(
          repo,
          makeSchedule(),
          makeStaff(),
          makeAudit(drafts),
          makeBlocks(),
          makeLocations(),
          new TenantContextService(),
          inMemoryAvailability(),
        );

        await uc.execute(
          existing.id,
          { status: AppointmentStatus.CANCELLED, cancellation: FOR_PATIENT },
          ctx,
        );
        await uc.execute(existing.id, { status }, ctx);

        expect(waitlist.rows).toEqual([
          expect.objectContaining({
            status: 'SCHEDULED',
            resolvedAppointmentId: existing.id,
            resolvedById: 'u-rec',
          }),
        ]);
        expect(
          drafts
            .filter((d) => d.resourceType === 'WAITLIST_ENTRY')
            .map((d) => [d.action, d.metadata]),
        ).toEqual([
          ['CREATE', { reason: 'WAITLIST_FROM_APPOINTMENT' }],
          ['UPDATE', { reason: 'APPOINTMENT_REACTIVATED' }],
        ]);
      },
    );

    it('cancelarla otra vez tras reactivarla reabre la misma entrada y lo audita', async () => {
      const waitlist = new InMemoryWaitlistRepository();
      const repo = new InMemoryAppointmentRepository(waitlist);
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      const drafts: AuditEventDraft[] = [];
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(drafts),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await uc.execute(
        existing.id,
        { status: AppointmentStatus.CANCELLED, cancellation: FOR_PATIENT },
        ctx,
      );
      await uc.execute(
        existing.id,
        { status: AppointmentStatus.SCHEDULED },
        ctx,
      );
      await uc.execute(existing.id, { status: AppointmentStatus.NO_SHOW }, ctx);

      expect(waitlist.rows).toEqual([
        expect.objectContaining({
          status: 'OPEN',
          resolvedAppointmentId: null,
          resolvedById: null,
          resolvedAt: null,
        }),
      ]);
      expect(
        drafts
          .filter((d) => d.resourceType === 'WAITLIST_ENTRY')
          .map((d) => [d.action, d.metadata]),
      ).toEqual([
        ['CREATE', { reason: 'WAITLIST_FROM_APPOINTMENT' }],
        ['UPDATE', { reason: 'APPOINTMENT_REACTIVATED' }],
        ['UPDATE', { reason: 'WAITLIST_REOPENED' }],
      ]);
    });

    it('una entrada descartada o agendada con otra cita no se reabre', async () => {
      const waitlist = new InMemoryWaitlistRepository();
      const repo = new InMemoryAppointmentRepository(waitlist);
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await uc.execute(existing.id, {
        status: AppointmentStatus.CANCELLED,
        cancellation: FOR_PATIENT,
      });
      waitlist.markScheduled(waitlist.rows[0].id, 'otra-cita', null);
      await uc.execute(existing.id, { status: AppointmentStatus.SCHEDULED });
      await uc.execute(existing.id, {
        status: AppointmentStatus.CANCELLED,
        cancellation: FOR_PATIENT,
      });
      expect(waitlist.rows).toEqual([
        expect.objectContaining({
          status: 'SCHEDULED',
          resolvedAppointmentId: 'otra-cita',
        }),
      ]);
    });

    it('pasar de cancelada a no-show no la cierra; editar notas tampoco', async () => {
      const waitlist = new InMemoryWaitlistRepository();
      const repo = new InMemoryAppointmentRepository(waitlist);
      const existing = repo.seed({ start: at('10:00'), end: at('10:30') });
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );

      await uc.execute(existing.id, {
        status: AppointmentStatus.CANCELLED,
        cancellation: FOR_PATIENT,
      });
      await uc.execute(existing.id, { status: AppointmentStatus.NO_SHOW });
      await uc.execute(existing.id, { notes: 'llamar' });
      expect(waitlist.rows[0].status).toBe('OPEN');
    });
  });

  describe('«Adelantar si hay hueco» (DX-210)', () => {
    const ctx = (
      role: AppointmentAuditContext['actor']['role'],
    ): AppointmentAuditContext => ({
      tenantId: 't1',
      locationId: null,
      actor: { userId: 'u-1', role },
      requestId: 'req-1',
      ip: null,
      userAgent: null,
    });
    // Tres semanas después: la cita que el paciente quiere adelantar.
    const FAR = new Date(Date.now() + 21 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const far = (t: string) => new Date(`${FAR}T${t}:00.000Z`);

    function setup() {
      const repo = new InMemoryAppointmentRepository();
      const drafts: AuditEventDraft[] = [];
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(),
        makeStaff(),
        makeAudit(drafts),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );
      return { repo, drafts, uc };
    }

    it.each(['RECEPTION', 'DENTIST', 'ADMIN'] as const)(
      '%s la marca y queda auditado',
      async (role) => {
        const { repo, drafts, uc } = setup();
        const a = repo.seed({ start: far('10:00'), end: far('10:30') });
        const res = await uc.execute(a.id, { wantsEarlier: true }, ctx(role));
        expect(res.wantsEarlier).toBe(true);
        expect(drafts).toEqual([
          expect.objectContaining({
            action: 'UPDATE',
            resourceType: 'APPOINTMENT',
            resourceId: a.id,
            patient: { kind: 'patient', id: a.patientId },
            metadata: { reason: 'WANTS_EARLIER_ON' },
          }),
        ]);
      },
    );

    it('la asistente no la cambia (403) y no se escribe nada', async () => {
      const { repo, drafts, uc } = setup();
      const a = repo.seed({ start: far('10:00'), end: far('10:30') });
      await expect(
        uc.execute(a.id, { wantsEarlier: true }, ctx('ASSISTANT')),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect((await repo.findById(a.id))?.wantsEarlier).toBe(false);
      expect(drafts).toHaveLength(0);
    });

    it('quitarla audita WANTS_EARLIER_OFF; repetir el mismo valor no audita', async () => {
      const { repo, drafts, uc } = setup();
      const a = repo.seed({
        start: far('10:00'),
        end: far('10:30'),
        wantsEarlier: true,
      });
      await uc.execute(a.id, { wantsEarlier: true }, ctx('RECEPTION'));
      expect(drafts).toHaveLength(0);
      await uc.execute(a.id, { wantsEarlier: false }, ctx('RECEPTION'));
      expect(drafts.map((d) => d.metadata)).toEqual([
        { reason: 'WANTS_EARLIER_OFF' },
      ]);
    });

    it('mover al hueco: la cita va al hueco (misma duración), pierde la marca y se audita el movimiento', async () => {
      const { repo, drafts, uc } = setup();
      const a = repo.seed({
        start: far('10:00'),
        end: far('10:30'),
        wantsEarlier: true,
      });
      const res = await uc.moveToOpening(
        a.id,
        { start: at('15:00'), providerId: 'prov2' },
        ctx('RECEPTION'),
      );
      expect(res).toMatchObject({
        start: at('15:00'),
        end: at('15:30'),
        providerId: 'prov2',
        wantsEarlier: false,
      });
      expect(drafts.map((d) => d.metadata.reason)).toEqual([
        'APPOINTMENT_MOVED',
      ]);
      // DX-436-bis: el movimiento lleva su origen para «Huecos recuperados».
      expect(drafts[0].metadata.move?.via).toBe('OPENING');
    });

    it('DX-575: el paciente mueve su cita: mismo profesional y duración, auditado sin usuario', async () => {
      const { repo, drafts, uc } = setup();
      const a = repo.seed({ start: far('10:00'), end: far('10:30') });
      const res = await uc.moveByPatient(
        a.id,
        { start: at('15:00') },
        { origin: 'ASSISTANT', request: null },
      );
      expect(res).toMatchObject({
        start: at('15:00'),
        end: at('15:30'),
        providerId: a.providerId,
      });
      expect(drafts).toHaveLength(1);
      expect(drafts[0]).toMatchObject({
        actor: { kind: 'patient' },
        metadata: { origin: 'ASSISTANT', reason: 'APPOINTMENT_MOVED' },
      });
      expect(drafts[0].metadata.move?.via).toBeUndefined();
    });

    it('DX-575: el paciente no mueve una cita cancelada, en curso ni inexistente', async () => {
      const { repo, drafts, uc } = setup();
      const by = { origin: 'ASSISTANT' as const, request: null };
      for (const status of [
        AppointmentStatus.CANCELLED,
        AppointmentStatus.ARRIVED,
        AppointmentStatus.COMPLETED,
      ]) {
        const a = repo.seed({ start: far('10:00'), end: far('10:30'), status });
        await expect(
          uc.moveByPatient(a.id, { start: at('15:00') }, by),
        ).rejects.toBeInstanceOf(ConflictException);
      }
      await expect(
        uc.moveByPatient('no-existe', { start: at('15:00') }, by),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(drafts).toEqual([]);
    });

    it('DX-436-bis: un reagendado normal no lleva `via` (no cuenta «por la lista»)', async () => {
      const { repo, drafts, uc } = setup();
      const a = repo.seed({ start: far('10:00'), end: far('10:30') });
      await uc.execute(
        a.id,
        { start: at('15:00'), end: at('15:30') },
        ctx('RECEPTION'),
      );
      expect(drafts.map((d) => d.metadata.reason)).toEqual([
        'APPOINTMENT_MOVED',
      ]);
      expect(drafts[0].metadata.move).toBeDefined();
      expect(drafts[0].metadata.move?.via).toBeUndefined();
    });

    it('mover al hueco una cita sin la marca (o cancelada) da 409 en español', async () => {
      const { repo, uc } = setup();
      const plain = repo.seed({ start: far('10:00'), end: far('10:30') });
      const cancelled = repo.seed({
        start: far('11:00'),
        end: far('11:30'),
        wantsEarlier: true,
        status: AppointmentStatus.CANCELLED,
      });
      for (const id of [plain.id, cancelled.id]) {
        await expect(
          uc.moveToOpening(id, { start: at('15:00') }, ctx('RECEPTION')),
        ).rejects.toThrow(/ya no está para adelantar/);
      }
    });

    it('«Adelantar» solo a un hueco ANTERIOR a la cita: uno igual o posterior da 409 y la cita no cambia', async () => {
      const { repo, uc } = setup();
      const a = repo.seed({
        start: at('15:00'),
        end: at('15:30'),
        wantsEarlier: true,
      });
      for (const start of [at('15:00'), far('10:00')]) {
        await expect(
          uc.moveToOpening(a.id, { start }, ctx('RECEPTION')),
        ).rejects.toThrow(
          new ConflictException(
            'El hueco tiene que ser anterior a la cita: «Adelantar si hay hueco» no la retrasa.',
          ),
        );
      }
      expect(await repo.findById(a.id)).toMatchObject({
        start: at('15:00'),
        wantsEarlier: true,
      });
    });

    it('mover al hueco respeta el anti-solape: si otro ya lo ocupó, 409 y la cita conserva su hora y su marca', async () => {
      const { repo, uc } = setup();
      repo.seed({ patientId: 'p9', start: at('15:00'), end: at('15:30') });
      const a = repo.seed({
        start: far('10:00'),
        end: far('10:30'),
        wantsEarlier: true,
      });
      await expect(
        uc.moveToOpening(a.id, { start: at('15:00') }, ctx('RECEPTION')),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await repo.findById(a.id)).toMatchObject({
        start: far('10:00'),
        wantsEarlier: true,
      });
    });

    it('mover al hueco fuera del horario de la sede: 422', async () => {
      const repo = new InMemoryAppointmentRepository();
      const a = repo.seed({
        start: far('10:00'),
        end: far('10:30'),
        wantsEarlier: true,
      });
      // Abre solo de 08:00 a 09:00 UTC todos los días: las 15:00 quedan fuera.
      const hours: BusinessHours = {
        timezone: 'UTC',
        ranges: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
          weekday,
          startMinute: 480,
          endMinute: 540,
        })),
      };
      const uc = new UpdateAppointmentUseCase(
        repo,
        makeSchedule(hours),
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
      );
      await expect(
        uc.moveToOpening(a.id, { start: at('15:00') }, ctx('RECEPTION')),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });

    it('DX-354: el mensaje del horario sale en 12 h con una sede h12 y en 24 h con una h23', async () => {
      const hours: BusinessHours = {
        timezone: 'UTC',
        ranges: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
          weekday,
          startMinute: 480,
          endMinute: 540,
        })),
      };
      const messageWith = async (hourCycle: string, locale: string) => {
        const repo = new InMemoryAppointmentRepository();
        const a = repo.seed({
          start: far('10:00'),
          end: far('10:30'),
          wantsEarlier: true,
        });
        const uc = new UpdateAppointmentUseCase(
          repo,
          makeSchedule(hours, { locale, hourCycle }),
          makeStaff(),
          makeAudit(),
          makeBlocks(),
          makeLocations(),
          new TenantContextService(),
          inMemoryAvailability(),
        );
        return uc
          .moveToOpening(a.id, { start: at('15:00') }, ctx('RECEPTION'))
          .then(
            () => '',
            (error: Error) => error.message,
          );
      };
      expect(await messageWith('h12', 'en-US')).toMatch(
        /\(\p{L}+: 8:00 a\. m\.–9:00 a\. m\.\)/u,
      );
      expect(await messageWith('h23', 'de-DE')).toMatch(
        /\(\p{L}+: 08:00–09:00\)/u,
      );
    });
  });
});

// DX-089 / DX-121d.
describe('UpdateAppointmentUseCase · sedes permitidas y profesional ↔ sede', () => {
  const tenantContext = new TenantContextService();
  const uc = (staff: StaffRepository = makeStaff()) =>
    new UpdateAppointmentUseCase(
      makeRepo({
        findById: (): Promise<Appointment | null> =>
          Promise.resolve(fakeAppointment()),
        update: (): Promise<Appointment> => Promise.resolve(fakeAppointment()),
      }),
      makeSchedule(),
      staff,
      makeAudit(),
      makeBlocks(),
      makeLocations(),
      tenantContext,
      inMemoryAvailability(),
    );

  it('una cita de una sede no permitida es 403 (no 404)', async () => {
    await expect(
      tenantContext.run(
        't1',
        undefined,
        () => uc().execute('a1', { notes: 'x' }),
        ['loc2'],
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('DX-161: pasar la cita a recepción o asistencia es 400', async () => {
    const staff = {
      findById: (userId: string): Promise<never> =>
        Promise.resolve({
          userId,
          role: 'ASSISTANT',
          locationIds: null,
        }) as Promise<never>,
    } as unknown as StaffRepository;
    await expect(
      uc(staff).execute('a1', { providerId: 'prov2' }),
    ).rejects.toThrow(NOT_ATTENDING_MESSAGE);
  });

  it('pasar la cita a un profesional que no atiende en su sede es 400', async () => {
    const staff = {
      findById: (userId: string): Promise<never> =>
        Promise.resolve({
          userId,
          role: 'DENTIST',
          locationIds: ['loc2'],
        }) as Promise<never>,
    } as unknown as StaffRepository;
    await expect(
      uc(staff).execute('a1', { providerId: 'prov2' }),
    ).rejects.toThrow(PROVIDER_NOT_AT_LOCATION_MESSAGE);
  });
});

describe('UpdateAppointmentUseCase · ítems del plan de una cita cerrada (DX-271)', () => {
  const useCase = (
    existing: Appointment,
    calls: UpdateAppointmentRepoInput[],
  ) =>
    new UpdateAppointmentUseCase(
      makeRepo({
        findById: () => Promise.resolve(existing),
        update: (_id, patch) => {
          calls.push(patch);
          return Promise.resolve({ ...existing, ...patch } as Appointment);
        },
      }),
      makeSchedule(),
      makeStaff(),
      makeAudit(),
      makeBlocks(),
      makeLocations(),
      new TenantContextService(),
      inMemoryAvailability(),
    );
  const past = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

  const PASSED = 'Esta cita ya pasó: sus tratamientos no se cambian.';
  it.each([
    [fakeAppointment({ status: AppointmentStatus.COMPLETED }), PASSED],
    [
      fakeAppointment({ status: AppointmentStatus.NO_SHOW }),
      'Esta cita está marcada como «no asistió»: sus tratamientos no se cambian.',
    ],
    [
      fakeAppointment({ status: AppointmentStatus.CANCELLED }),
      'Esta cita está cancelada: sus tratamientos no se cambian.',
    ],
    [
      fakeAppointment({ status: AppointmentStatus.CANCELLED, start: past }),
      PASSED,
    ],
    [
      fakeAppointment({ start: past, end: new Date(past.getTime() + 1800000) }),
      PASSED,
    ],
  ])(
    'planItemIds en una cita cerrada o pasada → 409 sin escribir (%#)',
    async (existing, message) => {
      const calls: UpdateAppointmentRepoInput[] = [];
      await expect(
        useCase(existing, calls).execute(existing.id, {
          planItemIds: [],
          notes: 'x',
        }),
      ).rejects.toThrow(new ConflictException(message));
      expect(calls).toHaveLength(0);
    },
  );

  it('reactivar una cita cancelada futura y cambiar sus ítems a la vez sí se puede', async () => {
    const existing = fakeAppointment({ status: AppointmentStatus.CANCELLED });
    const calls: UpdateAppointmentRepoInput[] = [];
    await useCase(existing, calls).execute(existing.id, {
      status: AppointmentStatus.SCHEDULED,
      planItemIds: [],
    });
    expect(calls).toHaveLength(1);
  });

  it('una cita futura o en la clínica admite planItemIds', async () => {
    for (const existing of [
      fakeAppointment(),
      fakeAppointment({
        status: AppointmentStatus.IN_CHAIR,
        start: past,
        end: new Date(past.getTime() + 1800000),
      }),
    ]) {
      const calls: UpdateAppointmentRepoInput[] = [];
      await useCase(existing, calls).execute(existing.id, { planItemIds: [] });
      expect(calls).toHaveLength(1);
    }
  });
});

/**
 * DX-069: el horario de la SEDE al reagendar. Una semana lun–vie 9–13 en la
 * zona IANA de la sede, un día FIJO (lunes) y el reloj del caso de uso
 * inyectado antes de él: nada depende de la hora a la que corra la suite.
 */
describe('UpdateAppointmentUseCase · horario de la sede al reagendar (DX-069)', () => {
  const MX = 'America/Mexico_City';
  const TOKYO = 'Asia/Tokyo';
  // Lunes 3 de junio de 2030 (se comprueba abajo) y el reloj una semana antes.
  const MONDAY = '2030-06-03';
  const SUNDAY = addCivilDays(MONDAY, -1);
  const clock = () => new Date('2030-05-27T12:00:00.000Z');
  const weekdays9to13 = (timezone: string): BusinessHours => ({
    timezone,
    ranges: [1, 2, 3, 4, 5].map((weekday) => ({
      weekday,
      startMinute: 9 * 60,
      endMinute: 13 * 60,
    })),
  });
  /** Instante de las `hh:00` de pared del día `day` en `zone`. */
  const wall = (day: string, hour: number, zone: string) =>
    zonedWallTime(day, hour * 60, zone);
  const slot = (day: string, hour: number, zone: string) => ({
    start: wall(day, hour, zone),
    end: new Date(wall(day, hour, zone).getTime() + 30 * 60_000),
  });
  const ctx = (): AppointmentAuditContext => ({
    tenantId: 't1',
    locationId: null,
    actor: { userId: 'u-1', role: 'RECEPTION' },
    requestId: 'req-1',
    ip: null,
    userAgent: null,
  });

  /** Horario por sede, anotando qué sede se consultó y con qué formato. */
  function scheduleBySede(bySede: Record<string, BusinessHours | null>) {
    const asked: string[] = [];
    const formatAsked: (string | undefined)[] = [];
    const schedule: LocationScheduleRepository = {
      ...makeSchedule(),
      findByLocation: (locationId: string) => {
        asked.push(locationId);
        return Promise.resolve(bySede[locationId] ?? null);
      },
      formatSourceOf: (locationId?: string) => {
        formatAsked.push(locationId);
        return Promise.resolve({
          id: locationId ?? 'sin-sede',
          locale: 'de-DE',
          hourCycle: 'h23',
        });
      },
    };
    return { schedule, asked, formatAsked };
  }

  function setup(
    bySede: Record<string, BusinessHours | null>,
    existing: Appointment = fakeAppointment({
      locationId: 'sede-mx',
      ...slot(MONDAY, 11, MX),
    }),
    repoOverrides: RepoOverrides = {},
  ) {
    const writes: UpdateAppointmentRepoInput[] = [];
    const repo = makeRepo({
      findById: (id: string) =>
        Promise.resolve(id === existing.id ? existing : null),
      update: (_id, patch) => {
        writes.push(patch);
        return Promise.resolve({ ...existing, ...patch } as Appointment);
      },
      ...repoOverrides,
    });
    const { schedule, asked, formatAsked } = scheduleBySede(bySede);
    const tenantContext = new TenantContextService();
    const uc = new UpdateAppointmentUseCase(
      repo,
      schedule,
      makeStaff(),
      makeAudit(),
      makeBlocks(),
      makeLocations(),
      tenantContext,
      inMemoryAvailability(),
      clock,
    );
    return { uc, writes, asked, formatAsked, existing, tenantContext };
  }

  it('el día del fixture es lunes y el anterior domingo', () => {
    expect(civilWeekday(MONDAY)).toBe(1);
    expect(civilWeekday(SUNDAY)).toBe(0);
  });

  it('reagendar dentro del horario (lunes 10:00 en la zona de la sede) escribe la nueva hora', async () => {
    const { uc, writes } = setup({ 'sede-mx': weekdays9to13(MX) });
    const target = slot(MONDAY, 10, MX);
    await uc.execute('a1', target);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject(target);
  });

  it('terminar justo al cierre (12:30–13:00) cabe: el tramo es medio abierto', async () => {
    const { uc, writes } = setup({ 'sede-mx': weekdays9to13(MX) });
    await uc.execute('a1', slot(MONDAY, 12.5, MX));
    expect(writes).toHaveLength(1);
  });

  it.each([
    ['08:00', 8],
    ['14:00', 14],
    ['12:45 (no cabe entera)', 12.75],
  ])(
    'reagendar fuera del horario (lunes %s) es 422 con el horario del día y no escribe',
    async (_label, hour) => {
      const { uc, writes } = setup({ 'sede-mx': weekdays9to13(MX) });
      const error = await uc.execute('a1', slot(MONDAY, hour, MX)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(UnprocessableEntityException);
      expect((error as Error).message).toBe(
        'Fuera del horario de atención (lunes: 09:00–13:00)',
      );
      expect(writes).toHaveLength(0);
    },
  );

  it('reagendar a un domingo (día cerrado) es 422 «no atiende los domingos» sin pedir el formato', async () => {
    const { uc, writes, formatAsked } = setup({
      'sede-mx': weekdays9to13(MX),
    });
    await expect(uc.execute('a1', slot(SUNDAY, 10, MX))).rejects.toThrow(
      new UnprocessableEntityException('La sede no atiende los domingos'),
    );
    expect(writes).toHaveLength(0);
    // DX-354: un día cerrado no necesita el reloj de la sede.
    expect(formatAsked).toEqual(['sede-mx']);
  });

  it('una sede sin horario (null) o con la semana vacía no restringe', async () => {
    for (const hours of [null, { timezone: MX, ranges: [] }]) {
      const { uc, writes } = setup({ 'sede-mx': hours });
      await uc.execute('a1', slot(SUNDAY, 3, MX));
      expect(writes).toHaveLength(1);
    }
  });

  it('cambiar solo el profesional también pasa por el horario de la sede', async () => {
    const existing = fakeAppointment({
      locationId: 'sede-mx',
      ...slot(MONDAY, 14, MX),
    });
    const { uc, writes } = setup({ 'sede-mx': weekdays9to13(MX) }, existing);
    await expect(
      uc.execute('a1', { providerId: 'prov2' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(writes).toHaveLength(0);
  });

  it('editar notas de una cita que quedó fuera de horario no mira el horario', async () => {
    const existing = fakeAppointment({
      locationId: 'sede-mx',
      ...slot(MONDAY, 14, MX),
    });
    const { uc, writes, asked } = setup(
      { 'sede-mx': weekdays9to13(MX) },
      existing,
    );
    await uc.execute('a1', { notes: 'Trae la radiografía' });
    expect(writes).toHaveLength(1);
    expect(asked).toEqual([]);
  });

  // BE-003 (DX-056): el horario que manda es el de la sede DE LA CITA, no el
  // de la sede en contexto (cabecera X-Location-Id). Las dos sedes abren
  // 9–13 en su zona; las 10:00 de México son la 01:00 del martes en Tokio.
  describe('BE-003: el horario consultado es el de la sede de la cita', () => {
    const bySede = {
      'sede-mx': weekdays9to13(MX),
      'sede-tokio': weekdays9to13(TOKYO),
    };
    const tokyoAppointment = fakeAppointment({
      locationId: 'sede-tokio',
      ...slot(MONDAY, 11, TOKYO),
    });

    it('con la sede de México en contexto, mover la cita de Tokio a las 10:00 de México es 422 con el horario de Tokio', async () => {
      const { uc, writes, asked, formatAsked, tenantContext } = setup(
        bySede,
        tokyoAppointment,
      );
      const error = await tenantContext
        .run('t1', 'sede-mx', () => uc.execute('a1', slot(MONDAY, 10, MX)))
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(UnprocessableEntityException);
      // 10:00 en México (UTC−6) = 01:00 del martes en Tokio (UTC+9).
      expect((error as Error).message).toBe(
        'Fuera del horario de atención (martes: 09:00–13:00)',
      );
      expect(asked).toEqual(['sede-tokio']);
      expect(formatAsked).toEqual(['sede-tokio']);
      expect(writes).toHaveLength(0);
    });

    it('con la sede de México en contexto, mover la cita de Tokio a las 10:00 de Tokio se guarda', async () => {
      const { uc, writes, asked, tenantContext } = setup(
        bySede,
        tokyoAppointment,
      );
      await tenantContext.run('t1', 'sede-mx', () =>
        uc.execute('a1', slot(MONDAY, 10, TOKYO)),
      );
      expect(writes).toHaveLength(1);
      expect(asked).toEqual(['sede-tokio']);
    });
  });

  it('mover al hueco («Ocupar este hueco») a un domingo es 422 con el horario de la sede de la cita', async () => {
    const existing = fakeAppointment({
      locationId: 'sede-mx',
      wantsEarlier: true,
      ...slot(MONDAY, 11, MX),
    });
    const { uc, asked } = setup({ 'sede-mx': weekdays9to13(MX) }, existing);
    await expect(
      uc.moveToOpening('a1', { start: wall(SUNDAY, 10, MX) }, ctx()),
    ).rejects.toThrow('La sede no atiende los domingos');
    expect(asked).toEqual(['sede-mx']);
  });

  // DX-562 (D6): mover «esta y las siguientes» de una serie.
  describe('serie: checkSeriesMove, planSeriesMove y planSeriesCancellation', () => {
    it('checkSeriesMove anota el horario de la sede (BUSINESS_HOURS) y sigue; ignora el solape con las citas que se mueven a la vez', async () => {
      const sibling = fakeAppointment({ id: 'a2', ...slot(MONDAY, 14, MX) });
      const stranger = fakeAppointment({ id: 'a9', ...slot(MONDAY, 14, MX) });
      let overlapping: Appointment[] = [sibling];
      const { uc, existing } = setup(
        { 'sede-mx': weekdays9to13(MX) },
        undefined,
        {
          findOverlapping: () => Promise.resolve(overlapping),
          findOverlappingForPatient: () => Promise.resolve(overlapping),
        },
      );
      const failures: { step: string; status: number }[] = [];
      const collect = (f: { step: string; error: { getStatus(): number } }) =>
        failures.push({ step: f.step, status: f.error.getStatus() });

      const warnings = await uc.checkSeriesMove(
        existing,
        slot(MONDAY, 14, MX),
        ['a1', 'a2'],
        ctx(),
        collect,
      );
      expect(failures).toEqual([{ step: 'BUSINESS_HOURS', status: 422 }]);
      expect(warnings).toMatchObject({ warnings: [], warningCodes: [] });

      // Una cita AJENA a la serie en esa hora sí cuenta como solape.
      overlapping = [stranger];
      failures.length = 0;
      await uc.checkSeriesMove(
        existing,
        slot(MONDAY, 10, MX),
        ['a1', 'a2'],
        ctx(),
        collect,
      );
      expect(failures.map((f) => f.step)).not.toContain('BUSINESS_HOURS');
      expect(failures.length).toBeGreaterThan(0);
      expect(failures.every((f) => f.status === 409)).toBe(true);
    });

    it('checkSeriesMove con sillón: lo carga en la sede de la cita y comprueba que esté libre sin contar la serie', async () => {
      const existing = fakeAppointment({
        locationId: 'sede-mx',
        chairId: 'sillon-1',
        ...slot(MONDAY, 11, MX),
      });
      const calls: unknown[] = [];
      const chairs = {
        load: (id: string, opts: unknown) => {
          calls.push(['load', id, opts]);
          return Promise.resolve({ id });
        },
        assertFree: (chair: unknown, range: unknown, opts: unknown) => {
          calls.push(['assertFree', chair, range, opts]);
          return Promise.resolve();
        },
      } as unknown as ChairAssignmentService;
      const { schedule } = scheduleBySede({ 'sede-mx': weekdays9to13(MX) });
      const uc = new UpdateAppointmentUseCase(
        makeRepo({ findById: () => Promise.resolve(existing) }),
        schedule,
        makeStaff(),
        makeAudit(),
        makeBlocks(),
        makeLocations(),
        new TenantContextService(),
        inMemoryAvailability(),
        clock,
        chairs,
      );
      const target = slot(MONDAY, 10, MX);
      await uc.checkSeriesMove(existing, target, ['a1', 'a2'], ctx(), () => {
        throw new Error('no debería fallar ninguna regla');
      });
      expect(calls).toEqual([
        ['load', 'sillon-1', { locationId: 'sede-mx', requireActive: true }],
        [
          'assertFree',
          { id: 'sillon-1' },
          {
            locationId: 'sede-mx',
            ...target,
            excludeId: 'a1',
            alsoExcludeIds: ['a1', 'a2'],
          },
          { moving: true },
        ],
      ]);
    });

    it('checkSeriesMove con sillón y sin ChairAssignmentService configurado falla en voz alta', async () => {
      const existing = fakeAppointment({
        locationId: 'sede-mx',
        chairId: 'sillon-1',
        ...slot(MONDAY, 11, MX),
      });
      const { uc } = setup({ 'sede-mx': weekdays9to13(MX) }, existing);
      await expect(
        uc.checkSeriesMove(
          existing,
          slot(MONDAY, 10, MX),
          ['a1'],
          ctx(),
          () => undefined,
        ),
      ).rejects.toThrow('ChairAssignmentService no está configurado');
    });

    it('planSeriesMove: la nueva hora condicionada al estado leído, sin confirmación y sin sobrecupo', () => {
      const { uc } = setup({});
      const target = slot(MONDAY, 10, MX);
      const audit = ctx();
      expect(
        uc.planSeriesMove(fakeAppointment({ overbooked: true }), target, audit),
      ).toEqual({
        ...target,
        expectStatus: AppointmentStatus.SCHEDULED,
        confirmationSentAt: null,
        callbackRequestedAt: null,
        whatsappReplyAt: null,
        whatsappReplyText: null,
        revokeConfirmations: true,
        overbooked: false,
        audit,
      });
      expect(
        uc.planSeriesMove(fakeAppointment(), target, audit),
      ).not.toHaveProperty('overbooked');
    });

    it('planSeriesCancellation: cancela con origen y motivo y limpia la confirmación; sin motivo es 400', async () => {
      const { uc, existing } = setup({});
      const audit = ctx();
      const patch = await uc.planSeriesCancellation(
        existing,
        { byKind: 'STAFF_FOR_PATIENT', reasonCode: 'ILLNESS' },
        audit,
      );
      expect(patch).toMatchObject({
        status: AppointmentStatus.CANCELLED,
        confirmationSentAt: null,
        callbackRequestedAt: null,
        whatsappReplyAt: null,
        whatsappReplyText: null,
        audit,
        cancel: { byKind: 'STAFF_FOR_PATIENT', reasonCode: 'ILLNESS' },
      });
      await expect(
        uc.planSeriesCancellation(
          existing,
          { byKind: 'STAFF_FOR_PATIENT' },
          audit,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // Carreras que la BD cierra al escribir (las comprueban los e2e; aquí el
  // mapeo del error a su 409).
  describe('carreras al escribir', () => {
    const providerExclusion = () =>
      new Prisma.PrismaClientUnknownRequestError(
        'ERROR: conflicting key value violates exclusion constraint "appointments_no_overlap_per_provider" (23P01)',
        { clientVersion: 'test' },
      );

    it('un bloqueo creado a la vez que se reagenda es 409 «se bloqueó ese horario»', async () => {
      const { uc } = setup({}, undefined, {
        update: () => Promise.reject(new ScheduleBlockedRaceError()),
      });
      await expect(uc.execute('a1', slot(MONDAY, 10, MX))).rejects.toThrow(
        new ConflictException(SCHEDULE_BLOCKED_RACE_MESSAGE),
      );
    });

    it('reactivar un sobrecupo cuyo hueco ocupó otra cita a la vez: 409 OVERBOOK_SLOT_TAKEN', async () => {
      const existing = fakeAppointment({
        status: AppointmentStatus.CANCELLED,
        overbooked: true,
        ...slot(MONDAY, 11, MX),
      });
      const { uc } = setup({}, existing, {
        update: () => Promise.reject(providerExclusion()),
      });
      const error = await uc
        .execute('a1', { status: AppointmentStatus.SCHEDULED })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'OVERBOOK_SLOT_TAKEN',
        canKeepOverbooked: true,
      });
    });

    it('deshacer la llegada de un sobrecupo cuyo hueco se ocupó a la vez: 409 OVERBOOK_SLOT_TAKEN; otro error se propaga', async () => {
      const existing = fakeAppointment({
        status: AppointmentStatus.ARRIVED,
        overbooked: true,
        ...slot(MONDAY, 11, MX),
      });
      let failure: Error = providerExclusion();
      const { uc } = setup({}, existing, {
        undoArrival: () => Promise.reject(failure),
      });
      const error = await uc.undoArrival('a1', ctx()).then(
        () => null,
        (e: unknown) => e,
      );
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'OVERBOOK_SLOT_TAKEN',
      });
      failure = new Error('la BD se cayó');
      await expect(uc.undoArrival('a1', ctx())).rejects.toThrow(
        'la BD se cayó',
      );
    });
  });
});
