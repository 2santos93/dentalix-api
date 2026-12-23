import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ClinicRole } from '@prisma/client';
import type { TreatmentPlanItem } from '../../domain/entities/treatment-plan-item.entity';
import {
  REDO_ALREADY_EXISTS_MESSAGE,
  REDO_COURTESY_FORBIDDEN_MESSAGE,
  REDO_COURTESY_NOTE_REQUIRED_MESSAGE,
  REDO_NOTE_REQUIRED_MESSAGE,
  REDO_NOT_DONE_MESSAGE,
  REDO_PRICE_REQUIRED_MESSAGE,
} from '../../domain/plan-item-redo';
import type {
  NewRedo,
  PlanRedoRepository,
  PlanWarrantyRows,
  RedoSource,
} from '../../domain/ports/plan-redo-repository.port';
import { NO_REFERENCE_RATES } from '../../domain/ports/reference-rate-source.port';
import { catalogPricing } from './__fixtures__/catalog-pricing-source';
import {
  ADMIN_ACTOR,
  ASSISTANT_ACTOR,
  DENTIST_ACTOR,
  DISCOUNT_NOW,
  FIXED_CLOCK,
} from './__fixtures__/discount-fixtures';
import {
  GetPlanWarrantiesUseCase,
  RegisterPlanItemRedoUseCase,
} from './plan-item-redo.use-cases';

const SOURCE: RedoSource = {
  patientId: 'p1',
  currency: 'USD',
  status: 'DONE',
  toothNumber: '16',
  surfaces: [],
  catalogItemId: 'corona',
  warrantyFrom: new Date('2026-03-10T15:00:00Z'),
  warrantyMonths: 12,
  location: { id: 'loc-1', timeZone: 'America/Caracas' },
  value: 180,
  hasLiveRedo: false,
};
const EXPIRED = { warrantyMonths: 6 };

function setup(
  source: Partial<RedoSource> | null = {},
  price: number | null = 200,
  pricingFails = false,
) {
  const created: NewRedo[] = [];
  const repo: PlanRedoRepository = {
    findSource: () =>
      Promise.resolve(source === null ? null : { ...SOURCE, ...source }),
    create: (_planId, _itemId, redo) => {
      created.push(redo);
      return Promise.resolve({ id: 'redo-1' } as TreatmentPlanItem);
    },
    warranties: () => Promise.resolve(null),
  };
  const pricing = catalogPricing({
    findById: () =>
      pricingFails
        ? Promise.reject(new Error('caída'))
        : Promise.resolve({
            defaultPrice: price,
            category: null,
            allowDiscount: true,
          } as never),
  });
  const useCase = new RegisterPlanItemRedoUseCase(
    repo,
    { findItemByIdempotencyKey: () => Promise.resolve(null) },
    pricing,
    NO_REFERENCE_RATES,
    FIXED_CLOCK,
  );
  return { useCase, created };
}

