import type {
  AppointmentArrivalSource,
  ClinicRole,
  RecallContactChannel,
} from '@prisma/client';
import {
  AppointmentOrigin,
  AppointmentStatus,
  CancellationByKind,
  CancellationReasonCode,
  Prisma,
} from '@prisma/client';
import type {
  AuditRequestContext,
  AuditRequestMeta,
} from '../../../audit/domain/audit-request-context';
import type { CurrentPolicyRef } from '../../../cancellation-policies/domain/cancellation-policy';
import {
  Appointment,
  CompletedExit,
  PlanItemReservedElsewhere,
} from '../entities/appointment.entity';

// NOTE: deliberately NO `tenantId`/`id`/`status` field — the tenant comes from
// the guarded request context (never the client, same convention as
// CreatePatientRepoInput / CreateToothRecordRepoInput). `status` always
// starts at the schema default (SCHEDULED) on create; there is no way to
// create an appointment in any other status.
/** DX-465: el contacto «Agendó» que acompaña a una cita agendada desde recall. */
export interface AppointmentRecallContactInput {
  recallId: string;
  channel: RecallContactChannel;
  note: string | null;
}

export interface CreateAppointmentRepoInput {
  planItemIds?: string[];
  patientId: string;
  providerId: string;
  start: Date;
  end: Date;
  reason?: string;
  notes?: string;
  createdById?: string;
  /** DX-556: rol de quien la crea (la auditoría del prospecto que mueve). */
  actorRole?: ClinicRole | null;
  /** DX-121: tipo ya validado (de esta clínica y activo) por el use-case. */
  appointmentTypeId?: string;
  /**
   * DX-122: sede de la cita cuando NO es la del request (agendar desde
   * «Pendientes»: la de la entrada). Ya validada por quien la pasa.
   */
  locationId?: string;
  /**
   * DX-122: la entrada de pendientes que esta cita resuelve. En la MISMA
   * transacción pasa a SCHEDULED, solo si sigue OPEN; si no, 409 y no se crea
   * la cita.
   */
  waitlistEntryId?: string;
  /** DX-210: «Adelantar si hay hueco» (por defecto false). */
  wantsEarlier?: boolean;
  /** DX-211: sillón ya validado (de esta clínica, de la sede y activo). */
  chairId?: string;
  /** DX-263: lote de importación que crea la cita. */
  importBatchId?: string;
  /** DX-016: ONLINE = la crea la reserva online (por defecto STAFF). */
  origin?: AppointmentOrigin;
  /**
   * DX-465: agendar desde la lista de recall. El «Agendó» de ESE recall sale
   * con este canal y esta nota (ya recortada); se valida en la transacción
   * (del paciente, de una sede permitida).
   */
  recallContact?: AppointmentRecallContactInput;
  /**
   * Revisión DX-465 (ruling 5): la traza de la petición (request id, IP, user
   * agent) para los eventos que el alta escribe en su transacción (el
   * «Agendó» del recall, el prospecto). Sin ella, null.
   */
  requestMeta?: AuditRequestMeta;
  /**
   * DX-016: trabajo extra en la MISMA transacción que el alta, tras crear la
   * cita (la fila de la reserva online y su auditoría). Si lanza, no se crea
   * nada.
   */
  inTransaction?: (
    tx: Prisma.TransactionClient,
    appointment: { id: string; locationId: string },
  ) => Promise<void>;
}

