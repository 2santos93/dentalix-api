import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsDateString,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  ValidateNested,
} from 'class-validator';
import {
  INPUT_REASON_MAX,
  TextMaxLength,
} from '../../../../shared/validation/input-limits';
import { MAX_CHAIR_COLUMNS } from '../../../chairs/domain/chair-rules';
import { ChairSummaryDto } from '../../../chairs/presentation/dto/chair.dto';
import {
  APPOINTMENT_FAMILY_BLOCK_CONFLICT_CODE,
  APPOINTMENT_FAMILY_BLOCK_STALE_CODE,
  FAMILY_BLOCK_CONFLICT_CODES,
  FAMILY_BLOCK_MESSAGES,
  type FamilyBlockConflictCode,
} from '../../application/family-block-conflicts';
import {
  APPOINTMENT_WARNING_CODES,
  type AppointmentWarningCode,
} from '../../domain/entities/appointment.entity';
import {
  FAMILY_BLOCK_MAX,
  FAMILY_BLOCK_MAX_OPTIONS,
  FAMILY_BLOCK_MAX_PROVIDERS,
} from '../../domain/family-block-openings';
import { MAX_OPENINGS_RANGE_DAYS } from '../../domain/openings';
import { AppointmentDto } from './appointment.dto';
import { SeriesHolidayDto } from './appointment-series.dto';
import { OpeningHolidayDto } from './openings.dto';

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CIVIL_DATE_MESSAGE = 'La fecha tiene que tener el formato AAAA-MM-DD';

const ANCHOR_DESCRIPTION =
  'Cita de partida («Agendar también a…» desde una cita): pendiente y futura. Su paciente cuenta como uno del bloque y no va en `members`; el resto se agenda en su sede y su mismo día.';

const MEMBERS_DESCRIPTION = `Un paciente por cita, sin repetir y todos del mismo grupo familiar (responsable y pacientes a cargo). De 2 a ${FAMILY_BLOCK_MAX} en total, contando el de \`anchorAppointmentId\`.`;

export class FamilyMembersQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  patientId!: string;
}

export class FamilyBlockMemberInputDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  patientId!: string;

  @ApiProperty({
    format: 'uuid',
    description: 'Tipo de cita activo: fija la duración de esa cita.',
  })
  @IsUUID()
  appointmentTypeId!: string;
}

export class SearchFamilyBlockDto {
  @ApiPropertyOptional({ format: 'uuid', description: ANCHOR_DESCRIPTION })
  @IsOptional()
  @IsUUID()
  anchorAppointmentId?: string;

  @ApiProperty({
    type: [FamilyBlockMemberInputDto],
    minItems: 1,
    maxItems: FAMILY_BLOCK_MAX,
    description: MEMBERS_DESCRIPTION,
  })
  @IsArray()
  @ArrayMinSize(1, { message: FAMILY_BLOCK_MESSAGES.size })
  @ArrayMaxSize(FAMILY_BLOCK_MAX, { message: FAMILY_BLOCK_MESSAGES.size })
  @ValidateNested({ each: true })
  @Type(() => FamilyBlockMemberInputDto)
  members!: FamilyBlockMemberInputDto[];

  @ApiProperty({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: FAMILY_BLOCK_MAX_PROVIDERS,
    description:
      'Profesionales posibles. Con uno solo no hay huecos en paralelo.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(FAMILY_BLOCK_MAX_PROVIDERS)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  providerIds!: string[];

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    maxItems: MAX_CHAIR_COLUMNS,
    description:
      'Sillones posibles, de la sede y activos. Si viene, cada cita sale con un sillón libre; si no, no se miran.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_CHAIR_COLUMNS)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  chairIds?: string[];

  @ApiProperty({
    example: '2027-02-15',
    description: 'Primer día (zona de la sede), incluido.',
  })
  @Matches(CIVIL_DATE, { message: CIVIL_DATE_MESSAGE })
  from!: string;

  @ApiProperty({
    example: '2027-02-28',
    description: `Último día, incluido. Como mucho ${MAX_OPENINGS_RANGE_DAYS} días desde \`from\`.`,
  })
  @Matches(CIVIL_DATE, { message: CIVIL_DATE_MESSAGE })
  to!: string;
}

export class ConfirmFamilyBlockMemberDto extends FamilyBlockMemberInputDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  providerId!: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  chairId?: string;

  @ApiProperty({ type: String, format: 'date-time' })
  @IsDateString()
  start!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @TextMaxLength(INPUT_REASON_MAX)
  reason?: string;
}

export class ConfirmFamilyBlockDto {
  @ApiPropertyOptional({ format: 'uuid', description: ANCHOR_DESCRIPTION })
  @IsOptional()
  @IsUUID()
  anchorAppointmentId?: string;

  @ApiProperty({
    type: [ConfirmFamilyBlockMemberDto],
    minItems: 1,
    maxItems: FAMILY_BLOCK_MAX,
    description: `${MEMBERS_DESCRIPTION} Todas el mismo día civil de la sede.`,
  })
  @IsArray()
  @ArrayMinSize(1, { message: FAMILY_BLOCK_MESSAGES.size })
  @ArrayMaxSize(FAMILY_BLOCK_MAX, { message: FAMILY_BLOCK_MESSAGES.size })
  @ValidateNested({ each: true })
  @Type(() => ConfirmFamilyBlockMemberDto)
  members!: ConfirmFamilyBlockMemberDto[];
}

// ---------------------------------------------------------------------------
// Respuestas
// ---------------------------------------------------------------------------

export class FamilyMemberNextAppointmentDto {
  @ApiProperty({ format: 'uuid' })
  appointmentId!: string;

  @ApiProperty({ format: 'date-time' })
  start!: Date;

