import { MembershipFlagDto } from '../../../memberships';
import { OrthoBalanceFlagDto } from '../../../orthodontics/presentation/dto/ortho.dto';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { AppointmentOrigin, TriageFlag } from '@prisma/client';
import {
  AppointmentStatus,
  CancellationByKind,
  CancellationReasonCode,
} from '@prisma/client';
import { OverdueBalanceDto } from '../../../collections/presentation/dto/collections.dto';
import { CoverageSummaryDto } from '../../../patient-coverages/presentation/dto/coverage-summary.dto';
import { AppointmentTypeSummaryDto } from '../../../appointment-types/presentation/dto/appointment-type.dto';
import { MedicalAlertFlagsDto } from '../../../medical-history/presentation/dto/medical-alerts.dto';
import {
  APPOINTMENT_WARNING_CODES,
  type AppointmentWarningCode,
} from '../../domain/entities/appointment.entity';
import { HOUR_CYCLES } from '../../../../shared/locations/location-regional';
import type { HourCycle } from '../../../../shared/format/regional-format';
import { ChairSummaryDto } from '../../../chairs/presentation/dto/chair.dto';

/** DX-562: la serie de una cita («Serie · 3 de 6»). */
export class AppointmentSeriesRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    minimum: 1,
    maximum: 26,
    description:
      'Posición de la cita en la serie (1..n, por fecha al crearla).',
  })
  index!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    minimum: 1,
    maximum: 26,
    description: 'Citas que se crearon con la serie.',
  })
  total!: number | null;
}

// Response shape for Appointment endpoints — documents the Appointment
// entity contract for Swagger (same convention as BrandingDto /
// StaffMemberDto / PatientDto). The use cases already return values shaped
// exactly like this (Appointment entity, see
// ../../domain/entities/appointment.entity.ts); this class exists purely
// for `@ApiProperty` documentation, not for input validation.
export class AppointmentDto {
  @ApiProperty({ type: [String], format: 'uuid' })
  planItemIds!: string[];
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  tenantId!: string;

