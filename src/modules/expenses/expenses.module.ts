import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { StorageModule } from '../../shared/storage/storage.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { CURRENCY_WHITELIST } from '../treatment-plans/domain/ports/currency-whitelist.port';
import { PrismaCurrencyWhitelist } from '../treatment-plans/infrastructure/adapters/prisma-currency-whitelist.adapter';
import { ExpenseCategoryResolver } from './application/expense-category-resolver';
import { ExpenseReceiptUploads } from './application/expense-receipt-uploads';
import {
  EXPENSE_CLOCK,
  EXPENSE_RECEIPT_UPLOAD_TTL,
  EXPENSE_RECEIPT_URL_TTL,
} from './application/expense-tokens';
import { AddExpensePaymentUseCase } from './application/use-cases/add-expense-payment.use-case';
import { CashSessionsModule } from '../cash-sessions/cash-sessions.module';
import { CreateCashOutflowUseCase } from './application/use-cases/create-cash-outflow.use-case';
import { AttachExpenseReceiptUseCase } from './application/use-cases/attach-expense-receipt.use-case';
import { CreateExpenseUploadUseCase } from './application/use-cases/create-expense-upload.use-case';
import { CreateExpenseUseCase } from './application/use-cases/create-expense.use-case';
import {
  CreateExpenseCategoryUseCase,
  DeleteExpenseCategoryUseCase,
  ListExpenseCategoriesUseCase,
} from './application/use-cases/expense-categories.use-cases';
import { GetExpenseReceiptUrlUseCase } from './application/use-cases/get-expense-receipt-url.use-case';
import { GetExpenseUseCase } from './application/use-cases/get-expense.use-case';
import { GetExpenseSummaryUseCase } from './application/use-cases/get-expense-summary.use-case';
import { GetExpensePayablesUseCase } from './application/use-cases/get-expense-payables.use-case';
import { ListExpensesUseCase } from './application/use-cases/list-expenses.use-case';
import { SuggestSuppliersUseCase } from './application/use-cases/suggest-suppliers.use-case';
import { UpdateExpenseUseCase } from './application/use-cases/update-expense.use-case';
import { VoidExpensePaymentUseCase } from './application/use-cases/void-expense-payment.use-case';
import { VoidExpenseUseCase } from './application/use-cases/void-expense.use-case';
import {
  RECEIPT_UPLOAD_TTL_SECONDS,
  RECEIPT_URL_TTL_SECONDS,
} from './domain/expense-receipt';
import { EXPENSE_CATEGORY_REPOSITORY } from './domain/ports/expense-category-repository.port';
import { EXPENSE_REPOSITORY } from './domain/ports/expense-repository.port';
import { EXPENSE_SUMMARY_REPOSITORY } from './domain/ports/expense-summary-repository.port';
import { EXPENSE_PAYABLES_REPOSITORY } from './domain/ports/expense-payables-repository.port';
import { PrismaExpensePayablesRepository } from './infrastructure/repositories/prisma-expense-payables.repository';
import { PrismaExpenseCategoryRepository } from './infrastructure/repositories/prisma-expense-category.repository';
import { PrismaExpenseSummaryRepository } from './infrastructure/repositories/prisma-expense-summary.repository';
import { PrismaExpenseRepository } from './infrastructure/repositories/prisma-expense.repository';
import { CashOutflowsController } from './presentation/cash-outflows.controller';
import { ExpenseCategoriesController } from './presentation/expense-categories.controller';
import { ExpenseReportsController } from './presentation/expense-reports.controller';
import { ExpensesController } from './presentation/expenses.controller';

/**
 * Gastos de la sede (DX-274): factura o cuenta por pagar con categoría,
 * proveedor, fechas y soporte; pagos totales o parciales; anulación sin
 * borrar. Estado derivado de los pagos. El soporte sube directo al almacén
 * (`expense-receipts/`). La caja (salidas de caja menor, R1/R5) entra por el
 * puerto `EXPENSE_CASH_LINK`, que implementa y exporta `CashSessionsModule`:
 * este módulo lo importa, en un solo sentido. `POST
 * /cash-sessions/current/outflows` vive aquí (`CashOutflowsController`).
 */
@Module({
  imports: [JwtAuthModule, StorageModule, CashSessionsModule],
  controllers: [
    ExpenseReportsController,
    ExpensesController,
    ExpenseCategoriesController,
    CashOutflowsController,
  ],
  providers: [
    ListExpensesUseCase,
    GetExpenseSummaryUseCase,
    GetExpensePayablesUseCase,
    GetExpenseUseCase,
    CreateExpenseUseCase,
    UpdateExpenseUseCase,
    VoidExpenseUseCase,
    AddExpensePaymentUseCase,
    VoidExpensePaymentUseCase,
    CreateCashOutflowUseCase,
    CreateExpenseUploadUseCase,
    AttachExpenseReceiptUseCase,
    GetExpenseReceiptUrlUseCase,
    SuggestSuppliersUseCase,
    ListExpenseCategoriesUseCase,
    CreateExpenseCategoryUseCase,
    DeleteExpenseCategoryUseCase,
    ExpenseCategoryResolver,
    ExpenseReceiptUploads,
    TokenService,
    TenantContextInterceptor,
    { provide: EXPENSE_CLOCK, useValue: () => new Date() },
    { provide: EXPENSE_RECEIPT_URL_TTL, useValue: RECEIPT_URL_TTL_SECONDS },
    {
      provide: EXPENSE_RECEIPT_UPLOAD_TTL,
      useValue: RECEIPT_UPLOAD_TTL_SECONDS,
    },
    { provide: CURRENCY_WHITELIST, useClass: PrismaCurrencyWhitelist },
    { provide: EXPENSE_REPOSITORY, useClass: PrismaExpenseRepository },
    {
      provide: EXPENSE_SUMMARY_REPOSITORY,
      useClass: PrismaExpenseSummaryRepository,
    },
    {
      provide: EXPENSE_PAYABLES_REPOSITORY,
      useClass: PrismaExpensePayablesRepository,
    },
    {
      provide: EXPENSE_CATEGORY_REPOSITORY,
      useClass: PrismaExpenseCategoryRepository,
    },
  ],
  // DX-464: el pago de una liquidación de honorarios crea y anula su gasto
  // con las mismas reglas (categoría, sede, fecha, caja) y en su transacción.
  exports: [CreateExpenseUseCase, VoidExpenseUseCase],
})
export class ExpensesModule {}
