/**
 * Metadata de un evento de auditoría (DX-009). Lista CERRADA a propósito: un
 * evento dice QUIÉN tocó QUÉ y CUÁNDO, nunca el contenido. Ni texto de la
 * historia clínica, ni alergias, ni diagnósticos, ni firmas, ni importes: solo
 * nombres de campo, ids de la ruta y códigos.
 */
import { MAX_ALLOCATION_LINES } from '../../payments/domain/allocation-rules';
import { MAX_HOLIDAYS_PER_FILE } from '../../location-calendar/domain/holiday-rules';
import { parseCivilDate } from '../../../shared/time/civil-day';
import { ClinicRole, ExtraPermission } from '@prisma/client';
import { round2 } from '../../../shared/money/money';
import {
  LIVE_PUBLIC_LINK_KINDS,
  type LivePublicLinkCounts,
} from '../../patients/domain/live-public-links';
import { MERGE_TABLE_CATEGORY } from '../../patient-merge/domain/merge-categories';

export interface AuditMetadata {
  /** Campos que traía la petición de escritura (nombres, nunca valores). */
  changedFields?: string[];
  /** Parámetros de la ruta: UUIDs o números cortos (p. ej. el diente FDI). */
  params?: Record<string, string>;
  /** Código de resultado, p. ej. `INVALID_CREDENTIALS` en un login fallido. */
  reason?: string;
  /** DX-021-bis: sesiones que cerró endurecer la política de MFA (un recuento). */
  sessionsClosed?: number;
  /**
   * DX-101: fallos de verificación de un enlace de acceso del paciente,
   * agregados (0..5) en el acierto o en el bloqueo. Nunca la fecha introducida.
   */
  failedAttempts?: number;
  /**
   * DX-053: exportación de los datos de la clínica (pedirla o descargarla):
   * solo recuentos del ZIP (bytes, ficheros y filas), nunca su contenido.
   */
  clinicExport?: AuditClinicExport;
  /**
   * DX-121: cita movida — hora y profesional antes y después. Solo instantes
   * ISO y uuids: ni paciente, ni motivo, ni notas.
   */
  move?: {
    from: AuditAppointmentSlot;
    to: AuditAppointmentSlot;
    /**
     * DX-436-bis: `OPENING` = «Asignar» desde «Ocupar este hueco» (una cita
     * «quiere antes» adelantada a un hueco liberado). Sin él, un reagendado.
     */
    via?: 'OPENING';
  };
  /**
   * DX-200: cambio de estado de una cita en el flujo de la clínica (llegó, en
   * sillón, listo para cobrar, salida, «Deshacer llegada»): solo los códigos
   * del estado antes y después.
   */
  status?: AuditStatusChange;
  /**
   * DX-128: de dónde salió un cambio de canal, de opt-in de WhatsApp o una
   * baja de recordatorios: en persona, enlace, mensaje del paciente, o
   * anotado por el personal. DX-150: `JOB` = lo hizo un trabajo programado
   * (el barrido de cobranza que cierra compromisos de pago), sin usuario.
   */
  origin?: AuditOrigin;
  /**
   * DX-191: búsqueda «¿quién recibió este lote / esta referencia?» de
   * implantes (y su CSV): el lote y la REF buscados (códigos de producto del
   * fabricante, no datos del paciente) y cuántas filas salieron.
   */
  search?: AuditSearch;
  /**
   * DX-215: cambio de estado de un recurso que no lo dice el `reason` solo
   * (un compromiso de pago CUMPLIDO que vuelve a ABIERTO o pasa a INCUMPLIDO al
   * anular su abono). Solo códigos de estado.
   */
  statusChange?: AuditStatusChange;
  /**
   * DX-233: horario de un profesional antes y después (semanal o una
   * excepción por fecha). Solo ids de sede, días, fechas y minutos: es
   * configuración de la agenda, sin datos de pacientes. Un lado vacío = no
   * había (o ya no hay) nada.
   */
  scheduleChange?: AuditScheduleChange;
  /**
   * DX-107: lote de importación de pacientes — SHA-256 del fichero, modo de
   * duplicados y totales (solo números). Ni el nombre del fichero ni filas.
   * DX-262: y su hoja de saldos — hash, contadores y el total por moneda
   * (importe AGREGADO del lote, pedido por el criterio de auditoría; nunca
   * el de un paciente ni su documento).
   */
  importBatch?: AuditImportBatch;
  /**
   * DX-273: al sacar una cita de COMPLETED, el mínimo de la visita siguiente
   * de cada plan afectado antes y después (día civil, o null = sin mínimo).
   * Solo ids, números y fechas: el motivo escrito va en
   * `appointment_status_reversals` (`params.reversalId`).
   */
  visitMinimums?: AuditVisitMinimum[];
  /**
   * DX-050: quién realizó un ítem del plan, en qué sede y cuándo, antes y
   * después de que un ADMIN lo corrija o de que el ítem salga de «Realizado».
   * Solo uuids e instantes ISO (null = sin atribuir).
   */
  attribution?: { before: AuditAttributionSide; after: AuditAttributionSide };
  /**
   * DX-279: una cita cancelada desde la agenda: quién (código), el código del
   * motivo, los minutos de aviso y si fue tardía. Nunca el texto libre del
   * motivo (va en la cita).
   */
  cancellation?: AuditCancellation;
  /**
   * DX-300: avisos de seguridad de una receta emitida: versión de las reglas,
   * CÓDIGOS de los bloqueantes y de los informativos, y si se confirmaron con
   * motivo. Nunca el texto del aviso (nombra fármacos de la anamnesis) ni el
   * del motivo: van sellados en la receta.
   */
  prescriptionSafety?: AuditPrescriptionSafety;
  /**
   * DX-307: avisos de la anestesia registrada en una evolución (dosis máxima
   * por peso, tope absoluto, alergia): versión de las reglas, CÓDIGOS y si se
   * confirmaron con motivo. Mismo formato que `prescriptionSafety`; ni los mg,
   * ni el texto del aviso ni el del motivo (van sellados en el registro).
   */
  anesthesiaSafety?: AuditPrescriptionSafety;
  /**
   * SEC-049: alta, cambio o verificación de una cobertura: el tipo de
   * pagador, los 4 últimos caracteres alfanuméricos del nº de afiliado (null
   * si no hay o es más corto) y si quedó verificada. Nunca el número entero.
   */
  coverage?: AuditCoverage;
  /**
   * SEC-053: una edición de la cobertura que cambió su vigencia: las fechas
   * (días civiles o null = abierta) antes y después y si borró la
   * verificación del ADMIN. Solo fechas y un booleano: nada del paciente.
   */
  coverageValidity?: AuditCoverageValidityChange;
  /**
   * DX-319: nº de registro sanitario de una sede y si sale en los documentos,
   * antes y después. Es la única excepción de texto: un dato público de la
   * SEDE (el que se imprime para el paciente), nunca de un paciente; hasta 64
   * caracteres sin saltos de línea ni caracteres de control.
   */
  healthRegistration?: AuditHealthRegistrationChange;
  /**
   * DX-051: reasignación de la imputación de un abono por un ADMIN: moneda
   * del plan, modo (MANUAL/AUTO) y las líneas (uuid del ítem e importe)
   * antes y después. Importes de la imputación pedidos por la spec (§8);
   * nada del paciente.
   */
  allocation?: AuditAllocation;
  /**
   * DX-377: abono con referencia. Si se confirmó una referencia repetida y
   * los ids de los abonos con los que coincidía. Ni la referencia ni el texto
   * del motivo (van en el abono, `resourceId`).
   */
  paymentReference?: AuditPaymentReference;
  /**
   * DX-570: abono en efectivo con vuelto. Lo recibido, la moneda del abono,
   * la diferencia sumada al abono y cada línea del vuelto (moneda, importe,
   * método base, su equivalente y si llevaba referencia). Nunca la
   * referencia: va en el abono (`resourceId`).
   */
  cashChange?: AuditCashChange;
  /**
   * DX-402: un abono congeló como tasa de respaldo la tasa manual de un día
   * anterior a `manualSince` (un día sin tasa del proveedor): el día de la
   * tasa, desde cuándo rige la manual y las monedas de la cotización. Ni
   * importes ni la tasa (van en el abono, `resourceId`).
   */
  exchangeRateBackup?: AuditExchangeRateBackup;
  /**
   * DX-381: alta de una tasa de cambio manual (`resourceId` = la tasa): la
   * moneda, el día civil y la tasa como decimal en texto. Nada del autor ni
   * de los abonos que la usen.
   */
  exchangeRate?: AuditExchangeRate;
  /**
   * DX-569: al confirmar un pago reportado, la tasa que fijó recepción en vez
   * de la del día (unidades de la moneda que no es USD por 1 USD, decimal en
   * texto) y su motivo: texto de caja escrito por el personal (≤ 280, una
   * línea, sin caracteres de control), no un dato clínico del paciente. Lo
   * pide la revisión del PR #176: sin él, el motivo se perdía.
   */
  rateOverride?: AuditRateOverride;
  /**
   * G1 (R13): moneda, zona y formato de una sede antes y después de una
   * edición, y si quedó revisada. Códigos de configuración de la sede (ISO
   * 4217, IANA, BCP 47); un lado puede traer null (sede sin configurar).
   * G1-B: y el reloj (`h12`/`h23`); los eventos de G1 no lo traen.
   */
  regionalSettings?: AuditRegionalSettingsChange;
  /**
   * DX-316: un cambio del calendario de la sede (`resourceId` = la sede):
   * días hábiles antes y después, la fecha y la clase de un festivo, o los
   * recuentos de una importación. Nunca el nombre del festivo (texto libre).
   */
  locationCalendar?: AuditLocationCalendar;
  /**
   * DX-359: accesos de un miembro del personal antes y después (rol, sedes,
   * nº de registro profesional y especialidad): solo los campos que
   * cambiaron, o un solo lado en un alta (invitación, aceptación, registro).
   * `locationIds: null` = todas las sedes. El registro profesional y la
   * especialidad son la otra excepción de texto: datos profesionales del
   * MIEMBRO (los que imprime la receta), nunca de un paciente; sin saltos de
   * línea ni caracteres de control. Nunca el nombre, el email ni nada de la
   * contraseña.
   */
  staffAccess?: AuditStaffAccessChange;
  /**
   * DX-439: un pendiente de «Pendiente de cerrar» descartado: la sección y el
   * código del motivo. La cita (y el ítem) van en `params`; el texto de
   * «Otro» nunca (queda en `closing_queue_dismissals`, `resourceId`).
   */
  closingQueueDismissal?: AuditClosingQueueDismissal;
  /**
   * DX-446: cita agendada o movida a un hueco reservado saltándose la reserva
   * (ADMIN u odontólogo): la fila de `appointment_reserved_overrides` y los
   * bloques saltados. El MOTIVO escrito nunca (texto libre: queda en esa
   * tabla, como el «Otro» de DX-439).
   */
  reservedSlotOverride?: AuditReservedSlotOverride;
  /**
   * DX-562: una serie de citas creada, cancelada o movida «esta y las
   * siguientes» en UN evento: la serie, las citas que tocó (≤ 26) y, al
   * crear o mover, su inicio (instantes ISO en el mismo orden). Al crear,
   * además, el intervalo en semanas. Ni paciente, ni motivo, ni notas.
   */
  appointmentSeries?: AuditAppointmentSeries;
  /** DX-563: el bloque familiar de la cita. Ni los demás pacientes ni horas. */
  familyBlock?: AuditFamilyBlock;
  /**
   * DX-461: enlaces públicos vivos que se anularon al archivar al paciente,
   * cuántos de cada tipo. Solo números: ni tokens, ni destinatarios, ni ids.
   */
  revokedLinks?: LivePublicLinkCounts;
  /**
   * DX-360: un cambio de la configuración de la clínica (sedes, horarios,
   * recordatorios, dominios, política de datos, catálogos, plantillas e
   * inventario): los campos que cambiaron con su antes y después, o un solo
   * lado en un alta o un retiro. Solo valores cortos de CONFIGURACIÓN
   * (nombres de catálogo, códigos, números, booleanos, hashes); el texto
   * libre o largo (cuerpo de una plantilla, notas, motivo de un movimiento)
   * solo va por su nombre en `changedFields`. Nunca secretos (el token de
   * verificación de un dominio) ni datos de un paciente.
   */
  configChange?: AuditConfigChange;
  /**
   * DX-330: cambio del plazo de conservación de la historia clínica de la
   * clínica: dirección según el plazo vigente, pacientes que quedan
   * protegidos por la reducción (0 en una subida), plazos vigentes antes y
   * después, y si una bajada corrigió una subida de menos de 24 h. Solo
   * códigos y enteros.
   */
  retentionTermChange?: AuditRetentionTermChange;
  /**
   * DX-401: el período (días civiles, ambos inclusive) del resumen de
   * recibos que se vio, imprimió o envió. Solo las dos fechas.
   */
  period?: AuditPeriod;
  /**
   * DX-017: cambio de la fecha prometida de una orden de laboratorio (días
   * civiles de la sede; null = sin fecha). Solo las dos fechas.
   */
  dueOn?: AuditDueOnChange;
  /**
   * DX-342: revisión del paso a la mayoría de edad: la decisión, la fecha de
   * mayoría de edad revisada y el LARGO de la nota (nunca su texto).
   */
  majorityReview?: AuditMajorityReview;
  /**
   * DX-015-bis (porción 3): por dónde se creó o cambió un recall que no es el
   * PUT de la ficha: `DEFAULT` = «Programar recall» con el intervalo por
   * defecto del tipo (salida o «Sin recall configurado»); `CLINICAL_ENTRY` =
   * el intervalo fijado al registrar la evolución. Solo el código.
   */
  via?: AuditRecallVia;
  /**
   * DX-456: una «Copia de la historia clínica» generada: los CÓDIGOS de las
   * secciones elegidas y si se anotó a quién se entregó. El período va en
   * `period` y la fila en `params.copyId`; el texto de «entregado a» nunca
   * (texto libre: queda en `clinical_record_copies`).
   */
  recordCopy?: AuditRecordCopy;
  /**
   * DX-266: una fusión de pacientes. Del otro paciente de la pareja, el id;
   * de lo movido al que se conserva, cuántas filas por TABLA (nombres de
   * tabla de `MERGE_TABLE_CATEGORY`, nunca su contenido) y cuántos «uno por
   * paciente» se resolvieron (códigos fijos). Los grupos de la ficha que se
   * tomaron del absorbido van por su nombre en `changedFields`.
   */
  patientMerge?: AuditPatientMerge;
  /**
   * DX-565: qué texto de Ajustes › Mensajes se guardó, restableció o probó
   * (clave del catálogo, canal e idioma) y, en la prueba, si era el borrador.
   * Nunca el texto.
   */
  messageTemplate?: AuditMessageTemplate;
}

