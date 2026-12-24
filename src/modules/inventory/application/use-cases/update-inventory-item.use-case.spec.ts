import { TEST_AUDIT } from '../../../audit/application/__fixtures__/test-audit-context';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { UpdateInventoryItemUseCase } from './update-inventory-item.use-case';
import { salePriceRules } from '../__fixtures__/sale-price-rules';
import { InMemoryInventoryRepository } from './__fixtures__/in-memory-inventory.repository';

describe('UpdateInventoryItemUseCase', () => {
  function makeUseCase() {
    const repo = new InMemoryInventoryRepository();
    return {
      repo,
      uc: new UpdateInventoryItemUseCase(repo, repo, salePriceRules()),
    };
  }

  it('throws NotFoundException when the item is absent (or another tenant)', async () => {
    const { uc } = makeUseCase();

    await expect(
      uc.execute('missing-id', { name: 'New name' }, TEST_AUDIT),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('updates only the provided fields, trimmed', async () => {
    const { repo, uc } = makeUseCase();
    const item = repo.seedItem({ name: 'Old', unit: 'unidad', minStock: 1 });

    const updated = await uc.execute(
      item.id,
      { name: '  New name  ' },
      TEST_AUDIT,
    );

    expect(updated.name).toBe('New name');
    expect(updated.unit).toBe('unidad');
    expect(updated.minStock).toBe(1);
  });

  it('rejects a blank name with 400', async () => {
    const { repo, uc } = makeUseCase();
    const item = repo.seedItem();

    await expect(
      uc.execute(item.id, { name: '   ' }, TEST_AUDIT),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a blank unit with 400', async () => {
    const { repo, uc } = makeUseCase();
    const item = repo.seedItem();

    await expect(
      uc.execute(item.id, { unit: '   ' }, TEST_AUDIT),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a negative minStock with 400', async () => {
    const { repo, uc } = makeUseCase();
    const item = repo.seedItem();

    await expect(
      uc.execute(item.id, { minStock: -1 }, TEST_AUDIT),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows clearing sku/notes to null', async () => {
    const { repo, uc } = makeUseCase();
    const item = repo.seedItem({ sku: 'SKU-1', notes: 'old note' });

    const updated = await uc.execute(
      item.id,
      { sku: null, notes: null },
      TEST_AUDIT,
    );

    expect(updated.sku).toBeNull();
    expect(updated.notes).toBeNull();
  });

  it('throws NotFoundException for a soft-deleted item', async () => {
    const { repo, uc } = makeUseCase();
    const item = repo.seedItem({
      deletedAt: new Date('2026-01-02T00:00:00.000Z'),
    });

    await expect(
      uc.execute(item.id, { name: 'X' }, TEST_AUDIT),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  // DX-042 (DB-011): renombrar a un nombre que ya usa otro insumo de la MISMA
  // sede (sin distinguir mayúsculas) → 409 con mensaje propio.
  it('maps a duplicate name in the same location (P2002) to a 409', async () => {
    const { repo, uc } = makeUseCase();
    const item = repo.seedItem({ name: 'Gasas', unit: 'caja', minStock: 0 });
    jest.spyOn(repo, 'updateItem').mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '6.19.3',
      }),
    );

    await expect(
      uc.execute(item.id, { name: 'GUANTES' }, TEST_AUDIT),
    ).rejects.toThrow(
      new ConflictException('Ya existe un insumo con ese nombre en esta sede.'),
    );
  });
});
