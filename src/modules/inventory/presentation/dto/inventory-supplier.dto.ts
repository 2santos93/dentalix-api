import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MinLength } from 'class-validator';
import {
  INPUT_NAME_MAX,
  INPUT_NOTES_MAX,
  INPUT_SHORT_TEXT_MAX,
  TextMaxLength,
} from '../../../../shared/validation/input-limits';

/** DX-078: alta de un proveedor de la clínica. */
export class CreateInventorySupplierDto {
  @ApiProperty({ example: 'Distribuidora Dental Caracas' })
  @IsString({ message: 'El nombre del proveedor debe ser un texto.' })
  @MinLength(1, { message: 'El nombre del proveedor es obligatorio.' })
  @TextMaxLength(INPUT_NAME_MAX)
  name!: string;

  @ApiPropertyOptional({
    example: 'Ventas: +58 212 555 0101 · ventas@ejemplo.com',
    description: 'Contacto libre (persona, teléfono, correo)',
  })
  @IsOptional()
  @IsString({ message: 'El contacto debe ser un texto.' })
  @TextMaxLength(INPUT_SHORT_TEXT_MAX)
  contact?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString({ message: 'Las notas deben ser un texto.' })
  @TextMaxLength(INPUT_NOTES_MAX)
  notes?: string;
}

/** Edición parcial; `contact`/`notes` admiten `null` para vaciarlos. */
export class UpdateInventorySupplierDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString({ message: 'El nombre del proveedor debe ser un texto.' })
  @MinLength(1, { message: 'El nombre del proveedor es obligatorio.' })
  @TextMaxLength(INPUT_NAME_MAX)
  name?: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString({ message: 'El contacto debe ser un texto.' })
  @TextMaxLength(INPUT_SHORT_TEXT_MAX)
  contact?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @IsString({ message: 'Las notas deben ser un texto.' })
  @TextMaxLength(INPUT_NOTES_MAX)
  notes?: string | null;
}

export class InventorySupplierDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  contact!: string | null;

  @ApiProperty({ type: String, nullable: true })
  notes!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  createdById!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: Date;
}
