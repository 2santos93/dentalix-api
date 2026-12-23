import {
  ADMIN_ACTOR,
  FIXED_CLOCK,
  testDiscountPolicy,
} from './__fixtures__/discount-fixtures';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  CatalogKind,
  ToothSurface,
  TreatmentPlanItemStatus,
  TreatmentPlanStatus,
} from '@prisma/client';
import { catalogPricing } from './__fixtures__/catalog-pricing-source';
import { AddTreatmentPlanItemUseCase } from './add-treatment-plan-item.use-case';
import {
  TreatmentPlan,
  TreatmentPlanWithItems,
} from '../../domain/entities/treatment-plan.entity';
import {
  TreatmentPlanItem,
  TreatmentPlanItemUpdate,
} from '../../domain/entities/treatment-plan-item.entity';
import {
  AddTreatmentPlanItemRepoInput,
  DecideNewItem,
  TreatmentPlanRepository,
} from '../../domain/ports/treatment-plan-repository.port';
import { DentalCatalogItem } from '../../../dental-catalog/domain/entities/dental-catalog-item.entity';
import { DentalCatalogRepository } from '../../../dental-catalog/domain/ports/dental-catalog-repository.port';
import { PLAN_WITHOUT_OPTIONS } from './__fixtures__/in-memory-treatment-plan.repository';
import { PRICE_REQUIRED_MESSAGE } from '../../domain/pricing/resolve-item-price';

function fakePlanWithItems(
  overrides: Partial<TreatmentPlanWithItems> = {},
): TreatmentPlanWithItems {
  return {
    id: 'plan1',
    tenantId: 't1',
    patientId: 'p1',
    status: TreatmentPlanStatus.DRAFT,
    currency: 'USD',
    notes: null,
    createdById: null,
    ...PLAN_WITHOUT_OPTIONS,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    acceptance: null,
    items: [],
    ...overrides,
  };
}