export interface AuditMessageTemplate {
  key: string;
  channel: 'EMAIL' | 'WHATSAPP';
  language: string;
  draft?: boolean;
}

export interface AuditPatientMerge {
  /** Qué papel tiene el paciente del evento en la fusión. */
  role: 'KEPT' | 'ABSORBED';
  otherPatientId: string;
  moved: Record<string, number>;
  resolved: Record<string, number>;
}

/** Lo que `dx_merge_patients` resuelve antes de mover (ver la migración). */
export const AUDIT_PATIENT_MERGE_RESOLVED = [
  'waitlistDismissed',
  'agreementsEnded',
  'coveragesNoLongerPrimary',
  'responsibleLinksBetweenPair',
  'responsibleLinksDuplicated',
  'responsiblePayersCleared',
  'documentsDuplicatedVoided',
  'recallsMerged',
  // DX-172 (captación): los recomendados del absorbido, el conservado que se
  // recomendaba a sí mismo y la fuente heredada. Sin estas claves la
  // auditoría de una fusión con recomendados perdía todo `patientMerge`.
  'referralsMoved',
  'selfReferralCleared',
  'acquisitionInherited',
] as const;

export const AUDIT_RECORD_COPY_SECTIONS = [
  'EVOLUTIONS',
  'DIAGNOSES',
  'ANAMNESIS',
  'ODONTOGRAM',
  'ANESTHESIA_SEDATION',
  'CONSENTS',
  'PRESCRIPTIONS',
  'APPOINTMENTS',
] as const;
export type AuditRecordCopySection =
  (typeof AUDIT_RECORD_COPY_SECTIONS)[number];

export interface AuditRecordCopy {
  sections: AuditRecordCopySection[];
  deliveredTo: boolean;
}

export const AUDIT_RECALL_VIAS = ['DEFAULT', 'CLINICAL_ENTRY'] as const;
export type AuditRecallVia = (typeof AUDIT_RECALL_VIAS)[number];

export interface AuditMajorityReview {
  decision: 'PATIENT_SELF' | 'KEEP_RESPONSIBLE';
  majorityDate: string;
  noteLength: number;
}

export interface AuditPeriod {
  from: string;
  to: string;
}

/** DX-017: fecha prometida antes y después (días civiles o null). */
export interface AuditDueOnChange {
  from: string | null;
  to: string | null;
}

export interface AuditRetentionTermChange {
  direction: 'UP' | 'DOWN';
  protectedPatients: number;
  effectiveBefore: number;
  effectiveAfter: number;
  withinCorrectionWindow: boolean;
}

/** Valor de configuración en la auditoría (DX-360). */
export type AuditConfigValue =
  string | number | boolean | null | (string | number)[];

export interface AuditConfigChange {
  before?: Record<string, AuditConfigValue>;
  after?: Record<string, AuditConfigValue>;
}

export const AUDIT_CLOSING_QUEUE_SECTIONS = [
  'OUTCOME',
  'EVOLUTION',
  'TREATMENT',
] as const;
export const AUDIT_CLOSING_DISMISSAL_REASONS = [
  'PATIENT_DECLINED_TODAY',
  'PAPER_NOTE',
  'DUPLICATE_APPOINTMENT',
  'OTHER',
] as const;