export interface UpdateAppointmentRepoInput {
  planItemIds?: string[];
  start?: Date;
  end?: Date;
  /** DX-121: mover la cita a otro profesional (ya validado por el use-case). */
  providerId?: string;
  /** DX-211: cambiar o quitar (`null`) el sillón, ya validado por el use-case. */
  chairId?: string | null;
  status?: AppointmentStatus;
  reason?: string | null;
  notes?: string | null;
  /** Solo para limpiarlos (DX-005): los fija el flujo de confirmación, no el PATCH. */
  confirmationSentAt?: null;
  callbackRequestedAt?: null;
  /** DX-126: «Respondió por WhatsApp», solo para limpiarla con el aviso de llamada. */
  whatsappReplyAt?: null;
  whatsappReplyText?: null;
  /**
   * DX-005/DX-121: revoca, en la MISMA transacción, los enlaces de confirmación
   * aún sin responder. Hace falta además de limpiar `confirmationSentAt`: el
   * enlace caduca solo si cambia la hora de inicio o el estado, así que mover la
   * cita a otro profesional a la misma hora lo dejaría vigente.
   */
  revokeConfirmations?: boolean;
  /**
   * DX-122: la cita pasa a CANCELLED o NO_SHOW: en la MISMA transacción se crea
   * su entrada OPEN en «Pendientes por agendar» (una sola por cita, aunque el
   * estado cambie dos veces).
   */
  enqueueWaitlist?: { createdById: string | null };
  /**
   * DX-122 (revisión H1): la cita deja de estar cancelada o no-show (vuelve a
   * agendada, confirmada o completada): su entrada OPEN de «Pendientes» se
   * cierra en la MISMA transacción, resuelta por la propia cita.
   */
  resolveWaitlist?: { resolvedById: string | null };
  /** DX-210: «Adelantar si hay hueco». */
  wantsEarlier?: boolean;
  /**
   * DX-210: mover la cita a un hueco libre SOLO si sigue marcada «Adelantar si
   * hay hueco» y agendada o confirmada. La condición y el cambio van en la
   * misma sentencia (a prueba de carreras): si ya no se cumple, 409.
   */
  requireWantsEarlier?: boolean;
  /** DX-200: horas del flujo en la clínica (las fija el use-case, nunca el cliente). */
  arrivedAt?: Date | null;
  seatedAt?: Date | null;
  readyForCheckoutAt?: Date | null;
  /** DX-200: a qué vuelve «Deshacer llegada»; null al salir de ARRIVED. */
  preArrivalStatus?: AppointmentStatus | null;
  /**
   * DX-265: quién marcó la llegada si no fue el personal (null = el personal).
   * Lo fija el use-case al entrar en ARRIVED; sin llegada se borra con ella.
   */
  arrivalSource?: AppointmentArrivalSource | null;
  /**
   * DX-200: cambiar el estado SOLO si sigue siendo este (condición y cambio en
   * la misma sentencia): si otra persona lo cambió antes, 409 y nada cambia.
   */
  expectStatus?: AppointmentStatus;
  /**
   * DX-273: el PATCH saca la cita de COMPLETED. En la misma transacción se
   * guarda el motivo (`appointment_status_reversals`), se recalcula el mínimo
   * de la visita siguiente y se escribe su `audit_event`.
   */
  completedExit?: { reason: string; audit: AuditRequestContext };
  /**
   * DX-273 (revisión I1): quién hace el cambio, para auditar la reserva que
   * recupera una cita en la clínica cuando esta deja de tenerla.
   */
  audit?: AuditRequestContext;
  /**
   * DX-279: la cita pasa a CANCELLED. Con la fila bloqueada, el repositorio
   * calcula los minutos de aviso y si es tardía contra la política VIGENTE de
   * la sede de la cita, y lo guarda todo en la misma sentencia que el estado.
   */
  cancel?: CancellationWrite;
  /** DX-279: la cita sale de CANCELLED: se borran los datos de cancelación. */
  clearCancellation?: true;
  /** DX-279: hora en que se marca NO_SHOW; null al salir de NO_SHOW. */
  noShowMarkedAt?: Date | null;
  /**
   * DX-509: la cita deja de ser sobrecupo (se movió, o se deshizo la llegada
   * o se reactivó con su hueco libre) y pasa a contar en la EXCLUDE del
   * profesional. Solo se apaga: un sobrecupo nace en «Atender sin cita».
   */
  overbooked?: false;
  /**
   * DX-267-bis: la cita se reactiva (CANCELLED/NO_SHOW → SCHEDULED/CONFIRMED)
   * en su hora: con el candado de la agenda y volviendo a mirar los bloqueos
   * dentro de la transacción, como al mover (DX-149). Lo decide el caso de
   * uso, nunca el cliente.
   */
  recheckSlot?: true;
}

