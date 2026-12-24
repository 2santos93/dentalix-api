import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { PaymentsModule } from '../payments/payments.module';
import { RecordProductSaleUseCase } from './application/record-product-sale.use-case';
import { PRODUCT_SALE_REPOSITORY } from './domain/product-sale-repository.port';
import { PrismaProductSaleRepository } from './infrastructure/prisma-product-sale.repository';
import { ProductSalesController } from './presentation/product-sales.controller';

/** DX-579: venta de productos de mostrador. */
@Module({
  imports: [JwtAuthModule, PaymentsModule],
  controllers: [ProductSalesController],
  providers: [
    RecordProductSaleUseCase,
    TenantContextInterceptor,
    { provide: PRODUCT_SALE_REPOSITORY, useClass: PrismaProductSaleRepository },
  ],
})
export class ProductSalesModule {}
