import type { HourCycle } from '../../../../shared/format/regional-format';
import type { MobileNoticeRecipientInput } from '../../../patients/domain/communication/notice-recipient';
import {
  AppointmentConfirmationResponse,
  AppointmentStatus,
  EarlierWindow,
} from '@prisma/client';

/**
 * Estado público de un enlace de confirmación (ver `confirmationState`):
 * - PENDING: el paciente todavía puede responder.
 * - RESPONDED: ya respondió; el enlace solo muestra la respuesta dada.
 * - EXPIRED: caducado o sin efecto (llegó la cita, se emitió otro enlace, o la
 *   cita se reagendó / cambió de estado / ya no existe).
 */
export type ConfirmationState = 'PENDING' | 'RESPONDED' | 'EXPIRED';

/** Fila del enlace, sin el hash del token (nunca sale del repositorio). */
export interface AppointmentConfirmation {
  id: string;
  appointmentId: string;
  expiresAt: Date;
  /** Foto de la cita al emitir el enlace: si cambia, el enlace deja de valer. */
  appointmentStart: Date;
  appointmentStatus: AppointmentStatus;
  respondedAt: Date | null;
  response: AppointmentConfirmationResponse | null;
  revokedAt: Date | null;
}

/**
 * Lo que el flujo de confirmación necesita de una cita: lo mínimo para el
 * mensaje y la página pública (nada clínico: ni motivo ni notas).
 */
export interface ConfirmationAppointment {
  id: string;
  start: Date;
  end: Date;
  status: AppointmentStatus;
  /** DX-469: última modificación (DTSTAMP/SEQUENCE del .ics) y alarma de la sede. */
  updatedAt: Date;
  calendarAlarmHours: number;
  /** DX-437: «Adelantar si hay hueco» y la franja pedida (null = cualquiera). */
  wantsEarlier: boolean;
  earlierWindow: EarlierWindow | null;
  patientFirstName: string | null;
  patientPhone: string | null;
  /** DX-497: idioma preferido del paciente (null = el de la clínica). */
  patientPreferredLanguage: string | null;
  providerName: string | null;
  /** Sede de la cita: la restricción por sedes (DX-089) se comprueba con ella. */
  locationId: string;
  locationName: string;
  locationAddress: string | null;
  /**
   * Región por defecto del teléfono de la sede de la cita (DX-329, P1): con
   * ella se lee un número sin «+». null: la sede no tiene.
   */
  locationPhoneRegion: string | null;
  /**
   * DX-354: zona, formato y reloj de la sede de la cita, en crudo, para que la
   * página pública pinte el día y la hora como la sede. null: la sede no los
   * tiene (la página pinta «—» y pide llamar a la clínica).
   */
  locationTimeZone: string | null;
  locationLocale: string | null;
  locationHourCycle: HourCycle | null;
  /**
   * DX-564: indicaciones previas del tipo de la cita, `{ idioma → texto }`
   * (`{}` = sin tipo o sin indicaciones). Texto general de la clínica por
   * tipo de cita, no dato del paciente.
   */
  preVisitInstructions: Readonly<Record<string, string>>;
}

export interface ClinicBranding {
  name: string;
  primaryColor: string;
  logoUrl: string | null;
}

/**
 * DX-565-quater: lo que la regla de destinatario del WhatsApp (DX-126-ter /
 * DX-203, `whatsappReplyContact`) necesita para decidir a qué móvil se abre
 * el wa.me de la confirmación: el paciente, sus responsables con su móvil y
 * su baja de WhatsApp, la mayoría de edad y la zona de la sede.
 */
export interface ConfirmationWhatsappNotice {
  locationId: string;
  /** Zona de la sede (el día civil con el que se cuenta la edad). */
  locationTimeZone: string | null;
  /** Teléfono del paciente tal como está en la ficha (el wa.me de siempre). */
  patientPhone: string | null;
  locationPhoneRegion: string | null;
  notice: Omit<MobileNoticeRecipientInput, 'today' | 'timeZone' | 'automatic'>;
}