/** Descarte de un pendiente de cierre en la auditoría (DX-439): solo códigos. */
export interface AuditClosingQueueDismissal {
  section: (typeof AUDIT_CLOSING_QUEUE_SECTIONS)[number];
  reasonCode: (typeof AUDIT_CLOSING_DISMISSAL_REASONS)[number];
}

/** DX-562: las citas de una serie que tocó una operación. */
export interface AuditAppointmentSeries {
  seriesId: string;
  appointmentIds: string[];
  /** Inicio de cada cita (al crear o mover), en el orden de `appointmentIds`. */
  dates?: string[];
  /** Al crear: cada cuántas semanas (1–12). */
  intervalWeeks?: number;
}

/** DX-563: el bloque familiar con el que se agendó la cita. */
export interface AuditFamilyBlock {
  familyBlockId: string;
  /** Citas del bloque que tocó la operación (2–6). */
  appointments: number;
}

/** Hueco reservado saltado con permiso (DX-446). */
export interface AuditReservedSlotOverride {
  overrideId: string;
  blockIds: string[];
}

/** Un lado del cambio de accesos de un miembro (DX-359). */
export interface AuditStaffAccessSide {
  role?: ClinicRole;
  locationIds?: string[] | null;
  professionalLicense?: string | null;
  professionalSpecialty?: string | null;
  /** DX-090: permisos extra concedidos (PERMISSIONS_CHANGED). */
  extraPermissions?: ExtraPermission[];
}

export interface AuditStaffAccessChange {
  before?: AuditStaffAccessSide;
  after?: AuditStaffAccessSide;
}

/** Un festivo en la auditoría: su día civil y si se repite cada año. */
export interface AuditHolidaySide {
  date: string;
  recurring: boolean;
}

export interface AuditLocationCalendar {
  workingWeekdays?: { before: number[]; after: number[] };
  holiday?: { before?: AuditHolidaySide; after?: AuditHolidaySide };
  import?: {
    format: 'CSV' | 'ICS';
    created: number;
    duplicate: number;
    error: number;
  };
}

export interface AuditRegionalSettingsSide {
  currency: string | null;
  timeZone: string | null;
  locale: string | null;
  /** G1-B; ausente en los eventos guardados antes de G1-B. */
  hourCycle?: 'h12' | 'h23' | null;
}

export interface AuditRegionalSettingsChange {
  before: AuditRegionalSettingsSide;
  after: AuditRegionalSettingsSide;
  reviewed: boolean;
}

/** Una línea de la imputación de un abono (DX-051). */
export interface AuditAllocationLine {
  itemId: string;
  amount: number;
}

export interface AuditAllocation {
  currency: string;
  mode: 'MANUAL' | 'AUTO';
  before: AuditAllocationLine[];
  after: AuditAllocationLine[];
}

export interface AuditCoverage {
  payerType: string;
  memberNumberLast4: string | null;
  verified: boolean;
}

/** Vigencia de una cobertura en un evento (SEC-053). */
export interface AuditCoverageValidity {
  validFrom: string | null;
  validTo: string | null;
}

export interface AuditCoverageValidityChange {
  before: AuditCoverageValidity;
  after: AuditCoverageValidity;
  verificationCleared: boolean;
}

/** Un lado del cambio del nº de registro sanitario de la sede (DX-319). */
export interface AuditHealthRegistrationSide {
  number: string | null;
  shown: boolean;
}

export interface AuditHealthRegistrationChange {
  before: AuditHealthRegistrationSide;
  after: AuditHealthRegistrationSide;
}

export interface AuditExchangeRateBackup {
  /** Día civil de la tasa (el del abono en su sede), AAAA-MM-DD. */
  rateDate: string;
  /** Desde qué día rige la tasa manual (posterior a `rateDate`). */
  manualSince: string;
  /** Las monedas de la cotización (ISO 4217), una o dos. */
  currencies: string[];
}

export interface AuditExchangeRate {
  /** ISO 4217, nunca USD. */
  currency: string;
  /** Día civil de la tasa, AAAA-MM-DD. */
  day: string;
  /** Unidades de `currency` por 1 USD, decimal en texto («0.91»). */
  rate: string;
}

export interface AuditRateOverride {
  rate: string;
  reason: string;
}

export interface AuditPaymentReference {
  duplicateConfirmed: boolean;
  duplicateOf: string[];
}

export interface AuditCashChangeLine {
  currency: string;
  amount: number;
  method: string;
  equivalentAmount: number;
  hasReference: boolean;
}

export interface AuditCashChange {
  currency: string;
  tendered: number;
  remainderToCredit: number;
  lines: AuditCashChangeLine[];
}

export interface AuditPrescriptionSafety {
  rulesVersion: string;
  blocking: string[];
  info: string[];
  overridden: boolean;
}

export const AUDIT_CANCELLATION_KINDS = [
  'PATIENT_LINK',
  'STAFF_FOR_PATIENT',
  'CLINIC',
] as const;

export const AUDIT_CANCELLATION_REASONS = [
  'ILLNESS',
  'FORGOT',
  'COST',
  'TRANSPORT',
  'WORK',
  'CLINIC_RESCHEDULE',
  'OTHER',
] as const;

/** Cancelación de una cita en la auditoría (DX-279): solo códigos y números. */
export interface AuditCancellation {
  byKind: (typeof AUDIT_CANCELLATION_KINDS)[number];
  reasonCode: (typeof AUDIT_CANCELLATION_REASONS)[number] | null;
  noticeMinutes: number;
  lateCancellation: boolean;
}

/** Un lado de la atribución de un ítem realizado (DX-050). */
export interface AuditAttributionSide {
  performedById: string | null;
  locationId: string | null;
  completedAt: string | null;
}

/** Mínimo de una visita del plan antes y después (DX-273). */
export interface AuditVisitMinimum {
  planId: string;
  visit: number;
  before: string | null;
  after: string | null;
}

export interface AuditImportBatch {
  fileSha256: string;
  mode?: 'SKIP' | 'FILL_EMPTY';
  rows?: number;
  valid?: number;
  duplicates?: number;
  errors?: number;
  created?: number;
  updated?: number;
  /** DX-571: emparejados automáticos al importar un extracto del banco. */
  matched?: number;
  undoneCreated?: number;
  undoneFilled?: number;
  /** DX-262: hoja de saldos del lote. */
  balanceFileSha256?: string;
  balanceRows?: number;
  balanceErrors?: number;
  balancesCreated?: number;
  balancesUndone?: number;
  balanceTotals?: AuditCurrencyTotal[];
  /** Lo que retiró de verdad el deshacer, por moneda (revisión M5). */
  balanceUndoneTotals?: AuditCurrencyTotal[];
  /** «Añadir aunque ya tenga saldo migrado» marcado (QA D1). */
  balanceAddToExisting?: boolean;
  /** Saldos no creados porque el paciente ya tenía uno vivo (QA D1). */
  balancesExisting?: number;
  /** DX-263: hoja de citas del lote (hash y contadores). */
  appointmentFileSha256?: string;
  appointmentRows?: number;
  appointmentErrors?: number;
  appointmentsPrepared?: number;
  appointmentsCreated?: number;
  appointmentsFailed?: number;
  appointmentsUndone?: number;
  /** Recordatorios automáticos de sus citas activados (DX-128). */
  appointmentRemindersEnabled?: boolean;
}

/** Total por moneda de la hoja de saldos (DX-262): código, filas e importe. */
export interface AuditCurrencyTotal {
  currency: string;
  rows: number;
  amount: number;
}

/** Un tramo del horario de un profesional en la auditoría (DX-233). */
export interface AuditScheduleEntry {
  locationId: string;
  /** Tramo semanal: día 0–6. */
  weekday?: number;
  /** Excepción: fecha civil YYYY-MM-DD. */
  date?: string;
  startMinute?: number;
  endMinute?: number;
  /** Excepción «no trabaja» (sin tramos). */
  off?: true;
}

export interface AuditScheduleChange {
  before: AuditScheduleEntry[];
  after: AuditScheduleEntry[];
}

/** Estado antes y después (códigos), DX-215. */
export interface AuditStatusChange {
  from: string;
  to: string;
}

/** Lo buscado en una búsqueda auditada por lote/REF (DX-191). */
export interface AuditSearch {
  lot?: string;
  reference?: string;
  rows: number;
}

export const AUDIT_ORIGINS = [
  'IN_PERSON',
  'LINK',
  'MESSAGE',
  'STAFF',
  'JOB',
  // DX-435: el paciente desde el enlace público de la oferta de hueco.
  'PUBLIC_LINK',
  // DX-016: la página pública de reserva online (sin sesión).
  'ONLINE_BOOKING',
  // DX-265: «Ya llegué» del paciente desde el enlace de su cita o con el QR
  // de la sede.
  'PATIENT_LINK',
  'SEDE_QR',
  // DX-126: el paciente respondió al recordatorio por WhatsApp (botones o
  // texto libre), recibido por el webhook firmado del proveedor.
  'WHATSAPP',
  // DX-575: el asistente automático de WhatsApp, por lo que el paciente
  // eligió en su menú.
  'ASSISTANT',
  // DX-578: una petición con una clave de la API pública.
  'API_KEY',
] as const;
export type AuditOrigin = (typeof AUDIT_ORIGINS)[number];

