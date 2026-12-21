import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AppointmentStatus } from '@prisma/client';
import { civilDateIn } from '../../../../shared/time/civil-day';
import { requireLocationTimeZone } from '../../../../shared/locations/location-time-zone';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { APPOINTMENT_TYPE_REPOSITORY } from '../../../appointment-types/domain/ports/appointment-type-repository.port';
import type { AppointmentTypeRepository } from '../../../appointment-types/domain/ports/appointment-type-repository.port';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import type { ChairSummary } from '../../../chairs/domain/entities/chair.entity';
import { LOCATION_REPOSITORY } from '../../../locations/domain/ports/location-repository.port';
import type { LocationRepository } from '../../../locations/domain/ports/location-repository.port';
import { PATIENT_REPOSITORY } from '../../../patients/domain/ports/patient-repository.port';
import type { PatientRepository } from '../../../patients/domain/ports/patient-repository.port';
import type {
  Appointment,
  AppointmentWarningCode,
} from '../../domain/entities/appointment.entity';
import {
  FAMILY_BLOCK_MAX,
  FAMILY_BLOCK_MIN,
  findFamilyBlockOpenings,
  type FamilyBlockOption,
} from '../../domain/family-block-openings';
import { APPOINTMENT_REPOSITORY } from '../../domain/ports/appointment-repository.port';
import type { AppointmentRepository } from '../../domain/ports/appointment-repository.port';
import { SeriesSlotWriteError } from '../../domain/ports/appointment-series-repository.port';
import {
  FAMILY_BLOCK_REPOSITORY,
  FamilyBlockFullError,
  FamilyBlockStaleError,
  type FamilyBlockRepository,
  type FamilyBlockSlotInput,
  type FamilyMember,
} from '../../domain/ports/family-block-repository.port';
import type { Warnings } from '../appointment-warnings';
import { ChairAssignmentService } from '../chair-assignment';
import {
  FAMILY_BLOCK_MESSAGES,
  familyBlockConflict,
  familyBlockStale,
  type FamilyBlockConflict,
  type FamilyBlockConflictCode,
  type FamilyBlockConflictReason,
} from '../family-block-conflicts';
import { reasonFromFailure } from '../series-conflicts';
import { slotRaceReason } from '../slot-race-reason';
import {
  APPOINTMENT_TYPE_UNAVAILABLE_MESSAGE,
  CreateAppointmentUseCase,
} from './create-appointment.use-case';
import { FindOpeningsUseCase, type OpeningsView } from './find-openings.use-case';
import { isDeadlockError } from './appointment-series.use-case';

export interface FamilyBlockMemberInput {
  patientId: string;
  appointmentTypeId: string;
}

export interface SearchFamilyBlockInput {
  anchorAppointmentId?: string;
  members: FamilyBlockMemberInput[];
  providerIds: string[];
  chairIds?: string[];
  from: string;
  to: string;
}

export interface FamilyBlockOptionView {
  start: Date;
  end: Date;
  adjacent: boolean;
  slots: {
    patientId: string;
    providerId: string;
    chair: ChairSummary | null;
    start: Date;
    end: Date;
  }[];
}

export interface FamilyBlockSearchView {
  timeZone: string;
  consecutive: FamilyBlockOptionView[];
  parallel: FamilyBlockOptionView[];
  truncated: boolean;
  defaultHours: boolean;
  holidays: OpeningsView['holidays'];
}

export interface ConfirmFamilyBlockInput {
  anchorAppointmentId?: string;
  members: (FamilyBlockMemberInput & {
    providerId: string;
    chairId?: string;
    start: Date;
    reason?: string;
  })[];
}

export type FamilyBlockAppointment = Appointment & {
  warnings: string[];
  warningCodes: AppointmentWarningCode[];
};

export interface CreatedFamilyBlock {
  familyBlockId: string;
  appointments: FamilyBlockAppointment[];
}

const PENDING: readonly AppointmentStatus[] = [
  AppointmentStatus.SCHEDULED,
  AppointmentStatus.CONFIRMED,
];

interface PlannedSlot extends FamilyBlockSlotInput {
  reasons: FamilyBlockConflictReason[];
  warnings: Warnings;
}

const overlap = (
  a: { start: Date; end: Date },
  b: { start: Date; end: Date },
) => a.start < b.end && b.start < a.end;

/**
 * DX-563: citas del grupo familiar en un paso. No tiene reglas propias de
 * agenda: los huecos son los de «Buscar hueco» y cada cita pasa las MISMAS
 * comprobaciones que una suelta; aquí solo se combinan y se escriben juntas.
 */
