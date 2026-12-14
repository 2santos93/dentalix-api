import {
  BadRequestException,
  Controller,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  CreateConfirmationLinkUseCase,
  type CreateConfirmationLinkResult,
} from '../application/use-cases/create-confirmation-link.use-case';
import { ConfirmationLinkDto } from './dto/appointment-confirmation.dto';
import type { ConfirmationWhatsappRecipient } from '../application/confirmation-whatsapp-recipient';
import { buildConfirmationUrl, safeLinkHost } from './confirmation-url';
import { resolvePublicWebProtocol } from '../../../shared/tenancy/public-link';
import { JwtAuthGuard } from '../../auth/presentation/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/presentation/guards/roles.guard';
import { Roles } from '../../auth/presentation/guards/roles.decorator';
import { APPOINTMENT_ROLES } from '../../auth/presentation/guards/clinic-role-sets';
import { TenantContextInterceptor } from '../../../shared/tenancy/tenant-context.interceptor';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import {
  auditRequestContext,
  requireAuditRequestContext,
} from '../../audit/presentation/audit-request-context';
import { AnamnesisReminderLinks } from '../../medical-history-submissions/application/anamnesis-reminder-links';
import { buildAnamnesisUrl } from '../../medical-history-submissions/domain/anamnesis-token';
import { MessageTemplateReader } from '../../message-templates/application/message-templates.use-cases';
import type {
  MessageLanguage,
  MessageText,
} from '../../message-templates/domain/message-catalog';
import {
  confirmationMessageKey,
  confirmationMessageLanguage,
  confirmationWhatsAppText,
  sedeDayAndTime,
} from '../../message-templates/domain/whatsapp-messages';
import { locationRegionalOrNull } from '../../../shared/locations/location-regional';
import { regionalFormat } from '../../../shared/format/regional-format';
import type { AuthenticatedHttpRequest } from '../../../shared/auth/authenticated-request';

/** DX-565: los textos de la clínica para el wa.me, leídos antes de emitir. */
interface ClinicTexts {
  byLanguage: Record<MessageLanguage, MessageText | null>;
  clinicName: string | null;
  /** DX-565-quater: son los de la variante del responsable. */
  toGuardian: boolean;
}

