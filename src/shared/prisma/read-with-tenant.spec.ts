import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service';
import { TenantContextService } from '../tenancy/tenant-context.service';
import { withTransactionBudget } from './transaction-budget';

// DX-044 (DB-019): `readWithTenant` manda UNA llamada batch al motor —
// `$transaction([set_config del tenant, …consultas])` — y nunca abre una
// transacción interactiva. La RLS es la misma: el GUC va primero, dentro del
// mismo lote. Sin conexión: se observa lo que se le pide al cliente.
describe('PrismaService.readWithTenant', () => {
  const ctx = new TenantContextService();
  const prisma = new PrismaService(ctx);
  const TENANT = '7f3c9b52-0e2a-4c55-9d1e-0b6f6f9f4a11';

  function spyTransaction() {
    return jest
      .spyOn(prisma, '$transaction')
      .mockImplementation(((arg: unknown) =>
        Promise.resolve(
          Array.isArray(arg) ? arg.map((_, i) => `r${i}`) : 'interactive',
        )) as never);
  }

  afterEach(() => jest.restoreAllMocks());

  it('un solo $transaction en forma de lote, con el set_config del tenant primero', async () => {
    const tx = spyTransaction();
    const result = await ctx.run(TENANT, () =>
      prisma.readWithTenant((db) => [
        db.inventoryItem.count(),
        db.inventoryItem.findMany({ take: 1 }),
      ]),
    );

    expect(tx).toHaveBeenCalledTimes(1);
    const [batch, options] = tx.mock.calls[0] as unknown as [
      unknown[],
      unknown,
    ];
    // Nunca una función (transacción interactiva): un array.
    expect(Array.isArray(batch)).toBe(true);
    expect(batch).toHaveLength(3);
    // Lo que devuelve es lo de las consultas, sin el set_config.
    expect(result).toEqual(['r1', 'r2']);
    expect(options).toBeUndefined();
  });

  it('el primer elemento del lote fija app.current_tenant con el tenant del contexto', async () => {
    const executeRaw = jest.spyOn(prisma, '$executeRaw');
    spyTransaction();
    await ctx.run(TENANT, () =>
      prisma.readWithTenant((db) => [db.inventoryItem.count()]),
    );
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = executeRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(strings.join('?')).toContain(
      "SELECT set_config('app.current_tenant', ?, true)",
    );
    expect(values).toEqual([TENANT]);
  });

  it('pasa el nivel de aislamiento al lote (página + conteo en la misma foto)', async () => {
    const tx = spyTransaction();
    await ctx.run(TENANT, () =>
      prisma.readWithTenant((db) => [db.inventoryItem.count()], {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      }),
    );
    expect(tx.mock.calls[0][1]).toEqual({
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
  });

  it('sin tenant en el contexto no lee nada', async () => {
    const tx = spyTransaction();
    await expect(
      prisma.readWithTenant((db) => [db.inventoryItem.count()]),
    ).rejects.toThrow('No tenant in context');
    expect(tx).not.toHaveBeenCalled();
  });

  it('respeta el presupuesto de transacciones (OPS-056) como runWithTenant', async () => {
    let open = 0;
    let peak = 0;
    jest.spyOn(prisma, '$transaction').mockImplementation((async () => {
      open++;
      peak = Math.max(peak, open);
      await new Promise((resolve) => setImmediate(resolve));
      open--;
      return ['set', 'x'];
    }) as never);
    await ctx.run(TENANT, () =>
      withTransactionBudget(2, () =>
        Promise.all(
          Array.from({ length: 6 }, () =>
            prisma.readWithTenant((db) => [db.inventoryItem.count()]),
          ),
        ),
      ),
    );
    expect(peak).toBe(2);
  });
});