function fakeCatalogItem(
  overrides: Partial<DentalCatalogItem> = {},
): DentalCatalogItem {
  return {
    id: 'cat1',
    tenantId: 't1',
    code: 'OBT-001',
    category: null,
    kind: CatalogKind.PROCEDURE,
    labelEs: 'Obturacion',
    labelEn: null,
    labelPt: null,
    color: '#FFFFFF',
    defaultPrice: 200,
    allowDiscount: true,
    requiresPostOpCheck: false,
    postOpCheckAfterDays: 1,
    durationMinutes: null,
    warrantyMonths: null,
    warrantyConditions: null,
    active: true,
    clinicalNoteTemplateId: null,
    suggestedClinicalNoteTemplateId: null,
    patientDescription: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function fakeItem(
  overrides: Partial<TreatmentPlanItem> = {},
): TreatmentPlanItem {
  return {
    id: 'item1',
    tenantId: 't1',
    planId: 'plan1',
    toothNumber: '11',
    surfaces: [],
    catalogItemId: 'cat1',
    catalogPrice: null,
    basePrice: null,
    catalogCurrency: null,
    priceSource: null,
    referenceCurrency: null,
    referencePriceInPlan: null,
    basePriceInPlan: null,
    referenceRate: null,
    baseRate: null,
    agreementId: null,
    agreementName: null,
    pricingLocationId: null,
    price: 200,
    discount: 0,
    discountReason: null,
    discountReasonNote: null,
    discountById: null,
    discountAt: null,
    discountLocationId: null,
    status: TreatmentPlanItemStatus.PROPOSED,
    performedById: null,
    performedByName: null,
    performedLocationId: null,
    performedLocationName: null,
    completedAt: null,
    cancellationFeeAppointmentId: null,
    notes: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/**
 * `addItem` del fake: como el real, relee el plan (aquí `findPlanById`) y deja
 * que `decide` lo valide y calcule el ítem; `capture` recibe lo decidido.
 */
function makeRepo(
  overrides: Partial<TreatmentPlanRepository> = {},
  capture?: (input: Omit<AddTreatmentPlanItemRepoInput, 'planId'>) => void,
): TreatmentPlanRepository {
  const repo: TreatmentPlanRepository = {
    createPlan: (): Promise<TreatmentPlan> =>
      Promise.reject(new Error('not implemented in this fake')),
    findPlanById: (): Promise<TreatmentPlanWithItems | null> =>
      Promise.resolve(fakePlanWithItems()),
    listPlansByPatient: (): Promise<TreatmentPlan[]> => Promise.resolve([]),
    updatePlan: (): Promise<TreatmentPlan> =>
      Promise.reject(new Error('not implemented in this fake')),
    addItem: async (
      planId: string,
      decide: DecideNewItem,
    ): Promise<TreatmentPlanItem> => {
      const plan = await repo.findPlanById(planId);
      if (!plan)
        throw new NotFoundException('Plan de tratamiento no encontrado');
      const input = decide(plan);
      capture?.(input);
      return fakeItem({
        planId,
        toothNumber: input.toothNumber,
        surfaces: input.surfaces ?? [],
        catalogItemId: input.catalogItemId,
        catalogPrice: input.catalogPrice,
        price: input.price,
        notes: input.notes ?? null,
      });
    },
    findPlanByIdempotencyKey: () => Promise.resolve(null),
    findItemByIdempotencyKey: () => Promise.resolve(null),
    findItemById: (): Promise<TreatmentPlanItem | null> =>
      Promise.resolve(null),
    updateItem: (): Promise<TreatmentPlanItemUpdate> =>
      Promise.reject(new Error('not implemented in this fake')),
    softDeleteItem: (): Promise<void> =>
      Promise.reject(new Error('not implemented in this fake')),
    applyBulkDiscount: (): Promise<TreatmentPlanItem[]> =>
      Promise.reject(new Error('not implemented in this fake')),
    addTemplateItems: (): Promise<TreatmentPlanItem[]> =>
      Promise.reject(new Error('not implemented in this fake')),
    ...overrides,
  };
  return repo;
}

function makeCatalogRepo(
  overrides: Partial<DentalCatalogRepository> = {},
): DentalCatalogRepository {
  return {
    create: (): Promise<DentalCatalogItem> =>
      Promise.reject(new Error('not implemented in this fake')),
    findById: (): Promise<DentalCatalogItem | null> =>
      Promise.resolve(fakeCatalogItem()),
    list: (): Promise<DentalCatalogItem[]> => Promise.resolve([]),
    findByIds: () => Promise.resolve([]),
    listDirectory: () =>
      Promise.reject(new Error('not implemented in this fake')),
    update: (): Promise<DentalCatalogItem> =>
      Promise.reject(new Error('not implemented in this fake')),
    ...overrides,
  };
}

describe('AddTreatmentPlanItemUseCase', () => {
  it('throws NotFoundException when the plan does not exist (or belongs to another tenant)', async () => {
    const repo = makeRepo({
      findPlanById: (): Promise<TreatmentPlanWithItems | null> =>
        Promise.resolve(null),
    });
    const catalogRepo = makeCatalogRepo();
    const uc = new AddTreatmentPlanItemUseCase(
      repo,
      catalogPricing(catalogRepo),
      testDiscountPolicy(),
      FIXED_CLOCK,
    );

    await expect(
      uc.execute(
        'missing-plan',
        { toothNumber: '11', catalogItemId: 'cat1' },
        ADMIN_ACTOR,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws NotFoundException when the catalog item does not exist (or belongs to another tenant)', async () => {
    const repo = makeRepo();
    const catalogRepo = makeCatalogRepo({
      findById: (): Promise<DentalCatalogItem | null> => Promise.resolve(null),
    });
    const uc = new AddTreatmentPlanItemUseCase(
      repo,
      catalogPricing(catalogRepo),
      testDiscountPolicy(),
      FIXED_CLOCK,
    );

    await expect(
      uc.execute(
        'plan1',
        { toothNumber: '11', catalogItemId: 'missing-cat' },
        ADMIN_ACTOR,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('uses the explicit price when provided, even if the catalog item has a defaultPrice', async () => {
    const repo = makeRepo();
    const catalogRepo = makeCatalogRepo({
      findById: (): Promise<DentalCatalogItem | null> =>
        Promise.resolve(fakeCatalogItem({ defaultPrice: 200 })),
    });
    const uc = new AddTreatmentPlanItemUseCase(
      repo,
      catalogPricing(catalogRepo),
      testDiscountPolicy(),
      FIXED_CLOCK,
    );

    const result = await uc.execute(
      'plan1',
      {
        toothNumber: '11',
        catalogItemId: 'cat1',
        price: 350,
      },
      ADMIN_ACTOR,
    );

    expect(result.price).toBe(350);
  });

  it('falls back to the catalog item defaultPrice when price is not provided', async () => {
    let captured: Omit<AddTreatmentPlanItemRepoInput, 'planId'> | undefined;
    const repo = makeRepo({}, (input) => {
      captured = input;
    });
    const catalogRepo = makeCatalogRepo({
      findById: (): Promise<DentalCatalogItem | null> =>
        Promise.resolve(fakeCatalogItem({ defaultPrice: 275 })),
    });
    const uc = new AddTreatmentPlanItemUseCase(
      repo,
      catalogPricing(catalogRepo),
      testDiscountPolicy(),
      FIXED_CLOCK,
    );

    const result = await uc.execute(
      'plan1',
      {
        toothNumber: '11',
        catalogItemId: 'cat1',
      },
      ADMIN_ACTOR,
    );

    expect(result.price).toBe(275);
    expect(captured?.price).toBe(275);
    // SEC-041: el precio de catálogo queda en el ítem.
    expect(captured?.catalogPrice).toBe(275);
  });

  it('throws BadRequestException when price is omitted AND the catalog item has no defaultPrice (null)', async () => {
    const repo = makeRepo();
    const catalogRepo = makeCatalogRepo({
      findById: (): Promise<DentalCatalogItem | null> =>
        Promise.resolve(fakeCatalogItem({ defaultPrice: null })),
    });
    const uc = new AddTreatmentPlanItemUseCase(
      repo,
      catalogPricing(catalogRepo),
      testDiscountPolicy(),
      FIXED_CLOCK,
    );

    await expect(
      uc.execute(
        'plan1',
        { toothNumber: '11', catalogItemId: 'cat1' },
        ADMIN_ACTOR,
      ),
    ).rejects.toThrow(new BadRequestException(PRICE_REQUIRED_MESSAGE));
  });

  it('new item starts in PROPOSED status', async () => {
    const repo = makeRepo();
    const catalogRepo = makeCatalogRepo();
    const uc = new AddTreatmentPlanItemUseCase(
      repo,
      catalogPricing(catalogRepo),
      testDiscountPolicy(),
      FIXED_CLOCK,
    );

    const result = await uc.execute(
      'plan1',
      {
        toothNumber: '11',
        catalogItemId: 'cat1',
        price: 200,
      },
      ADMIN_ACTOR,
    );

    expect(result.status).toBe(TreatmentPlanItemStatus.PROPOSED);
  });

  it('SEC-047: firma el alta con quien crea el ítem (el informe de descuentos lo muestra)', async () => {
    let captured: Omit<AddTreatmentPlanItemRepoInput, 'planId'> | undefined;
    const repo = makeRepo({}, (input) => {
      captured = input;
    });
    const uc = new AddTreatmentPlanItemUseCase(
      repo,
      catalogPricing(makeCatalogRepo()),
      testDiscountPolicy(),
      FIXED_CLOCK,
    );

    await uc.execute(
      'plan1',
      { toothNumber: '26', catalogItemId: 'cat1' },
      ADMIN_ACTOR,
    );

    expect(captured?.createdById).toBe(ADMIN_ACTOR.userId);
  });

  it('passes surfaces and notes through untouched', async () => {
    let captured: Omit<AddTreatmentPlanItemRepoInput, 'planId'> | undefined;
    const repo = makeRepo({}, (input) => {
      captured = input;
    });
    const catalogRepo = makeCatalogRepo();
    const uc = new AddTreatmentPlanItemUseCase(
      repo,
      catalogPricing(catalogRepo),
      testDiscountPolicy(),
      FIXED_CLOCK,
    );

    await uc.execute(
      'plan1',
      {
        toothNumber: '26',
        surfaces: [ToothSurface.OCCLUSAL, ToothSurface.MESIAL],
        catalogItemId: 'cat1',
        price: 200,
        notes: 'Caries profunda',
      },
      ADMIN_ACTOR,
    );

    expect(captured?.surfaces).toEqual([
      ToothSurface.OCCLUSAL,
      ToothSurface.MESIAL,
    ]);
    expect(captured?.notes).toBe('Caries profunda');
  });

  describe('DX-502: moneda del catálogo congelada en el ítem', () => {
    async function addWith(
      extra: Parameters<typeof catalogPricing>[1],
      defaultPrice: number | null = 80000,
    ) {
      let captured: Omit<AddTreatmentPlanItemRepoInput, 'planId'> | undefined;
      const repo = makeRepo({}, (input) => {
        captured = input;
      });
      const catalogRepo = makeCatalogRepo({
        findById: (): Promise<DentalCatalogItem | null> =>
          Promise.resolve(fakeCatalogItem({ defaultPrice })),
      });
      const uc = new AddTreatmentPlanItemUseCase(
        repo,
        catalogPricing(catalogRepo, extra),
        testDiscountPolicy(),
        FIXED_CLOCK,
      );
      await uc.execute(
        'plan1',
        { toothNumber: '11', catalogItemId: 'cat1' },
        ADMIN_ACTOR,
      );
      return captured;
    }

    it('plan en USD con el catálogo en VES: guarda VES con el precio de catálogo', async () => {
      const captured = await addWith({
        catalogCurrency: 'VES',
        locationList: { price: 100.55, currency: 'USD' },
      });
      expect(captured?.price).toBe(100.55);
      expect(captured?.pricing).toMatchObject({
        basePrice: 80000,
        catalogCurrency: 'VES',
      });
    });

    it('sin moneda común de las sedes, la guarda vacía', async () => {
      const captured = await addWith({ catalogCurrency: null });
      expect(captured?.pricing.catalogCurrency).toBeNull();
    });

    it('sin precio de catálogo no guarda moneda', async () => {
      const captured = await addWith(
        {
          catalogCurrency: 'VES',
          locationList: { price: 100.55, currency: 'USD' },
        },
        null,
      );
      expect(captured?.pricing).toMatchObject({
        basePrice: null,
        catalogCurrency: null,
      });
    });
  });
});
