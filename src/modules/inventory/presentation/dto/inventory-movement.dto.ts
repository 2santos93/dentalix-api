import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { InventoryMovementType } from '@prisma/client';

// Response shape for InventoryMovement, embedded in InventoryItemDto and
// returned bare by POST/GET .../movements -- documents the
// InventoryMovement entity contract for Swagger (same convention as
// SaleLineItemDto: exists purely for `@ApiProperty` docs, not input
// validation). Deliberately NO `tenantId` -- same call as SaleLineItemDto.
// No `deletedAt` either -- movements are immutable history, never
// soft-deleted (see InventoryMovement entity doc comment).
export class InventoryMovementDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  itemId!: string;

  @ApiProperty({ enum: InventoryMovementType })
  type!: InventoryMovementType;

  @ApiProperty({ example: 10 })
  quantity!: number;

  @ApiProperty({ type: String, nullable: true })
  reason!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  lotId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  lotNumber!: string | null;

  @ApiProperty({ type: String, format: 'date', nullable: true })
  lotExpiresOn!: string | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description:
      'Coste unitario de una entrada. SOLO en respuestas a un ADMIN: para otro rol la clave no viene.',
  })
  unitCost?: number | null;

  @ApiProperty({ format: 'date-time' })
  occurredAt!: Date;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  createdById!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;
}

/**
 * DX-078: respuesta de POST /inventory/items/:id/movements. Arriba, el primer
 * movimiento (la forma de siempre); en `movements`, TODOS los creados (una
 * salida FEFO de un insumo con lotes puede repartirse entre varios lotes).
 */
export class RecordedInventoryMovementDto extends InventoryMovementDto {
  @ApiProperty({ type: [InventoryMovementDto] })
  movements!: InventoryMovementDto[];
}
