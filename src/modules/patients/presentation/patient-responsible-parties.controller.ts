import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import { Roles } from '../../../shared/auth/roles.decorator';
import { PATIENT_ROLES } from '../../../shared/auth/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { type TenantJwtPayload } from '../../../shared/crypto/token.service';
import { Audit } from '../../audit/presentation/audit.decorator';
import {
  CreateResponsiblePartyUseCase,
  ListResponsiblePartiesUseCase,
  RemoveResponsiblePartyUseCase,
  UpdateResponsiblePartyUseCase,
  type PatientResponsiblesView,
} from '../application/use-cases/responsible-parties.use-cases';
import { DocumentTypeNamesReader } from '../domain/ports/document-type-names-repository.port';
import { responsiblePartyWithDocTypeName } from './doc-type-name.presenter';
import { DefaultPhoneRegionReader } from '../domain/ports/default-phone-region-reader.port';
import {
  responsiblePartyWithPhoneInternational,
  type ResponsiblePartyWithPhoneOutput,
} from './phone-international.presenter';
import {
  CreateResponsiblePartyDto,
  PatientResponsiblesDto,
  ResponsiblePartyDto,
  UpdateResponsiblePartyDto,
} from './dto/responsible-party.dto';
import {
  canSeeResponsibleDocNumber,
  responsiblePartyForRole,
} from './responsible-party-doc-number.presenter';
import type { ResponsiblePartyView } from '../domain/ports/responsible-party-repository.port';
import { CurrentUser } from '../../../shared/auth/current-user.decorator';

const uuidPipe = (what: string) =>
  new ParseUUIDPipe({
    exceptionFactory: () =>
      new BadRequestException(`El identificador ${what} no es válido.`),
  });

// Auditoría (DX-203): UPDATE de PATIENT con el motivo y los NOMBRES de los
// campos enviados, nunca su contenido (datos de un tercero).
const audit = (reason: string) =>
  ({
    action: 'UPDATE',
    resource: 'PATIENT',
    resourceId: { param: 'patientId' },
    patient: { param: 'patientId' },
    reason,
  }) as const;

/**
 * Bloque «Responsable y familia» de la ficha (DX-203): quién paga y quién
 * recibe los avisos del paciente (otro paciente de la clínica o un contacto
 * sin ficha) y de quién es responsable. Datos demográficos y de cobro, no
 * clínicos: lo ven y lo gestionan los 4 roles (PATIENT_ROLES, como «Editar»
 * de la ficha; recepción lo gestiona sin ver la historia clínica).
 */
@ApiTags('patients')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...PATIENT_ROLES)
@Controller('patients/:patientId/responsible-parties')
export class PatientResponsiblePartiesController {
  constructor(
    private readonly listParties: ListResponsiblePartiesUseCase,
    private readonly createParty: CreateResponsiblePartyUseCase,
    private readonly updateParty: UpdateResponsiblePartyUseCase,
    private readonly removeParty: RemoveResponsiblePartyUseCase,
    // DX-327 (R17): nombres locales para el `docTypeName`, una lectura por petición.
    private readonly documentTypeNamesReader: DocumentTypeNamesReader,
    // DX-387: región del `phoneInternational`, una lectura por petición.
    private readonly phoneRegionReader: DefaultPhoneRegionReader,
  ) {}

  /** Los nombres de documento y la región, una sola vez para todas las filas. */
  private async presenter(): Promise<
    (party: ResponsiblePartyView) => ResponsiblePartyWithPhoneOutput
  > {
    const [names, region] = await Promise.all([
      this.documentTypeNamesReader.get(),
      this.phoneRegionReader.defaultPhoneRegion(),
    ]);
    return (party) =>
      responsiblePartyWithPhoneInternational(
        responsiblePartyWithDocTypeName(party, names),
        region,
      );
  }

  /** SEC-044: el personal clínico no escribe el documento del responsable. */
  private withoutDocNumberForRole<T extends { docNumber?: string | null }>(
    dto: T,
    role: TenantJwtPayload['role'],
  ): T {
    return canSeeResponsibleDocNumber(role)
      ? dto
      : { ...dto, docNumber: undefined };
  }

  private async present(
    party: ResponsiblePartyView,
  ): Promise<ResponsiblePartyWithPhoneOutput> {
    return (await this.presenter())(party);
  }