/** Hueco de una cita en un movimiento auditado (DX-121). */
export interface AuditAppointmentSlot {
  start: string;
  end: string;
  providerId: string;
  /** DX-211: sillón de la cita (null = sin sillón); ausente en los eventos anteriores. */
  chairId?: string | null;
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_NUMBER = /^\d{1,6}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Instante ISO 8601 en UTC tal como lo emite `Date.toISOString()`. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Lote o REF de un producto sanitario: alfanumérico con . _ - / y espacios. */
const PRODUCT_CODE = /^[A-Za-z0-9][A-Za-z0-9 ._\-/]{0,79}$/;
const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
/**
 * Nº de registro sanitario (DX-319): 1–64 caracteres, sin control, formato ni
 * saltos (la misma clase que HEALTH_REGISTRATION_NUMBER_CHARS de locations).
 */
const HEALTH_REGISTRATION_NUMBER = /^[^\p{Cc}\p{Cf}\u2028\u2029]{1,64}$/u;
/**
 * Registro profesional (60) y especialidad (80) de un miembro (DX-359): los
 * topes del DTO de `PATCH /staff/:userId`, sin control, formato ni saltos.
 */
const PROFESSIONAL_LICENSE = /^[^\p{Cc}\p{Cf}\u2028\u2029]{1,60}$/u;
const PROFESSIONAL_SPECIALTY = /^[^\p{Cc}\p{Cf}\u2028\u2029]{1,80}$/u;
/** Tope de sedes por lado: las de una clínica, con holgura. */
const MAX_STAFF_LOCATIONS = 200;
const MAX_OVERRIDE_BLOCKS = 20;
/** DX-562: citas de una serie (SERIES_MAX_OCCURRENCES). */
const MAX_SERIES_APPOINTMENTS = 26;
const MAX_FIELDS = 50;
/** Tope de tramos por lado (7 días × 7 tramos × varias sedes). */
const MAX_SCHEDULE_ENTRIES = 500;
const MAX_PARAMS = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fieldNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names = value.filter(
    (v): v is string => typeof v === 'string' && IDENTIFIER.test(v),
  );
  return [...new Set(names)].sort().slice(0, MAX_FIELDS);
}

function routeParams(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (Object.keys(out).length >= MAX_PARAMS) break;
    if (!IDENTIFIER.test(key) || typeof raw !== 'string') continue;
    if (UUID.test(raw) || SHORT_NUMBER.test(raw)) out[key] = raw.toLowerCase();
  }
  return out;
}

function appointmentSlot(value: unknown): AuditAppointmentSlot | null {
  if (!isRecord(value)) return null;
  const { start, end, providerId } = value;
  if (
    typeof start !== 'string' ||
    typeof end !== 'string' ||
    typeof providerId !== 'string' ||
    !ISO_INSTANT.test(start) ||
    !ISO_INSTANT.test(end) ||
    !UUID.test(providerId)
  ) {
    return null;
  }
  const slot: AuditAppointmentSlot = {
    start,
    end,
    providerId: providerId.toLowerCase(),
  };
  // DX-211: el sillón solo si es un uuid o null; cualquier otra cosa, fuera.
  const { chairId } = value;
  if (chairId === null) slot.chairId = null;
  else if (typeof chairId === 'string' && UUID.test(chairId)) {
    slot.chairId = chairId.toLowerCase();
  }
  return slot;
}

/** El movimiento entero, o nada: medio movimiento no le sirve a nadie. */
function appointmentMove(value: unknown): AuditMetadata['move'] | null {
  if (!isRecord(value)) return null;
  const from = appointmentSlot(value.from);
  const to = appointmentSlot(value.to);
  if (!from || !to) return null;
  return value.via === 'OPENING' ? { from, to, via: 'OPENING' } : { from, to };
}

/** Lote/REF con formato de código y nº de filas; si no, nada. */
function search(value: unknown): AuditSearch | null {
  if (!isRecord(value)) return null;
  const { lot, reference, rows } = value;
  if (typeof rows !== 'number' || !Number.isInteger(rows) || rows < 0) {
    return null;
  }
  const out: AuditSearch = { rows };
  if (typeof lot === 'string' && PRODUCT_CODE.test(lot)) out.lot = lot;
  if (typeof reference === 'string' && PRODUCT_CODE.test(reference)) {
    out.reference = reference;
  }
  return out;
}

const SHA256 = /^[0-9a-f]{64}$/;
const IMPORT_COUNTS = [
  'rows',
  'valid',
  'duplicates',
  'errors',
  'created',
  'updated',
  'matched',
  'undoneCreated',
  'undoneFilled',
  'balanceRows',
  'balanceErrors',
  'balancesCreated',
  'balancesUndone',
  'balancesExisting',
  'appointmentRows',
  'appointmentErrors',
  'appointmentsPrepared',
  'appointmentsCreated',
  'appointmentsFailed',
  'appointmentsUndone',
] as const;
const CURRENCY_CODE = /^[A-Z]{3}$/;
const MAX_CURRENCY_TOTALS = 20;

/** Totales por moneda con código ISO, filas enteras e importe a céntimos. */
function currencyTotals(value: unknown): AuditCurrencyTotal[] {
  if (!Array.isArray(value)) return [];
  const out: AuditCurrencyTotal[] = [];
  for (const item of value.slice(0, MAX_CURRENCY_TOTALS)) {
    if (!isRecord(item)) continue;
    const { currency, rows, amount } = item;
    if (
      typeof currency !== 'string' ||
      !CURRENCY_CODE.test(currency) ||
      typeof rows !== 'number' ||
      !Number.isInteger(rows) ||
      rows < 0 ||
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      amount < 0 ||
      round2(amount) !== amount
    ) {
      continue;
    }
    out.push({ currency, rows, amount });
  }
  return out;
}

/** Hash con formato y contadores enteros ≥ 0 (el resto se descarta); sin hash, nada. */
function importBatch(value: unknown): AuditImportBatch | null {
  if (!isRecord(value)) return null;
  const { fileSha256, mode } = value;
  if (typeof fileSha256 !== 'string' || !SHA256.test(fileSha256)) return null;
  const out: AuditImportBatch = { fileSha256 };
  if (mode === 'SKIP' || mode === 'FILL_EMPTY') out.mode = mode;
  for (const key of IMPORT_COUNTS) {
    const n = value[key];
    if (typeof n === 'number' && Number.isInteger(n) && n >= 0) out[key] = n;
  }
  const { balanceFileSha256 } = value;
  if (typeof balanceFileSha256 === 'string' && SHA256.test(balanceFileSha256)) {
    out.balanceFileSha256 = balanceFileSha256;
  }
  const totals = currencyTotals(value.balanceTotals);
  if (totals.length > 0) out.balanceTotals = totals;
  const undone = currencyTotals(value.balanceUndoneTotals);
  if (undone.length > 0) out.balanceUndoneTotals = undone;
  if (typeof value.balanceAddToExisting === 'boolean') {
    out.balanceAddToExisting = value.balanceAddToExisting;
  }
  const { appointmentFileSha256 } = value;
  if (
    typeof appointmentFileSha256 === 'string' &&
    SHA256.test(appointmentFileSha256)
  ) {
    out.appointmentFileSha256 = appointmentFileSha256;
  }
  if (typeof value.appointmentRemindersEnabled === 'boolean') {
    out.appointmentRemindersEnabled = value.appointmentRemindersEnabled;
  }
  return out;
}

/** Los dos estados con formato de código, o nada. */
function statusChange(value: unknown): AuditStatusChange | null {
  if (!isRecord(value)) return null;
  const { from, to } = value;
  if (
    typeof from !== 'string' ||
    typeof to !== 'string' ||
    !CODE.test(from) ||
    !CODE.test(to)
  ) {
    return null;
  }
  return { from, to };
}

function minute(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 1440
  );
}

/** Un tramo con la forma admitida, o `null`. */
function scheduleEntry(value: unknown): AuditScheduleEntry | null {
  if (!isRecord(value)) return null;
  const { locationId, weekday, date, startMinute, endMinute, off } = value;
  if (typeof locationId !== 'string' || !UUID.test(locationId)) return null;
  const out: AuditScheduleEntry = { locationId: locationId.toLowerCase() };
  if (weekday !== undefined) {
    if (
      typeof weekday !== 'number' ||
      !Number.isInteger(weekday) ||
      weekday < 0 ||
      weekday > 6
    ) {
      return null;
    }
    out.weekday = weekday;
  }
  if (date !== undefined) {
    if (typeof date !== 'string' || !CIVIL_DATE.test(date)) return null;
    out.date = date;
  }
  if ((out.weekday === undefined) === (out.date === undefined)) return null;
  if (off === true) {
    if (out.date === undefined) return null;
    out.off = true;
    return out;
  }
  if (!minute(startMinute) || !minute(endMinute)) return null;
  out.startMinute = startMinute;
  out.endMinute = endMinute;
  return out;
}

