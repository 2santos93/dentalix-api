import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ClinicRole, type RedoReason } from '@prisma/client';
import { requireLocationTimeZone } from '../../../../shared/locations/location-time-zone';
import {
  civilDateIn,
  isValidTimeZone,
} from '../../../../shared/time/civil-day';
import {
  idempotencyRequest,
  idempotentCreate,
  type IdempotencyRequest,
  type IdempotencySignals,
} from '../../../../shared/validation/idempotent-create';
import type { TreatmentPlanItem } from '../../domain/entities/treatment-plan-item.entity';
import {
  REDO_ALREADY_EXISTS_MESSAGE,
  REDO_COURTESY_FORBIDDEN_MESSAGE,
  REDO_COURTESY_NOTE_REQUIRED_MESSAGE,
  REDO_NOTE_REQUIRED_MESSAGE,
  REDO_NOT_DONE_MESSAGE,
  REDO_PRICE_REQUIRED_MESSAGE,
  warrantyOf,
} from '../../domain/plan-item-redo';
import {
  PLAN_REDO_REPOSITORY,
  type NewRedo,
  type PlanRedoRepository,
  type RedoSource,
} from '../../domain/ports/plan-redo-repository.port';
import {
  PRICING_SOURCE,
  type PricingSource,
} from '../../domain/ports/pricing-source.port';
import {
  REFERENCE_RATE_SOURCE,
  type ReferenceRateSource,
} from '../../domain/ports/reference-rate-source.port';
import {
  TREATMENT_PLAN_REPOSITORY,
  type TreatmentPlanRepository,
} from '../../domain/ports/treatment-plan-repository.port';
import { PLAN_ITEM_NOT_FOUND_MESSAGE } from '../../domain/treatment-plan-messages';
import { resolveCurrentReference } from '../current-reference';
import { TREATMENT_PLAN_CLOCK, type PlanClock } from '../plan-clock';
import type { DiscountActor } from './item-discount';
import { freezeWithRate, withAgreementBase } from './reference-rate';
import { assertItemsEditable } from './signed-plan-lock';

/** 422 de una Idempotency-Key repetida con otro retratamiento. */
export const REDO_IDEMPOTENCY_KEY_REUSED_MESSAGE =
  'Este retratamiento ya se registró con otros datos. Revisa el plan antes de volver a intentarlo.';

export interface RegisterRedoInput {
  reason: RedoReason;
  reasonNote?: string;
  /** Sin garantía vigente, no cobrarlo (solo ADMIN, con nota). */
  waive?: boolean;
}

export interface RegisteredRedo {
  item: TreatmentPlanItem;
  courtesy: boolean;
}

/**
 * DX-217: «Registrar retratamiento». Repite un ítem YA REALIZADO en el mismo
 * diente: sin cobro si su garantía sigue vigente (o si un ADMIN lo decide, con
 * nota) y, si no, al precio de hoy como un ítem nuevo.
 */
@Injectable()
export class RegisterPlanItemRedoUseCase {
  private readonly logger = new Logger(RegisterPlanItemRedoUseCase.name);

  constructor(
    @Inject(PLAN_REDO_REPOSITORY)
    private readonly redos: PlanRedoRepository,
    @Inject(TREATMENT_PLAN_REPOSITORY)
    private readonly plans: Pick<
      TreatmentPlanRepository,
      'findItemByIdempotencyKey'
    >,
    @Inject(PRICING_SOURCE)
    private readonly pricing: PricingSource,
    @Inject(REFERENCE_RATE_SOURCE)
    private readonly rates: ReferenceRateSource,
    @Inject(TREATMENT_PLAN_CLOCK)
    private readonly now: PlanClock,
  ) {}

