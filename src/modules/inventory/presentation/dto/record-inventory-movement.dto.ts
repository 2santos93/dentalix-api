import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MinLength,
} from 'class-validator';
import {
  INPUT_REASON_MAX,
  TextMaxLength,
} from '../../../../shared/validation/input-limits';
import { InventoryMovementType } from '@prisma/client';
import {
  IsNonNegativeMoney,
  IsQuantity,
  MONEY_MAX,
  QUANTITY_MAX,
} from '../../../../shared/validation/bounded-decimal';

// NOTE: deliberately NO `itemId`/`tenantId`/`createdById`/`occurredAt`
// field -- `itemId` comes from the route param (never duplicated in the
// body), tenant from the guarded request context, `createdById` from the
// authenticated user (req.user.sub), `occurredAt` defaults to `now()` at
// the schema level (v1 has no "backdated movement" use case) -- same
// convention as CreateSaleLineItemDto omitting derived/contextual fields.
//
// `quantity` uses `@IsNumber()` (NOT `@IsInt()`) -- the schema allows
// `Decimal(14,3)` fractional quantities (e.g. "12.5 ml") -- and
// `@IsNumber()` rejects `NaN`/`Infinity` by default (`allowNaN`/
// `allowInfinity` both default to `false`), which is what closes Task 2's
// finiteness note (`RecordInventoryMovementUseCase` no longer needs to
// separately reject a non-finite `quantity` reaching it from this DTO).
// Deliberately NO `@IsPositive()`/`@Min()` here -- IN/OUT must be `> 0` but
// ADJUSTMENT may be negative or positive (never `0`); that
// type-dependent sign/zero rule is enforced by
// `RecordInventoryMovementUseCase`, not this DTO.
export class RecordInventoryMovementDto {
  @ApiProperty({ enum: InventoryMovementType })
  @IsEnum(InventoryMovementType)
  type!: InventoryMovementType;

  @ApiProperty({
    example: 10,
    description:
      'Always > 0 for IN/OUT; may be negative (and never 0) for ADJUSTMENT. At most 3 decimal places.',
    maximum: QUANTITY_MAX,
    minimum: -QUANTITY_MAX,
  })
  @IsNumber()
  @IsQuantity()
  quantity!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @TextMaxLength(INPUT_REASON_MAX)
  reason?: string;

  // ---- DX-078: lotes y coste -------------------------------------------

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Lote de una salida (opcional: sin él, FEFO) o de un ajuste (obligatorio) de un insumo con lotes.',
  })
  @IsOptional()
  @IsUUID('4', { message: 'El lote no es válido.' })
  lotId?: string;

  @ApiPropertyOptional({
    example: 'L2311-A',
    maxLength: 60,
    description:
      'Nº de lote de una ENTRADA de un insumo con lotes (obligatorio con la caducidad). Si ya existe en el insumo, suma a ese lote.',
  })
  @IsOptional()
  @IsString({ message: 'El número de lote debe ser un texto.' })
  @MinLength(1, { message: 'El número de lote no puede estar vacío.' })
  @TextMaxLength(60)
  lotNumber?: string;

  @ApiPropertyOptional({
    example: '2027-06-30',
    description:
      'Caducidad (AAAA-MM-DD) de una ENTRADA de un insumo con lotes (obligatoria con el nº de lote).',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha de caducidad debe ser AAAA-MM-DD.',
  })
  expiresOn?: string;

  @ApiPropertyOptional({
    minimum: 0,
    maximum: MONEY_MAX,
    example: 8.75,
    description:
      'Coste unitario de una ENTRADA (moneda de la sede, 2 decimales). Solo ADMIN (403 para otro rol). Sin él, el de referencia del insumo.',
  })
  @IsOptional()
  @IsNonNegativeMoney(
    'El coste unitario debe ser un importe mayor o igual a 0.',
  )
  unitCost?: number;
}
