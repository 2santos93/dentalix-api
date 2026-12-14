import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { requireLocationFormat } from '../../../shared/locations/location-regional';
import {
  isLocationAllowed,
  locationNotAllowed,
} from '../../../shared/tenancy/location-access';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { TenantLinkBaseService } from '../../../shared/tenancy/tenant-link-base.service';
import {
  SURVEY_CLOCK,
  SURVEY_REPOSITORY,
  SURVEY_TOKEN_KEY,
  type AppointmentSurveyView,
  type SurveyClock,
  type SurveyRepository,
} from '../domain/ports/survey-repository.port';
import {
  surveyLinkExpiry,
  type SurveyChannel,
  type SurveySkipReason,
} from '../domain/survey-rules';
import { buildSurveyUrl, surveyToken } from '../domain/survey-token';
import { surveyWhatsAppText } from '../domain/survey-whatsapp-message';

export const APPOINTMENT_NOT_FOUND_MESSAGE = 'Cita no encontrada';
export const SURVEY_NOT_PENDING_MESSAGE =
  'Esta cita no tiene una encuesta pendiente de enviar por WhatsApp.';
export const SURVEY_NO_PHONE_MESSAGE =
  'El paciente no tiene un móvil válido para WhatsApp.';
export const SURVEY_OPTED_OUT_MESSAGE =
  'El paciente se dio de baja de los avisos: la encuesta no se envía.';
export const SURVEY_NO_LINK_HOST_MESSAGE =
  'La clínica no tiene dirección web para los enlaces.';

/** El estado de la encuesta de una cita, sin la nota ni el comentario. */
export interface AppointmentSurveyStatus {
  appointmentId: string;
  patientId: string;
  status: 'NONE' | 'SENT' | 'PENDING_WHATSAPP' | 'SKIPPED';
  channel: SurveyChannel | null;
  reason: SurveySkipReason | null;
  recipientMasked: string | null;
  sentAt: Date | null;
  expiresAt: Date | null;
  answered: boolean;
}

export interface SurveyWhatsAppLink extends AppointmentSurveyStatus {
  /** Dígitos para `https://wa.me/<dígitos>?text=…`. */
  whatsappPhone: string;
  whatsappText: string;
}

/**
 * La cita existe (bajo RLS) y es de una sede que el usuario ve (DX-089,
 * SEC-045: las subrutas de la cita aplican la misma restricción).
 */
async function loadVisible(
  repo: SurveyRepository,
  tenantContext: TenantContextService,
  appointmentId: string,
): Promise<AppointmentSurveyView> {
  const view = await repo.appointmentSurvey(appointmentId);
  if (!view) throw new NotFoundException(APPOINTMENT_NOT_FOUND_MESSAGE);
  if (
    !isLocationAllowed(
      tenantContext.getAllowedLocationIds(),
      view.appointment.locationId,
    )
  ) {
    throw locationNotAllowed();
  }
  return view;
}

function statusOf(view: AppointmentSurveyView): AppointmentSurveyStatus {
  const d = view.dispatch;
  return {
    appointmentId: view.appointment.id,
    patientId: view.appointment.patientId,
    status: d?.status ?? 'NONE',
    channel: d?.channel ?? null,
    reason: d?.reason ?? null,
    recipientMasked: d?.recipientMasked ?? null,
    sentAt: d?.sentAt ?? null,
    expiresAt: d?.expiresAt ?? null,
    answered: view.response !== null,
  };
}

/**
 * La encuesta de una cita para su ficha en la agenda (DX-171): si salió, por
 * qué canal, si se omitió (y por qué) y si ya se respondió. Nunca la nota ni
 * el comentario: eso solo lo ve la administración en el informe.
 */
@Injectable()
export class GetAppointmentSurveyUseCase {
  constructor(
    @Inject(SURVEY_REPOSITORY) private readonly repo: SurveyRepository,
    private readonly tenantContext: TenantContextService,
  ) {}

  async execute(appointmentId: string): Promise<AppointmentSurveyStatus> {
    return statusOf(
      await loadVisible(this.repo, this.tenantContext, appointmentId),
    );
  }
}

/**
 * Recepción manda la encuesta por wa.me (DX-171, el mismo mecanismo que el
 * recordatorio y la oferta de hueco): el texto prellenado lleva el enlace
 * FIRMADO del envío, siempre el mismo (reabrirlo no emite otro). La primera
 * vez el envío pasa a SENT y su enlace empieza a contar 7 días; las
 * siguientes devuelven el mismo wa.me sin cambiar nada. Va al móvil del
 * paciente; con la baja de avisos o sin móvil, no.
 */
@Injectable()
export class SendSurveyWhatsAppUseCase {
  constructor(
    @Inject(SURVEY_REPOSITORY) private readonly repo: SurveyRepository,
    @Inject(SURVEY_CLOCK) private readonly clock: SurveyClock,
    @Inject(SURVEY_TOKEN_KEY) private readonly tokenKey: Buffer,
    private readonly tenantContext: TenantContextService,
    private readonly linkBases: TenantLinkBaseService,
  ) {}

  async execute(
    appointmentId: string,
    userId: string,
  ): Promise<SurveyWhatsAppLink> {
    const view = await loadVisible(
      this.repo,
      this.tenantContext,
      appointmentId,
    );
    const d = view.dispatch;
    if (
      !d ||
      d.channel !== 'WHATSAPP' ||
      (d.status !== 'PENDING_WHATSAPP' && d.status !== 'SENT')
    ) {
      throw new ConflictException(SURVEY_NOT_PENDING_MESSAGE);
    }
    const { whatsapp } = view;
    if (whatsapp.optedOut)
      throw new ConflictException(SURVEY_OPTED_OUT_MESSAGE);
    if (!whatsapp.digits) throw new ConflictException(SURVEY_NO_PHONE_MESSAGE);
    const tenantId = this.tenantContext.getTenantId() as string;
    const linkBase = await this.linkBases.forTenant(tenantId);
    if (!linkBase) throw new ConflictException(SURVEY_NO_LINK_HOST_MESSAGE);

    let status = statusOf(view);
    if (d.status === 'PENDING_WHATSAPP') {
      const now = await this.clock();
      const expiresAt = surveyLinkExpiry(now);
      // Dos clics a la vez: solo uno lo marca; el otro devuelve el mismo wa.me.
      if (await this.repo.markWhatsAppSent(d.id, userId, now, expiresAt)) {
        status = { ...status, status: 'SENT', sentAt: now, expiresAt };
      } else {
        const fresh = await this.repo.appointmentSurvey(appointmentId);
        if (fresh) status = statusOf(fresh);
      }
    }
    const fmt = requireLocationFormat({
      id: view.appointment.locationId,
      locale: whatsapp.locale,
      hourCycle: whatsapp.hourCycle,
    });
    const language = d.language ?? 'es';
    return {
      ...status,
      whatsappPhone: whatsapp.digits,
      whatsappText: surveyWhatsAppText(
        {
          firstName: whatsapp.firstName,
          clinicName: whatsapp.clinicName,
          dateLabel: fmt.longDate(view.appointment.start, whatsapp.timeZone),
          url: buildSurveyUrl(linkBase, surveyToken(this.tokenKey, d.id)),
          language,
        },
        whatsapp.texts,
      ),
    };
  }
}
