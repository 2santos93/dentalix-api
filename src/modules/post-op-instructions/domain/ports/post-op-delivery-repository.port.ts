import type { DocumentRegionalDto } from '../../../../shared/locations/document-regional.dto';
import type { AppointmentStatus, ContactChannel } from '@prisma/client';
import type { NoticeResponsible } from '../../../patients/domain/communication/notice-recipient';
import type { MajorityReviewRecord } from '../../../patients/domain/responsible-parties/majority-review';
import type {
  PostOpDelivery,
  PostOpDeliveryChannel,
} from '../entities/post-op-delivery.entity';

/**
 * Lo que una entrega necesita saber de la cita (DX-222), leído bajo RLS: una
 * cita de otra clínica (o retirada) no existe.
 */
export interface PostOpAppointmentContext {
  appointment: {
    id: string;
    patientId: string;
    locationId: string;
    appointmentTypeId: string | null;
    start: Date;
    /** DX-250: solo se entrega tras una cita que se atendió (o se atiende hoy). */
    status: AppointmentStatus;
    /** Nombre del profesional de la cita (`{{profesional}}`). */
    providerName: string;
  };
  patient: {
    firstName: string;
    lastName: string;
    email: string | null;
    phone: string | null;
    birthDate: Date | null;
    emergencyContactName: string | null;
    /** DX-128: baja de los envíos y canal de los avisos. */
    reminderOptOutAt: Date | null;
    contactChannel: ContactChannel;
    /** DX-565-ter: el idioma del email y del WhatsApp (null = el de la clínica). */
    preferredLanguage: string | null;
  };
  /** Responsables VIVOS del paciente (DX-203), en orden de alta. */
  responsibles: NoticeResponsible[];
  /** DX-342: última revisión del paso a la mayoría de edad. */
  majorityReview: MajorityReviewRecord | null;
  location: {
    id: string;
    name: string;
    phone: string | null;
    /** Región por defecto del teléfono (DX-329): solo para el número de WhatsApp. */
    defaultPhoneRegion: string | null;
    /** Zona IANA de la sede. */
    timeZone: string;
    /** G1-B: formato y reloj en crudo; los exige (409) quien pinta `{{fecha}}`. */
    locale: string | null;
    hourCycle: string | null;
  };
  clinicName: string;
  /** Mayoría de edad de la clínica (DX-328): decide si es menor. */
  majorityAge: number;
}

/** DX-250: ya hay una entrega con ese id (la misma `Idempotency-Key`). */
export class PostOpDeliveryAlreadyExistsError extends Error {
  constructor() {
    super('post-op delivery already exists');
  }
}

// Sin `tenantId` (sale del contexto) ni `deliveredAt` (lo pone la BD).
export interface CreatePostOpDeliveryRepoInput {
  /** DX-250: id derivado de la `Idempotency-Key`; sin él lo genera la BD. */
  id?: string;
  patientId: string;
  appointmentId: string;
  locationId: string;
  templateId: string;
  templateCode: string;
  templateTitle: string;
  templateVersion: number;
  channel: PostOpDeliveryChannel;
  renderedText: string;
  deliveredById: string;
  deliveredByName: string;
  recipientMasked: string | null;
  sentToResponsible: boolean;
  /** Hash del token del enlace; el token en claro nunca llega aquí. */
  tokenHash: string | null;
  tokenExpiresAt: Date | null;
}

/** Una entrega con lo necesario para reimprimirla desde la ficha. */
export interface PostOpDeliveryDocumentView extends PostOpDelivery {
  clinic: { name: string; logoUrl: string | null; primaryColor: string | null };
  locationName: string;
  locationPhone: string | null;
  /** DX-354: región de la sede de la entrega; `null` si le falta algo. */
  regional: DocumentRegionalDto | null;
  patientName: string;
}

/** Una entrega tal como la abre el paciente desde el enlace público. */
export interface PostOpPublicDeliveryView extends PostOpDelivery {
  clinic: { name: string; logoUrl: string | null; primaryColor: string | null };
  locationPhone: string | null;
}

/**
 * DX-250: qué pasó con el email de una entrega EMAIL. `QUEUED`: en el outbox,
 * aún sin salir; `SENT`: el proveedor lo aceptó; `NOT_SENT`: nunca se encoló o
 * el outbox se rindió (FAILED).
 */
export type PostOpEmailStatus = 'QUEUED' | 'SENT' | 'NOT_SENT';

export const POST_OP_DELIVERY_REPOSITORY = Symbol(
  'POST_OP_DELIVERY_REPOSITORY',
);

/**
 * Entregas de indicaciones postoperatorias (DX-222). Solo se registran y se
 * leen: no hay método para editarlas ni borrarlas (la BD también lo impide).
 */
export interface PostOpDeliveryRepository {
  /** `null` si la cita no es de la clínica en contexto o está retirada. */
  loadAppointmentContext(
    appointmentId: string,
  ): Promise<PostOpAppointmentContext | null>;
  /**
   * Ítems del catálogo realizados en la cita: procedimientos completados de
   * las evoluciones ligadas a ella o registrados el día civil `day` de la sede.
   */
  performedCatalogItemIds(input: {
    appointmentId: string;
    patientId: string;
    day: string;
    timeZone: string;
  }): Promise<string[]>;
  /** Nombre completo del usuario que entrega. */
  userName(userId: string): Promise<string | null>;
  /** @throws PostOpDeliveryAlreadyExistsError si `input.id` ya existe. */
  create(input: CreatePostOpDeliveryRepoInput): Promise<PostOpDelivery>;
  /** Una entrega de la clínica por su id; `null` si no existe. */
  findById(id: string): Promise<PostOpDelivery | null>;
  /**
   * Estado del email de las entregas dadas (el outbox, por `referenceId`).
   * Solo trae las que tienen una fila; sin fila, el email no se encoló.
   */
  emailStatuses(deliveryIds: string[]): Promise<Map<string, PostOpEmailStatus>>;
  /** Entregas de la cita, más recientes primero. */
  listByAppointment(appointmentId: string): Promise<PostOpDelivery[]>;
  /** Entregas del paciente, más recientes primero. */
  listByPatient(patientId: string): Promise<PostOpDelivery[]>;
  /** `null` si no existe, es de otro paciente o de otra clínica. */
  findForPatient(
    patientId: string,
    id: string,
  ): Promise<PostOpDeliveryDocumentView | null>;
  /** Entrega del enlace público; `null` si no existe o es de otra clínica. */
  findByTokenHash(tokenHash: string): Promise<PostOpPublicDeliveryView | null>;
  /**
   * Fija `firstOpenedAt` con la hora de la aplicación solo si seguía vacío (lo único
   * que la BD deja cambiar de una entrega, y una sola vez). `true` si la marcó.
   */
  markFirstOpened(id: string): Promise<boolean>;
}
