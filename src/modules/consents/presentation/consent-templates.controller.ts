import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../shared/auth/jwt-auth.guard';
import { RolesGuard } from '../../../shared/auth/roles.guard';
import { Roles } from '../../../shared/auth/roles.decorator';
import {
  CLINICAL_ROLES,
  CONSENT_TEMPLATE_WRITE_ROLES,
} from '../../../shared/auth/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { requireAuditRequestContext, type AuditableRequest } from '../../audit';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  CreateConsentTemplateUseCase,
  ListConsentTemplatesUseCase,
  UpdateConsentTemplateUseCase,
} from '../application/use-cases/consent-templates.use-cases';
import { ConsentTemplate } from '../domain/entities/consent-template.entity';
import { ConsentTemplateDto } from './dto/consent-template.dto';
import { CreateConsentTemplateDto } from './dto/create-consent-template.dto';
import { UpdateConsentTemplateDto } from './dto/update-consent-template.dto';
import { ListConsentTemplatesQueryDto } from './dto/list-consent-templates-query.dto';

// Sin @Delete a propósito: una plantilla se DESACTIVA (PATCH active=false),
// nunca se borra; los consentimientos firmados la referencian.
@ApiTags('consent-templates')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...CLINICAL_ROLES)
@Controller('consent-templates')
export class ConsentTemplatesController {
  constructor(
    private readonly listTemplates: ListConsentTemplatesUseCase,
    private readonly createTemplate: CreateConsentTemplateUseCase,
    private readonly updateTemplate: UpdateConsentTemplateUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get()
  @ApiOkResponse({ type: [ConsentTemplateDto] })
  list(
    @Query() query: ListConsentTemplatesQueryDto,
  ): Promise<ConsentTemplate[]> {
    return this.listTemplates.execute({ active: query.active });
  }

  @Post()
  @Roles(...CONSENT_TEMPLATE_WRITE_ROLES)
  @ApiCreatedResponse({ type: ConsentTemplateDto })
  @ApiBadRequestResponse({
    description:
      'Texto vacío, variables desconocidas o un procedimiento que no es del catálogo',
  })
  @ApiConflictResponse({
    description: 'Ya existe una plantilla con ese título',
  })
  @ApiForbiddenResponse({ description: 'Solo ADMIN' })
  create(
    @Body() dto: CreateConsentTemplateDto,
    @Req() req: AuditableRequest,
  ): Promise<ConsentTemplate> {
    return this.createTemplate.execute(
      {
        title: dto.title,
        body: dto.body,
        active: dto.active,
        procedureIds: dto.procedureIds,
      },
      this.audit(req),
    );
  }

  @Patch(':id')
  @Roles(...CONSENT_TEMPLATE_WRITE_ROLES)
  @ApiOkResponse({ type: ConsentTemplateDto })
  @ApiNotFoundResponse({
    description: 'Plantilla no encontrada en esta clínica',
  })
  @ApiForbiddenResponse({ description: 'Solo ADMIN' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateConsentTemplateDto,
    @Req() req: AuditableRequest,
  ): Promise<ConsentTemplate> {
    return this.updateTemplate.execute(
      id,
      {
        title: dto.title,
        body: dto.body,
        active: dto.active,
        procedureIds: dto.procedureIds,
      },
      this.audit(req),
    );
  }

  /** Quién escribe, para el evento que el repositorio guarda (DX-360). */
  private audit(req: AuditableRequest): AuditRequestContext {
    return requireAuditRequestContext(req, this.tenantContext);
  }
}
