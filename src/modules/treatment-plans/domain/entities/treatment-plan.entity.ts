import {
  TreatmentPlanRejectionReason,
  TreatmentPlanStatus,
} from '@prisma/client';
import { TreatmentPlanItem } from './treatment-plan-item.entity';

/**
 * API-facing shape of a TreatmentPlan. Deliberately NOT the raw Prisma model
 * — same convention as Appointment/DentalCatalogItem. The bare CRUD
 * operations (`createPlan`/`updatePlan`/`listPlansByPatient`) return this
 * shape, with no items attached.
 */
export interface TreatmentPlan {
  visitIntervals?: Record<string, number>;
  acceptedAt?: Date | null;
  acceptedLocationId?: string | null;
  id: string;
  tenantId: string;
  patientId: string;
  status: TreatmentPlanStatus;
  // Moneda del plan (PAY-T1: `TreatmentPlan.currency`, default "USD" at the
  // schema level). Monto a pagar/saldo se calculan en esta moneda -- ver
  // `GetPlanBalanceUseCase` (payments module).
  currency: string;
  notes: string | null;
  createdById: string | null;
  /**
   * Grupo de opciones A/B (DX-040): el id del plan que abrió el grupo (ese
   * plan se apunta a sí mismo); `null` = plan suelto, sin alternativas.
   */
  optionGroupId: string | null;
  /** "Opción A: implante"; `null` en un plan suelto sin etiqueta. */
  optionLabel: string | null;
  /**
   * DX-417: este plan es el presupuesto pendiente que dejó la aceptación
   * PARCIAL de aquel (con los ítems no aceptados); `null` si no. El mapeo
   * de Prisma lo pone siempre; opcional solo para los dobles de prueba.
   */
  splitFromPlanId?: string | null;
  /**
   * DX-417: este plan se aceptó en parte y lo no aceptado está en aquel plan
   * pendiente; `null` si no. Solo en la lista y en el detalle (sale de la
   * aceptación).
   */
  partialPendingPlanId?: string | null;
  /**
   * DX-206: este plan solo lleva las cuotas de un socio; el nombre de su plan
   * de la clínica, o `null`. Solo en la lista y en el detalle.
   */
  membershipFeesOf?: string | null;
  /** Presentado al paciente: cuándo y en qué sede. */
  presentedAt: Date | null;
  presentedLocationId: string | null;
  /**
   * DX-379: validez del presupuesto (`YYYY-MM-DD`, días de la sede), fijada al
   * presentarlo o al imprimirlo por primera vez; las dos o ninguna. `null` =
   * plan anterior a DX-379 o borrador nunca impreso (nunca vencido).
   */
  quoteIssuedOn: string | null;
  quoteValidUntil: string | null;
  /** Rechazado: cuándo, por qué y la nota del personal. */
  rejectedAt: Date | null;
  rejectionReason: TreatmentPlanRejectionReason | null;
  rejectionNote: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Quién aceptó con firma el presupuesto del plan y cuándo (DX-012). */
export interface TreatmentPlanAcceptanceSummary {
  signerName: string;
  acceptedAt: Date;
  /**
   * DX-415: el paciente lo aceptó a distancia por enlace con código; sus
   * evidencias. `null` si se firmó en la clínica.
   */
  remote: {
    destinationMasked: string;
    sentAt: Date;
    openedAt: Date;
    verifiedAt: Date;
    ipAddress: string | null;
  } | null;
  /**
   * DX-101-bis: el paciente lo aceptó desde su portal; la IP de la firma.
   * `null` en la clínica o por el enlace con código.
   */
  portal: { ipAddress: string | null } | null;
}

/**
 * Returned by `TreatmentPlanRepository.findPlanById` — the plan plus its
 * active (non-deleted) items. There is no `total` here: computing it is the
 * use case's job, not the repository's (see `TreatmentPlanDetail`).
 * `acceptance` no es `null` cuando el plan se aceptó con firma: entonces sus
 * ítems quedan congelados (DX-012).
 */
export interface TreatmentPlanWithItems extends TreatmentPlan {
  items: TreatmentPlanItem[];
  acceptance: TreatmentPlanAcceptanceSummary | null;
}

/**
 * Returned by `GetTreatmentPlanUseCase` — plan + active items + `total`
 * (the sum of `items[].price - items[].discount`, computed on the fly, NEVER
 * stored on the plan row).
 */
export interface TreatmentPlanDetail extends TreatmentPlanWithItems {
  total: number;
}