function scheduleSide(value: unknown): AuditScheduleEntry[] | null {
  if (!Array.isArray(value) || value.length > MAX_SCHEDULE_ENTRIES) {
    return null;
  }
  const entries = value.map(scheduleEntry);
  return entries.every((e): e is AuditScheduleEntry => e !== null)
    ? entries
    : null;
}

/** Los dos lados con la forma admitida, o nada. */
function scheduleChange(value: unknown): AuditScheduleChange | null {
  if (!isRecord(value)) return null;
  const before = scheduleSide(value.before);
  const after = scheduleSide(value.after);
  return before && after ? { before, after } : null;
}

const MAX_VISIT_MINIMUMS = 50;

function civilOrNull(value: unknown): value is string | null {
  return (
    value === null || (typeof value === 'string' && CIVIL_DATE.test(value))
  );
}

/** Una entrada con exactamente esa forma, o `null`. */
function visitMinimum(value: unknown): AuditVisitMinimum | null {
  if (!isRecord(value)) return null;
  const { planId, visit, before, after, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    typeof planId !== 'string' ||
    !UUID.test(planId) ||
    typeof visit !== 'number' ||
    !Number.isInteger(visit) ||
    visit < 1 ||
    visit > 1000 ||
    !civilOrNull(before) ||
    !civilOrNull(after)
  ) {
    return null;
  }
  return { planId: planId.toLowerCase(), visit, before, after };
}

/** Las entradas válidas (hasta 50); el resto se descarta. */
function visitMinimums(value: unknown): AuditVisitMinimum[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(visitMinimum)
    .filter((v): v is AuditVisitMinimum => v !== null)
    .slice(0, MAX_VISIT_MINIMUMS);
}

function uuidOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && UUID.test(value));
}

/** Un lado con exactamente esa forma, o `null`. */
function attributionSide(value: unknown): AuditAttributionSide | null {
  if (!isRecord(value)) return null;
  const { performedById, locationId, completedAt, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    !uuidOrNull(performedById) ||
    !uuidOrNull(locationId) ||
    !(
      completedAt === null ||
      (typeof completedAt === 'string' && ISO_INSTANT.test(completedAt))
    )
  ) {
    return null;
  }
  return {
    performedById: performedById?.toLowerCase() ?? null,
    locationId: locationId?.toLowerCase() ?? null,
    completedAt,
  };
}

/** Los dos lados con la forma admitida, o nada. */
function attribution(value: unknown): AuditMetadata['attribution'] | null {
  if (!isRecord(value)) return null;
  const before = attributionSide(value.before);
  const after = attributionSide(value.after);
  return before && after ? { before, after } : null;
}

function healthRegistrationSide(
  value: unknown,
): AuditHealthRegistrationSide | null {
  if (!isRecord(value)) return null;
  const { number, shown, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    typeof shown !== 'boolean' ||
    !(
      number === null ||
      (typeof number === 'string' && HEALTH_REGISTRATION_NUMBER.test(number))
    )
  ) {
    return null;
  }
  return { number, shown };
}

/** Los dos lados con la forma admitida, o nada (DX-319). */
function healthRegistration(
  value: unknown,
): AuditHealthRegistrationChange | null {
  if (!isRecord(value)) return null;
  const before = healthRegistrationSide(value.before);
  const after = healthRegistrationSide(value.after);
  return before && after ? { before, after } : null;
}

const TIME_ZONE_ID = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;
const AUDIT_HOUR_CYCLES = ['h12', 'h23'] as const;
const LOCALE_TAG = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;

function nullableCode(value: unknown, pattern: RegExp, max: number) {
  if (value === null) return null;
  if (typeof value === 'string' && value.length <= max && pattern.test(value)) {
    return value;
  }
  return undefined;
}

function regionalSettingsSide(
  value: unknown,
): AuditRegionalSettingsSide | null {
  if (!isRecord(value)) return null;
  const { currency, timeZone, locale, hourCycle, ...rest } = value;
  const c = nullableCode(currency, CURRENCY_CODE, 3);
  const z = nullableCode(timeZone, TIME_ZONE_ID, 64);
  const l = nullableCode(locale, LOCALE_TAG, 35);
  // G1-B: un evento de G1 no trae reloj y se sigue leyendo igual.
  const hasClock = 'hourCycle' in value;
  const h =
    hourCycle === null
      ? null
      : AUDIT_HOUR_CYCLES.find((cycle) => cycle === hourCycle);
  if (
    Object.keys(rest).length > 0 ||
    c === undefined ||
    z === undefined ||
    l === undefined ||
    (hasClock && h === undefined)
  ) {
    return null;
  }
  const side: AuditRegionalSettingsSide = {
    currency: c,
    timeZone: z,
    locale: l,
  };
  if (hasClock) side.hourCycle = h;
  return side;
}

/** Los dos lados y la marca de revisión, o nada (G1). */
function regionalSettings(value: unknown): AuditRegionalSettingsChange | null {
  if (!isRecord(value)) return null;
  const before = regionalSettingsSide(value.before);
  const after = regionalSettingsSide(value.after);
  if (!before || !after || typeof value.reviewed !== 'boolean') return null;
  return { before, after, reviewed: value.reviewed };
}

/** La cancelación entera con su forma, o nada (DX-279). */
function cancellation(value: unknown): AuditCancellation | null {
  if (!isRecord(value)) return null;
  const { byKind, reasonCode, noticeMinutes, lateCancellation, ...rest } =
    value;
  const kind = AUDIT_CANCELLATION_KINDS.find((k) => k === byKind);
  const reason =
    reasonCode === null
      ? null
      : AUDIT_CANCELLATION_REASONS.find((r) => r === reasonCode);
  if (
    Object.keys(rest).length > 0 ||
    !kind ||
    reason === undefined ||
    typeof noticeMinutes !== 'number' ||
    !Number.isInteger(noticeMinutes) ||
    noticeMinutes < 0 ||
    typeof lateCancellation !== 'boolean'
  ) {
    return null;
  }
  return { byKind: kind, reasonCode: reason, noticeMinutes, lateCancellation };
}

/** El descarte entero con su forma, o nada (DX-439). */
function closingQueueDismissal(
  value: unknown,
): AuditClosingQueueDismissal | null {
  if (!isRecord(value)) return null;
  const { section, reasonCode, ...rest } = value;
  const s = AUDIT_CLOSING_QUEUE_SECTIONS.find((v) => v === section);
  const r = AUDIT_CLOSING_DISMISSAL_REASONS.find((v) => v === reasonCode);
  if (Object.keys(rest).length > 0 || !s || !r) return null;
  return { section: s, reasonCode: r };
}

/** Tope de enlaces de un tipo en un evento: muy por encima de lo real. */
const MAX_REVOKED_LINKS = 1_000_000;

/**
 * Tipos añadidos después de DX-461: los eventos anteriores no los traen (no
 * existían) y se leen como 0 — las copias de la receta (DX-468) y del
 * certificado (DX-306) y el enlace de pago (DX-569).
 */
const LINK_KINDS_ADDED_LATER: readonly string[] = [
  'prescriptionCopies',
  'certificateCopies',
  'paymentLinks',
  // DX-572: la copia de una orden externa.
  'externalOrderCopies',
  // DX-101: el enlace de acceso del paciente.
  'patientAccessLinks',
  // DX-391: el enlace de autorreserva del aviso de recall.
  'recallBookingLinks',
];

/** Exactamente los tipos de enlace, cada uno un natural acotado, o nada (DX-461). */
function revokedLinks(value: unknown): LivePublicLinkCounts | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  const required = LIVE_PUBLIC_LINK_KINDS.filter(
    (k) => !LINK_KINDS_ADDED_LATER.includes(k),
  );
  if (
    keys.some(
      (k) => !(LIVE_PUBLIC_LINK_KINDS as readonly string[]).includes(k),
    ) ||
    required.some((k) => !keys.includes(k))
  ) {
    return null;
  }
  const out = {} as LivePublicLinkCounts;
  for (const kind of LIVE_PUBLIC_LINK_KINDS) {
    const n = kind in value ? value[kind] : 0;
    if (
      typeof n !== 'number' ||
      !Number.isInteger(n) ||
      n < 0 ||
      n > MAX_REVOKED_LINKS
    ) {
      return null;
    }
    out[kind] = n;
  }
  return out;
}

const MAX_SAFETY_CODES = 50;

function safetyCodes(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .filter((c): c is string => typeof c === 'string' && CODE.test(c))
    .slice(0, MAX_SAFETY_CODES);
}

/** Versión, códigos y confirmación con su formato, o nada (DX-300). */
function prescriptionSafety(value: unknown): AuditPrescriptionSafety | null {
  if (!isRecord(value)) return null;
  const { rulesVersion, overridden } = value;
  const blocking = safetyCodes(value.blocking);
  const info = safetyCodes(value.info);
  if (
    typeof rulesVersion !== 'string' ||
    !CODE.test(rulesVersion) ||
    typeof overridden !== 'boolean' ||
    !blocking ||
    !info
  ) {
    return null;
  }
  return { rulesVersion, blocking, info, overridden };
}

