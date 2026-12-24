import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { InventoryMovementDto } from './inventory-movement.dto';
import { InventoryLotDto, NextExpiryDto } from './inventory-lots.dto';

// Response shape for InventoryItem endpoints -- documents the
// InventoryItem/InventoryItemWithStock/InventoryItemDetail entity contracts
// for Swagger in a single class (same convention as TreatmentPlanDto /
// SaleDto: this exists purely for `@ApiProperty` documentation, not input
// validation). Deliberately NO `tenantId` field -- same call as
// SaleDto/SaleLineItemDto (tenant is an internal RLS concern, never echoed
// back to the client). `stock`/`lowStock` are only populated by
// GET /inventory/items (list) and GET /inventory/items/:id (detail) -- see
// ListInventoryItemsUseCase/GetInventoryItemUseCase; POST/PATCH return the
// bare item, so both fields are optional here. `movements` is only
// populated by GET /inventory/items/:id.
export class InventoryItemDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Guantes de nitrilo' })
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  sku!: string | null;

  @ApiProperty({ example: 'caja' })
  unit!: string;

  @ApiProperty({ example: 5 })
  minStock!: number;

  @ApiProperty({ type: String, nullable: true })
  notes!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  createdById!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: Date;

  @ApiPropertyOptional({
    description:
      'Σ signed movements (IN +, OUT -, ADJUSTMENT ±). Computed, never stored.',
  })
  stock?: number;

  @ApiPropertyOptional({ description: 'true when stock <= minStock' })
  lowStock?: boolean;

  @ApiPropertyOptional({ type: [InventoryMovementDto] })
  movements?: InventoryMovementDto[];

  // ---- DX-078 ----------------------------------------------------------

  @ApiProperty({ format: 'uuid', description: 'Sede del insumo' })
  locationId!: string;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description:
      'Coste unitario de referencia (moneda de la sede). SOLO en respuestas a un ADMIN: para otro rol la clave no viene.',
  })
  unitCost?: number | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  supplierId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  supplierName!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  maxStock!: number | null;

  @ApiProperty({ description: 'Si el insumo controla lotes con caducidad' })
  tracksLots!: boolean;

  @ApiProperty({ description: 'DX-579: si se vende en el mostrador' })
  sellable!: boolean;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'DX-579: precio de venta por unidad',
  })
  salePrice!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Moneda del precio (la del catálogo cuando se guardó), ISO 4217',
  })
  salePriceCurrency!: string | null;

  @ApiPropertyOptional({
    enum: ['OUT', 'LOW', 'OK'],
    description:
      'Semáforo: OUT sin stock (≤ 0), LOW bajo mínimo (≤ mínimo), OK suficiente. Solo en lista y detalle.',
  })
  stockStatus?: 'OUT' | 'LOW' | 'OK';

  @ApiPropertyOptional({
    type: NextExpiryDto,
    nullable: true,
    description:
      'Lote con existencias que caduca antes (columna «Caduca»). Solo en lista y detalle.',
  })
  nextExpiry?: NextExpiryDto | null;

  @ApiPropertyOptional({
    type: [InventoryLotDto],
    description: 'Lotes con existencias por caducidad. Solo en el detalle.',
  })
  lots?: InventoryLotDto[];
}