describe('RegisterPlanItemRedoUseCase (DX-217)', () => {
  it('garantía vigente: sin cobro, con el precio de hoy como no cobrado', async () => {
    const { useCase, created } = setup();
    const r = await useCase.execute(
      'plan-1',
      'item-1',
      { reason: 'FRACTURE', reasonNote: '  Porcelana  ' },
      ASSISTANT_ACTOR,
    );
    expect(r).toEqual({ item: { id: 'redo-1' }, courtesy: false });
    expect(created).toEqual([
      {
        stamp: {
          reason: 'FRACTURE',
          reasonNote: 'Porcelana',
          waivedAmount: 200,
          courtesy: false,
        },
        charged: null,
        createdById: ASSISTANT_ACTOR.userId,
      },
    ]);
  });

  it.each([
    ['vencida', EXPIRED],
    ['0 meses', { warrantyMonths: 0 }],
    ['sin garantía', { warrantyMonths: null }],
    ['realizado sin fecha', { warrantyFrom: null }],
    ['realizado sin sede', { location: null }],
  ])('%s: al precio de catálogo de hoy', async (_label, source) => {
    const { useCase, created } = setup(source);
    await useCase.execute(
      'plan-1',
      'item-1',
      { reason: 'FAILURE' },
      DENTIST_ACTOR,
    );
    expect(created[0].stamp).toEqual({
      reason: 'FAILURE',
      reasonNote: null,
      waivedAmount: null,
      courtesy: false,
    });
    expect(created[0].charged).toMatchObject({ price: 200, catalogPrice: 200 });
  });

  it('sin precio de hoy, o si la lectura falla, lo no cobrado es el valor del original', async () => {
    for (const { useCase, created } of [
      setup({}, null),
      setup({}, 200, true),
    ]) {
      await useCase.execute(
        'plan-1',
        'item-1',
        { reason: 'FAILURE' },
        DENTIST_ACTOR,
      );
      expect(created[0].stamp.waivedAmount).toBe(180);
    }
  });

  it('se cobra pero no tiene precio: 400', async () => {
    const { useCase, created } = setup(EXPIRED, null);
    await expect(
      useCase.execute('p', 'i', { reason: 'FAILURE' }, DENTIST_ACTOR),
    ).rejects.toThrow(new BadRequestException(REDO_PRICE_REQUIRED_MESSAGE));
    expect(created).toEqual([]);
  });

  it('sin garantía, solo un ADMIN y con nota lo deja sin cobro', async () => {
    const { useCase, created } = setup(EXPIRED);
    const waive = { reason: 'FAILURE' as const, waive: true };
    await expect(
      useCase.execute(
        'p',
        'i',
        { ...waive, reasonNote: 'Buena voluntad' },
        DENTIST_ACTOR,
      ),
    ).rejects.toThrow(new ForbiddenException(REDO_COURTESY_FORBIDDEN_MESSAGE));
    await expect(
      useCase.execute('p', 'i', { ...waive, reasonNote: '  ' }, ADMIN_ACTOR),
    ).rejects.toThrow(
      new BadRequestException(REDO_COURTESY_NOTE_REQUIRED_MESSAGE),
    );
    expect(created).toEqual([]);
    const r = await useCase.execute(
      'p',
      'i',
      { ...waive, reasonNote: 'Buena voluntad' },
      ADMIN_ACTOR,
    );
    expect(r.courtesy).toBe(true);
    expect(created[0]).toMatchObject({
      stamp: { courtesy: true, waivedAmount: 200 },
      charged: null,
    });
  });

  it('`waive` con la garantía vigente no es cortesía, y vale para cualquiera', async () => {
    const { useCase, created } = setup();
    await useCase.execute(
      'p',
      'i',
      { reason: 'FAILURE', waive: true },
      DENTIST_ACTOR,
    );
    expect(created[0].stamp.courtesy).toBe(false);
  });

  it('«Otro» sin explicar: 400', async () => {
    const { useCase } = setup();
    await expect(
      useCase.execute(
        'p',
        'i',
        { reason: 'OTHER', reasonNote: ' ' },
        ADMIN_ACTOR,
      ),
    ).rejects.toThrow(new BadRequestException(REDO_NOTE_REQUIRED_MESSAGE));
  });

  it('no realizado: 400; ya retratado: 409; de otro plan o clínica: 404', async () => {
    const run = (source: Partial<RedoSource> | null) =>
      setup(source).useCase.execute(
        'p',
        'i',
        { reason: 'FAILURE' },
        ADMIN_ACTOR,
      );
    await expect(run({ status: 'ACCEPTED' })).rejects.toThrow(
      new BadRequestException(REDO_NOT_DONE_MESSAGE),
    );
    await expect(run({ hasLiveRedo: true })).rejects.toThrow(
      new ConflictException(REDO_ALREADY_EXISTS_MESSAGE),
    );
    await expect(run(null)).rejects.toThrow(NotFoundException);
  });

  it('una sede con zona inválida: 409, no una garantía inventada', async () => {
    await expect(
      setup({ location: { id: 'l', timeZone: 'Marte/Base' } }).useCase.execute(
        'p',
        'i',
        { reason: 'FAILURE' },
        ADMIN_ACTOR,
      ),
    ).rejects.toThrow(ConflictException);
  });
});

describe('GetPlanWarrantiesUseCase (DX-217)', () => {
  const rows: PlanWarrantyRows = {
    done: [
      {
        itemId: 'd1',
        warrantyFrom: SOURCE.warrantyFrom,
        timeZone: 'America/Caracas',
        warrantyMonths: 12,
        warrantyConditions: 'Con control anual',
        redo: { itemId: 'r1', planId: 'plan-2' },
      },
      {
        itemId: 'd2',
        warrantyFrom: SOURCE.warrantyFrom,
        timeZone: 'Marte/Base',
        warrantyMonths: 12,
        warrantyConditions: 'No se enseña',
        redo: null,
      },
    ],
    redos: [
      {
        itemId: 'r0',
        reason: 'OTHER',
        reasonNote: 'Dato clínico',
        courtesy: false,
        original: {
          itemId: 'o1',
          planId: 'plan-0',
          procedureName: 'Corona',
          completedAt: new Date('2026-02-01T02:00:00Z'),
          timeZone: 'America/Caracas',
          performedByName: 'Dra. Ana',
        },
      },
    ],
  };
  const useCase = (found: PlanWarrantyRows | null) =>
    new GetPlanWarrantiesUseCase(
      { warranties: () => Promise.resolve(found) } as never,
      () => DISCOUNT_NOW,
    );

  it('vencimiento por ítem y origen del retratamiento, en días de la sede', async () => {
    const r = await useCase(rows).execute('plan-1', ClinicRole.DENTIST);
    expect(r.items).toEqual([
      {
        itemId: 'd1',
        warrantyUntil: '2027-03-10',
        warrantyActive: true,
        warrantyConditions: 'Con control anual',
        redoItemId: 'r1',
        redoPlanId: 'plan-2',
      },
      {
        itemId: 'd2',
        warrantyUntil: null,
        warrantyActive: false,
        warrantyConditions: null,
        redoItemId: null,
        redoPlanId: null,
      },
    ]);
    expect(r.redos[0]).toMatchObject({
      reason: 'OTHER',
      reasonNote: 'Dato clínico',
      original: { completedOn: '2026-01-31', performedByName: 'Dra. Ana' },
    });
  });

  it('recepción no recibe el motivo ni la nota', async () => {
    const r = await useCase(rows).execute('plan-1', ClinicRole.RECEPTION);
    expect(r.redos[0]).toMatchObject({ reason: null, reasonNote: null });
    expect(JSON.stringify(r)).not.toContain('Dato clínico');
  });

  it('plan inexistente o de otra clínica: 404', async () => {
    await expect(useCase(null).execute('x', ClinicRole.ADMIN)).rejects.toThrow(
      NotFoundException,
    );
  });
});