  @ApiProperty({ format: 'uuid', description: 'Sede donde ocurre la cita.' })
  locationId!: string;

  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "Patient's first name, joined so a client can label the appointment without fetching the patient list. Null when the join is unavailable.",
  })
  patientFirstName!: string | null;

  @ApiProperty({ type: String, nullable: true })
  patientLastName!: string | null;

  @ApiProperty({ format: 'uuid' })
  providerId!: string;

  @ApiProperty({ format: 'date-time' })
  start!: Date;

  @ApiProperty({ format: 'date-time' })
  end!: Date;

  @ApiProperty({ enum: AppointmentStatus })
  status!: AppointmentStatus;

  @ApiProperty({ type: String, nullable: true })
  reason!: string | null;

  @ApiProperty({ type: String, nullable: true })
  notes!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  createdById!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  appointmentTypeId!: string | null;

  @ApiProperty({
    type: AppointmentTypeSummaryDto,
    nullable: true,
    description:
      'DX-121: tipo embebido (nombre, duración, color #RRGGBB). Se mantiene aunque el tipo se desactive o retire después.',
  })
  appointmentType!: AppointmentTypeSummaryDto | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'Cuándo se generó el enlace de confirmación vigente (DX-005). null si nunca se envió o si la cita se reagendó / cambió de estado después.',
  })
  confirmationSentAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'El paciente pidió que lo llamen desde el enlace de confirmación (la cita sigue SCHEDULED).',
  })
  callbackRequestedAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'DX-126: el paciente respondió al recordatorio de WhatsApp con texto libre («Respondió por WhatsApp»). Se limpia con `callbackRequestedAt`.',
  })
  whatsappReplyAt!: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'DX-126: lo que escribió el paciente (hasta 1000 caracteres), para contestarle por wa.me.',
  })
  whatsappReplyText!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'DX-575: última vez que el paciente gestionó esta cita con el asistente de WhatsApp («Asistente de WhatsApp»); null = nunca.',
  })
  whatsappAssistantAt!: Date | null;

  @ApiProperty({
    description:
      'DX-210: «Adelantar si hay hueco». Se apaga al moverla a un hueco libre.',
  })
  wantsEarlier!: boolean;

  @ApiProperty({
    enum: ['MORNING', 'AFTERNOON', 'ANY'],
    enumName: 'EarlierWindow',
    nullable: true,
    description:
      'DX-437: franja en la que el paciente quiere adelantar la cita (solo con wantsEarlier). null = cualquiera / lo marcó el personal.',
  })
  earlierWindow!: 'MORNING' | 'AFTERNOON' | 'ANY' | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'DX-437: cuándo pidió EL PACIENTE adelantar la cita desde el enlace de confirmación. null = lo marcó el personal o no está marcada.',
  })
  earlierRequestedAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'DX-200: cuándo recepción marcó «Llegó» (reloj del servidor). null en las citas antiguas o si se deshizo la llegada.',
  })
  arrivedAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'DX-200: cuándo pasó al sillón.',
  })
  seatedAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'DX-200: cuándo quedó listo para cobrar.',
  })
  readyForCheckoutAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'DX-279: cuándo se canceló (reloj del servidor). Solo en CANCELLED; null en las canceladas antiguas.',
  })
  cancelledAt!: Date | null;

  @ApiProperty({
    enum: CancellationByKind,
    enumName: 'CancellationByKind',
    nullable: true,
    description:
      'DX-279: quién canceló — PATIENT_LINK (enlace del paciente), STAFF_FOR_PATIENT (el personal por el paciente) o CLINIC (la clínica; nunca tardía).',
  })
  cancelledByKind!: CancellationByKind | null;

  @ApiProperty({
    enum: CancellationReasonCode,
    enumName: 'CancellationReasonCode',
    nullable: true,
    description: 'DX-279: motivo del catálogo cerrado.',
  })
  cancelReasonCode!: CancellationReasonCode | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'DX-279: detalle opcional del motivo (≤ 500). No sale en GET /appointments (como las notas).',
  })
  cancelReasonText!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'DX-279: minutos de aviso entre la cancelación y el inicio (0 si ya había empezado).',
  })
  noticeMinutes!: number | null;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description:
      'DX-279: con menos aviso que el que pedía la política vigente de la sede.',
  })
  lateCancellation!: boolean | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'DX-279: cuándo se marcó la inasistencia (solo en NO_SHOW).',
  })
  noShowMarkedAt!: Date | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'DX-279: versión de la política comunicada al paciente (la rellena DX-291; hoy null).',
  })
  policyVersionId!: string | null;

  @ApiProperty({
    enum: TriageFlag,
    enumName: 'TriageFlag',
    isArray: true,
    description:
      'DX-470: señales de triaje de recepción (dolor, inflamación, infección, fiebre, sangrado, traumatismo). Datos de salud: no salen en la agenda (GET /appointments), ni en vistas públicas ni recordatorios.',
  })
  triageFlags!: TriageFlag[];

  @ApiProperty({
    type: String,
    nullable: true,
    maxLength: 200,
    description:
      'DX-470: nota de triaje (≤ 200). Mismo alcance que `triageFlags`.',
  })
  triageNote!: string | null;

  @ApiProperty({ description: 'DX-470: nació en «Atender sin cita».' })
  walkIn!: boolean;

  @ApiProperty({
    enum: AppointmentOrigin,
    enumName: 'AppointmentOrigin',
    description:
      'DX-016: STAFF = la agendó el personal; ONLINE = reserva online del paciente (marca «Online» en la agenda).',
  })
  origin!: AppointmentOrigin;

  @ApiProperty({
    description:
      'DX-470: sobrecupo anotado (sin hueco reservado libre). No ocupa el hueco del profesional: otra cita puede solaparse con ella.',
  })
  overbooked!: boolean;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'DX-211: sillón de la cita; null = sin sillón.',
  })
  chairId!: string | null;

  @ApiProperty({
    type: () => ChairSummaryDto,
    nullable: true,
    description:
      'DX-211: el sillón embebido (nombre y si sigue activo), aunque se haya desactivado después.',
  })
  chair!: ChairSummaryDto | null;

  @ApiPropertyOptional({
    type: () => AppointmentSeriesRefDto,
    description:
      'DX-562: la serie («cada N semanas») que creó la cita, con su posición y el total. Ausente si no es de una serie. Mover o cancelar la cita suelta (`PATCH /appointments/:id`) no la saca de la serie; «esta y las siguientes» van por `/appointments/series/:id/…`.',
  })
  series?: AppointmentSeriesRefDto;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    description:
      'DX-563: bloque familiar con el que se agendó, compartido por las citas de los demás miembros. Ausente si no es de un bloque. Mover o cancelar esta cita no toca las otras.',
  })
  familyBlockId?: string;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: Date;
}

