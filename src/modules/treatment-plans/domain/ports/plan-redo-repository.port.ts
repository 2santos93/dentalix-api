import type {
  RedoReason,
  ToothSurface,
  TreatmentPlanItemStatus,
} from '@prisma/client';
import type { IdempotencyRequest } from '../../../../shared/validation/idempotent-create';
import type { TreatmentPlanItem } from '../entities/treatment-plan-item.entity';
import type { TreatmentPlanWithItems } from '../entities/treatment-plan.entity';
import type { RedoStamp } from '../plan-item-redo';
import type { PricingSnapshot } from './treatment-plan-repository.port';

/** El ítem que se quiere repetir, con lo que decide si está en garantía. */
export interface RedoSource {
  patientId: string;
  currency: string;
  status: TreatmentPlanItemStatus;
  toothNumber: string;
  surfaces: ToothSurface[];
  catalogItemId: string;
  /** Cuándo se realizó por PRIMERA vez: desmarcarlo no reinicia la garantía. */
  warrantyFrom: Date | null;
  /** Meses del catálogo HOY (también de una prestación retirada). */
  warrantyMonths: number | null;
  /** Sede donde se realizó, con su zona tal como está guardada. */
  location: { id: string; timeZone: string | null } | null;
  /** Precio − descuento del original, o lo no cobrado si ya era sin cobro. */
  value: number;
  hasLiveRedo: boolean;
}

/** El retratamiento ya decidido: lo que cuesta y por qué. */
export interface NewRedo {
  stamp: RedoStamp;
  /** null = sin cobro (precio 0 y sin foto de la referencia). */
  charged: {
    catalogPrice: number | null;
    pricing: PricingSnapshot;
    price: number;
  } | null;
  createdById: string;
}

/** Garantía de un ítem realizado del plan, con sus datos en crudo. */
export interface DoneItemRow {
  itemId: string;
  warrantyFrom: Date | null;
  timeZone: string | null;
  warrantyMonths: number | null;
  warrantyConditions: string | null;
  redo: { itemId: string; planId: string } | null;
}

/** Un retratamiento del plan y el tratamiento que repite. */
export interface RedoRow {
  itemId: string;
  reason: RedoReason;
  reasonNote: string | null;
  courtesy: boolean;
  original: {
    itemId: string;
    planId: string;
    procedureName: string;
    completedAt: Date | null;
    timeZone: string | null;
    performedByName: string | null;
  };
}

export interface PlanWarrantyRows {
  done: DoneItemRow[];
  redos: RedoRow[];
}

export const PLAN_REDO_REPOSITORY = Symbol('PLAN_REDO_REPOSITORY');

export interface PlanRedoRepository {
  /** `null` si el plan o el ítem no existen, son de otra clínica o no casan. */
  findSource(planId: string, itemId: string): Promise<RedoSource | null>;

  /**
   * Crea el retratamiento en UNA transacción, con el original bloqueado: 400 si
   * ya no está realizado y 409 si ya tiene otro vivo. Va al mismo plan si sus
   * ítems se pueden cambiar (`editable`); si no, al más reciente del paciente en
   * borrador o aceptado sin firma, en la misma moneda y fuera de un grupo de
   * opciones; si no hay, a uno nuevo en borrador.
   */
  create(
    planId: string,
    itemId: string,
    redo: NewRedo,
    editable: (plan: TreatmentPlanWithItems) => void,
    idempotency?: IdempotencyRequest,
  ): Promise<TreatmentPlanItem>;

  /** Garantías y retratamientos del plan; `null` si no existe en la clínica. */
  warranties(planId: string): Promise<PlanWarrantyRows | null>;
}