/** Confirmación de referencia repetida y ids de los repetidos (DX-377). */
function paymentReference(value: unknown): AuditPaymentReference | null {
  if (!isRecord(value)) return null;
  const { duplicateConfirmed, duplicateOf } = value;
  if (typeof duplicateConfirmed !== 'boolean' || !Array.isArray(duplicateOf)) {
    return null;
  }
  return {
    duplicateConfirmed,
    duplicateOf: duplicateOf
      .filter((id): id is string => typeof id === 'string' && UUID.test(id))
      .slice(0, 5),
  };
}

const CASH_CHANGE_METHODS = new Set(['CASH', 'CARD', 'TRANSFER', 'OTHER']);
const isAuditAmount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** DX-570: lo recibido y el vuelto (solo importes, códigos y banderas). */
function cashChange(value: unknown): AuditCashChange | null {
  if (!isRecord(value)) return null;
  const { currency, tendered, remainderToCredit, lines } = value;
  if (
    typeof currency !== 'string' ||
    !CURRENCY_CODE.test(currency) ||
    !isAuditAmount(tendered) ||
    !isAuditAmount(remainderToCredit) ||
    !Array.isArray(lines)
  ) {
    return null;
  }
  const out: AuditCashChangeLine[] = [];
  for (const line of lines.slice(0, 3)) {
    if (!isRecord(line)) continue;
    const {
      currency: c,
      amount,
      method,
      equivalentAmount,
      hasReference,
    } = line;
    if (
      typeof c !== 'string' ||
      !CURRENCY_CODE.test(c) ||
      !isAuditAmount(amount) ||
      typeof method !== 'string' ||
      !CASH_CHANGE_METHODS.has(method) ||
      !isAuditAmount(equivalentAmount) ||
      typeof hasReference !== 'boolean'
    ) {
      continue;
    }
    out.push({ currency: c, amount, method, equivalentAmount, hasReference });
  }
  return { currency, tendered, remainderToCredit, lines: out };
}

/** Los 4 últimos del nº de afiliado: letras de cualquier alfabeto o dígitos. */
const LAST4 = /^[\p{L}0-9]{1,4}$/u;

/** Tipo de pagador con formato de código y verificación; el resto, fuera. */
function coverage(value: unknown): AuditCoverage | null {
  if (!isRecord(value)) return null;
  const { payerType, memberNumberLast4, verified } = value;
  if (
    typeof payerType !== 'string' ||
    !CODE.test(payerType) ||
    typeof verified !== 'boolean'
  ) {
    return null;
  }
  return {
    payerType,
    memberNumberLast4:
      typeof memberNumberLast4 === 'string' && LAST4.test(memberNumberLast4)
        ? memberNumberLast4
        : null,
    verified,
  };
}

/** Día civil que existe, `null` (abierta) o `undefined` si no vale. */
function civilDateOrNull(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' &&
    CIVIL_DATE.test(value) &&
    parseCivilDate(value) === value
    ? value
    : undefined;
}

function coverageValiditySide(value: unknown): AuditCoverageValidity | null {
  if (!isRecord(value)) return null;
  const { validFrom, validTo, ...rest } = value;
  const from = civilDateOrNull(validFrom);
  const to = civilDateOrNull(validTo);
  if (Object.keys(rest).length > 0 || from === undefined || to === undefined) {
    return null;
  }
  return { validFrom: from, validTo: to };
}

/** DX-342: decisión conocida, día civil que existe y largo 0..500. */
function majorityReview(value: unknown): AuditMajorityReview | null {
  if (!isRecord(value)) return null;
  const { decision, majorityDate, noteLength, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    (decision !== 'PATIENT_SELF' && decision !== 'KEEP_RESPONSIBLE') ||
    typeof majorityDate !== 'string' ||
    civilDateOrNull(majorityDate) !== majorityDate ||
    typeof noteLength !== 'number' ||
    !Number.isSafeInteger(noteLength) ||
    noteLength < 0 ||
    noteLength > 500
  ) {
    return null;
  }
  return { decision, majorityDate, noteLength };
}

/** DX-401: dos días civiles que existen con `from <= to`, o nada. */
function period(value: unknown): AuditPeriod | null {
  if (!isRecord(value)) return null;
  const { from, to, ...rest } = value;
  const validFrom = civilDateOrNull(from);
  const validTo = civilDateOrNull(to);
  if (Object.keys(rest).length > 0 || !validFrom || !validTo) return null;
  return validFrom <= validTo ? { from: validFrom, to: validTo } : null;
}

/** DX-017: las dos fechas (días civiles o null), distintas, o nada. */
function dueOnChange(value: unknown): AuditDueOnChange | null {
  if (!isRecord(value)) return null;
  const { from, to, ...rest } = value;
  const validFrom = civilDateOrNull(from);
  const validTo = civilDateOrNull(to);
  if (
    Object.keys(rest).length > 0 ||
    validFrom === undefined ||
    validTo === undefined ||
    validFrom === validTo
  ) {
    return null;
  }
  return { from: validFrom, to: validTo };
}

/** Secciones (códigos sin repetir, 1..8) y el booleano, o nada (DX-456). */
function recordCopy(value: unknown): AuditRecordCopy | null {
  if (!isRecord(value)) return null;
  const { sections, deliveredTo, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    typeof deliveredTo !== 'boolean' ||
    !Array.isArray(sections) ||
    sections.length === 0 ||
    sections.length > AUDIT_RECORD_COPY_SECTIONS.length ||
    new Set(sections).size !== sections.length
  ) {
    return null;
  }
  const valid = sections.map((s) =>
    AUDIT_RECORD_COPY_SECTIONS.find((v) => v === s),
  );
  if (valid.some((s) => s === undefined)) return null;
  return { sections: valid as AuditRecordCopySection[], deliveredTo };
}

/** Los dos lados con la forma admitida y el booleano, o nada (SEC-053). */
function coverageValidity(value: unknown): AuditCoverageValidityChange | null {
  if (!isRecord(value)) return null;
  const before = coverageValiditySide(value.before);
  const after = coverageValiditySide(value.after);
  if (!before || !after || typeof value.verificationCleared !== 'boolean') {
    return null;
  }
  return { before, after, verificationCleared: value.verificationCleared };
}

/** Una línea con exactamente esa forma, o `null`. */
function allocationLine(value: unknown): AuditAllocationLine | null {
  if (!isRecord(value)) return null;
  const { itemId, amount, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    typeof itemId !== 'string' ||
    !UUID.test(itemId) ||
    typeof amount !== 'number' ||
    !Number.isFinite(amount) ||
    amount < 0 ||
    round2(amount) !== amount
  ) {
    return null;
  }
  return { itemId: itemId.toLowerCase(), amount };
}

function allocationSide(value: unknown): AuditAllocationLine[] | null {
  if (!Array.isArray(value) || value.length > MAX_ALLOCATION_LINES) {
    return null;
  }
  const lines = value.map(allocationLine);
  return lines.every((l): l is AuditAllocationLine => l !== null)
    ? lines
    : null;
}

/** La reasignación entera con su forma, o nada (DX-051). */
function allocation(value: unknown): AuditAllocation | null {
  if (!isRecord(value)) return null;
  const { currency, mode, before: rawBefore, after: rawAfter, ...rest } = value;
  const before = allocationSide(rawBefore);
  const after = allocationSide(rawAfter);
  if (
    Object.keys(rest).length > 0 ||
    typeof currency !== 'string' ||
    !CURRENCY_CODE.test(currency) ||
    (mode !== 'MANUAL' && mode !== 'AUTO') ||
    !before ||
    !after
  ) {
    return null;
  }
  return { currency, mode, before, after };
}

/** 1–7 días de 0 (domingo) a 6, enteros; si no, nada (DX-316). */
function weekdays(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 7) {
    return null;
  }
  return value.every(
    (d): d is number =>
      typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6,
  )
    ? [...value]
    : null;
}

/** Fecha civil que existe y la clase; el nombre (y cualquier otra clave) se cae. */
function holidaySide(value: unknown): AuditHolidaySide | null {
  if (!isRecord(value)) return null;
  const { date, recurring } = value;
  if (
    typeof date !== 'string' ||
    !CIVIL_DATE.test(date) ||
    parseCivilDate(date) !== date ||
    typeof recurring !== 'boolean'
  ) {
    return null;
  }
  return { date, recurring };
}

function importCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_HOLIDAYS_PER_FILE
  );
}

/**
 * Cada parte con su forma; la que no encaja se cae sola y, si no queda
 * ninguna, nada (DX-316).
 */