@Injectable()
export class FamilyBlockUseCase {
  constructor(
    @Inject(FAMILY_BLOCK_REPOSITORY)
    private readonly blocks: FamilyBlockRepository,
    @Inject(APPOINTMENT_REPOSITORY)
    private readonly appointments: AppointmentRepository,
    @Inject(PATIENT_REPOSITORY)
    private readonly patients: PatientRepository,
    @Inject(APPOINTMENT_TYPE_REPOSITORY)
    private readonly types: AppointmentTypeRepository,
    @Inject(LOCATION_REPOSITORY)
    private readonly locations: LocationRepository,
    private readonly openings: FindOpeningsUseCase,
    private readonly createAppointment: CreateAppointmentUseCase,
    private readonly chairs: ChairAssignmentService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /** «Agendar también a…»: el grupo familiar del paciente, sin él. */
  async members(patientId: string): Promise<FamilyMember[]> {
    if (!(await this.patients.findById(patientId))) {
      throw new NotFoundException('Paciente no encontrado');
    }
    return this.blocks.members(patientId, new Date());
  }

  async search(input: SearchFamilyBlockInput): Promise<FamilyBlockSearchView> {
    const anchor = await this.anchorOf(input.anchorAppointmentId);
    await this.assertFamily(input.members, anchor);
    const locationId =
      anchor?.locationId ?? (await this.appointments.resolveWriteLocationId());
    const durations: number[] = [];
    for (const member of input.members) {
      const type = await this.types.findById(member.appointmentTypeId);
      if (!type || !type.active) {
        throw new BadRequestException(APPOINTMENT_TYPE_UNAVAILABLE_MESSAGE);
      }
      durations.push(type.durationMinutes);
    }

    const providerIds = [...new Set(input.providerIds)];
    const gaps: OpeningsView['openings'][][] = [];
    let view: OpeningsView | null = null;
    let truncated = false;
    // En serie a propósito: cada búsqueda abre varias transacciones y en
    // paralelo una sola petición agotaría el pool.
    for (const [i, member] of input.members.entries()) {
      const perProvider: OpeningsView['openings'][] = [];
      for (const providerId of providerIds) {
        view = await this.openings.execute({
          providerId,
          locationId,
          from: input.from,
          to: input.to,
          durationMinutes: durations[i],
          patientId: member.patientId,
          appointmentTypeId: member.appointmentTypeId,
        });
        truncated ||= view.truncated;
        perProvider.push(view.openings);
      }
      gaps.push(perProvider);
    }

    const chairs = await this.chairsWithBusy(input.chairIds, locationId, gaps);
    const found = findFamilyBlockOpenings({
      members: durations.map((durationMinutes) => ({ durationMinutes })),
      providerIds,
      gaps,
      chairs: chairs?.map((c) => ({ id: c.chair.id, busy: c.busy })) ?? null,
      ...(anchor ? { anchor: { start: anchor.start, end: anchor.end } } : {}),
    });
    const chairById = new Map(chairs?.map((c) => [c.chair.id, c.chair]));
    const present = (option: FamilyBlockOption): FamilyBlockOptionView => ({
      start: option.start,
      end: option.end,
      adjacent: option.adjacent,
      slots: option.slots.map((slot) => ({
        patientId: input.members[slot.member].patientId,
        providerId: slot.providerId,
        chair: slot.chairId ? (chairById.get(slot.chairId) ?? null) : null,
        start: slot.start,
        end: slot.end,
      })),
    });
    return {
      timeZone: view!.timeZone,
      consecutive: found.consecutive.map(present),
      parallel: found.parallel.map(present),
      truncated: truncated || found.truncated,
      defaultHours: view!.defaultHours,
      holidays: view!.holidays,
    };
  }

  async confirm(
    input: ConfirmFamilyBlockInput,
    ctx: AuditRequestContext,
  ): Promise<CreatedFamilyBlock> {
    const anchor = await this.anchorOf(input.anchorAppointmentId);
    await this.assertFamily(input.members, anchor);
    const locationId =
      anchor?.locationId ?? (await this.appointments.resolveWriteLocationId());
    const location = await this.locations.findById(locationId);
    if (!location) throw new NotFoundException('Sede no encontrada');
    const timeZone = requireLocationTimeZone(location);
    const days = new Set(
      [...input.members, ...(anchor ? [anchor] : [])].map((m) =>
        civilDateIn(m.start, timeZone),
      ),
    );
    if (days.size > 1) {
      throw new BadRequestException(FAMILY_BLOCK_MESSAGES.sameDay);
    }

    const planned: PlannedSlot[] = [];
    for (const member of input.members) {
      const context = await this.createAppointment.prepareSeries({
        ...member,
        locationId,
        createdById: ctx.actor.userId,
        actorRole: ctx.actor.role,
      });
      const slot = {
        start: member.start,
        end: new Date(member.start.getTime() + context.durationMs),
      };
      const checked = await this.createAppointment.checkSeriesSlot(
        context,
        slot,
      );
      planned.push({
        ...slot,
        patientId: member.patientId,
        providerId: context.input.providerId,
        chairId: context.chair?.id ?? null,
        appointmentTypeId: member.appointmentTypeId,
        reason: member.reason?.trim() || null,
        reasons: checked.failures.map(
          (f) => reasonFromFailure(f) as FamilyBlockConflictReason,
        ),
        warnings: checked.warnings,
      });
    }
    for (const [i, slot] of planned.entries()) {
      const clash = planned.some(
        (other, j) =>
          i !== j &&
          overlap(slot, other) &&
          (slot.providerId === other.providerId ||
            (slot.chairId !== null && slot.chairId === other.chairId)),
      );
      if (clash) {
        slot.reasons.push({
          code: 'BLOCK_OVERLAP',
          message: FAMILY_BLOCK_MESSAGES.blockOverlap,
        });
      }
    }
    const conflicts: FamilyBlockConflict[] = planned
      .filter((p) => p.reasons.length > 0)
      .map(({ patientId, start, end, reasons }) => ({
        patientId,
        start,
        end,
        reasons,
      }));
    if (conflicts.length > 0) throw familyBlockConflict(conflicts);

    try {
      const created = await this.blocks.create({
        locationId,
        slots: planned.map(({ reasons: _r, warnings: _w, ...slot }) => slot),
        anchor: anchor
          ? { id: anchor.id, start: anchor.start, status: anchor.status }
          : null,
        createdById: ctx.actor.userId,
        actorRole: ctx.actor.role,
        audit: ctx,
      });
      return {
        familyBlockId: created.familyBlockId,
        appointments: created.appointments.map((a, i) => ({
          ...a,
          ...planned[i].warnings,
        })),
      };
    } catch (error) {
      throw await this.writeConflict(error, planned);
    }
  }

  /** La cita de partida: visible para el usuario, pendiente y futura. */
  private async anchorOf(id: string | undefined): Promise<Appointment | null> {
    if (id === undefined) return null;
    const anchor = await this.appointments.findById(id);
    if (!anchor) {
      throw new NotFoundException(FAMILY_BLOCK_MESSAGES.anchorNotFound);
    }
    this.tenantContext.assertLocationAllowed(anchor.locationId);
    if (!PENDING.includes(anchor.status) || anchor.start <= new Date()) {
      throw new ConflictException(FAMILY_BLOCK_MESSAGES.anchorNotPending);
    }
    return anchor;
  }

  /**
   * De 2 a 6 personas distintas (con la de la cita de partida) y todas del
   * grupo familiar de al menos una: con el hijo en el bloque, la madre y el
   * padre son familia aunque no estén enlazados entre sí.
   */
  private async assertFamily(
    members: readonly { patientId: string }[],
    anchor: Appointment | null,
  ): Promise<void> {
    const ids = members.map((m) => m.patientId);
    if (anchor) ids.unshift(anchor.patientId);
    if (ids.length < FAMILY_BLOCK_MIN || ids.length > FAMILY_BLOCK_MAX) {
      throw new BadRequestException(FAMILY_BLOCK_MESSAGES.size);
    }
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException(FAMILY_BLOCK_MESSAGES.duplicated);
    }
    for (const id of ids) {
      if (!(await this.patients.findById(id))) {
        throw new NotFoundException('Paciente no encontrado');
      }
    }
    for (const id of ids) {
      const others = ids.filter((other) => other !== id);
      const relatives = await this.blocks.relativesAmong(id, others);
      if (relatives.size === others.length) return;
    }
    throw new BadRequestException(FAMILY_BLOCK_MESSAGES.notFamily);
  }