/**
 * Respuesta de agendar o mover una cita (DX-122): la cita y los avisos que no
 * impiden la operación, en español (p. ej. «La cita cae en un bloqueo que
 * permite agendar: Almuerzo (13:00–14:00).»). Vacío si no hay ninguno.
 */
/**
 * DX-273 (revisión DX-271, I2): un tratamiento de la cita que sigue reservado
 * en OTRA cita viva (la reserva se quedó allí al marcar «Llegó»).
 */
export class PlanItemReservedElsewhereDto {
  @ApiProperty({ format: 'uuid' })
  planItemId!: string;

  @ApiProperty({
    description: 'Nombre del procedimiento (catálogo, en español).',
    example: 'Implante',
  })
  name!: string;

  @ApiProperty({ example: '36' })
  toothNumber!: string;

  @ApiProperty({
    description:
      'DX-293: la cita que lo reserva es de hoy (día civil de su sede) con el paciente en la clínica (ARRIVED, IN_CHAIR o READY_FOR_CHECKOUT). Entonces «Traer a esta cita» responde 409 (DX-288): la web no lo ofrece y explica dónde está la reserva. Una titular olvidada en la clínica de un día anterior o una cita futura: false.',
    example: false,
  })
  heldInClinic!: boolean;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'La cita que lo reserva. null si su sede no está permitida al usuario (DX-089); solo pasa con heldInClinic true: las demás reservas de sedes no permitidas no se listan.',
  })
  appointmentId!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Inicio de esa cita. null si su sede no está permitida.',
  })
  start!: Date | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Sede de esa cita. null si no está permitida.',
  })
  locationId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Nombre de la sede de esa cita. null si no está permitida.',
    example: 'Sede Norte',
  })
  locationName!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Zona IANA de esa sede: la fecha se muestra en ella. null si no está permitida.',
    example: 'UTC',
  })
  timeZone!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'G1-B: formato regional (BCP 47) de esa sede, en crudo: la fecha se pinta con él. null si la sede no está permitida y también si no lo tiene (sede por configurar: la web lo distingue por `locationId`).',
    example: 'en-US',
  })
  locale!: string | null;

  @ApiProperty({
    enum: [...HOUR_CYCLES],
    nullable: true,
    description:
      'G1-B: reloj de esa sede (12 h o 24 h), en crudo. null si la sede no está permitida y también si no lo tiene.',
    example: 'h12',
  })
  hourCycle!: HourCycle | null;
}

/** DX-273: el mínimo de una visita del plan antes y después de la salida. */
export class VisitMinimumChangeDto {
  @ApiProperty({ format: 'uuid' })
  planId!: string;

  @ApiProperty({ description: 'Visita siguiente (2 si la cita era de la 1).' })
  visit!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2027-01-20',
    description:
      'Mínimo (día civil en la zona de la sede del plan) antes de sacar la cita de COMPLETED. null = sin mínimo clínico.',
  })
  minimumDayBefore!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      'Mínimo recalculado: la última cita de la visita anterior que SIGUE completada más el intervalo. null = ninguna sigue completada (o intervalo 0): se puede agendar desde hoy.',
  })
  minimumDayAfter!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'La cita completada que fija ahora el mínimo, o null.',
  })
  anchorAppointmentIdAfter!: string | null;
}

