import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsNumber,
  IsOptional,
  IsUUID,
  IsString,
  Min,
  MinLength,
} from 'class-validator';
import {
  INPUT_CODE_MAX,
  INPUT_NAME_MAX,
  INPUT_NOTES_MAX,
  TextMaxLength,
} from '../../../../shared/validation/input-limits';
import {
  IsNonNegativeMoney,
  IsPositiveMoney,
  IsQuantity,
  MONEY_MAX,
  QUANTITY_MAX,
} from '../../../../shared/validation/bounded-decimal';

// All fields optional (partial update). `sku`/`notes` accept `null` to
// clear the field -- `@IsOptional()` skips validation for both `undefined`
// and `null` (class-validator convention), same as
// UpdateTreatmentPlanItemDto's nullable fields. NO `tenantId` field -- same
// rationale as UpdateTreatmentPlanDto/UpdateSaleDto.
export class UpdateInventoryItemDto {
  @ApiPropertyOptional({ example: 'Guantes de nitrilo' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @TextMaxLength(INPUT_NAME_MAX)
  name?: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @TextMaxLength(INPUT_CODE_MAX)
  sku?: string | null;

  @ApiPropertyOptional({ example: 'caja' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @TextMaxLength(INPUT_NAME_MAX)
  unit?: string;

  @ApiPropertyOptional({
    minimum: 0,
    maximum: QUANTITY_MAX,
    example: 1,
    description: 'At most 3 decimal places',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @IsQuantity()
  minStock?: number;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString()
  @TextMaxLength(INPUT_NOTES_MAX)
  notes?: string | null;

  // ---- DX-078 ----------------------------------------------------------

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: MONEY_MAX,
    example: 12.5,
    description:
      'Coste unitario de referencia en la moneda de la sede (2 decimales). Solo ADMIN: otro rol recibe 403. `null` lo borra.',
  })
  @IsOptional()
  @IsNonNegativeMoney(
    'El coste unitario debe ser un importe mayor o igual a 0.',
  )
  unitCost?: number | null;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Proveedor habitual (de esta clínica). `null` lo quita.',
  })
  @IsOptional()
  @IsUUID('4', { message: 'El proveedor no es válido.' })
  supplierId?: string | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: 0,
    maximum: QUANTITY_MAX,
    example: 20,
    description:
      'Stock máximo (≥ mínimo; 3 decimales). Con él, «Por pedir» sugiere máximo − actual. `null` lo quita.',
  })
  @IsOptional()
  @IsNumber({}, { message: 'El stock máximo debe ser un número.' })
  @Min(0, { message: 'El stock máximo debe ser mayor o igual a 0.' })
  @IsQuantity()
  maxStock?: number | null;

  @ApiPropertyOptional({
    description:
      'Si el insumo controla lotes con caducidad. Si no se envía, false al crear y sin cambios al editar. Solo se cambia con el stock a 0 (409 INVENTORY_TRACKS_LOTS_STOCK). Sin `default` en el esquema: openapi-typescript lo volvería obligatorio en la web.',
  })
  @IsOptional()
  @IsBoolean({ message: 'tracksLots debe ser verdadero o falso.' })
  tracksLots?: boolean;

  @ApiPropertyOptional({
    description:
      'DX-579: si se vende en el mostrador (exige `salePrice`). Solo ADMIN: otro rol recibe 403. Si no se envía, false al crear y sin cambios al editar.',
  })
  @IsOptional()
  @IsBoolean({ message: 'sellable debe ser verdadero o falso.' })
  sellable?: boolean;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    maximum: MONEY_MAX,
    example: 3,
    description:
      'DX-579: precio de venta por unidad, mayor que 0, en la moneda del catálogo de la clínica (409 INVENTORY_SALE_CURRENCY_MISSING si no la tiene). Solo ADMIN. `null` lo borra.',
  })
  @IsOptional()
  @IsPositiveMoney()
  salePrice?: number | null;
}