  private async chairsWithBusy(
    chairIds: readonly string[] | undefined,
    locationId: string,
    gaps: readonly OpeningsView['openings'][][],
  ): Promise<
    { chair: ChairSummary; busy: { start: Date; end: Date }[] }[] | null
  > {
    if (!chairIds?.length) return null;
    const all = gaps.flat(2);
    const out = [];
    for (const id of new Set(chairIds)) {
      const chair = await this.chairs.load(id, {
        locationId,
        requireActive: true,
      });
      const busy = all.length
        ? await this.appointments.findOverlappingForChair(
            id,
            new Date(Math.min(...all.map((g) => g.start.getTime()))),
            new Date(Math.max(...all.map((g) => g.end.getTime()))),
          )
        : [];
      out.push({
        chair: { id: chair.id, name: chair.name, active: chair.active },
        busy: busy.map(({ start, end }) => ({ start, end })),
      });
    }
    return out;
  }

  /** El error de la transacción como 409 con la cita que no entró. */
  private async writeConflict(
    error: unknown,
    planned: readonly {
      patientId: string;
      chairId: string | null;
      start: Date;
      end: Date;
    }[],
  ): Promise<unknown> {
    if (error instanceof FamilyBlockStaleError) return familyBlockStale();
    if (error instanceof FamilyBlockFullError) {
      return new BadRequestException(FAMILY_BLOCK_MESSAGES.size);
    }
    const cause = error instanceof SeriesSlotWriteError ? error.cause : error;
    if (cause instanceof HttpException) return cause;
    if (isDeadlockError(cause)) return familyBlockConflict([]);
    if (!(error instanceof SeriesSlotWriteError)) return error;
    const slot = 'position' in error.at ? planned[error.at.position] : null;
    const reason = await slotRaceReason(cause, slot, this.chairs);
    // Sin razón conocida, la causa sin envoltorio: la mapea el filtro de Prisma.
    if (!reason || !slot) return cause;
    return familyBlockConflict([
      {
        patientId: slot.patientId,
        start: slot.start,
        end: slot.end,
        reasons: [
          { ...reason, code: reason.code as FamilyBlockConflictCode },
        ],
      },
    ]);
  }
}
