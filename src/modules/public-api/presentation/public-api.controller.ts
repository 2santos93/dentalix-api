import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { NoStoreHeadersInterceptor } from '../../../shared/http/no-store-headers.interceptor';
import { decimalAmountText } from '../../../shared/money/decimal-text';
import { RateLimit } from '../../../shared/security/rate-limit.decorator';
import { PublicReadUseCases } from '../application/public-read.use-cases';
import type { PublicPaymentRow } from '../infrastructure/prisma-public-read.repository';
import { ApiKeyInterceptor, RequireScope } from './api-key.interceptor';
import {
  DEFAULT_PAGE,
  PublicApiAppointmentDto,
  PublicApiAppointmentPageDto,
  PublicApiAppointmentsQueryDto,
  PublicApiAvailabilityDto,
  PublicApiAvailabilityQueryDto,
  PublicApiLocationDto,
  PublicApiPatientDto,
  PublicApiPatientPageDto,
  PublicApiPatientsQueryDto,
  PublicApiPaymentDto,
  PublicApiPaymentPageDto,
  PublicApiPaymentsQueryDto,
} from './dto/public-read.dto';

const instant = (value?: string) => (value ? new Date(value) : undefined);

/**
 * DX-578: la API pública de la clínica, solo lectura. Sin JwtAuthGuard: la
 * autentica `ApiKeyInterceptor` con la clave de `Authorization: Bearer dxk_…`,
 * dentro de la clínica del host. Nunca devuelve historia clínica, odontograma,
 * recetas ni documentos. Es un contrato con terceros: aquí solo se añade.
 */
@ApiTags('public-api')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: '`API_KEY_INVALID`' })
@ApiForbiddenResponse({
  description: '`API_KEY_SCOPE_REQUIRED` o `LOCATION_NOT_ALLOWED`',
})
@UseInterceptors(NoStoreHeadersInterceptor, ApiKeyInterceptor)
@RateLimit('public-api', 'public-api-key')
@Controller('public/v1')
export class PublicApiController {
  constructor(private readonly read: PublicReadUseCases) {}

  @Get('locations')
  @RequireScope('appointments:read', 'availability:read')
  @ApiOperation({ summary: 'Sedes de la clave y quién atiende en cada una' })
  @ApiOkResponse({ type: [PublicApiLocationDto] })
  locations(): Promise<PublicApiLocationDto[]> {
    return this.read.locations();
  }

  @Get('appointments')
  @RequireScope('appointments:read')
  @ApiOperation({
    summary: 'Citas por hora de inicio',
    description: 'Sin el motivo ni las notas.',
  })
  @ApiOkResponse({ type: PublicApiAppointmentPageDto })
  @ApiBadRequestResponse({ description: 'Parámetro no válido' })
  appointments(
    @Query() query: PublicApiAppointmentsQueryDto,
  ): Promise<PublicApiAppointmentPageDto> {
    return this.read.appointments({
      limit: query.limit ?? DEFAULT_PAGE,
      cursor: query.cursor,
      from: instant(query.from),
      until: instant(query.to),
      locationId: query.locationId,
      status: query.status,
      patientId: query.patientId,
    });
  }

  @Get('appointments/:id')
  @RequireScope('appointments:read')
  @ApiOperation({ summary: 'Una cita' })
  @ApiOkResponse({ type: PublicApiAppointmentDto })
  @ApiNotFoundResponse({ description: 'No existe, se borró o es de otra sede' })
  appointment(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PublicApiAppointmentDto> {
    return this.read.appointment(id);
  }

  @Get('availability')
  @RequireScope('availability:read')
  @ApiOperation({ summary: 'Huecos libres de un profesional en una sede' })
  @ApiOkResponse({ type: PublicApiAvailabilityDto })
  @ApiBadRequestResponse({ description: 'Parámetro no válido' })
  @ApiNotFoundResponse({ description: 'Sede o profesional no encontrado' })
  async availability(
    @Query() query: PublicApiAvailabilityQueryDto,
  ): Promise<PublicApiAvailabilityDto> {
    const view = await this.read.availability({
      providerId: query.providerId,
      locationId: query.locationId,
      from: query.from,
      to: query.to,
      durationMinutes: query.durationMinutes,
    });
    return {
      timeZone: view.timeZone,
      openings: view.openings.map(({ start, end }) => ({ start, end })),
      truncated: view.truncated,
    };
  }

  @Get('patients')
  @RequireScope('patients:read')
  @ApiOperation({
    summary: 'Pacientes (datos de contacto) por fecha de alta',
    description:
      'Con una clave limitada a unas sedes, los que tienen una cita o un cobro en ellas.',
  })
  @ApiOkResponse({ type: PublicApiPatientPageDto })
  @ApiBadRequestResponse({ description: 'Parámetro no válido' })
  patients(
    @Query() query: PublicApiPatientsQueryDto,
  ): Promise<PublicApiPatientPageDto> {
    return this.read.patients({
      limit: query.limit ?? DEFAULT_PAGE,
      cursor: query.cursor,
      updatedSince: instant(query.updatedSince),
    });
  }

  @Get('patients/:id')
  @RequireScope('patients:read')
  @ApiOperation({ summary: 'Un paciente (datos de contacto)' })
  @ApiOkResponse({ type: PublicApiPatientDto })
  @ApiNotFoundResponse({ description: 'No existe o no es de las sedes' })
  patient(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PublicApiPatientDto> {
    return this.read.patient(id);
  }

  @Get('payments')
  @RequireScope('payments:read')
  @ApiOperation({
    summary: 'Cobros por fecha, también los anulados',
  })
  @ApiOkResponse({ type: PublicApiPaymentPageDto })
  @ApiBadRequestResponse({ description: 'Parámetro no válido' })
  async payments(
    @Query() query: PublicApiPaymentsQueryDto,
  ): Promise<PublicApiPaymentPageDto> {
    const page = await this.read.payments({
      limit: query.limit ?? DEFAULT_PAGE,
      cursor: query.cursor,
      from: instant(query.from),
      until: instant(query.to),
      locationId: query.locationId,
    });
    return { data: page.data.map(toPayment), nextCursor: page.nextCursor };
  }

  @Get('payments/:id')
  @RequireScope('payments:read')
  @ApiOperation({ summary: 'Un cobro, aunque esté anulado' })
  @ApiOkResponse({ type: PublicApiPaymentDto })
  @ApiNotFoundResponse({ description: 'No existe o es de otra sede' })
  async payment(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PublicApiPaymentDto> {
    return toPayment(await this.read.payment(id));
  }
}

function toPayment(row: PublicPaymentRow): PublicApiPaymentDto {
  const voidedAt = row.voidedAt ?? row.deletedAt;
  return {
    id: row.id,
    amount: decimalAmountText(row.amount),
    currency: row.currency,
    paidAt: row.paidAt,
    method: row.method,
    paymentMethod: row.paymentMethod,
    patientId: row.patientId,
    location: row.location,
    status: voidedAt ? 'VOIDED' : 'ACTIVE',
    voidedAt,
    createdAt: row.createdAt,
  };
}