  async execute(
    planId: string,
    itemId: string,
    input: RegisterRedoInput,
    actor: DiscountActor,
    idempotency?: { idempotencyKey?: string; signals?: IdempotencySignals },
  ): Promise<RegisteredRedo> {
    const reasonNote = input.reasonNote?.trim() || null;
    const waive = input.waive === true;
    if (input.reason === 'OTHER' && !reasonNote) {
      throw new BadRequestException(REDO_NOTE_REQUIRED_MESSAGE);
    }
    const request = idempotencyRequest(idempotency?.idempotencyKey, [
      'TREATMENT_PLAN_ITEM_REDO',
      planId,
      itemId,
      { reason: input.reason, reasonNote, waive },
    ]);
    let courtesy = false;
    const item = await idempotentCreate(request, {
      find: (key) => this.plans.findItemByIdempotencyKey(key),
      create: async () => {
        const redo = await this.decide(
          planId,
          itemId,
          { reason: input.reason, reasonNote, waive },
          actor,
        );
        courtesy = redo.stamp.courtesy;
        return this.register(planId, itemId, redo, request);
      },
      reusedMessage: REDO_IDEMPOTENCY_KEY_REUSED_MESSAGE,
      signals: idempotency?.signals,
    });
    return { item, courtesy };
  }

  private register(
    planId: string,
    itemId: string,
    redo: NewRedo,
    request: IdempotencyRequest | undefined,
  ): Promise<TreatmentPlanItem> {
    return this.redos.create(
      planId,
      itemId,
      redo,
      assertItemsEditable,
      request,
    );
  }

  private async decide(
    planId: string,
    itemId: string,
    input: { reason: RedoReason; reasonNote: string | null; waive: boolean },
    actor: DiscountActor,
  ): Promise<NewRedo> {
    const source = await this.redos.findSource(planId, itemId);
    if (!source) throw new NotFoundException(PLAN_ITEM_NOT_FOUND_MESSAGE);
    // Se repiten con el original bloqueado, dentro de la transacción del alta.
    if (source.status !== 'DONE') {
      throw new BadRequestException(REDO_NOT_DONE_MESSAGE);
    }
    if (source.hasLiveRedo) {
      throw new ConflictException(REDO_ALREADY_EXISTS_MESSAGE);
    }
    const covered = this.isCovered(source);
    const courtesy = !covered && input.waive;
    if (courtesy && actor.role !== ClinicRole.ADMIN) {
      throw new ForbiddenException(REDO_COURTESY_FORBIDDEN_MESSAGE);
    }
    if (courtesy && !input.reasonNote) {
      throw new BadRequestException(REDO_COURTESY_NOTE_REQUIRED_MESSAGE);
    }
    const free = covered || courtesy;
    return {
      stamp: {
        reason: input.reason,
        reasonNote: input.reasonNote,
        waivedAmount: free ? await this.waivedAmount(source, actor) : null,
        courtesy,
      },
      charged: free ? null : await this.charge(source, actor),
      createdById: actor.userId,
    };
  }

  /** ¿Sigue en garantía hoy? 409 si la zona de la sede no vale para saberlo. */
  private isCovered(source: RedoSource): boolean {
    if (!source.warrantyMonths || !source.warrantyFrom || !source.location) {
      return false;
    }
    const warranty = warrantyOf(
      { ...source, timeZone: requireLocationTimeZone(source.location) },
      this.now(),
    );
    return warranty?.active ?? false;
  }

  /** El precio de hoy en la moneda del plan, como lo resuelve un ítem nuevo. */
  private async charge(
    source: RedoSource,
    actor: DiscountActor,
  ): Promise<NonNullable<NewRedo['charged']>> {
    const current = await resolveCurrentReference(
      this.pricing,
      this.rates,
      source.patientId,
      source.catalogItemId,
      source.currency,
    );
    if (!current) {
      throw new NotFoundException(
        'Prestación no encontrada en el catálogo de esta clínica.',
      );
    }
    const { context, resolved, catalogCurrency, priced, asked } = current;
    const reference = await withAgreementBase(
      this.rates,
      priced,
      source.currency,
      freezeWithRate(priced, source.currency, asked, actor.role),
      (message) => this.logger.warn(message),
    );
    if (reference.referencePriceInPlan === null) {
      throw new BadRequestException(REDO_PRICE_REQUIRED_MESSAGE);
    }
    return {
      catalogPrice: resolved.price,
      pricing: {
        basePrice: resolved.basePrice,
        catalogCurrency,
        priceSource: resolved.source,
        agreementId: resolved.agreementId,
        agreementName: resolved.agreementName,
        membershipId: resolved.membershipId,
        membershipYear: resolved.membershipYear,
        pricingLocationId: context.locationId,
        reference,
      },
      price: reference.referencePriceInPlan,
    };
  }