/** DX-279: lo que el caso de uso decide de una cancelación. */
export interface CancellationWrite {
  byKind: CancellationByKind;
  reasonCode: CancellationReasonCode | null;
  reasonText: string | null;
  /** Reloj del servidor (UTC). */
  at: Date;
  /** La cita estaba en la clínica o completada: nunca es tardía (M1). */
  attended: boolean;
}

/** La cita actualizada y, si se creó, la entrada de pendientes (DX-122). */
export interface AppointmentUpdate {
  appointment: Appointment;
  /** Id de la entrada OPEN creada ahora; `null` si no se creó (o ya existía). */
  waitlistEntryId: string | null;
  /**
   * Id de la entrada que se reabrió: la cita se reactivó (cerrando su entrada)
   * y ahora vuelve a cancelarse o no-show; `null` si no hubo que reabrir.
   */
  reopenedWaitlistEntryId: string | null;
  /** Id de la entrada que se cerró al reactivar la cita; `null` si no había. */
  resolvedWaitlistEntryId: string | null;
  /** DX-273: solo si el PATCH sacó la cita de COMPLETED. */
  completedExit?: CompletedExit;
}

/** Resultado de «Traer a esta cita» (DX-273). */
export interface PlanItemClaim {
  appointment: Appointment;
  /** La cita que lo reservaba y lo deja de reservar; null si ninguna. */
  fromAppointmentId: string | null;
}

export interface ListAppointmentsByRangeParams {
  from: Date;
  to: Date;
  providerId?: string;
  /** DX-121: columnas de la vista Día (ids ya validados contra el personal). */
  providerIds?: string[];
  /** DX-121: sede explícita; si falta, la sede del request (X-Location-Id). */
  locationId?: string;
  /** DX-211: solo las citas de estos sillones (ids ya validados contra la sede). */
  chairIds?: string[];
}

export interface ListUpcomingAppointmentsParams {
  from: Date;
  to: Date;
  limit: number;
}

/** DX-200: panel «En clínica» de una sede y un día civil. */
export interface ListInClinicParams {
  locationId: string;
  /** Instantes del día civil en la zona de la sede: `[from, to)` sobre `start`. */
  from: Date;
  to: Date;
  /** Solo las citas de este profesional (DENTIST: «Te esperan»). */
  providerId?: string;
}

/** Una cita del panel con el nombre de su profesional y si es urgente. */
export interface InClinicAppointment extends Appointment {
  providerName: string | null;
  /** DX-588: turno del día en la sede (al marcar «Llegó»). */
  turnNumber: number | null;
  /** DX-265: la llegada la marcó el paciente (enlace o QR); null = el personal. */
  arrivalSource: AppointmentArrivalSource | null;
  /** DX-470: el tipo de la cita es de urgencia (aunque se haya desactivado). */
  urgent: boolean;
}

/**
 * DX-275: una cita completada del día con sus horas del flujo, para marcar en
 * el panel las que el informe «Tiempos» dejará fuera. Sin historia clínica.
 */
export interface CompletedFlowAppointment {
  id: string;
  patientId: string;
  patientFirstName: string | null;
  patientLastName: string | null;
  providerId: string;
  providerName: string | null;
  start: Date;
  end: Date;
  arrivedAt: Date | null;
  seatedAt: Date | null;
  readyForCheckoutAt: Date | null;
}

export const APPOINTMENT_REPOSITORY = Symbol('APPOINTMENT_REPOSITORY');

export interface AppointmentRepository {
  create(input: CreateAppointmentRepoInput): Promise<Appointment>;

  /**
   * DX-089: la sede en la que `create` escribiría una cita sin sede explícita
   * (la del request; sin cabecera, la primera permitida del restringido o la
   * principal). El caso de uso la usa para comprobar profesional ↔ sede.
   */
  resolveWriteLocationId(): Promise<string>;
  findById(id: string): Promise<Appointment | null>;

  /**
   * Non-deleted appointments whose `start` falls within `[from, to)`,
   * optionally narrowed to a single provider, ordered by `start` ASC.
   */
  listByRange(params: ListAppointmentsByRangeParams): Promise<Appointment[]>;

