import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { ClinicRole } from '@prisma/client';
import { TEST_AUDIT } from '../../audit/application/__fixtures__/test-audit-context';
import { salePriceRules } from './__fixtures__/sale-price-rules';

const ADMIN = {
  ...TEST_AUDIT,
  actor: { ...TEST_AUDIT.actor, role: ClinicRole.ADMIN },
};
const ASSISTANT = {
  ...TEST_AUDIT,
  actor: { ...TEST_AUDIT.actor, role: ClinicRole.ASSISTANT },
};

describe('SalePriceRules (DX-579)', () => {
  it('sin nada de la venta no cambia nada, sea quien sea', async () => {
    expect(await salePriceRules().resolve(ASSISTANT, {})).toEqual({});
  });

  it('solo un ADMIN pone precio o lo pone a la venta', async () => {
    for (const input of [{ salePrice: 3 }, { sellable: false }]) {
      await expect(
        salePriceRules().resolve(ASSISTANT, input),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('guarda el precio con la moneda del catálogo', async () => {
    expect(
      await salePriceRules('VES').resolve(ADMIN, {
        sellable: true,
        salePrice: 120.5,
      }),
    ).toEqual({ sellable: true, salePrice: 120.5, salePriceCurrency: 'VES' });
  });

  it('a la venta exige precio, también al borrarlo después', async () => {
    const rules = salePriceRules();
    const current = { sellable: true, salePrice: 3 };
    await expect(
      rules.resolve(ADMIN, { sellable: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      rules.resolve(ADMIN, { salePrice: null }, current),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(
      await rules.resolve(ADMIN, { sellable: false, salePrice: null }, current),
    ).toEqual({ sellable: false, salePrice: null, salePriceCurrency: null });
    expect(
      await rules.resolve(
        ADMIN,
        { sellable: true },
        { ...current, sellable: false },
      ),
    ).toEqual({ sellable: true });
  });

  it('sin moneda del catálogo no hay precio (409)', async () => {
    await expect(
      salePriceRules(null).resolve(ADMIN, { salePrice: 3 }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('respeta los decimales de la moneda', async () => {
    await expect(
      salePriceRules('JPY').resolve(ADMIN, { salePrice: 3.5 }),
    ).rejects.toThrow('El precio en JPY va sin decimales.');
  });
});