  /**
   * Lo que se deja de cobrar: el precio de hoy o, sin precio, sin tasa o si la
   * lectura falla, lo que valió el original. Solo alimenta el informe: una
   * garantía nunca se bloquea por él.
   */
  private async waivedAmount(
    source: RedoSource,
    actor: DiscountActor,
  ): Promise<number> {
    try {
      const current = await resolveCurrentReference(
        this.pricing,
        this.rates,
        source.patientId,
        source.catalogItemId,
        source.currency,
      );
      if (!current || current.asked?.lookup.kind === 'missing') {
        return source.value;
      }
      return (
        freezeWithRate(
          current.priced,
          source.currency,
          current.asked,
          actor.role,
        ).referencePriceInPlan ?? source.value
      );
    } catch (error) {
      const name = error instanceof Error ? error.name : typeof error;
      this.logger.warn(
        `Sin precio de hoy para un retratamiento sin cobro (${name}): se guarda el valor del original.`,
      );
      return source.value;
    }
  }
}

export interface ItemWarrantyView {
  itemId: string;
  warrantyUntil: string | null;
  warrantyActive: boolean;
  warrantyConditions: string | null;
  redoItemId: string | null;
  redoPlanId: string | null;
}

export interface ItemRedoView {
  itemId: string;
  reason: RedoReason | null;
  reasonNote: string | null;
  courtesy: boolean;
  original: {
    itemId: string;
    planId: string;
    procedureName: string;
    completedOn: string | null;
    performedByName: string | null;
  };
}

export interface PlanWarranties {
  planId: string;
  items: ItemWarrantyView[];
  redos: ItemRedoView[];
}

/**
 * DX-217: la garantía de cada realizado del plan y de qué tratamiento viene
 * cada retratamiento. Recepción lo ve sin el motivo ni su nota (dato clínico).
 */
@Injectable()
export class GetPlanWarrantiesUseCase {
  constructor(
    @Inject(PLAN_REDO_REPOSITORY)
    private readonly redos: PlanRedoRepository,
    @Inject(TREATMENT_PLAN_CLOCK)
    private readonly now: PlanClock,
  ) {}

  async execute(planId: string, role: ClinicRole): Promise<PlanWarranties> {
    const rows = await this.redos.warranties(planId);
    if (!rows) {
      throw new NotFoundException('Plan de tratamiento no encontrado');
    }
    const now = this.now();
    const clinical = role !== ClinicRole.RECEPTION;
    return {
      planId,
      items: rows.done.map((row) => {
        const warranty = warrantyOf(
          { ...row, timeZone: validZone(row.timeZone) },
          now,
        );
        return {
          itemId: row.itemId,
          warrantyUntil: warranty?.until ?? null,
          warrantyActive: warranty?.active ?? false,
          warrantyConditions: warranty ? row.warrantyConditions : null,
          redoItemId: row.redo?.itemId ?? null,
          redoPlanId: row.redo?.planId ?? null,
        };
      }),
      redos: rows.redos.map(({ original, ...redo }) => {
        const zone = validZone(original.timeZone);
        return {
          itemId: redo.itemId,
          reason: clinical ? redo.reason : null,
          reasonNote: clinical ? redo.reasonNote : null,
          courtesy: redo.courtesy,
          original: {
            itemId: original.itemId,
            planId: original.planId,
            procedureName: original.procedureName,
            completedOn:
              original.completedAt && zone
                ? civilDateIn(original.completedAt, zone)
                : null,
            performedByName: original.performedByName,
          },
        };
      }),
    };
  }
}

/** Al LEER, una zona que no vale deja el dato vacío: no tumba el plan. */
function validZone(timeZone: string | null): string | null {
  return timeZone && isValidTimeZone(timeZone) ? timeZone : null;
}