  // SEC-044: la lectura devuelve documento, email y teléfono de terceros: queda
  // en la traza de la ficha (VIEW con el motivo, sin el contenido).
  @Audit({
    action: 'VIEW',
    resource: 'PATIENT',
    resourceId: { param: 'patientId' },
    patient: { param: 'patientId' },
    reason: 'RESPONSIBLE_PARTIES',
  })
  @Get()
  @ApiOperation({
    summary: 'Responsables del paciente y de quién es responsable (DX-203)',
    description:
      'SEC-044: DENTIST y ASSISTANT reciben `docNumber` del responsable en ' +
      'null (contacto y paciente responsable); ADMIN y RECEPTION, completo. ' +
      'Cada lectura deja un evento de auditoría VIEW (motivo ' +
      'RESPONSIBLE_PARTIES) en la ficha del paciente.',
  })
  @ApiOkResponse({ type: PatientResponsiblesDto })
  @ApiNotFoundResponse({ description: 'Paciente no encontrado' })
  async list(
    @Param('patientId', uuidPipe('del paciente')) patientId: string,
    @CurrentUser() user: TenantJwtPayload,
  ): Promise<
    Omit<PatientResponsiblesView, 'parties'> & {
      parties: ResponsiblePartyWithPhoneOutput[];
    }
  > {
    const view = await this.listParties.execute(patientId);
    const present = await this.presenter();
    return {
      ...view,
      parties: view.parties.map((party) =>
        responsiblePartyForRole(present(party), user.role),
      ),
    };
  }

  @Audit(audit('RESPONSIBLE_PARTY_ADDED'))
  @Post()
  @ApiOperation({
    summary: 'Vincular un responsable: un paciente de la clínica o un contacto',
    description:
      '`responsiblePatientId` (404 si no es de esta clínica) o `fullName` con los datos del contacto. ' +
      'Un solo pagador principal (422) y el mismo paciente una sola vez (409).',
  })
  @ApiCreatedResponse({ type: ResponsiblePartyDto })
  @ApiBadRequestResponse({ description: 'Validación (mensaje en español)' })
  @ApiNotFoundResponse({
    description: 'Paciente o paciente responsable no encontrado',
  })
  @ApiConflictResponse({ description: 'Ese paciente ya es su responsable' })
  @ApiUnprocessableEntityResponse({
    description: 'Ya tiene pagador principal o el máximo de responsables',
  })
  async create(
    @Param('patientId', uuidPipe('del paciente')) patientId: string,
    @Body() dto: CreateResponsiblePartyDto,
    @CurrentUser() user: TenantJwtPayload,
  ): Promise<ResponsiblePartyWithPhoneOutput> {
    return responsiblePartyForRole(
      await this.present(
        await this.createParty.execute(
          patientId,
          this.withoutDocNumberForRole(dto, user.role),
          user.sub,
        ),
      ),
      user.role,
    );
  }

  @Audit(audit('RESPONSIBLE_PARTY_CHANGED'))
  @Patch(':partyId')
  @ApiOperation({ summary: 'Editar un responsable (DX-203)' })
  @ApiOkResponse({ type: ResponsiblePartyDto })
  @ApiBadRequestResponse({ description: 'Validación (mensaje en español)' })
  @ApiNotFoundResponse({ description: 'Paciente o responsable no encontrado' })
  @ApiUnprocessableEntityResponse({ description: 'Ya tiene pagador principal' })
  async update(
    @Param('patientId', uuidPipe('del paciente')) patientId: string,
    @Param('partyId', uuidPipe('del responsable')) partyId: string,
    @Body() dto: UpdateResponsiblePartyDto,
    @CurrentUser() user: TenantJwtPayload,
  ): Promise<ResponsiblePartyWithPhoneOutput> {
    // SEC-044: quien no ve el documento tampoco lo escribe: se ignora lo que
    // mande (poner, vaciar o espacios), así no hay borrado ni sobrescritura a ciegas.
    const input = this.withoutDocNumberForRole(dto, user.role);
    // También la respuesta: editar no es un modo de leer el documento.
    return responsiblePartyForRole(
      await this.present(
        await this.updateParty.execute(patientId, partyId, input),
      ),
      user.role,
    );
  }

  @Audit(audit('RESPONSIBLE_PARTY_REMOVED'))
  @Delete(':partyId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Quitar un responsable (DX-203)' })
  @ApiNoContentResponse({ description: 'Quitado' })
  @ApiNotFoundResponse({ description: 'Paciente o responsable no encontrado' })
  async remove(
    @Param('patientId', uuidPipe('del paciente')) patientId: string,
    @Param('partyId', uuidPipe('del responsable')) partyId: string,
  ): Promise<void> {
    await this.removeParty.execute(patientId, partyId);
  }
}