  /**
   * Como `listByRange` sin profesional, pero cortado EN LA BD a las primeras
   * `limit` citas por `start` ASC (DX-043): lo sirven
   * `appointments_tenant_start_live_idx` (consolidado) y
   * `appointments_tenant_location_start_idx` (con sede).
   */
  listUpcoming(params: ListUpcomingAppointmentsParams): Promise<Appointment[]>;

  /**
   * Non-deleted, non-CANCELLED appointments for `providerId` whose
   * `[start, end)` interval overlaps the given `[start, end)` interval
   * (half-open — back-to-back appointments where one's `end` equals the
   * other's `start` do NOT overlap). Pass `excludeId` when re-checking a
   * reschedule so the appointment being updated doesn't collide with
   * itself.
   */
  findOverlapping(
    providerId: string,
    start: Date,
    end: Date,
    excludeId?: string,
  ): Promise<Appointment[]>;

  /**
   * Igual que `findOverlapping` pero por PACIENTE: citas activas y no canceladas
   * del paciente que se solapan con `[start, end)`. Un paciente no puede estar
   * en dos sillones a la vez, así que esto es tan inválido como el solape por
   * profesional. `excludeId` permite excluir la propia cita al reagendar.
   */
  findOverlappingForPatient(
    patientId: string,
    start: Date,
    end: Date,
    excludeId?: string,
  ): Promise<Appointment[]>;

  /**
   * DX-211: igual que `findOverlapping` pero por SILLÓN: citas vivas y no
   * canceladas de ese sillón que se solapan con `[start, end)` (un sobrecupo
   * también ocupa el sillón). Es el pre-check de la EXCLUDE
   * appointments_no_overlap_per_chair.
   */
  findOverlappingForChair(
    chairId: string,
    start: Date,
    end: Date,
    excludeId?: string,
  ): Promise<Appointment[]>;

  update(
    id: string,
    patch: UpdateAppointmentRepoInput,
  ): Promise<AppointmentUpdate>;

  /**
   * DX-200 «Deshacer llegada»: si la cita SIGUE en ARRIVED, vuelve al estado
   * previo y borra la hora de llegada, en una sola sentencia condicional.
   * `null` si ya no estaba en ARRIVED (otra persona la movió) o no existe.
   * DX-509: con `clearOverbooked`, en la MISMA sentencia deja de ser
   * sobrecupo (la EXCLUDE del profesional decide si su hueco sigue libre).
   */
  undoArrival(
    id: string,
    options?: { clearOverbooked?: boolean },
  ): Promise<Appointment | null>;

  /**
   * DX-200: citas vivas de la sede en ARRIVED, IN_CHAIR o READY_FOR_CHECKOUT
   * cuyo `start` cae en `[from, to)`, opcionalmente de un profesional.
   */
  listInClinic(params: ListInClinicParams): Promise<InClinicAppointment[]>;

  /**
   * DX-275: citas vivas COMPLETED de la sede cuyo `start` cae en `[from, to)`
   * (opcionalmente de un profesional), con sus horas del flujo.
   */
  listCompletedFlow(
    params: ListInClinicParams,
  ): Promise<CompletedFlowAppointment[]>;

  /**
   * DX-273: por cita, sus tratamientos (vínculo vivo pero sin reserva) que
   * reserva OTRA cita viva, solo de sedes permitidas al usuario. Las citas sin
   * ninguno no salen en el mapa.
   */
  findPlanItemsReservedElsewhere(
    appointmentIds: readonly string[],
  ): Promise<Map<string, PlanItemReservedElsewhere[]>>;

  /**
   * DX-273 «Traer a esta cita»: en una transacción, la cita (en la clínica)
   * pasa a reservar el tratamiento y la que lo reservaba deja de hacerlo, con
   * un `audit_event` en cada una.
   */
  claimPlanItem(
    appointmentId: string,
    planItemId: string,
    audit: AuditRequestContext,
  ): Promise<PlanItemClaim>;

  /**
   * DX-279: política de cancelación VIGENTE de una sede (la versión de mayor
   * número), o `null` si la sede no tiene. La usa la vista previa del aviso.
   */
  currentCancellationPolicy(
    locationId: string,
  ): Promise<CurrentPolicyRef | null>;
}