function locationCalendar(value: unknown): AuditLocationCalendar | null {
  if (!isRecord(value)) return null;
  const out: AuditLocationCalendar = {};
  if (isRecord(value.workingWeekdays)) {
    const before = weekdays(value.workingWeekdays.before);
    const after = weekdays(value.workingWeekdays.after);
    if (before && after) out.workingWeekdays = { before, after };
  }
  if (isRecord(value.holiday)) {
    const before = holidaySide(value.holiday.before);
    const after = holidaySide(value.holiday.after);
    if (before || after) {
      out.holiday = {
        ...(before ? { before } : {}),
        ...(after ? { after } : {}),
      };
    }
  }
  if (isRecord(value.import)) {
    const { format, created, duplicate, error, ...rest } = value.import;
    if (
      Object.keys(rest).length === 0 &&
      (format === 'CSV' || format === 'ICS') &&
      importCount(created) &&
      importCount(duplicate) &&
      importCount(error)
    ) {
      out.import = { format, created, duplicate, error };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

const CLINIC_ROLES = Object.values(ClinicRole);
const EXTRA_PERMISSION_VALUES: readonly string[] =
  Object.values(ExtraPermission);

/** DX-090: lista de permisos del catálogo; con uno desconocido se cae entera. */
function extraPermissionList(value: unknown): ExtraPermission[] | undefined {
  if (!Array.isArray(value) || value.length > EXTRA_PERMISSION_VALUES.length) {
    return undefined;
  }
  const ok = value.filter(
    (v): v is ExtraPermission =>
      typeof v === 'string' && EXTRA_PERMISSION_VALUES.includes(v),
  );
  return ok.length === value.length ? ok : undefined;
}

/** Texto profesional del miembro con su formato, `null` o `undefined` (se cae). */
function nullableText(value: unknown, pattern: RegExp) {
  if (value === null) return null;
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

/** Sedes: todas uuid (o `null` = todas las sedes); si una no encaja, ninguna. */
function staffLocations(value: unknown): string[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_STAFF_LOCATIONS) {
    return undefined;
  }
  const ids = value.filter(
    (v): v is string => typeof v === 'string' && UUID.test(v),
  );
  return ids.length === value.length
    ? ids.map((id) => id.toLowerCase())
    : undefined;
}

/** Cada campo con su forma; el que no encaja se cae solo (DX-359). */
function staffAccessSide(value: unknown): AuditStaffAccessSide | null {
  if (!isRecord(value)) return null;
  const out: AuditStaffAccessSide = {};
  const role = CLINIC_ROLES.find((r) => r === value.role);
  if (role) out.role = role;
  const locationIds = staffLocations(value.locationIds);
  if (locationIds !== undefined) out.locationIds = locationIds;
  const license = nullableText(value.professionalLicense, PROFESSIONAL_LICENSE);
  if (license !== undefined) out.professionalLicense = license;
  const specialty = nullableText(
    value.professionalSpecialty,
    PROFESSIONAL_SPECIALTY,
  );
  if (specialty !== undefined) out.professionalSpecialty = specialty;
  const extraPermissions = extraPermissionList(value.extraPermissions);
  if (extraPermissions !== undefined) out.extraPermissions = extraPermissions;
  return Object.keys(out).length > 0 ? out : null;
}

function staffAccess(value: unknown): AuditStaffAccessChange | null {
  if (!isRecord(value)) return null;
  const before = staffAccessSide(value.before);
  const after = staffAccessSide(value.after);
  if (!before && !after) return null;
  return { ...(before ? { before } : {}), ...(after ? { after } : {}) };
}

/**
 * Texto de configuración: una línea de hasta `MAX_AUDIT_CONFIG_TEXT`
 * caracteres, sin caracteres de control ni de formato. `configAuditEvent` ya
 * lo deja así (recorta y limpia); aquí lo que no encaja se descarta.
 */
export const MAX_AUDIT_CONFIG_TEXT = 255;
const CONFIG_TEXT = new RegExp(
  `^[^\\p{Cc}\\p{Cf}\\u2028\\u2029]{0,${MAX_AUDIT_CONFIG_TEXT}}$`,
  'u',
);
const MAX_CONFIG_LIST = 50;

function configScalar(value: unknown): value is string | number {
  return (
    (typeof value === 'string' && CONFIG_TEXT.test(value)) ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function configValue(value: unknown): AuditConfigValue | undefined {
  if (value === null || typeof value === 'boolean') return value;
  if (configScalar(value)) return value;
  if (
    Array.isArray(value) &&
    value.length <= MAX_CONFIG_LIST &&
    value.every(configScalar)
  ) {
    return [...value];
  }
  return undefined;
}

/** Un lado: cada campo con su forma; el que no encaja se cae solo (DX-360). */
function configSide(value: unknown): Record<string, AuditConfigValue> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, AuditConfigValue> = {};
  for (const [key, raw] of Object.entries(value).slice(0, MAX_FIELDS)) {
    if (!IDENTIFIER.test(key)) continue;
    const kept = configValue(raw);
    if (kept !== undefined) out[key] = kept;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function configChange(value: unknown): AuditConfigChange | null {
  if (!isRecord(value)) return null;
  const before = configSide(value.before);
  const after = configSide(value.after);
  if (!before && !after) return null;
  return { ...(before ? { before } : {}), ...(after ? { after } : {}) };
}

/** DX-330: la forma exacta o nada; una clave de más lo tira entero. */
function retentionTermChange(value: unknown): AuditRetentionTermChange | null {
  if (!isRecord(value)) return null;
  const {
    direction,
    protectedPatients,
    effectiveBefore,
    effectiveAfter,
    withinCorrectionWindow,
    ...rest
  } = value;
  if (
    Object.keys(rest).length > 0 ||
    (direction !== 'UP' && direction !== 'DOWN') ||
    !isCount(protectedPatients) ||
    !isCount(effectiveBefore) ||
    !isCount(effectiveAfter) ||
    typeof withinCorrectionWindow !== 'boolean'
  ) {
    return null;
  }
  return {
    direction,
    protectedPatients,
    effectiveBefore,
    effectiveAfter,
    withinCorrectionWindow,
  };
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** DX-402: los dos días reales, el de la tasa antes del de inicio. */
function exchangeRateBackup(value: unknown): AuditExchangeRateBackup | null {
  if (!isRecord(value)) return null;
  const { rateDate, manualSince, currencies } = value;
  if (
    typeof rateDate !== 'string' ||
    typeof manualSince !== 'string' ||
    parseCivilDate(rateDate) !== rateDate ||
    parseCivilDate(manualSince) !== manualSince ||
    rateDate >= manualSince ||
    !Array.isArray(currencies) ||
    currencies.length === 0 ||
    currencies.length > 2 ||
    !currencies.every((c) => typeof c === 'string' && CURRENCY_CODE.test(c))
  ) {
    return null;
  }
  return { rateDate, manualSince, currencies: [...(currencies as string[])] };
}

const RATE_TEXT = /^\d{1,12}(\.\d{1,8})?$/;

/** DX-381: moneda, día real y tasa decimal; lo que no encaja se descarta. */
function exchangeRate(value: unknown): AuditExchangeRate | null {
  if (!isRecord(value)) return null;
  const { currency, day, rate } = value;
  if (
    typeof currency !== 'string' ||
    !CURRENCY_CODE.test(currency) ||
    currency === 'USD' ||
    typeof day !== 'string' ||
    parseCivilDate(day) !== day ||
    typeof rate !== 'string' ||
    !RATE_TEXT.test(rate)
  ) {
    return null;
  }
  return { currency, day, rate };
}

export const MAX_AUDIT_RATE_OVERRIDE_REASON = 280;
const RATE_OVERRIDE_REASON = new RegExp(
  `^[^\\p{Cc}\\p{Cf}\\u2028\\u2029]{1,${MAX_AUDIT_RATE_OVERRIDE_REASON}}$`,
  'u',
);

/** DX-569: tasa decimal y motivo en una línea; lo que no encaja se descarta. */
function rateOverride(value: unknown): AuditRateOverride | null {
  if (!isRecord(value)) return null;
  const { rate, reason, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    typeof rate !== 'string' ||
    !RATE_TEXT.test(rate) ||
    typeof reason !== 'string' ||
    !RATE_OVERRIDE_REASON.test(reason)
  ) {
    return null;
  }
  return { rate, reason };
}

/**
 * Deja pasar solo lo que la lista admite, con el formato que admite. Lo que
 * no encaja se DESCARTA (no se trunca ni se escapa): así un valor clínico que
 * llegara por error a cualquier clave nunca acaba en la tabla.
 */
/** Fila del override y bloques (uuids), o nada (DX-446). */
function reservedSlotOverride(
  value: unknown,
): AuditReservedSlotOverride | null {
  if (!isRecord(value)) return null;
  const { overrideId, blockIds, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    typeof overrideId !== 'string' ||
    !UUID.test(overrideId) ||
    !Array.isArray(blockIds) ||
    blockIds.length === 0 ||
    blockIds.length > MAX_OVERRIDE_BLOCKS ||
    !blockIds.every((id) => typeof id === 'string' && UUID.test(id))
  ) {
    return null;
  }
  return {
    overrideId: overrideId.toLowerCase(),
    blockIds: (blockIds as string[]).map((id) => id.toLowerCase()),
  };
}

/** DX-563: el bloque y cuántas citas (2–6); o nada. */
function familyBlock(value: unknown): AuditFamilyBlock | null {
  if (!isRecord(value)) return null;
  const { familyBlockId, appointments, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    typeof familyBlockId !== 'string' ||
    !UUID.test(familyBlockId) ||
    typeof appointments !== 'number' ||
    !Number.isInteger(appointments) ||
    appointments < 2 ||
    appointments > 6
  ) {
    return null;
  }
  return { familyBlockId: familyBlockId.toLowerCase(), appointments };
}

/**
 * DX-562: la serie, sus citas (uuids, 1–26) y, si vienen, sus inicios
 * (instantes ISO, tantos como citas) y el intervalo (1–12); o nada.
 */
function appointmentSeries(value: unknown): AuditAppointmentSeries | null {
  if (!isRecord(value)) return null;
  const { seriesId, appointmentIds, dates, intervalWeeks, ...rest } = value;
  if (
    Object.keys(rest).length > 0 ||
    typeof seriesId !== 'string' ||
    !UUID.test(seriesId) ||
    !Array.isArray(appointmentIds) ||
    appointmentIds.length === 0 ||
    appointmentIds.length > MAX_SERIES_APPOINTMENTS ||
    !appointmentIds.every((id) => typeof id === 'string' && UUID.test(id))
  ) {
    return null;
  }
  if (
    dates !== undefined &&
    (!Array.isArray(dates) ||
      dates.length !== appointmentIds.length ||
      !dates.every((d) => typeof d === 'string' && ISO_INSTANT.test(d)))
  ) {
    return null;
  }
  if (
    intervalWeeks !== undefined &&
    (typeof intervalWeeks !== 'number' ||
      !Number.isInteger(intervalWeeks) ||
      intervalWeeks < 1 ||
      intervalWeeks > 12)
  ) {
    return null;
  }
  return {
    seriesId: seriesId.toLowerCase(),
    appointmentIds: (appointmentIds as string[]).map((id) => id.toLowerCase()),
    ...(dates !== undefined ? { dates: dates as string[] } : {}),
    ...(intervalWeeks !== undefined ? { intervalWeeks } : {}),
  };
}

const MESSAGE_TEMPLATE_KEY = /^[a-z]+(?:-[a-z]+)*$/;
const MESSAGE_TEMPLATE_LANGUAGE = /^[a-z]{2,3}$/;

function messageTemplate(value: unknown): AuditMessageTemplate | null {
  if (!isRecord(value)) return null;
  const { key, channel, language, draft, ...rest } = value;
  if (Object.keys(rest).length > 0) return null;
  if (
    typeof key !== 'string' ||
    key.length > 64 ||
    !MESSAGE_TEMPLATE_KEY.test(key) ||
    (channel !== 'EMAIL' && channel !== 'WHATSAPP') ||
    typeof language !== 'string' ||
    !MESSAGE_TEMPLATE_LANGUAGE.test(language) ||
    (draft !== undefined && typeof draft !== 'boolean')
  ) {
    return null;
  }
  return { key, channel, language, ...(draft !== undefined ? { draft } : {}) };
}

export interface AuditClinicExport {
  sizeBytes: number;
  fileCount: number;
  totalRows: number;
}

function clinicExportCounts(input: unknown): AuditClinicExport | null {
  if (!isRecord(input)) return null;
  const counts = [input.sizeBytes, input.fileCount, input.totalRows];
  if (
    !counts.every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0,
    )
  ) {
    return null;
  }
  return {
    sizeBytes: input.sizeBytes as number,
    fileCount: input.fileCount as number,
    totalRows: input.totalRows as number,
  };
}

export function sanitizeAuditMetadata(input: unknown): AuditMetadata {
  if (!isRecord(input)) return {};
  const out: AuditMetadata = {};
  const changedFields = fieldNames(input.changedFields);
  if (changedFields.length > 0) out.changedFields = changedFields;
  const params = routeParams(input.params);
  if (Object.keys(params).length > 0) out.params = params;
  if (typeof input.reason === 'string' && CODE.test(input.reason)) {
    out.reason = input.reason;
  }
  if (
    typeof input.sessionsClosed === 'number' &&
    Number.isSafeInteger(input.sessionsClosed) &&
    input.sessionsClosed >= 0
  ) {
    out.sessionsClosed = input.sessionsClosed;
  }
  if (
    typeof input.failedAttempts === 'number' &&
    Number.isInteger(input.failedAttempts) &&
    input.failedAttempts >= 0 &&
    input.failedAttempts <= 5
  ) {
    out.failedAttempts = input.failedAttempts;
  }
  const exported = clinicExportCounts(input.clinicExport);
  if (exported) out.clinicExport = exported;
  const move = appointmentMove(input.move);
  if (move) out.move = move;
  const status = statusChange(input.status);
  if (status) out.status = status;
  const origin = AUDIT_ORIGINS.find((o) => o === input.origin);
  if (origin) out.origin = origin;
  const searched = search(input.search);
  if (searched) out.search = searched;
  const change = statusChange(input.statusChange);
  if (change) out.statusChange = change;
  const schedule = scheduleChange(input.scheduleChange);
  if (schedule) out.scheduleChange = schedule;
  const batch = importBatch(input.importBatch);
  if (batch) out.importBatch = batch;
  const minimums = visitMinimums(input.visitMinimums);
  if (minimums.length > 0) out.visitMinimums = minimums;
  const attributed = attribution(input.attribution);
  if (attributed) out.attribution = attributed;
  const cancelled = cancellation(input.cancellation);
  if (cancelled) out.cancellation = cancelled;
  const safety = prescriptionSafety(input.prescriptionSafety);
  if (safety) out.prescriptionSafety = safety;
  const anesthesia = prescriptionSafety(input.anesthesiaSafety);
  if (anesthesia) out.anesthesiaSafety = anesthesia;
  const referenced = paymentReference(input.paymentReference);
  if (referenced) out.paymentReference = referenced;
  const changed = cashChange(input.cashChange);
  if (changed) out.cashChange = changed;
  const backup = exchangeRateBackup(input.exchangeRateBackup);
  if (backup) out.exchangeRateBackup = backup;
  const rated = exchangeRate(input.exchangeRate);
  if (rated) out.exchangeRate = rated;
  const fixedRate = rateOverride(input.rateOverride);
  if (fixedRate) out.rateOverride = fixedRate;
  const covered = coverage(input.coverage);
  if (covered) out.coverage = covered;
  const validity = coverageValidity(input.coverageValidity);
  if (validity) out.coverageValidity = validity;
  const registration = healthRegistration(input.healthRegistration);
  if (registration) out.healthRegistration = registration;
  const reallocated = allocation(input.allocation);
  if (reallocated) out.allocation = reallocated;
  const regional = regionalSettings(input.regionalSettings);
  if (regional) out.regionalSettings = regional;
  const calendar = locationCalendar(input.locationCalendar);
  if (calendar) out.locationCalendar = calendar;
  const access = staffAccess(input.staffAccess);
  if (access) out.staffAccess = access;
  const dismissed = closingQueueDismissal(input.closingQueueDismissal);
  if (dismissed) out.closingQueueDismissal = dismissed;
  const overridden = reservedSlotOverride(input.reservedSlotOverride);
  if (overridden) out.reservedSlotOverride = overridden;
  const series = appointmentSeries(input.appointmentSeries);
  if (series) out.appointmentSeries = series;
  const block = familyBlock(input.familyBlock);
  if (block) out.familyBlock = block;
  const revoked = revokedLinks(input.revokedLinks);
  if (revoked) out.revokedLinks = revoked;
  const config = configChange(input.configChange);
  if (config) out.configChange = config;
  const term = retentionTermChange(input.retentionTermChange);
  if (term) out.retentionTermChange = term;
  const range = period(input.period);
  if (range) out.period = range;
  const due = dueOnChange(input.dueOn);
  if (due) out.dueOn = due;
  const reviewed = majorityReview(input.majorityReview);
  if (reviewed) out.majorityReview = reviewed;
  const via = AUDIT_RECALL_VIAS.find((v) => v === input.via);
  if (via) out.via = via;
  const copy = recordCopy(input.recordCopy);
  if (copy) out.recordCopy = copy;
  const merged = patientMerge(input.patientMerge);
  if (merged) out.patientMerge = merged;
  const template = messageTemplate(input.messageTemplate);
  if (template) out.messageTemplate = template;
  return out;
}

/** Recuentos con claves de una lista cerrada: cada uno, un natural acotado. */
function countsOf(
  value: unknown,
  allowed: readonly string[],
): Record<string, number> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, number> = {};
  for (const [key, n] of Object.entries(value)) {
    if (
      !allowed.includes(key) ||
      typeof n !== 'number' ||
      !Number.isSafeInteger(n) ||
      n < 0
    ) {
      return null;
    }
    out[key] = n;
  }
  return out;
}

/** DX-266: la fusión, o nada si algo no encaja (nunca a medias). */
function patientMerge(value: unknown): AuditPatientMerge | null {
  if (!isRecord(value)) return null;
  if (value.role !== 'KEPT' && value.role !== 'ABSORBED') return null;
  if (
    typeof value.otherPatientId !== 'string' ||
    !UUID.test(value.otherPatientId)
  ) {
    return null;
  }
  const moved = countsOf(value.moved, Object.keys(MERGE_TABLE_CATEGORY));
  const resolved = countsOf(value.resolved, AUDIT_PATIENT_MERGE_RESOLVED);
  if (!moved || !resolved) return null;
  return {
    role: value.role,
    otherPatientId: value.otherPatientId.toLowerCase(),
    moved,
    resolved,
  };
}
