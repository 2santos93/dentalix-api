import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  IsPositiveMoney,
  MONEY_MAX,
} from '../../../../shared/validation/bounded-decimal';
import {
  INPUT_NAME_MAX,
  INPUT_NOTES_MAX,
  TextMaxLength,
} from '../../../../shared/validation/input-limits';
import {
  CHANGE_LINES_LIMIT_MESSAGE,
  CHANGE_LINES_MAX,
} from '../../../payments/domain/cash-change';
import {
  CashChangeLineDto,
  PaymentDto,
  SplitPaymentLineDto,
} from '../../../payments';
import {
  SALE_LINES_COUNT_MESSAGE,
  SALE_MAX_LINES,
  SALE_MAX_PAYMENTS,
  SALE_MAX_QUANTITY,
  SALE_PAYMENTS_COUNT_MESSAGE,
  SALE_QUANTITY_MESSAGE,
} from '../../domain/product-sale-rules';

export class ListSellableProductsQueryDto {
  @ApiPropertyOptional({
    description:
      'Nombre o código (SKU). El artículo cuyo código es exactamente este texto sale el primero: es lo que escribe un lector de códigos de barras.',
  })
  @IsOptional()
  @IsString()
  @TextMaxLength(INPUT_NAME_MAX)
  query?: string;
}

export class SellableProductDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Cepillo dental' })
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  sku!: string | null;

  @ApiProperty({ example: 'unidad' })
  unit!: string;

  @ApiProperty({ example: 3 })
  salePrice!: number;

  @ApiProperty({ description: 'Moneda del precio (ISO 4217)' })
  salePriceCurrency!: string;

  @ApiProperty({
    description:
      'Lo que se puede vender ahora: el stock o, con lotes, el de los lotes sin caducar.',
  })
  available!: number;

  @ApiProperty({
    description: 'Con lotes no se vende sin existencias, ni confirmándolo.',
  })
  tracksLots!: boolean;
}

export class ProductSaleLineInputDto {
  @ApiProperty({ format: 'uuid', description: 'Artículo a la venta' })
  @IsUUID('all', { message: 'El producto no es válido.' })
  itemId!: string;

  @ApiProperty({ type: 'integer', minimum: 1, maximum: SALE_MAX_QUANTITY })
  @IsInt({ message: SALE_QUANTITY_MESSAGE })
  @Min(1, { message: SALE_QUANTITY_MESSAGE })
  @Max(SALE_MAX_QUANTITY, { message: SALE_QUANTITY_MESSAGE })
  quantity!: number;
}

// Sin `tenantId`, `locationId`, precio ni total: la sede sale del contexto y
// los precios, de la base de datos.
export class RecordProductSaleDto {
  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Paciente al que se vende. Sin él, venta de mostrador: no se crea ninguna ficha.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'El paciente no es válido.' })
  patientId?: string | null;

  @ApiProperty({
    type: [ProductSaleLineInputDto],
    minItems: 1,
    maxItems: SALE_MAX_LINES,
  })
  @IsArray({ message: SALE_LINES_COUNT_MESSAGE })
  @ArrayMinSize(1, { message: SALE_LINES_COUNT_MESSAGE })
  @ArrayMaxSize(SALE_MAX_LINES, { message: SALE_LINES_COUNT_MESSAGE })
  @ValidateNested({ each: true })
  @Type(() => ProductSaleLineInputDto)
  lines!: ProductSaleLineInputDto[];

  @ApiProperty({
    type: [SplitPaymentLineDto],
    minItems: 1,
    maxItems: SALE_MAX_PAYMENTS,
    description:
      'Cómo se paga: una forma de pago o varias. Juntas suman el total de la venta (409 PRODUCT_SALE_AMOUNT_MISMATCH si no). En otra moneda, con la tasa de hoy de la clínica.',
  })
  @IsArray({ message: SALE_PAYMENTS_COUNT_MESSAGE })
  @ArrayMinSize(1, { message: SALE_PAYMENTS_COUNT_MESSAGE })
  @ArrayMaxSize(SALE_MAX_PAYMENTS, { message: SALE_PAYMENTS_COUNT_MESSAGE })
  @ValidateNested({ each: true })
  @Type(() => SplitPaymentLineDto)
  payments!: SplitPaymentLineDto[];

  @ApiPropertyOptional({
    maximum: MONEY_MAX,
    description:
      'Lo que entrega el cliente, en la moneda del cobro. Solo con una forma de pago en efectivo.',
  })
  @IsOptional()
  @IsPositiveMoney()
  tendered?: number;

  @ApiPropertyOptional({
    type: [CashChangeLineDto],
    maxItems: CHANGE_LINES_MAX,
    description:
      'El vuelto, con las reglas de un abono (DX-570). Tiene que cubrir toda la diferencia: una venta no deja saldo a favor.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CHANGE_LINES_MAX, { message: CHANGE_LINES_LIMIT_MESSAGE })
  @ValidateNested({ each: true })
  @Type(() => CashChangeLineDto)
  change?: CashChangeLineDto[];

  @ApiPropertyOptional({
    description:
      'Vender aunque no queden existencias. Solo cuenta si vende un ADMIN y el artículo no controla lotes.',
  })
  @IsOptional()
  @IsBoolean({ message: 'La confirmación tiene que ser sí o no.' })
  confirmNegativeStock?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @TextMaxLength(INPUT_NOTES_MAX)
  notes?: string;
}

export class ProductSaleDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'Id del cobro: su abono (o la línea 1 si va dividido). Con él se pide el recibo y se anula la venta (DELETE /payments/:id).',
  })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  saleId!: string;

  @ApiProperty({ type: String, nullable: true })
  receiptNumber!: string | null;

  @ApiProperty({ description: 'Moneda de la venta (la de los precios)' })
  currency!: string;

  @ApiProperty({ type: [PaymentDto] })
  payments!: PaymentDto[];
}
