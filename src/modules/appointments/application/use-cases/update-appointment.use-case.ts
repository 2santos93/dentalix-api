import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  SCHEDULE_BLOCKED_RACE_MESSAGE,
  ScheduleBlockedRaceError,
} from '../../../schedule-blocks/domain/schedule-block-rules';
import {
  AppointmentArrivalSource,
  AppointmentStatus,
  CancellationReasonCode,
} from '@prisma/client';
import type {
  AuditRequestContext,
  AuditRequestMeta,
} from '../../../audit/domain/audit-request-context';
import { APPOINTMENT_REPOSITORY } from '../../domain/ports/appointment-repository.port';
import type {
  AppointmentRepository,
  UpdateAppointmentRepoInput,
} from '../../domain/ports/appointment-repository.port';
import {
  Appointment,
  AppointmentWriteResult,
  PlanItemReservedElsewhere,
} from '../../domain/entities/appointment.entity';
import type { ReservedOverride } from '../schedule-block-check';
import {
  checkSlotRules,
  sameCivilDay,
  type SlotRulesDeps,
} from '../slot-rules';
import {
  SCHEDULE_BLOCK_CLOCK,
  systemScheduleBlockClock,
  type ScheduleBlockClock,
} from '../../../schedule-blocks/application/schedule-block-clock';
import { SCHEDULE_BLOCK_REPOSITORY } from '../../../schedule-blocks/domain/ports/schedule-block-repository.port';
import type { ScheduleBlockRepository } from '../../../schedule-blocks/domain/ports/schedule-block-repository.port';
import { LOCATION_SCHEDULE_REPOSITORY } from '../../../location-schedule/domain/ports/location-schedule-repository.port';
import type { LocationScheduleRepository } from '../../../location-schedule/domain/ports/location-schedule-repository.port';
import { STAFF_REPOSITORY } from '../../../staff/domain/ports/staff-repository.port';
import type { StaffRepository } from '../../../staff/domain/ports/staff-repository.port';
import { RecordAuditEventUseCase } from '../../../audit/application/record-audit-event.use-case';
import {
  overlapConflict,
  overlapExclusionScope,
} from '../appointment-overlap-error';
import {
  WANTS_EARLIER_FORBIDDEN_MESSAGE,
  WANTS_EARLIER_GONE_MESSAGE,
  WANTS_EARLIER_NOT_EARLIER_MESSAGE,
  canChangeWantsEarlier,
} from '../../domain/wants-earlier';
import { MOVABLE_STATUSES } from '../../../waitlist/domain/opening-candidates';
import { LOCATION_REPOSITORY } from '../../../locations/domain/ports/location-repository.port';
import type { LocationRepository } from '../../../locations/domain/ports/location-repository.port';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { ProviderAvailabilityService } from '../../../provider-schedule/application/provider-availability.service';
import { ChairAssignmentService } from '../chair-assignment';
import { NO_WARNINGS, type Warnings } from '../appointment-warnings';
import {
  FLOW_TIMESTAMP_FIELD,
  FRONT_DESK_ROLES,
  PATIENT_FLOW_MESSAGES,
  checkStatusTransition,
  isCompletedExit,
  isInClinic,
  normalizeStatusReason,
} from '../../domain/patient-flow';
import {
  CANCELLATION_MESSAGES,
  STAFF_CANCELLATION_KINDS,
  computeCancellationNotice,
  type CancellationNotice,
  type CurrentPolicyRef,
  type StaffCancellationKind,
} from '../../../cancellation-policies/domain/cancellation-policy';
import { cancellationAuditMetadata } from '../../domain/cancellation-audit';
import {
  PLAN_ITEM_CLAIM_NOT_IN_CLINIC_MESSAGE,
  PLAN_ITEM_CLAIM_NOT_LINKED_MESSAGE,
  planItemsClosedMessage,
  planItemsEditable,
} from '../../domain/plan-item-reservation';
import { attemptRule, type SlotRuleCollector } from '../slot-rule-failure';
import {
  OVERBOOK_AUDIT_REASONS,
  OVERBOOK_SLOT_TAKEN_CODE,
  WALK_IN_MESSAGES,
} from '../../domain/walk-in';

/**
 * Lo que el cliente puede cambiar. `revokeConfirmations` y los indicadores de
 * confirmación NO: los decide este use-case.
 */
export type UpdateAppointmentInput = Omit<
  UpdateAppointmentRepoInput,
  | 'revokeConfirmations'
  | 'enqueueWaitlist'
  | 'resolveWaitlist'
  | 'requireWantsEarlier'
  | 'arrivedAt'
  | 'seatedAt'
  | 'readyForCheckoutAt'
  | 'preArrivalStatus'
  | 'arrivalSource'
  | 'expectStatus'
  | 'completedExit'
  | 'audit'
  | 'cancel'
  | 'clearCancellation'
  | 'noShowMarkedAt'
  | 'overbooked'
  | 'recheckSlot'
> & {
  /**
   * DX-273: motivo para sacar la cita de COMPLETED (obligatorio entonces,
   * 3–500 caracteres tras recortar). En cualquier otro cambio se ignora.
   */
  statusReason?: string | null;
  /**
   * DX-279: origen y motivo, OBLIGATORIOS al pasar la cita a CANCELLED desde
   * la agenda (400 si faltan). En cualquier otro cambio se ignoran.
   */
  cancellation?: CancellationRequest;
  /**
   * DX-446: «Mover igualmente» a un hueco reservado (5–300 caracteres). Solo
   * ADMIN y odontólogo (el rol sale del `auditContext`); si no, 403.
   */
  overrideReason?: string;
  /**
   * DX-509: al reactivar una urgencia en sobrecupo cuyo hueco ya ocupa otra
   * cita del profesional, mantenerla en sobrecupo a sabiendas (auditado). Sin
   * esto, ese caso es 409 `OVERBOOK_SLOT_TAKEN`. En cualquier otro, se ignora.
   */
  keepOverbooked?: boolean;
};

/** DX-575: la cita ya no la puede mover el paciente. */
export const PATIENT_MOVE_GONE_MESSAGE =
  'La cita ya no se puede cambiar: se canceló, empezó o está en curso.';

/** DX-509: qué pasa con el sobrecupo de la cita en este cambio. */
type OverbookTransition = 'clear' | 'keep' | null;

/**
 * DX-279 (M1): estados en los que el paciente ya vino (en la clínica) o la
 * visita se completó. Cancelar desde ellos nunca es una cancelación tardía.
 */
function attendedStatus(status: AppointmentStatus): boolean {
  return isInClinic(status) || status === AppointmentStatus.COMPLETED;
}

