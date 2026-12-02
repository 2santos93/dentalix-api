import type { WaitlistOfferOutcome } from '@prisma/client';
import type { AuditRequestMeta } from '../../../audit/domain/audit-request-context';
import type { PublicSlotOfferState } from '../slot-offer-link';

export const SLOT_OFFER_REPOSITORY = Symbol('SLOT_OFFER_REPOSITORY');

/**
 * DX-435: la oferta tal como la resuelve el enlace público (bajo la RLS de la
 * clínica del host). Solo lo que hace falta para decidir y pintar la página:
 * nombre de pila, cuándo, con quién y dónde. Nada clínico.
 */
export interface PublicSlotOffer {
  id: string;
  tenantId: string;
  locationId: string;
  providerId: string;
  patientId: string;
  waitlistEntryId: string | null;
  appointmentId: string | null;
  outcome: WaitlistOfferOutcome;
  expiresAt: Date | null;
  /** Cuándo se resolvió (SEC-064: de aquí cuenta el plazo de una oferta aceptada). */
  outcomeAt: Date | null;
  /** DX-461: el paciente está archivado; el enlace ya no sirve. */
  patientArchived: boolean;
  /** Cuándo se creó: para saber si otra oferta ganó el hueco después. */
  createdAt: Date;
  slotStart: Date;
  /** Cuándo terminaría la cita del candidato si acepta (su duración, no el hueco entero). */
  appointmentEnd: Date;
  patientFirstName: string;
  providerName: string | null;
  locationName: string;
  /** SEC-014: una sede desactivada ya no recibe citas: el hueco no está. */
  locationActive: boolean;
  locationAddress: string | null;
  timeZone: string;
  /** Formato de la sede (locale BCP 47 y 12/24 h) para pintar la hora como ella. */
  locale: string | null;
  hourCycle: string | null;
  /** La cita que se adelantaría (solo citas «Adelantar si hay hueco»). */
  currentAppointmentStart: Date | null;
  /** Tipo de la entrada de pendientes, si sigue activo (la cita nace con él). */
  appointmentTypeId: string | null;
  /**
   * DX-471: el tipo de la cita que ocuparía el hueco (el de la entrada o el de
   * la cita que se adelanta): decide si cabe en un hueco reservado (DX-446).
   */
  bookingTypeId: string | null;
}

export interface ClinicBrandingRow {
  name: string;
  primaryColor: string | null;
  logoUrl: string | null;
}

/** Lo que pasó al aceptar (o rechazar) desde el enlace. */
export interface SlotOfferResolution {
  state: PublicSlotOfferState;
  /** La cita creada o movida (solo al ganar). */
  appointmentId: string | null;
}

/** Lo que hizo un lote del barrido: `scanned` < tamaño pedido = no queda más. */
export interface ExpiredBatch {
  scanned: number;
  expired: number;
  lastId: string | null;
}

export interface SlotOfferRepository {
  findByTokenHash(tokenHash: string): Promise<PublicSlotOffer | null>;
  findClinicBranding(): Promise<ClinicBrandingRow | null>;
  /**
   * ¿Hay ya una cita viva del profesional, o del paciente (otra que la que se
   * adelantaría), que choca con la cita que crearía la oferta? DX-480: en una
   * sede con sillones activos, también si ninguno está libre en esa franja
   * (o el de la cita que se adelanta está ocupado o desactivado).
   */
  slotTaken(offer: PublicSlotOffer): Promise<boolean>;
  /**
   * Acepta en UNA transacción, con el candado de asignación del profesional
   * (el mismo de «Agendar aquí», DX-122): relee la oferta, comprueba que siga
   * pendiente y vigente y que ninguna otra del hueco ganó, crea la cita (o
   * mueve la marcada «Adelantar si hay hueco») con el anti-solape de la BD,
   * marca la oferta ACCEPTED, las demás pendientes del hueco TAKEN_BY_OTHER y
   * lo audita todo con origen PUBLIC_LINK. Exactamente una aceptación gana.
   * DX-480: en una sede con sillones activos la cita lleva el primero libre
   * (orden de la agenda); si la EXCLUDE por sillón resuelve una carrera, se
   * reintenta con el siguiente y, sin ninguno, UNAVAILABLE.
   * DX-461: antes, comparte el candado del paciente (el que toma archivar):
   * con el paciente archivado responde EXPIRED sin escribir nada.
   */
  accept(
    offer: PublicSlotOffer,
    now: Date,
    meta: AuditRequestMeta,
  ): Promise<SlotOfferResolution>;
  /** Clínicas vivas (el barrido de caducadas las recorre todas). */
  tenantIds(): Promise<string[]>;
  /**
   * Barrido (DX-476): un lote, en su propia transacción, de hasta `size`
   * ofertas con enlace PENDING de la clínica cuyo `expiresAt` ya pasó, por id
   * ascendente a partir de `afterId`; pasan a EXPIRED (auditado,
   * SLOT_OFFER_EXPIRED). Salta las filas que otra transacción tiene
   * bloqueadas: las recoge la siguiente pasada.
   */
  expireDueBatch(
    tenantId: string,
    now: Date,
    size: number,
    afterId: string | null,
  ): Promise<ExpiredBatch>;
  /**
   * Rechaza si sigue pendiente y vigente (si caducó, la marca EXPIRED). Con
   * el paciente archivado (DX-461), EXPIRED sin escribir nada.
   */
  decline(
    offer: PublicSlotOffer,
    now: Date,
    meta: AuditRequestMeta,
  ): Promise<SlotOfferResolution>;
}