// Mismos roles que el resto de la agenda (APPOINTMENT_ROLES): quien puede
// gestionar una cita puede pedirle confirmación al paciente — recepción
// incluida, que es quien de hecho lo hace.
@ApiTags('appointments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(TenantContextInterceptor)
@Roles(...APPOINTMENT_ROLES)
@Controller('appointments')
export class ConfirmationLinksController {
  private readonly protocol: 'http' | 'https';

  constructor(
    private readonly createLink: CreateConfirmationLinkUseCase,
    private readonly tenantContext: TenantContextService,
    private readonly anamnesisLinks: AnamnesisReminderLinks,
    private readonly templates: MessageTemplateReader,
    config: ConfigService,
  ) {
    this.protocol = resolvePublicWebProtocol((key) => config.get<string>(key));
  }

  @Post(':id/confirmation-link')
  @ApiOperation({
    summary:
      'Genera (o reenvía) el enlace de confirmación de la cita; el anterior deja de valer',
    description:
      'DX-361: queda en la auditoría como UPDATE de APPOINTMENT (la cita), origen STAFF y `reason` CONFIRMATION_LINK_CREATED, o CONFIRMATION_LINK_RESENT si la cita ya tenía un enlace enviado. Sin el token ni la URL. DX-290: si la sede envía la anamnesis con el recordatorio y el paciente es nuevo o su anamnesis caduca el día de la cita, también emite su enlace de anamnesis (`anamnesisUrl`, para el mensaje de WhatsApp) si no tiene ya uno vivo; con uno vivo no emite otro ni lo anula (`anamnesisPending`) y lo audita como CREATE de MEDICAL_HISTORY_SUBMISSION (ANAMNESIS_LINK_CREATED). DX-565-quater: el wa.me (`whatsappPhone`) va al móvil que da la regla de destinatario del WhatsApp (DX-126-ter/DX-203): el del responsable de avisos si lo hay, con la variante «appointment-confirmation-guardian» del texto; si no, el del paciente. Sin móvil válido, `whatsappPhone` es null y `whatsappRecipient.missing` dice por qué; el enlace de confirmación se emite igual.',
  })
  @ApiCreatedResponse({ type: ConfirmationLinkDto })
  async create(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedHttpRequest,
  ): Promise<ConfirmationLinkDto> {
    // TenantContextInterceptor ya exigió que el host resuelva a la clínica
    // del JWT, pero la resolución ignora lo que va tras el `:`: se valida el
    // host entero ANTES de emitir (un host manipulado no debe ni revocar el
    // enlace vigente). Ver SAFE_HOST en confirmation-url.ts.
    if (!req.tenantHost?.host) {
      throw new NotFoundException('Cita no encontrada');
    }
    const host = safeLinkHost(req.tenantHost.host);
    if (!host) {
      throw new BadRequestException('El dominio de la solicitud no es válido.');
    }
    // DX-565-quater: a qué móvil va el wa.me (la regla de DX-126-ter), antes
    // de emitir: decide qué texto se lee.
    const recipient = await this.createLink.whatsappRecipient(id);
    // DX-565 (H6): los textos de la clínica se leen ANTES de emitir el enlace:
    // si la lectura falla, no queda un enlace emitido que nadie recibe.
    const clinicTexts = await this.clinicTexts(
      recipient?.recipientKind === 'RESPONSIBLE',
    );
    const result = await this.createLink.execute({
      appointmentId: id,
      createdById: req.user.sub,
      audit: auditRequestContext(req, this.tenantContext),
    });
    // DX-290: el de anamnesis va en el mismo mensaje, por el mismo host.
    const anamnesis = await this.anamnesisLinks.issueForAppointmentId(
      id,
      {
        kind: 'STAFF',
        audit: requireAuditRequestContext(req, this.tenantContext),
      },
      new Date(),
    );
    const url = buildConfirmationUrl(this.protocol, host, result.token);
    const anamnesisUrl = anamnesis.issued
      ? buildAnamnesisUrl(this.protocol, host, anamnesis.token)
      : null;
    const anamnesisPending =
      !anamnesis.issued && anamnesis.reason === 'LIVE_LINK';
    return {
      url,
      expiresAt: result.expiresAt,
      whatsappPhone: recipient?.phone ?? null,
      whatsappRecipient: recipient
        ? {
            recipientKind: recipient.recipientKind,
            name: recipient.name,
            missing: recipient.missing,
          }
        : null,
      whatsappText: this.whatsappText(
        clinicTexts,
        recipient,
        result,
        url,
        anamnesisUrl,
        anamnesisPending,
      ),
      appointment: result.appointment,
      patientLanguage: result.patientLanguage,
      preVisitInstructions: result.preVisitInstructions,
      anamnesisUrl,
      anamnesisPending,
    };
  }

  /**
   * DX-565: el mensaje prellenado de WhatsApp, compuesto aquí (antes en la
   * web) con la plantilla de la clínica para el idioma del paciente o el de
   * siempre. Sin zona, formato y reloj de la sede no hay texto (la web
   * tampoco pintaba el botón).
   */
  private async clinicTexts(toGuardian: boolean): Promise<ClinicTexts> {
    // DX-565-quater: al responsable, su variante (sin fila, el de siempre).
    const guardian = toGuardian ? { firstName: null } : null;
    const key = confirmationMessageKey({ guardian });
    const find = (language: MessageLanguage) =>
      this.templates.find({ key, channel: 'WHATSAPP', language });
    const [es, en, clinicName] = await Promise.all([
      find('es'),
      find('en'),
      this.templates.clinicName(),
    ]);
    return { byLanguage: { es, en }, clinicName, toGuardian };
  }

  private whatsappText(
    texts: ClinicTexts,
    recipient: ConfirmationWhatsappRecipient | null,
    result: CreateConfirmationLinkResult,
    url: string,
    anamnesisUrl: string | null,
    anamnesisPending: boolean,
  ): string | null {
    const regional = locationRegionalOrNull(result.appointment);
    if (!regional) return null;
    const override =
      texts.byLanguage[confirmationMessageLanguage(result.patientLanguage)];
    const clinicName = texts.clinicName;
    const a = result.appointment;
    return confirmationWhatsAppText(
      {
        url,
        patientFirstName: a.patientFirstName,
        ...sedeDayAndTime(a.start, regional.timeZone, regionalFormat(regional)),
        providerName: a.providerName,
        locationName: a.locationName,
        locationAddress: a.locationAddress,
        clinicName: clinicName ?? '',
        anamnesisUrl,
        anamnesisPending,
        patientLanguage: result.patientLanguage,
        preVisitInstructions: Object.fromEntries(
          result.preVisitInstructions.map((v) => [v.language, v.text]),
        ),
        guardian: texts.toGuardian
          ? { firstName: recipient?.name ?? null }
          : null,
      },
      override,
    );
  }
}