/** DX-279: lo que el personal indica al cancelar desde la agenda. */
export interface CancellationRequest {
  byKind?: StaffCancellationKind;
  reasonCode?: CancellationReasonCode;
  reasonText?: string | null;
  /**
   * Hora de la cancelación cuando NO es ahora: solo la siembra demo, que
   * reconstruye cancelaciones pasadas (como `registerHistorical`). La API
   * nunca la acepta del cliente: usa el reloj del servidor.
   */
  at?: Date;
}

/** DX-279: vista previa del aviso si se cancelara ahora (la pide la agenda). */
export interface CancellationPreview extends CancellationNotice {
  appointmentId: string;
  /** Política vigente de la sede de la cita; `null` = sin política. */
  policy: CurrentPolicyRef | null;
}

/** DX-273 «Traer a esta cita»: mensajes en español. */
export const PLAN_ITEM_CLAIM_MESSAGES = {
  notInClinic: PLAN_ITEM_CLAIM_NOT_IN_CLINIC_MESSAGE,
  notLinked: PLAN_ITEM_CLAIM_NOT_LINKED_MESSAGE,
} as const;

/**
 * Sin aviso (DX-273): la cita ya no reserva nada (cancelada, no-show) o la
 * visita terminó (completada, revisión M3).
 */
const NOT_RESERVING: ReadonlySet<AppointmentStatus> = new Set([
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
  AppointmentStatus.COMPLETED,
]);

/** DX-210: el hueco libre al que se adelanta una cita marcada. */
export interface MoveToOpeningInput {
  start: Date;
  /** Si falta: `start` + la duración actual de la cita. */
  end?: Date;
  /** Si falta: el mismo profesional. */
  providerId?: string;
}

/** Estados que mandan al paciente a «Pendientes por agendar» (DX-122). */
const WAITLIST_STATUSES: ReadonlySet<AppointmentStatus> = new Set([
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
]);

/**
 * Quién mueve la cita y desde dónde (DX-121): con esto el use-case deja el
 * `audit_event` del movimiento, que necesita la hora y el profesional ANTES del
 * cambio — algo que el AuditInterceptor, que solo ve la respuesta, no tiene.
 */
export type AppointmentAuditContext = AuditRequestContext;

/**
 * DX-265: el propio paciente marca «Ya llegué» (sin usuario ni rol): desde el
 * enlace de su cita o con el QR de la sede, con los datos de la petición
 * pública para la auditoría. El tenant sale del host.
 */
export interface SelfCheckInContext {
  source: AppointmentArrivalSource;
  request: AuditRequestMeta | null;
}

/** DX-575: el paciente cambia su cita desde el asistente de WhatsApp. */
export interface PatientMoveContext {
  origin: 'ASSISTANT';
  request: AuditRequestMeta | null;
}

/** DX-265: `reason` del evento de auditoría de la llegada marcada por el paciente. */
export const SELF_CHECK_IN_AUDIT_REASON = 'PATIENT_SELF_CHECK_IN';

@Injectable()
export class UpdateAppointmentUseCase {
  constructor(
    @Inject(APPOINTMENT_REPOSITORY)
    private readonly repo: AppointmentRepository,
    @Inject(LOCATION_SCHEDULE_REPOSITORY)
    private readonly schedule: LocationScheduleRepository,
    // DX-121: mover a otro profesional exige que sea de ESTA clínica (mismo
    // criterio que CreateAppointmentUseCase).
    @Inject(STAFF_REPOSITORY)
    private readonly staff: StaffRepository,
    private readonly audit: RecordAuditEventUseCase,
    // DX-122: no mover encima de un bloqueo que no lo permite.
    @Inject(SCHEDULE_BLOCK_REPOSITORY)
    private readonly blocks: ScheduleBlockRepository,
    // DX-200: la llegada solo se marca el día de la cita en la zona de su sede.
    @Inject(LOCATION_REPOSITORY)
    private readonly locations: LocationRepository,
    private readonly tenantContext: TenantContextService,
    // DX-233: mover fuera del horario del profesional destino → aviso, o 409
    // en modo estricto.
    private readonly availability: ProviderAvailabilityService,
    // DX-446: «¿ya se liberó el hueco reservado?» (inyectable en los tests).
    @Optional()
    @Inject(SCHEDULE_BLOCK_CLOCK)
    private readonly clock: ScheduleBlockClock = systemScheduleBlockClock,
    // DX-211: sillón de la cita. Opcional para los dobles de los specs
    // anteriores, que no mueven citas con sillón; la app siempre lo provee.
    @Optional()
    @Inject(ChairAssignmentService)
    private readonly chairs: ChairAssignmentService | null = null,
  ) {}

  async execute(
    id: string,
    patch: UpdateAppointmentInput,
    auditContext?: AppointmentAuditContext,
  ): Promise<AppointmentWriteResult> {
    return this.apply(id, patch, auditContext, false);
  }

  /**
   * DX-265 «Ya llegué»: el paciente marca su llegada (enlace de la cita o QR
   * de la sede). El MISMO camino que «Llegó» de recepción — la máquina del
   * flujo (desde agendada o confirmada y el día de la cita en la zona de su
   * sede), el cambio condicionado al estado leído, el turno del día de la
   * sede en la misma transacción y la limpieza de «confirmación pendiente» —
   * salvo el rol (no hay usuario) y el origen, que queda en la cita
   * (`arrivalSource`) y en el evento de auditoría (actor paciente, origen
   * PATIENT_LINK o SEDE_QR, reason PATIENT_SELF_CHECK_IN). La ventana de la
   * sede la mira quien llama.
   */
  async arriveByPatient(
    id: string,
    selfCheckIn: SelfCheckInContext,
  ): Promise<AppointmentWriteResult> {
    return this.apply(
      id,
      { status: AppointmentStatus.ARRIVED },
      undefined,
      false,
      selfCheckIn,
    );
  }

