import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { ExtraPermission } from '@prisma/client';
import type { TenantAuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';
import { PAYMENT_ROLES } from '../../../shared/auth/clinic-role-sets';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { AllowPermissions } from '../../../shared/auth/permissions.decorator';
import { Roles } from '../../../shared/auth/roles.decorator';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { Audit, requireAuditRequestContext } from '../../audit';
import {
  RecordProductSaleUseCase,
  type ProductSaleResult,
} from '../application/record-product-sale.use-case';
import {
  PRODUCT_SALE_REPOSITORY,
  type ProductSaleRepository,
  type SellableProduct,
} from '../domain/product-sale-repository.port';
import {
  ListSellableProductsQueryDto,
  ProductSaleDto,
  RecordProductSaleDto,
  SellableProductDto,
} from './dto/product-sales.dto';

const SELLABLE_LIMIT = 30;

/**
 * DX-579: venta de productos de mostrador. Vende quien cobra (PAYMENT_ROLES o
 * el permiso de registrar cobros): la salida de inventario es efecto de la
 * venta, no exige poder moverlo a mano. Se anula con `DELETE /payments/:id`.
 */
@ApiTags('product-sales')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...PAYMENT_ROLES)
@Controller('product-sales')
export class ProductSalesController {
  constructor(
    private readonly recordSale: RecordProductSaleUseCase,
    @Inject(PRODUCT_SALE_REPOSITORY)
    private readonly sales: ProductSaleRepository,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get('products')
  @AllowPermissions(ExtraPermission.PAYMENT_REGISTER)
  @ApiOperation({
    summary: `Productos a la venta en la sede (hasta ${SELLABLE_LIMIT})`,
  })
  @ApiHeader({
    name: 'X-Location-Id',
    required: false,
    description: 'Sede en la que se vende. Sin ella, la de escritura.',
  })
  @ApiOkResponse({ type: [SellableProductDto] })
  async products(
    @Query() query: ListSellableProductsQueryDto,
  ): Promise<SellableProductDto[]> {
    const found = await this.sales.listSellable(query.query, SELLABLE_LIMIT);
    return found.map(toDto);
  }

  @Audit({
    action: 'CREATE',
    resource: 'PAYMENT',
    resourceId: { response: 'id' },
    reason: 'PRODUCT_SALE_RECORDED',
    paymentReference: true,
    cashChange: true,
    splitPayment: true,
  })
  @AllowPermissions(ExtraPermission.PAYMENT_REGISTER)
  @Post()
  @ApiOperation({
    summary: 'Vender productos: cobro, recibo y salida de existencias',
    description:
      'Todo en una transacción. El paciente es opcional y la compra no cuenta como abono de su deuda. Repetir la MISMA petición con la misma Idempotency-Key devuelve la venta original. Anular el cobro (`DELETE /payments/:id`) anula la venta entera y devuelve las existencias.',
  })
  @ApiCreatedResponse({ type: ProductSaleDto })
  @ApiBadRequestResponse({
    description:
      'Producto repetido, cantidades o formas de pago no válidas, precios en monedas distintas, o un medio que pide referencia o comprobante.',
  })
  @ApiNotFoundResponse({ description: 'Producto o paciente no encontrado' })
  @ApiConflictResponse({
    description:
      '`PRODUCT_SALE_STOCK_INSUFFICIENT` (con `shortages` y `canOverride`), `PRODUCT_SALE_AMOUNT_MISMATCH` (con `total`, `collected` y `currency`), `PRODUCT_SALE_PRODUCT_CHANGED`, `PRODUCT_SALE_NOT_FOR_SALE`, `PRODUCT_SALE_OTHER_LOCATION`, `PAYMENT_REFERENCE_DUPLICATE`, `PERIOD_LOCKED` o sin caja abierta.',
  })
  @ApiUnprocessableEntityResponse({
    description:
      '`PRODUCT_SALE_RATE_UNAVAILABLE` sin tasa de hoy, `CASH_CHANGE_REMAINDER` si el vuelto no cubre la diferencia, o la Idempotency-Key ya se usó con otros datos.',
  })
  create(
    @Body() dto: RecordProductSaleDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: TenantAuthenticatedHttpRequest,
  ): Promise<ProductSaleResult> {
    return this.recordSale.execute(
      {
        patientId: dto.patientId,
        lines: dto.lines.map(({ itemId, quantity }) => ({ itemId, quantity })),
        payments: dto.payments.map((line) => ({
          amount: line.amount,
          currency: line.currency,
          paymentMethodId: line.paymentMethodId,
          reference: line.reference,
          duplicateReferenceReason: line.duplicateReferenceReason,
          proofUploadId: line.proofUploadId,
        })),
        tendered: dto.tendered,
        change: dto.change,
        confirmNegativeStock: dto.confirmNegativeStock,
        notes: dto.notes,
      },
      requireAuditRequestContext(req, this.tenantContext),
      idempotencyKey,
    );
  }
}

function toDto(product: SellableProduct): SellableProductDto {
  return {
    id: product.id,
    name: product.name,
    sku: product.sku,
    unit: product.unit,
    salePrice: product.salePrice,
    salePriceCurrency: product.salePriceCurrency,
    available: product.available,
    tracksLots: product.tracksLots,
  };
}
