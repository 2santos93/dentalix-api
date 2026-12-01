import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import {
  EXPIRING_DEFAULT_DAYS,
  EXPIRING_MAX_DAYS,
} from '../../application/use-cases/inventory-reports.use-cases';

/** DX-078: un lote de un insumo. */
export class InventoryLotDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  itemId!: string;

  @ApiProperty({ example: 'L2311-A' })
  lotNumber!: string;

  @ApiProperty({ format: 'date', example: '2027-06-30' })
  expiresOn!: string;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: 'Coste unitario del lote. SOLO para un ADMIN.',
  })
  unitCost?: number | null;

  @ApiProperty({
    example: 12,
    description: 'Σ con signo de sus movimientos; nunca < 0',
  })
  quantity!: number;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;
}

/** DX-078: el lote con existencias que caduca antes. */
export class NextExpiryDto {
  @ApiProperty({ format: 'uuid' })
  lotId!: string;

  @ApiProperty()
  lotNumber!: string;

  @ApiProperty({ format: 'date' })
  expiresOn!: string;

  @ApiProperty()
  quantity!: number;
}

export class ListInventoryLotsQueryDto {
  @ApiPropertyOptional({
    description: 'Incluir los lotes agotados (cantidad 0)',
    default: false,
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  includeEmpty?: boolean;
}

export class ExpiringLotsQueryDto {
  @ApiPropertyOptional({
    minimum: 0,
    maximum: EXPIRING_MAX_DAYS,
    default: EXPIRING_DEFAULT_DAYS,
    description: 'Días civiles hacia delante (los caducados salen siempre)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'days debe ser un número entero de días.' })
  @Min(0, { message: 'days debe ser 0 o más.' })
  @Max(EXPIRING_MAX_DAYS, {
    message: `days no puede pasar de ${EXPIRING_MAX_DAYS}.`,
  })
  days?: number;
}

export class ExpiringLotDto {
  @ApiProperty({ format: 'uuid' })
  lotId!: string;

  @ApiProperty()
  lotNumber!: string;

  @ApiProperty({ format: 'date' })
  expiresOn!: string;

  @ApiProperty({
    description:
      'Días civiles hasta la caducidad en la zona de la sede (negativo: caducado)',
  })
  daysToExpiry!: number;

  @ApiProperty()
  expired!: boolean;

  @ApiProperty()
  quantity!: number;

  @ApiProperty({ format: 'uuid' })
  itemId!: string;

  @ApiProperty()
  itemName!: string;

  @ApiProperty()
  unit!: string;

  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty()
  locationName!: string;
}

export class ExpiringLotsResponseDto {
  @ApiProperty()
  days!: number;

  @ApiProperty({ type: [ExpiringLotDto] })
  items!: ExpiringLotDto[];

  @ApiProperty()
  total!: number;
}

export class ToOrderLineDto {
  @ApiProperty({ format: 'uuid' })
  itemId!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  sku!: string | null;

  @ApiProperty()
  unit!: string;

  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty()
  locationName!: string;

  @ApiProperty()
  stock!: number;

  @ApiProperty()
  minStock!: number;

  @ApiProperty({ type: Number, nullable: true })
  maxStock!: number | null;

  @ApiProperty({
    description:
      'max(0, objetivo − actual): objetivo = máximo, o mínimo × 2 sin máximo (actual < 0 cuenta 0)',
  })
  suggestedQuantity!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Moneda de la sede',
  })
  currency!: string | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: 'Coste de referencia. SOLO para un ADMIN.',
  })
  unitCost?: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description:
      'sugerida × coste, redondeado a la moneda. SOLO para un ADMIN.',
  })
  estimatedCost?: number | null;
}

export class CurrencyAmountDto {
  @ApiProperty({ description: 'Código ISO 4217 de la moneda de la sede' })
  currency!: string;

  @ApiProperty()
  amount!: number;
}

export class ToOrderGroupDto {
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'null = sin proveedor',
  })
  supplierId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  supplierName!: string | null;

  @ApiProperty({ type: String, nullable: true })
  supplierContact!: string | null;

  @ApiProperty({ type: [ToOrderLineDto] })
  items!: ToOrderLineDto[];

  @ApiPropertyOptional({
    type: [CurrencyAmountDto],
    description: 'Coste estimado por moneda. SOLO para un ADMIN.',
  })
  estimatedTotals?: CurrencyAmountDto[];
}

export class ToOrderResponseDto {
  @ApiProperty({
    type: [ToOrderGroupDto],
    description: 'Por nombre de proveedor; «sin proveedor» al final',
  })
  groups!: ToOrderGroupDto[];

  @ApiProperty()
  totalItems!: number;
}

export class LocationValuationDto {
  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty()
  locationName!: string;

  @ApiProperty({ type: String, nullable: true })
  currency!: string | null;

  @ApiProperty({
    description: 'Σ cantidad × coste, cada línea redondeada a la moneda',
  })
  total!: number;

  @ApiProperty({ description: 'Lotes con existencias' })
  lotLines!: number;

  @ApiProperty({ description: 'Insumos sin lotes con existencias' })
  itemLines!: number;

  @ApiProperty({ description: 'Líneas con existencias sin coste' })
  uncostedLines!: number;
}

export class StockValuationResponseDto {
  @ApiProperty({ type: [LocationValuationDto] })
  locations!: LocationValuationDto[];
}