/** DX-446: reserva saltada con permiso (bloques y motivo). */
export class ReservedOverrideDto {
  @ApiProperty({ type: [String], format: 'uuid' })
  blockIds!: string[];

  @ApiProperty()
  reason!: string;
}

/** DX-273: resultado de sacar una cita de COMPLETED. */
export class CompletedExitDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'Fila de `appointment_status_reversals` con el motivo; el `audit_event` COMPLETED_EXIT la enlaza en `params.reversalId`.',
  })
  reversalId!: string;

  @ApiProperty({ description: 'El motivo, recortado.' })
  reason!: string;

  @ApiProperty({ type: [VisitMinimumChangeDto] })
  visitMinimums!: VisitMinimumChangeDto[];
}

export class AppointmentWriteDto extends AppointmentDto {
  @ApiProperty({
    type: [String],
    description:
      'Avisos en español que no impiden la operación (p. ej. «Fuera del horario del profesional en Sede Norte (jueves 22/10: 14:00–19:00).»).',
  })
  warnings!: string[];

  @ApiProperty({
    enum: APPOINTMENT_WARNING_CODES,
    enumName: 'AppointmentWarningCode',
    isArray: true,
    description:
      'DX-233: código de cada aviso, en el mismo orden que `warnings`: SCHEDULE_BLOCK (bloqueo que deja agendar, DX-122) o PROVIDER_OFF_SCHEDULE (fuera del horario del profesional en la sede).',
  })
  warningCodes!: AppointmentWarningCode[];

  @ApiProperty({
    type: [PlanItemReservedElsewhereDto],
    description:
      'DX-273: tratamientos de esta cita que siguen reservados en OTRA cita viva (p. ej. al marcar «Llegó», la reserva se quedó en la cita futura). Solo citas de sedes permitidas al usuario (DX-089): las de otras sedes se omiten, salvo la de hoy con el paciente en la clínica, que sale con `heldInClinic` y sin cita, hora ni sede (DX-293). Vacío en una cita cancelada, no-show o completada. Si la cita que lo reservaba se cancela, se marca no-show o lo quita, la cita más temprana con el paciente en la clínica recupera la reserva en esa misma transacción (auditado `PLAN_ITEM_RESERVATION_RECOVERED`). Para moverla: `POST /appointments/:id/plan-items/:planItemId/claim` (no con `heldInClinic`: daría 409).',
  })
  planItemsReservedElsewhere!: PlanItemReservedElsewhereDto[];

  @ApiPropertyOptional({
    type: CompletedExitDto,
    description:
      'DX-273: solo al sacar la cita de COMPLETED. El motivo y cómo queda el mínimo de la visita siguiente de cada plan afectado.',
  })
  completedExit?: CompletedExitDto;

  @ApiPropertyOptional({
    type: () => ReservedOverrideDto,
    description:
      'DX-446: solo si la cita se agendó o movió a un hueco reservado saltándose la reserva (con `overrideReason`). El motivo queda en `appointment_reserved_overrides`, no en `audit_event`.',
  })
  reservedOverride?: ReservedOverrideDto;
}

/**
 * Una cita de GET /appointments (la agenda) con la marca «Saldo vencido» de su
 * paciente (DX-150). El importe (`balance.amounts`) solo llega a ADMIN y
 * RECEPTION; DENTIST y ASSISTANT ven la marca y los días. `coverage` (DX-153)
 * resume la cobertura principal del paciente, sin número de afiliado.
 * `medicalAlerts` (DX-247): solo banderas de la anamnesis, nunca su contenido.
 */
/** DX-279: inasistencias y cancelaciones tardías del paciente (12 meses). */
export class PatientIncidentCountsDto {
  @ApiProperty({ example: 2 })
  noShows!: number;

