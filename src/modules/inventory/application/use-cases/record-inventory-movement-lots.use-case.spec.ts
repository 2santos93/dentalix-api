import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ClinicRole, InventoryMovementType } from '@prisma/client';
import { TEST_AUDIT } from '../../../audit/application/__fixtures__/test-audit-context';
import { RecordInventoryMovementUseCase } from './record-inventory-movement.use-case';
import { InMemoryInventoryRepository } from './__fixtures__/in-memory-inventory.repository';
import { INVENTORY_MESSAGES } from '../inventory-errors';

const { IN, OUT, ADJUSTMENT } = InventoryMovementType;
const ASSISTANT = {
  ...TEST_AUDIT,
  actor: { userId: 'asst-1', role: ClinicRole.ASSISTANT },
};

describe('RecordInventoryMovementUseCase con lotes (DX-078)', () => {
  function setup(tracksLots: boolean) {
    const repo = new InMemoryInventoryRepository();
    const item = repo.seedItem({ tracksLots });
    return { repo, item, uc: new RecordInventoryMovementUseCase(repo, repo) };
  }

  it.each([[{ lotNumber: 'L1' }], [{ expiresOn: '2027-01-31' }], [{}]])(
    'una entrada de un insumo con lotes sin nº o sin caducidad → 400 (%p)',
    async (lot) => {
      const { uc, item } = setup(true);
      await expect(
        uc.execute(
          { itemId: item.id, type: IN, quantity: 5, ...lot },
          TEST_AUDIT,
        ),
      ).rejects.toThrow(
        new BadRequestException(INVENTORY_MESSAGES.lotRequiredIn),
      );
    },
  );

  it('una entrada con nº de lote en blanco cuenta como sin nº (400)', async () => {
    const { uc, item } = setup(true);
    await expect(
      uc.execute(
        {
          itemId: item.id,
          type: IN,
          quantity: 5,
          lotNumber: '   ',
          expiresOn: '2027-01-31',
        },
        TEST_AUDIT,
      ),
    ).rejects.toThrow(INVENTORY_MESSAGES.lotRequiredIn);
  });

  it('una caducidad imposible (2027-02-30) → 400', async () => {
    const { uc, item } = setup(true);
    await expect(
      uc.execute(
        {
          itemId: item.id,
          type: IN,
          quantity: 5,
          lotNumber: 'L1',
          expiresOn: '2027-02-30',
        },
        TEST_AUDIT,
      ),
    ).rejects.toThrow(INVENTORY_MESSAGES.invalidExpiry);
  });

  it('la entrada válida llega al repositorio con el nº recortado', async () => {
    const { uc, item, repo } = setup(true);
    await uc.execute(
      {
        itemId: item.id,
        type: IN,
        quantity: 5,
        lotNumber: ' L1 ',
        expiresOn: '2027-01-31',
      },
      TEST_AUDIT,
    );
    expect(repo.lastMovementInput).toMatchObject({
      lotNumber: 'L1',
      expiresOn: '2027-01-31',
    });
  });

  it('en un insumo SIN lotes no se piden lote ni caducidad, y si llegan → 400', async () => {
    const { uc, item } = setup(false);
    await expect(
      uc.execute({ itemId: item.id, type: IN, quantity: 5 }, TEST_AUDIT),
    ).resolves.toHaveLength(1);
    await expect(
      uc.execute(
        {
          itemId: item.id,
          type: IN,
          quantity: 5,
          lotNumber: 'L1',
          expiresOn: '2027-01-31',
        },
        TEST_AUDIT,
      ),
    ).rejects.toThrow(INVENTORY_MESSAGES.noLotsOnItem);
  });

  it('el ajuste de un insumo con lotes exige el lote (400)', async () => {
    const { uc, item } = setup(true);
    await expect(
      uc.execute(
        { itemId: item.id, type: ADJUSTMENT, quantity: -1 },
        TEST_AUDIT,
      ),
    ).rejects.toThrow(INVENTORY_MESSAGES.lotRequiredAdjustment);
  });

  it('la salida sin lote pasa (FEFO en el repositorio); con nº de lote → 400', async () => {
    const { uc, item } = setup(true);
    await expect(
      uc.execute({ itemId: item.id, type: OUT, quantity: 1 }, TEST_AUDIT),
    ).resolves.toHaveLength(1);
    await expect(
      uc.execute(
        { itemId: item.id, type: OUT, quantity: 1, lotNumber: 'L1' },
        TEST_AUDIT,
      ),
    ).rejects.toThrow(INVENTORY_MESSAGES.lotNumberNotForOut);
  });

  it('una entrada no lleva lotId (400)', async () => {
    const { uc, item } = setup(true);
    await expect(
      uc.execute(
        {
          itemId: item.id,
          type: IN,
          quantity: 1,
          lotId: '7a1c1b7e-0000-4000-8000-000000000001',
          lotNumber: 'L1',
          expiresOn: '2027-01-31',
        },
        TEST_AUDIT,
      ),
    ).rejects.toThrow(INVENTORY_MESSAGES.lotIdNotForIn);
  });

  it('el coste solo en entradas (400) y solo del ADMIN (403)', async () => {
    const { uc, item } = setup(false);
    await expect(
      uc.execute(
        { itemId: item.id, type: OUT, quantity: 1, unitCost: 3 },
        TEST_AUDIT,
      ),
    ).rejects.toThrow(INVENTORY_MESSAGES.unitCostOnlyIn);
    await expect(
      uc.execute(
        { itemId: item.id, type: IN, quantity: 1, unitCost: 3 },
        ASSISTANT,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      uc.execute(
        { itemId: item.id, type: IN, quantity: 1, unitCost: 3 },
        TEST_AUDIT,
      ),
    ).resolves.toHaveLength(1);
  });
});
