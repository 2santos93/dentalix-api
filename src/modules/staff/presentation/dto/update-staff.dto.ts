import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  INPUT_NAME_MAX,
  TextMaxLength,
} from '../../../../shared/validation/input-limits';
import { ClinicRole } from '@prisma/client';

export class UpdateStaffDto {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: INPUT_NAME_MAX,
    description:
      'SEC-015: nombre visible del miembro SOLO en esta clínica (2..120 sin espacios en los extremos). `null` o cadena vacía lo borran y se vuelve a mostrar el nombre de su cuenta. No cambia su nombre en otras clínicas.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @TextMaxLength(INPUT_NAME_MAX)
  displayName?: string | null;

  @ApiPropertyOptional({
    deprecated: true,
    description:
      'Obsoleto (SEC-015): alias de `displayName` para clientes anteriores; fija el nombre visible en esta clínica y ya NO cambia el nombre de la cuenta (eso solo lo hace su dueño en PATCH /me). No se puede mandar junto a `displayName`.',
  })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @TextMaxLength(INPUT_NAME_MAX)
  fullName?: string;
  @ApiPropertyOptional({ enum: ClinicRole })
  @IsOptional()
  @IsEnum(ClinicRole)
  role?: ClinicRole;
  @ApiPropertyOptional({
    maxLength: 60,
    description:
      'Nº de registro profesional del miembro. Cadena vacía lo borra. Lo exige la receta (DX-013).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  professionalLicense?: string;
  @ApiPropertyOptional({
    maxLength: 80,
    description:
      'Especialidad del profesional en esta clínica; la receta la imprime si existe. Cadena vacía la borra.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  professionalSpecialty?: string;
}