  @ApiProperty({ example: 1 })
  lateCancellations!: number;
}

export class AppointmentListItemDto extends OmitType(AppointmentDto, [
  'notes',
  'cancelReasonText',
  'triageFlags',
  'triageNote',
] as const) {
  @ApiProperty({
    type: PatientIncidentCountsDto,
    description:
      'DX-279: inasistencias y cancelaciones tardías del paciente en los últimos 12 meses, en las sedes permitidas al usuario (DX-089), calculadas para todo el lote en una consulta (sin N+1). Las de la clínica no cuentan.',
  })
  attendance!: PatientIncidentCountsDto;

  @ApiProperty({ type: OverdueBalanceDto })
  balance!: OverdueBalanceDto;

  @ApiProperty({ type: CoverageSummaryDto })
  coverage!: CoverageSummaryDto;

  @ApiProperty({
    type: OrthoBalanceFlagDto,
    description:
      'DX-285: «Ortodoncia: saldo vencido»: un cargo de ortodoncia realizado y sin pagar de hace más de los días del ajuste de la clínica (30 de fábrica). Por lote, sin importe.',
  })
  orthoBalance!: OrthoBalanceFlagDto;

  @ApiProperty({
    type: MembershipFlagDto,
    nullable: true,
    description:
      'DX-206: «Socio · al día / en mora» de un plan de la clínica; null si no es socio.',
  })
  membership!: MembershipFlagDto | null;

  @ApiProperty({
    type: MedicalAlertFlagsDto,
    description:
      'DX-247: banderas médicas del paciente (alerta, premedicación, anamnesis al día / caducada / ausente). Sin alérgenos, condiciones, medicamentos ni notas.',
  })
  medicalAlerts!: MedicalAlertFlagsDto;
}

/** DX-279: vista previa del aviso si se cancelara ahora. */
export class CancellationPolicyRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 3 })
  version!: number;

  @ApiProperty({ example: 24 })
  noticeHours!: number;
}

export class CancellationPreviewDto {
  @ApiProperty({ format: 'uuid' })
  appointmentId!: string;

  @ApiProperty({
    example: 300,
    description: 'Minutos que faltan para el inicio (0 si ya empezó), en UTC.',
  })
  noticeMinutes!: number;

  @ApiProperty({
    description:
      'Si el paciente cancelara ahora, sería tardía (menos aviso que la política). Una cancelación de la clínica nunca lo es.',
  })
  lateCancellation!: boolean;

  @ApiProperty({
    type: CancellationPolicyRefDto,
    nullable: true,
    description: 'Política vigente de la sede de la cita; null = sin política.',
  })
  policy!: CancellationPolicyRefDto | null;
}

/** DX-279: una sede en el resumen de asistencia del paciente. */
export class LocationAttendanceDto extends PatientIncidentCountsDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty({ example: 'Sede principal' })
  locationName!: string;

  @ApiProperty({
    example: 6,
    description:
      'Citas de la ventana que ya empezaron (cualquier estado). No es el denominador de las incidencias: una cancelación tardía puede ser de una cita futura.',
  })
  appointments!: number;
}

export class AttendanceTotalsDto extends PatientIncidentCountsDto {
  @ApiProperty({
    example: 6,
    description:
      'Citas que ya empezaron. Las cancelaciones tardías pueden incluir citas futuras: no se lea como ratio.',
  })
  appointments!: number;
}

export class PatientAttendanceSummaryDto {
  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty({ format: 'date-time', description: 'Hace 12 meses (UTC).' })
  since!: Date;

  @ApiProperty({ format: 'date-time', description: 'Instante del cálculo.' })
  until!: Date;

  @ApiProperty({ type: AttendanceTotalsDto })
  totals!: AttendanceTotalsDto;

  @ApiProperty({
    type: [LocationAttendanceDto],
    description:
      'Solo las sedes con citas en la ventana y permitidas al usuario (DX-089), por nombre.',
  })
  byLocation!: LocationAttendanceDto[];
}