  /**
   * DX-210 «Asignar» desde «Ocupar este hueco»: mueve una cita marcada
   * «Adelantar si hay hueco» al hueco libre, con TODAS las reglas de un
   * reagendado (pasado, horario de la sede, bloqueos, solape del profesional y
   * del paciente — DX-036), y le quita la marca en la misma transacción. Si ya
   * no está marcada (otra persona la movió), 409. Su hueco original queda
   * libre, sin ofrecerlo en cadena.
   */
  async moveToOpening(
    id: string,
    slot: MoveToOpeningInput,
    auditContext: AppointmentAuditContext,
  ): Promise<AppointmentWriteResult> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundException('Cita no encontrada');
    this.tenantContext.assertLocationAllowed(existing.locationId);
    if (!existing.wantsEarlier || !MOVABLE_STATUSES.includes(existing.status)) {
      throw new ConflictException(WANTS_EARLIER_GONE_MESSAGE);
    }
    // Adelantar, no retrasar: el hueco empieza antes que la cita.
    if (slot.start.getTime() >= existing.start.getTime()) {
      throw new ConflictException(WANTS_EARLIER_NOT_EARLIER_MESSAGE);
    }
    const duration = existing.end.getTime() - existing.start.getTime();
    return this.apply(
      id,
      {
        start: slot.start,
        end: slot.end ?? new Date(slot.start.getTime() + duration),
        providerId: slot.providerId,
        wantsEarlier: false,
      },
      auditContext,
      true,
    );
  }

  /**
   * DX-575 «Cambiar mi cita»: el paciente mueve su cita agendada o confirmada,
   * que aún no ha empezado, a otra hora con el MISMO profesional y duración,
   * con todas las reglas de un reagendado. Condicionado al estado leído (409
   * si cambió). Quien llama ya miró el plazo de la política y que la hora
   * salga del cálculo de huecos. Auditoría sin usuario, con el origen.
   */
  async moveByPatient(
    id: string,
    slot: { start: Date; chairId?: string | null },
    byPatient: PatientMoveContext,
  ): Promise<AppointmentWriteResult> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundException('Cita no encontrada');
    if (
      !MOVABLE_STATUSES.includes(existing.status) ||
      existing.start.getTime() <= this.clock().getTime()
    ) {
      throw new ConflictException(PATIENT_MOVE_GONE_MESSAGE);
    }
    const duration = existing.end.getTime() - existing.start.getTime();
    return this.apply(
      id,
      {
        start: slot.start,
        end: new Date(slot.start.getTime() + duration),
        ...(slot.chairId !== undefined ? { chairId: slot.chairId } : {}),
      },
      undefined,
      false,
      undefined,
      byPatient,
    );
  }

  /**
   * DX-279: minutos de aviso y si sería tardía una cancelación del paciente
   * AHORA (reloj del servidor, UTC) contra la política vigente de la sede de
   * la cita. Es la misma cuenta que hace el repositorio al cancelar; la de la
   * clínica, o la de una cita en la clínica o completada, nunca es tardía.
   */
  async cancellationPreview(id: string): Promise<CancellationPreview> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundException('Cita no encontrada');
    this.tenantContext.assertLocationAllowed(existing.locationId);
    const policy = await this.repo.currentCancellationPolicy(
      existing.locationId,
    );
    return {
      appointmentId: existing.id,
      policy,
      ...computeCancellationNotice({
        start: existing.start,
        cancelledAt: new Date(),
        byKind: 'STAFF_FOR_PATIENT',
        noticeHours: policy?.noticeHours ?? null,
        attended: attendedStatus(existing.status),
      }),
    };
  }

  /**
   * DX-562 (D5): lo que el repositorio escribe al cancelar UNA cita de una
   * serie («esta y las siguientes»), con EXACTAMENTE las reglas de cancelarla
   * suelta (`PATCH` a CANCELLED): la máquina del flujo y sus permisos, origen
   * y motivo obligatorios (400), la hora del servidor, el aviso contra la
   * política de su sede (lo calcula el repositorio con la fila bloqueada) y
   * la limpieza de la confirmación. A propósito SIN «Pendientes por agendar»:
   * cancelar las siguientes es un cambio de plan deliberado, no 25 huecos
   * que reagendar. La auditoría la lleva el evento único de la serie.
   */
  async planSeriesCancellation(
    existing: Appointment,
    request: CancellationRequest,
    auditContext: AppointmentAuditContext,
  ): Promise<UpdateAppointmentRepoInput> {
    this.tenantContext.assertLocationAllowed(existing.locationId);
    const to = AppointmentStatus.CANCELLED;
    const flowPatch = await this.checkFlow(existing, to, auditContext);
    const cancellationPatch = this.cancellationPatch(
      existing.status,
      to,
      request,
    );
    return {
      status: to,
      ...flowPatch,
      ...cancellationPatch,
      confirmationSentAt: null,
      callbackRequestedAt: null,
      whatsappReplyAt: null,
      whatsappReplyText: null,
      audit: auditContext,
    };
  }

  /**
   * DX-562 (D6): las reglas de mover UNA cita de una serie a `slot` («esta y
   * las siguientes»): las de reagendarla suelta (`checkSlotRules` en modo
   * `move` y su sillón, libre y activo), sin pararse en la primera que falla
   * (`collect`) y sin contar como ocupadas las otras citas de la serie que se
   * mueven a la vez (`movingIds`: dejan su hora). Devuelve los avisos.
   */
  async checkSeriesMove(
    existing: Appointment,
    slot: { start: Date; end: Date },
    movingIds: readonly string[],
    auditContext: AppointmentAuditContext,
    collect: SlotRuleCollector,
  ): Promise<Warnings> {
    this.tenantContext.assertLocationAllowed(existing.locationId);
    const others = (list: Appointment[]) =>
      list.filter((a) => !movingIds.includes(a.id));
    const deps: SlotRulesDeps = {
      ...this.slotRulesDeps(),
      repo: {
        findOverlapping: async (...args) =>
          others(await this.repo.findOverlapping(...args)),
        findOverlappingForPatient: async (...args) =>
          others(await this.repo.findOverlappingForPatient(...args)),
      },
    };
    const { reservedOverride: _none, ...warnings } = await checkSlotRules(
      deps,
      {
        mode: 'move',
        appointment: existing,
        providerId: existing.providerId,
        start: slot.start,
        end: slot.end,
        actorRole: auditContext.actor.role,
        collect,
      },
    );
    if (existing.chairId !== null) {
      // Un sillón desactivado o de otra sede no depende de la hora: 400.
      const chair = await this.requireChairs().load(existing.chairId, {
        locationId: existing.locationId,
        requireActive: true,
      });
      await attemptRule(
        collect,
        'CHAIR_OVERLAP',
        () =>
          this.requireChairs().assertFree(
            chair,
            {
              locationId: existing.locationId,
              start: slot.start,
              end: slot.end,
              excludeId: existing.id,
              alsoExcludeIds: movingIds,
            },
            { moving: true },
          ),
        undefined,
      );
    }
    return warnings;
  }

  /**
   * DX-562 (D6): lo que el repositorio escribe al mover UNA cita de una serie
   * a `slot`: lo mismo que reagendarla suelta (anula la confirmación y sus
   * enlaces sin responder; un sobrecupo deja de serlo), con el candado de la
   * agenda y el bloqueo duro dentro de la transacción (`updateInTx`).
   */
  planSeriesMove(
    existing: Appointment,
    slot: { start: Date; end: Date },
    auditContext: AppointmentAuditContext,
  ): UpdateAppointmentRepoInput {
    return {
      start: slot.start,
      end: slot.end,
      // Condicionado al estado leído, como un paso del flujo: si cambió, 409.
      expectStatus: existing.status,
      confirmationSentAt: null,
      callbackRequestedAt: null,
      whatsappReplyAt: null,
      whatsappReplyText: null,
      revokeConfirmations: true,
      ...(existing.overbooked ? { overbooked: false as const } : {}),
      audit: auditContext,
    };
  }

  private async apply(
    id: string,
    input: UpdateAppointmentInput,
    auditContext: AppointmentAuditContext | undefined,
    fromOpening: boolean,
    selfCheckIn?: SelfCheckInContext,
    byPatient?: PatientMoveContext,
  ): Promise<AppointmentWriteResult> {
    const {
      statusReason,
      cancellation,
      overrideReason,
      keepOverbooked,
      ...patch
    } = input;
    const existing = await this.repo.findById(id);
    if (!existing) {
      // Same rationale as the Patient use cases: a missing row and a row
      // that belongs to another tenant are indistinguishable here (RLS
      // makes cross-tenant rows invisible), so both surface as NotFound.
      throw new NotFoundException('Cita no encontrada');
    }
    // DX-089: una cita de una sede no permitida es 403 (no 404: existe).
    this.tenantContext.assertLocationAllowed(existing.locationId);

    // DX-271 (BE-039): los ítems de una cita cerrada o pasada no se cambian
    // (fijan el intervalo mínimo de la visita siguiente). El repositorio lo
    // vuelve a mirar con la fila bloqueada; aquí, antes de cualquier otra regla.
    if (
      patch.planItemIds !== undefined &&
      !planItemsEditable(
        existing,
        {
          status: patch.status ?? existing.status,
          start: patch.start ?? existing.start,
        },
        new Date(),
      )
    ) {
      throw new ConflictException(planItemsClosedMessage(existing, new Date()));
    }

    // DX-210: «Adelantar si hay hueco» lo cambian recepción, el odontólogo y
    // gestión (la asistente ve la agenda pero no la marca).
    const changesWantsEarlier =
      patch.wantsEarlier !== undefined &&
      patch.wantsEarlier !== existing.wantsEarlier;
    if (
      patch.wantsEarlier !== undefined &&
      !fromOpening &&
      auditContext &&
      !canChangeWantsEarlier(auditContext.actor.role)
    ) {
      throw new ForbiddenException(WANTS_EARLIER_FORBIDDEN_MESSAGE);
    }

    // DX-200: flujo del paciente en la clínica. La máquina de transiciones
    // decide (sin saltos imposibles, permisos por rol) y aquí se fijan las
    // horas con el reloj del servidor; el cambio va condicionado al estado
    // leído, así que dos personas a la vez no se pisan (la segunda, 409).
    // Reagendar = cambiar DE VERDAD la hora o el profesional respecto a lo
    // guardado (DX-121: «Mover a…» y el arrastre). DX-211: «Mover a…» manda
    // siempre fecha, hora y profesional; si solo cambia el sillón no es un
    // reagendado (ni revoca la confirmación ni mira pasado u horario).
    const moves =
      (patch.start !== undefined &&
        patch.start.getTime() !== existing.start.getTime()) ||
      (patch.end !== undefined &&
        patch.end.getTime() !== existing.end.getTime()) ||
      (patch.providerId !== undefined &&
        patch.providerId !== existing.providerId);
    const nextStatus =
      patch.status !== undefined && patch.status !== existing.status
        ? patch.status
        : null;
    const flowChange =
      nextStatus !== null &&
      (isInClinic(existing.status) || isInClinic(nextStatus));
    const flowPatch =
      nextStatus !== null
        ? await this.checkFlow(
            existing,
            nextStatus,
            auditContext,
            statusReason,
            selfCheckIn,
          )
        : {};
    // DX-279: cancelar exige origen y motivo; salir de CANCELLED o NO_SHOW
    // borra sus datos (coherente con la CHECK de la tabla).
    // B1: el aviso se cuenta contra el inicio de la cita; cancelar y mover en
    // el mismo cambio no tiene sentido y daría un aviso incoherente.
    if (nextStatus === AppointmentStatus.CANCELLED && moves) {
      throw new BadRequestException(CANCELLATION_MESSAGES.cancelAndMove);
    }
    const cancellationPatch =
      nextStatus !== null
        ? this.cancellationPatch(existing.status, nextStatus, cancellation)
        : {};
    // DX-273: la salida de COMPLETED ya pasó rol y motivo; el repositorio
    // guarda el motivo, recalcula el mínimo de la visita siguiente y la
    // audita en la misma transacción.
    const completedExit =
      nextStatus !== null &&
      isCompletedExit(existing.status, nextStatus) &&
      auditContext
        ? { reason: normalizeStatusReason(statusReason)!, audit: auditContext }
        : undefined;

    // Reagendar = cambiar la hora O el profesional (DX-121: «Mover a…» y el
    // arrastre entre columnas). Ambos pasan por las mismas reglas.
    let warnings: Warnings = NO_WARNINGS;
    let reservedOverride: ReservedOverride | null = null;
    // DX-211: cambiar (o quitar) el sillón. Cambiar SOLO de sillón no es
    // reagendar (ni hora ni profesional): no revoca la confirmación ni mira
    // el horario, pero sí el sillón destino, y queda como movimiento.
    const chairChanged =
      patch.chairId !== undefined && patch.chairId !== existing.chairId;
    const nextChairId =
      patch.chairId !== undefined ? patch.chairId : existing.chairId;
    const isReschedule = moves;
    // DX-267-bis (BE-039): reactivar = una cita cancelada o no-show vuelve a
    // agendada o confirmada en su misma hora y con su mismo profesional. Es
    // «moverla a donde estaba»: pasa por las MISMAS reglas que mover (más
    // «ya pasó»). Si además se mueve, ya va por mover con la hora nueva.
    // `→ COMPLETED` (corregir el registro) y CANCELLED ↔ NO_SHOW no.
    const leavesWaitlistStatus =
      WAITLIST_STATUSES.has(existing.status) &&
      (nextStatus === AppointmentStatus.SCHEDULED ||
        nextStatus === AppointmentStatus.CONFIRMED);
    const reactivatesSlot = !isReschedule && leavesWaitlistStatus;
    if (isReschedule || reactivatesSlot) {
      ({ reservedOverride, ...warnings } = await checkSlotRules(
        this.slotRulesDeps(),
        {
          mode: isReschedule ? 'move' : 'reactivate',
          appointment: existing,
          providerId: patch.providerId ?? existing.providerId,
          start: patch.start ?? existing.start,
          end: patch.end ?? existing.end,
          actorRole: auditContext?.actor.role ?? null,
          overrideReason,
          // Reactivar y mover a la vez: el profesional se revisa igual.
          revalidateProvider: leavesWaitlistStatus,
        },
      ));
    }

    // DX-211: el sillón de la cita al cambiarlo, al reagendarla o al
    // reactivar una cancelada: de su sede y activo, aunque la cita esté o pase
    // a cancelada. Que esté libre solo se mira si la cita lo ocupará (una
    // cancelada no cuenta, como en la EXCLUDE).
    const finalStatus = patch.status ?? existing.status;
    const reactivatesCancelled =
      existing.status === AppointmentStatus.CANCELLED &&
      finalStatus !== AppointmentStatus.CANCELLED;
    if (
      nextChairId !== null &&
      (chairChanged || isReschedule || reactivatesCancelled)
    ) {
      const chair = await this.requireChairs().load(nextChairId, {
        locationId: existing.locationId,
        requireActive: true,
      });
      if (finalStatus !== AppointmentStatus.CANCELLED) {
        await this.requireChairs().assertFree(
          chair,
          {
            locationId: existing.locationId,
            start: patch.start ?? existing.start,
            end: patch.end ?? existing.end,
            excludeId: existing.id,
          },
          { moving: true },
        );
      }
    }

    // Race-proof backstop for the DB's EXCLUDE constraint
    // (appointments_no_overlap_per_provider / ..._per_patient, 23P01) — mirrors
    // CreateAppointmentUseCase. NOT limited to the reschedule branch on
    // purpose: the constraint's predicate is
    // `deletedAt IS NULL AND status <> 'CANCELLED'`, so UN-CANCELLING an
    // appointment (CANCELLED -> SCHEDULED) can also collide when its old slot
    // was taken meanwhile — and that path never runs the pre-check above.
    // Without this, either case would surface as a raw 500 instead of the 409
    // the pre-check produces. Es también lo que decide la carrera de dos
    // movimientos al mismo hueco (DX-121): uno escribe, el otro recibe 409.
    // DX-005: "confirmación pendiente" y "pide llamada" hablan de la cita tal
    // como era al enviar el enlace (que además deja de valer al reagendar o
    // cambiar el estado). Recepción que reagenda o cambia el estado a mano ya
    // atendió esa conversación, así que se limpian. Al reagendar, además, se
    // revocan los enlaces sin responder: cambiar SOLO de profesional no cambia
    // la hora, y el enlace seguiría vigente.
    const clearsConfirmation = isReschedule || patch.status !== undefined;
    // DX-122: cancelar o marcar no-show deja al paciente en «Pendientes por
    // agendar», en la MISMA transacción (el repo es idempotente por cita).
    const enqueuesWaitlist =
      patch.status !== undefined && WAITLIST_STATUSES.has(patch.status);
    // Y al revés (revisión H1): deja de estar cancelada o no-show → su entrada
    // OPEN se cierra con ella, en la misma transacción.
    const reactivates =
      patch.status !== undefined &&
      WAITLIST_STATUSES.has(existing.status) &&
      !WAITLIST_STATUSES.has(patch.status);
    // DX-509: movida (otra hora u otro profesional) deja de ser sobrecupo y
    // ya pasó el anti-solape de arriba; reactivada en su hora, solo si su
    // hueco sigue libre o quien reactiva la mantiene en sobrecupo.
    const overbook: OverbookTransition = !existing.overbooked
      ? null
      : isReschedule
        ? 'clear'
        : reactivates
          ? await this.overbookAtItsSlot(existing, keepOverbooked === true)
          : null;
    const effectivePatch: UpdateAppointmentRepoInput = {
      ...patch,
      ...flowPatch,
      ...cancellationPatch,
      ...(clearsConfirmation
        ? {
            confirmationSentAt: null,
            callbackRequestedAt: null,
            whatsappReplyAt: null,
            whatsappReplyText: null,
          }
        : {}),
      ...(isReschedule ? { revokeConfirmations: true } : {}),
      // DX-267-bis: reactivar también toma el candado de la agenda y vuelve a
      // mirar los bloqueos dentro de la transacción (DX-149), como mover.
      ...(reactivatesSlot ? { recheckSlot: true as const } : {}),
      ...(overbook === 'clear' ? { overbooked: false as const } : {}),
      ...(fromOpening ? { requireWantsEarlier: true } : {}),
      ...(byPatient ? { expectStatus: existing.status } : {}),
      ...(completedExit ? { completedExit } : {}),
      ...(auditContext ? { audit: auditContext } : {}),
      ...(enqueuesWaitlist
        ? {
            enqueueWaitlist: {
              createdById: auditContext?.actor.userId ?? null,
            },
          }
        : {}),
      ...(reactivates
        ? {
            resolveWaitlist: {
              resolvedById: auditContext?.actor.userId ?? null,
            },
          }
        : {}),
    };

    let updated: Appointment;
    let waitlistEntryId: string | null;
    let reopenedWaitlistEntryId: string | null;
    let resolvedWaitlistEntryId: string | null;
    let exitResult: AppointmentWriteResult['completedExit'];
    try {
      ({
        appointment: updated,
        waitlistEntryId,
        reopenedWaitlistEntryId,
        resolvedWaitlistEntryId,
        completedExit: exitResult,
      } = await this.repo.update(id, effectivePatch));
    } catch (error) {
      // DX-149: un bloqueo que no deja agendar se creó a la vez (visto dentro
      // de la transacción, con el candado de la agenda).
      if (error instanceof ScheduleBlockedRaceError) {
        throw new ConflictException(SCHEDULE_BLOCKED_RACE_MESSAGE);
      }
      const scope = overlapExclusionScope(error);
      // DX-211: también al reactivar una cancelada cuyo sillón se ocupó.
      if (scope === 'chair' && nextChairId !== null) {
        throw await this.requireChairs().raceConflict(
          nextChairId,
          {
            start: patch.start ?? existing.start,
            end: patch.end ?? existing.end,
            excludeId: existing.id,
          },
          { moving: true },
        );
      }
      // DX-509: el hueco del sobrecupo reactivado se ocupó a la vez: se
      // puede reintentar manteniéndolo en sobrecupo.
      if (scope === 'provider' && overbook === 'clear' && !isReschedule) {
        throw overbookSlotTaken();
      }
      if (scope === 'provider' || scope === 'patient') {
        throw overlapConflict(scope);
      }
      throw error;
    }

    if ((isReschedule || chairChanged) && auditContext) {
      await this.recordMove(existing, updated, auditContext, fromOpening);
    }
    if (isReschedule && byPatient) {
      await this.recordPatientMove(existing, updated, byPatient);
    }
    if (overbook !== null && auditContext) {
      await this.recordOverbook(updated, overbook, auditContext);
    }
    // B2: un solo evento por cancelación. Desde la clínica la lleva el del
    // flujo y desde «Completada» el de la salida (DX-273, en el repositorio).
    if (
      nextStatus === AppointmentStatus.CANCELLED &&
      !flowChange &&
      !completedExit &&
      auditContext
    ) {
      await this.recordCancellation(updated, existing.status, auditContext);
    }
    if (flowChange && auditContext) {
      await this.recordStatus(
        updated,
        existing.status,
        'PATIENT_FLOW',
        auditContext,
      );
    }
    if (flowChange && selfCheckIn) {
      await this.recordSelfCheckIn(updated, existing.status, selfCheckIn);
    }
    // El movimiento a un hueco ya deja su evento (la marca se apaga con él).
    if (changesWantsEarlier && !fromOpening && auditContext) {
      await this.recordWantsEarlier(updated, auditContext);
    }
    if (waitlistEntryId !== null && auditContext) {
      await this.recordWaitlistEntry(updated, waitlistEntryId, auditContext);
    }
    if (reopenedWaitlistEntryId !== null && auditContext) {
      await this.recordWaitlistEntry(
        updated,
        reopenedWaitlistEntryId,
        auditContext,
        'UPDATE',
        'WAITLIST_REOPENED',
      );
    }
    if (resolvedWaitlistEntryId !== null && auditContext) {
      await this.recordWaitlistEntry(
        updated,
        resolvedWaitlistEntryId,
        auditContext,
        'UPDATE',
        'APPOINTMENT_REACTIVATED',
      );
    }
    return {
      ...updated,
      ...warnings,
      planItemsReservedElsewhere: await this.reservedElsewhere(updated),
      ...(exitResult ? { completedExit: exitResult } : {}),
      ...(reservedOverride ? { reservedOverride } : {}),
    };
  }

  /**
   * DX-273 «Traer a esta cita»: con el paciente en la clínica, la cita pasa
   * a reservar un tratamiento suyo que reservaba otra cita (que deja de
   * hacerlo). Transacción y auditoría en las dos citas, en el repositorio.
   */
  async claimPlanItem(
    id: string,
    planItemId: string,
    auditContext: AppointmentAuditContext,
  ): Promise<AppointmentWriteResult> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundException('Cita no encontrada');
    this.tenantContext.assertLocationAllowed(existing.locationId);
    if (!isInClinic(existing.status)) {
      throw new ConflictException(PLAN_ITEM_CLAIM_MESSAGES.notInClinic);
    }
    const { appointment } = await this.repo.claimPlanItem(
      id,
      planItemId,
      auditContext,
    );
    return {
      ...appointment,
      ...NO_WARNINGS,
      planItemsReservedElsewhere: await this.reservedElsewhere(appointment),
    };
  }

  /** DX-273: el aviso de la cita, salvo si ya no reserva nada. */
  private async reservedElsewhere(
    appointment: Appointment,
  ): Promise<PlanItemReservedElsewhere[]> {
    if (NOT_RESERVING.has(appointment.status)) return [];
    const byAppointment = await this.repo.findPlanItemsReservedElsewhere([
      appointment.id,
    ]);
    return byAppointment.get(appointment.id) ?? [];
  }

  /**
   * DX-200 «Deshacer llegada»: el paciente marcado como llegado por error
   * vuelve al estado que tenía (agendada o confirmada) y se borra la hora de
   * llegada. Solo desde «En espera» (ARRIVED) y solo el mostrador; queda en
   * auditoría. Condicional: si otra persona lo movió mientras tanto, 409.
   */
  async undoArrival(
    id: string,
    auditContext: AppointmentAuditContext,
    options: { keepOverbooked?: boolean } = {},
  ): Promise<AppointmentWriteResult> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundException('Cita no encontrada');
    this.tenantContext.assertLocationAllowed(existing.locationId);
    const role = auditContext.actor.role;
    if (role === null || !FRONT_DESK_ROLES.includes(role)) {
      throw new ForbiddenException(PATIENT_FLOW_MESSAGES.arriveForbidden);
    }
    if (existing.status !== AppointmentStatus.ARRIVED) {
      throw new ConflictException(PATIENT_FLOW_MESSAGES.undoNotArrived);
    }
    // DX-509: una urgencia en sobrecupo vuelve a ser una cita agendada en su
    // hora: deja de ser sobrecupo si su hueco está libre; si no, solo
    // manteniéndolo a sabiendas (o 409 `OVERBOOK_SLOT_TAKEN`).
    const overbook: OverbookTransition = existing.overbooked
      ? await this.overbookAtItsSlot(existing, options.keepOverbooked === true)
      : null;
    let updated: Appointment | null;
    try {
      updated = await this.repo.undoArrival(id, {
        clearOverbooked: overbook === 'clear',
      });
    } catch (error) {
      if (overbook === 'clear' && overlapExclusionScope(error) === 'provider') {
        throw overbookSlotTaken();
      }
      throw error;
    }
    if (!updated) throw new ConflictException(PATIENT_FLOW_MESSAGES.stale);
    await this.recordStatus(
      updated,
      AppointmentStatus.ARRIVED,
      'ARRIVAL_UNDONE',
      auditContext,
    );
    if (overbook !== null) {
      await this.recordOverbook(updated, overbook, auditContext);
    }
    return {
      ...updated,
      ...NO_WARNINGS,
      planItemsReservedElsewhere: await this.reservedElsewhere(updated),
    };
  }

  /**
   * Valida el cambio de estado con la máquina del flujo (DX-200) y devuelve lo
   * que el repositorio tiene que escribir además del estado: la hora del paso,
   * a qué vuelve «Deshacer llegada» y la condición sobre el estado leído.
   */
  private async checkFlow(
    existing: Appointment,
    to: AppointmentStatus,
    auditContext: AppointmentAuditContext | undefined,
    statusReason?: string | null,
    selfCheckIn?: SelfCheckInContext,
  ): Promise<Partial<UpdateAppointmentRepoInput>> {
    const from = existing.status;
    const isToday =
      to === AppointmentStatus.ARRIVED ? await this.isToday(existing) : true;
    const verdict = checkStatusTransition({
      from,
      to,
      role: auditContext?.actor.role ?? null,
      isToday,
      arrived: existing.arrivedAt !== null,
      statusReason,
      ownAppointment: existing.providerId === auditContext?.actor.userId,
      // DX-265: solo la llegada admite al paciente sin rol.
      selfCheckIn:
        selfCheckIn !== undefined && to === AppointmentStatus.ARRIVED,
    });
    if (!verdict.ok) {
      if (verdict.kind === 'FORBIDDEN')
        throw new ForbiddenException(verdict.message);
      if (verdict.kind === 'BAD_REQUEST')
        throw new BadRequestException(verdict.message);
      throw new ConflictException(verdict.message);
    }
    if (!isInClinic(from) && !isInClinic(to)) {
      // Vuelve a estar pendiente (p. ej. se reactiva una cita que se canceló
      // tras llegar): sin horas de una visita que ya no está en curso.
      const pending =
        to === AppointmentStatus.SCHEDULED ||
        to === AppointmentStatus.CONFIRMED;
      const hasTimes =
        existing.arrivedAt !== null ||
        existing.seatedAt !== null ||
        existing.readyForCheckoutAt !== null;
      // También condicionado al estado leído: si mientras tanto alguien marcó
      // «Llegó», cancelar o marcar no-show sobre lo leído no lo pisa (409).
      return pending && hasTimes
        ? {
            expectStatus: from,
            arrivedAt: null,
            seatedAt: null,
            readyForCheckoutAt: null,
          }
        : { expectStatus: from };
    }
    const now = new Date();
    return {
      expectStatus: from,
      ...(isInClinic(to) ? { [FLOW_TIMESTAMP_FIELD[to]]: now } : {}),
      // La vuelta de «Deshacer llegada» solo existe mientras está en espera.
      preArrivalStatus: to === AppointmentStatus.ARRIVED ? from : null,
      // DX-265: quién marcó la llegada (null = el personal).
      ...(to === AppointmentStatus.ARRIVED
        ? { arrivalSource: selfCheckIn?.source ?? null }
        : {}),
    };
  }

  /**
   * DX-279: lo que el repositorio escribe además del estado. A CANCELLED:
   * origen (el personal por el paciente o la clínica) y motivo del catálogo,
   * obligatorios (400 en español), con la hora del servidor; el aviso y si es
   * tardía los calcula el repositorio con la fila bloqueada. A NO_SHOW: la
   * hora en que se marca. Saliendo de CANCELLED o de NO_SHOW: se borran.
   */
  private cancellationPatch(
    from: AppointmentStatus,
    to: AppointmentStatus,
    request: CancellationRequest | undefined,
  ): Partial<UpdateAppointmentRepoInput> {
    const clears = {
      ...(from === AppointmentStatus.CANCELLED
        ? { clearCancellation: true as const }
        : {}),
      ...(from === AppointmentStatus.NO_SHOW ? { noShowMarkedAt: null } : {}),
    };
    if (to === AppointmentStatus.NO_SHOW) {
      return { ...clears, noShowMarkedAt: new Date() };
    }
    if (to !== AppointmentStatus.CANCELLED) return clears;
    const byKind = request?.byKind;
    if (!byKind || !STAFF_CANCELLATION_KINDS.includes(byKind)) {
      throw new BadRequestException(CANCELLATION_MESSAGES.byKindRequired);
    }
    if (!request.reasonCode) {
      throw new BadRequestException(CANCELLATION_MESSAGES.reasonRequired);
    }
    const reasonText = request.reasonText?.trim() || null;
    return {
      ...clears,
      cancel: {
        byKind,
        reasonCode: request.reasonCode,
        reasonText,
        at: request.at ?? new Date(),
        // M1: el paciente vino (en la clínica) o la cita se completó: es una
        // corrección del registro, nunca una cancelación tardía.
        attended: attendedStatus(from),
      },
    };
  }

  /**
   * DX-279 (DX-009): la cancelación con su origen, el código del motivo, los
   * minutos de aviso y si fue tardía. Nunca el texto libre del motivo.
   */
  private recordCancellation(
    appointment: Appointment,
    from: AppointmentStatus,
    ctx: AppointmentAuditContext,
  ): Promise<void> {
    return this.audit.record({
      tenantId: ctx.tenantId,
      locationId: ctx.locationId,
      actor: { kind: 'user', userId: ctx.actor.userId, role: ctx.actor.role },
      action: 'UPDATE',
      resourceType: 'APPOINTMENT',
      resourceId: appointment.id,
      patient: { kind: 'patient', id: appointment.patientId },
      requestId: ctx.requestId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      metadata: {
        reason: 'APPOINTMENT_CANCELLED',
        status: { from, to: appointment.status },
        ...cancellationAuditMetadata(appointment),
      },
    });
  }

  /** ¿La cita es de hoy en la zona de su sede (reloj del servidor)? */
  private isToday(appointment: Appointment): Promise<boolean> {
    return this.sameCivilDay(appointment, new Date());
  }

  /** ¿`instant` cae en el mismo día civil que la cita, en la zona de su sede? */
  private sameCivilDay(
    appointment: Appointment,
    instant: Date,
  ): Promise<boolean> {
    return sameCivilDay(this.locations, appointment, instant);
  }

  /** Lo que necesitan las reglas del hueco (mover y reactivar, DX-267-bis). */
  private slotRulesDeps(): SlotRulesDeps {
    return {
      locations: this.locations,
      schedule: this.schedule,
      staff: this.staff,
      availability: this.availability,
      blocks: this.blocks,
      repo: this.repo,
      clock: this.clock,
    };
  }

  /** `audit_event` de un paso del flujo en la clínica (DX-200). */
  private recordStatus(
    appointment: Appointment,
    from: AppointmentStatus,
    reason: 'PATIENT_FLOW' | 'ARRIVAL_UNDONE',
    ctx: AppointmentAuditContext,
  ): Promise<void> {
    return this.audit.record({
      tenantId: ctx.tenantId,
      locationId: ctx.locationId,
      actor: { kind: 'user', userId: ctx.actor.userId, role: ctx.actor.role },
      action: 'UPDATE',
      resourceType: 'APPOINTMENT',
      resourceId: appointment.id,
      patient: { kind: 'patient', id: appointment.patientId },
      requestId: ctx.requestId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      metadata: {
        reason,
        status: { from, to: appointment.status },
        // B2 (DX-279): la salida del flujo a «Cancelada» lleva aquí su
        // cancelación, sin un segundo evento.
        ...cancellationAuditMetadata(appointment),
      },
    });
  }

  /**
   * DX-265: `audit_event` de la llegada marcada por el paciente: UPDATE de la
   * cita sin usuario (el paciente), con el origen y el cambio de estado. Ni
   * el token, ni el documento, ni la fecha de nacimiento. La sede es la de la
   * cita; la IP la trunca el escritor único.
   */
  private recordSelfCheckIn(
    appointment: Appointment,
    from: AppointmentStatus,
    ctx: SelfCheckInContext,
  ): Promise<void> {
    return this.audit.record({
      tenantId: appointment.tenantId,
      locationId: appointment.locationId,
      actor: { kind: 'patient' },
      action: 'UPDATE',
      resourceType: 'APPOINTMENT',
      resourceId: appointment.id,
      patient: { kind: 'patient', id: appointment.patientId },
      requestId: ctx.request?.requestId ?? null,
      ip: ctx.request?.ip ?? null,
      userAgent: ctx.request?.userAgent ?? null,
      metadata: {
        origin: ctx.source,
        reason: SELF_CHECK_IN_AUDIT_REASON,
        status: { from, to: appointment.status },
      },
    });
  }

  /**
   * `audit_event` del alta automática en «Pendientes por agendar» (DX-122),
   * de su cierre al reactivar la cita (revisión H1) o de su reapertura si la
   * cita vuelve a cancelarse.
   */
  private recordWaitlistEntry(
    appointment: Appointment,
    entryId: string,
    ctx: AppointmentAuditContext,
    action: 'CREATE' | 'UPDATE' = 'CREATE',
    reason = 'WAITLIST_FROM_APPOINTMENT',
  ): Promise<void> {
    return this.audit.record({
      tenantId: ctx.tenantId,
      locationId: ctx.locationId,
      actor: { kind: 'user', userId: ctx.actor.userId, role: ctx.actor.role },
      action,
      resourceType: 'WAITLIST_ENTRY',
      resourceId: entryId,
      patient: { kind: 'patient', id: appointment.patientId },
      requestId: ctx.requestId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      metadata: { reason },
    });
  }

  /** `audit_event` de marcar o desmarcar «Adelantar si hay hueco» (DX-210). */
  private recordWantsEarlier(
    appointment: Appointment,
    ctx: AppointmentAuditContext,
  ): Promise<void> {
    return this.audit.record({
      tenantId: ctx.tenantId,
      locationId: ctx.locationId,
      actor: { kind: 'user', userId: ctx.actor.userId, role: ctx.actor.role },
      action: 'UPDATE',
      resourceType: 'APPOINTMENT',
      resourceId: appointment.id,
      patient: { kind: 'patient', id: appointment.patientId },
      requestId: ctx.requestId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      metadata: {
        reason: appointment.wantsEarlier
          ? 'WANTS_EARLIER_ON'
          : 'WANTS_EARLIER_OFF',
      },
    });
  }

  /**
   * DX-509: un sobrecupo que vuelve a contar EN SU HORA (deshacer la llegada,
   * reactivar). Con el hueco del profesional libre deja de ser sobrecupo; si
   * otra cita lo ocupa, solo sigue en sobrecupo si se pide (`keep`), o 409.
   * La EXCLUDE del profesional cierra la carrera al escribir.
   */
  private async overbookAtItsSlot(
    existing: Appointment,
    keep: boolean,
  ): Promise<'clear' | 'keep'> {
    const clash = await this.repo.findOverlapping(
      existing.providerId,
      existing.start,
      existing.end,
      existing.id,
    );
    if (clash.length === 0) return 'clear';
    if (keep) return 'keep';
    throw overbookSlotTaken();
  }

  /**
   * DX-509: `audit_event` del fin (`WALK_IN_OVERBOOK_CLEARED`) o de mantener
   * a sabiendas (`WALK_IN_OVERBOOK_KEPT`) un sobrecupo. Sin el motivo.
   */
  private recordOverbook(
    appointment: Appointment,
    transition: 'clear' | 'keep',
    ctx: AppointmentAuditContext,
  ): Promise<void> {
    return this.audit.record({
      tenantId: ctx.tenantId,
      locationId: ctx.locationId,
      actor: { kind: 'user', userId: ctx.actor.userId, role: ctx.actor.role },
      action: 'UPDATE',
      resourceType: 'APPOINTMENT',
      resourceId: appointment.id,
      patient: { kind: 'patient', id: appointment.patientId },
      requestId: ctx.requestId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      metadata: {
        reason:
          transition === 'clear'
            ? OVERBOOK_AUDIT_REASONS.cleared
            : OVERBOOK_AUDIT_REASONS.kept,
        ...(transition === 'clear' ? { changedFields: ['overbooked'] } : {}),
      },
    });
  }

  /**
   * `audit_event` del movimiento: hora, profesional y (DX-211) sillón antes y
   * después.
   */
  private recordMove(
    before: Appointment,
    after: Appointment,
    ctx: AppointmentAuditContext,
    fromOpening = false,
  ): Promise<void> {
    return this.audit.record({
      tenantId: ctx.tenantId,
      locationId: ctx.locationId,
      actor: { kind: 'user', userId: ctx.actor.userId, role: ctx.actor.role },
      action: 'UPDATE',
      resourceType: 'APPOINTMENT',
      resourceId: before.id,
      patient: { kind: 'patient', id: before.patientId },
      requestId: ctx.requestId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      metadata: {
        reason: 'APPOINTMENT_MOVED',
        move: {
          from: placeOf(before),
          to: placeOf(after),
          // DX-436-bis: el informe «Huecos recuperados» lo cuenta «por la lista».
          ...(fromOpening ? { via: 'OPENING' as const } : {}),
        },
      },
    });
  }

  /** DX-575: el mismo evento cuando la mueve el paciente (sin usuario). */
  private recordPatientMove(
    before: Appointment,
    after: Appointment,
    ctx: PatientMoveContext,
  ): Promise<void> {
    return this.audit.record({
      tenantId: before.tenantId,
      locationId: before.locationId,
      actor: { kind: 'patient' },
      action: 'UPDATE',
      resourceType: 'APPOINTMENT',
      resourceId: before.id,
      patient: { kind: 'patient', id: before.patientId },
      requestId: ctx.request?.requestId ?? null,
      ip: ctx.request?.ip ?? null,
      userAgent: ctx.request?.userAgent ?? null,
      metadata: {
        origin: ctx.origin,
        reason: 'APPOINTMENT_MOVED',
        move: { from: placeOf(before), to: placeOf(after) },
      },
    });
  }

  private requireChairs(): ChairAssignmentService {
    if (!this.chairs) {
      throw new Error('ChairAssignmentService no está configurado');
    }
    return this.chairs;
  }
}

/** Hora, profesional y sillón de una cita, para el evento de moverla. */
const placeOf = (a: Appointment) => ({
  start: a.start.toISOString(),
  end: a.end.toISOString(),
  providerId: a.providerId,
  chairId: a.chairId,
});

/** DX-509: 409 del sobrecupo que no cabe en su hora; se puede mantener. */
function overbookSlotTaken(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: OVERBOOK_SLOT_TAKEN_CODE,
    message: WALK_IN_MESSAGES.overbookSlotTaken,
    canKeepOverbooked: true,
  });
}