  @ApiProperty({ format: 'uuid' })
  locationId!: string;

  @ApiProperty()
  locationName!: string;

  @ApiProperty({ example: 'America/Caracas' })
  timeZone!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  familyBlockId!: string | null;
}

export class FamilyMemberOverdueRecallDto {
  @ApiProperty({ format: 'uuid' })
  recallId!: string;

  @ApiProperty({ example: 'Limpieza semestral' })
  recallTypeName!: string;

  @ApiProperty({ example: '2027-01-10', description: 'Día en que venció.' })
  dueAt!: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Tipo de cita con el que se agenda ese recall.',
  })
  appointmentTypeId!: string | null;
}

export class FamilyMemberDto {
  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty()
  firstName!: string;

  @ApiProperty()
  lastName!: string;

  @ApiProperty({
    type: () => FamilyMemberNextAppointmentDto,
    nullable: true,
    description:
      'Su próxima cita pendiente en una sede permitida al usuario (DX-089).',
  })
  nextAppointment!: FamilyMemberNextAppointmentDto | null;

  @ApiProperty({
    type: () => FamilyMemberOverdueRecallDto,
    nullable: true,
    description:
      'Su recall vencido más antiguo, solo si no tiene ninguna cita futura.',
  })
  overdueRecall!: FamilyMemberOverdueRecallDto | null;
}

export class FamilyBlockSlotDto {
  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty({ format: 'uuid' })
  providerId!: string;

  @ApiProperty({
    type: () => ChairSummaryDto,
    nullable: true,
    description: 'El sillón libre; null si no se pidió `chairIds`.',
  })
  chair!: ChairSummaryDto | null;

  @ApiProperty({ format: 'date-time' })
  start!: Date;

  @ApiProperty({ format: 'date-time' })
  end!: Date;
}

export class FamilyBlockOptionDto {
  @ApiProperty({ format: 'date-time' })
  start!: Date;

  @ApiProperty({ format: 'date-time' })
  end!: Date;

  @ApiProperty({
    description:
      'Pegado a la cita de partida (justo antes, justo después o a la vez).',
  })
  adjacent!: boolean;

  @ApiProperty({ type: [FamilyBlockSlotDto] })
  slots!: FamilyBlockSlotDto[];
}

export class FamilyBlockOpeningsDto {
  @ApiProperty({ example: 'America/Caracas' })
  timeZone!: string;

  @ApiProperty({
    type: [FamilyBlockOptionDto],
    description: 'Una cita detrás de otra con el mismo profesional.',
  })
  consecutive!: FamilyBlockOptionDto[];

  @ApiProperty({
    type: [FamilyBlockOptionDto],
    description: 'Todas a la vez, cada una con un profesional distinto.',
  })
  parallel!: FamilyBlockOptionDto[];

  @ApiProperty({
    description: `Había más de ${FAMILY_BLOCK_MAX_OPTIONS} opciones: acota el rango.`,
  })
  truncated!: boolean;

  @ApiProperty({
    description: 'La sede no tiene horario y se usó el de alta (DX-533).',
  })
  defaultHours!: boolean;

  @ApiProperty({
    type: [OpeningHolidayDto],
    description: 'Festivos de la sede en el rango (DX-316): no dan huecos.',
  })
  holidays!: OpeningHolidayDto[];
}

export class FamilyBlockAppointmentDto extends AppointmentDto {
  @ApiProperty({
    type: [String],
    description: 'Avisos que no impiden la cita, como al agendarla suelta.',
  })
  warnings!: string[];

  @ApiProperty({
    enum: APPOINTMENT_WARNING_CODES,
    enumName: 'AppointmentWarningCode',
    isArray: true,
  })
  warningCodes!: AppointmentWarningCode[];
}

export class CreatedFamilyBlockDto {
  @ApiProperty({ format: 'uuid' })
  familyBlockId!: string;

  @ApiProperty({
    type: [FamilyBlockAppointmentDto],
    description: 'Las citas creadas, en el orden de `members`.',
  })
  appointments!: FamilyBlockAppointmentDto[];
}

export class FamilyBlockConflictReasonDto {
  @ApiProperty({
    enum: FAMILY_BLOCK_CONFLICT_CODES,
    enumName: 'FamilyBlockConflictCode',
    description:
      'Los de una cita suelta (ver `SeriesConflictCode`) o BLOCK_OVERLAP: choca con otra cita del mismo bloque.',
  })
  code!: FamilyBlockConflictCode;

  @ApiProperty()
  message!: string;

  @ApiPropertyOptional({ type: () => SeriesHolidayDto })
  holiday?: SeriesHolidayDto;
}

export class FamilyBlockConflictItemDto {
  @ApiProperty({ format: 'uuid' })
  patientId!: string;

  @ApiProperty({ format: 'date-time' })
  start!: string;

  @ApiProperty({ format: 'date-time' })
  end!: string;

  @ApiProperty({ type: [FamilyBlockConflictReasonDto] })
  reasons!: FamilyBlockConflictReasonDto[];
}

export class FamilyBlockConflictDto {
  @ApiProperty({ example: 409 })
  statusCode!: number;

  @ApiProperty({ example: 'Conflict' })
  error!: string;

  @ApiPropertyOptional({
    enum: [
      APPOINTMENT_FAMILY_BLOCK_CONFLICT_CODE,
      APPOINTMENT_FAMILY_BLOCK_STALE_CODE,
    ],
  })
  code?: string;

  @ApiProperty()
  message!: string;

  @ApiPropertyOptional({
    type: [FamilyBlockConflictItemDto],
    description:
      'Las citas que no caben, con todas sus razones. Vacío: hubo un interbloqueo; reintentar.',
  })
  conflicts?: FamilyBlockConflictItemDto[];
}
