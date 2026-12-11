import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RecordAuditEventUseCase } from '../../../audit/application/record-audit-event.use-case';
import {
  LOCATION_REPOSITORY,
  type LocationRepository,
} from '../../../locations/domain/ports/location-repository.port';
import {
  STAFF_REPOSITORY,
  type StaffRepository,
} from '../../../staff/domain/ports/staff-repository.port';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import { requireLocationFormat } from '../../../../shared/locations/location-regional';
import { requireLocationTimeZone } from '../../../../shared/locations/location-time-zone';
import { locationRegionalOrNull } from '../../../../shared/locations/location-regional';
import { regionalFormat } from '../../../../shared/format/regional-format';
import { MessageTemplateReader } from '../../../message-templates/application/message-templates.use-cases';
import {
  confirmationMessageLanguage,
  linkOfferWhatsAppText,
  sedeDayAndTime,
} from '../../../message-templates/domain/whatsapp-messages';
import { phoneRegionOrNull } from '../../../../shared/phone/phone-number';
import { resolveCatalogLanguage } from '../../../../shared/i18n/patient-language';
import {
  DEFAULT_EMAIL_LOCALE,
  EMAIL_LOCALES,
} from '../../../notifications/email/domain/email-message';
import {
  OPENING_CANDIDATES_REPOSITORY,
  type OpeningCandidatesRepository,
} from '../../domain/ports/opening-candidates-repository.port';
import {
  SLOT_OFFER_REPOSITORY,
  type SlotOfferRepository,
} from '../../domain/ports/slot-offer-repository.port';
import {
  LINK_OFFER_EMAIL_FAILED_MESSAGE,
  OFFER_EMAIL_BLOCKED_MESSAGE,
  OFFER_EMAIL_MISSING_MESSAGE,
  buildSlotOfferUrl,
  emailOfferBlock,
  generateSlotOfferToken,
  hashSlotOfferToken,
  linkOfferExpiresAt,
  linkOfferTooLateMessage,
  linkOfferWindowOpen,
  type LinkChannel,
} from '../../domain/slot-offer-link';
import { GetSlotOfferSettingsUseCase } from './slot-offer-settings.use-cases';
import { whatsappOfferPhone } from '../../domain/waitlist-offer-rules';
import {
  SLOT_OFFER_EMAIL_SENDER,
  type SlotOfferEmailSender,
} from '../slot-offer-email';
import {
  CreateWaitlistOfferUseCase,
  OPENING_CLOCK,
  type CreateWaitlistOfferInput,
  type OpeningClock,
  type WaitlistOfferView,
} from './opening-candidates.use-cases';

export interface LinkOfferView extends WaitlistOfferView {
  /** Solo por WhatsApp: el enlace para el texto prellenado de `wa.me`. */
  url: string | null;
  /** E.164 sin `+` para `wa.me` (solo por WhatsApp). */
  whatsappPhone: string | null;
  /**
   * DX-565: el texto prellenado de `wa.me` (solo por WhatsApp), con la
   * plantilla de la clínica o el de siempre. null si la sede no tiene zona,
   * formato y reloj válidos.
   */
  whatsappText: string | null;
}

export interface PublicLinkBase {
  protocol: 'http' | 'https';
  /** Host de la clínica ya validado (`safeLinkHost`). */
  host: string;
}

function firstNameOnly(name: string): string {
  return name.trim().split(/\s+/)[0] ?? '';
}

/**
 * «Enviar oferta con enlace» (DX-435): la oferta de DX-210 (mismas reglas:
 * sede, profesional, candidato vigente, DX-128 y tope diario) con un token de
 * un solo uso que solo se guarda como hash y caduca al empezar el hueco (o
 * antes: DX-448, los minutos de la clínica, o los de la instalación,
 * `WAITLIST_LINK_OFFER_EXPIRY_LEAD_MINUTES`). La caducidad se calcula AHORA y
 * se guarda en la oferta: cambiar el ajuste después no la mueve. Por email
 * sale por el outbox (DX-088); por WhatsApp el enlace vuelve al panel para
 * `wa.me`. Si al enlace le quedaría menos vida que la antelación mínima de la
 * clínica (20 minutos de plataforma), no se envía.
 */
@Injectable()
export class CreateLinkOfferUseCase {
  constructor(
    private readonly createOffer: CreateWaitlistOfferUseCase,
    @Inject(OPENING_CANDIDATES_REPOSITORY)
    private readonly repo: OpeningCandidatesRepository,
    @Inject(LOCATION_REPOSITORY)
    private readonly locations: LocationRepository,
    @Inject(STAFF_REPOSITORY)
    private readonly staff: StaffRepository,
    @Inject(SLOT_OFFER_REPOSITORY)
    private readonly slotOffers: SlotOfferRepository,
    @Inject(SLOT_OFFER_EMAIL_SENDER)
    private readonly email: SlotOfferEmailSender,
    private readonly audit: RecordAuditEventUseCase,
    private readonly settings: GetSlotOfferSettingsUseCase,
    @Inject(OPENING_CLOCK)
    private readonly clock: OpeningClock,
    // DX-565: opcional para los tests que construyen el caso a mano.
    @Optional() private readonly templates?: MessageTemplateReader,
  ) {}

  async execute(
    input: Omit<CreateWaitlistOfferInput, 'channel' | 'outcome' | 'link'> & {
      channel: LinkChannel;
    },
    link: PublicLinkBase,
    ctx: AuditRequestContext,
  ): Promise<LinkOfferView> {
    const now = this.clock();
    // DX-448: los minutos de la clínica, leídos al enviar; la caducidad queda
    // fijada en la oferta (las ya enviadas no cambian con el ajuste).
    const settings = await this.settings.effective();
    const expiresAt = linkOfferExpiresAt(
      input.slotStart,
      settings.expiryLeadMinutes,
    );
    // El enlace tiene que vivir al menos la antelación mínima.
    if (!linkOfferWindowOpen(expiresAt, now, settings.minLeadMinutes)) {
      throw new ConflictException(linkOfferTooLateMessage(settings));
    }
    // Por email, los topes del outbox ANTES de crear nada (DX-088).
    const patient = await this.repo.patientContact(input.patientId);
    if (!patient) throw new NotFoundException('Paciente no encontrado');
    if (input.channel === 'LINK_EMAIL') {
      const block = emailOfferBlock(patient);
      if (block === 'NO_EMAIL') {
        throw new ConflictException(OFFER_EMAIL_MISSING_MESSAGE);
      }
      if (block) throw new ConflictException(OFFER_EMAIL_BLOCKED_MESSAGE);
      await this.email.assertCanSend(patient.email!.trim());
    }

    // H6: lo que necesita el texto de wa.me se lee ANTES de crear la oferta:
    // si una lectura falla, no queda una oferta «enviada» con un enlace que
    // nadie tiene. Después solo se compone (puro).
    const composeWhatsApp =
      input.channel === 'LINK_WA_ME'
        ? await this.whatsappComposer(input, patient)
        : null;
    const token = generateSlotOfferToken();
    const created = await this.createOffer.execute(
      { ...input, link: { tokenHash: hashSlotOfferToken(token), expiresAt } },
      ctx,
    );
    const url = buildSlotOfferUrl(link.protocol, link.host, token);
    const location = await this.locations.findById(created.locationId);
    if (!location) throw new NotFoundException('Sede no encontrada');

    if (input.channel === 'LINK_EMAIL') {
      const timeZone = requireLocationTimeZone(location);
      const format = requireLocationFormat(location);
      const [provider, clinic] = await Promise.all([
        this.staff.findById(created.providerId),
        this.slotOffers.findClinicBranding(),
      ]);
      try {
        await this.email.send({
          to: patient.email!.trim(),
          referenceId: created.id,
          // DX-565-bis: en el idioma del paciente (sin catálogo, el de la clínica).
          locale: resolveCatalogLanguage(
            patient.preferredLanguage,
            EMAIL_LOCALES,
            DEFAULT_EMAIL_LOCALE,
          ).language,
          vars: {
            patientFirstName: firstNameOnly(patient.firstName),
            clinicName: clinic?.name ?? location.name,
            slotLabel: format.longDateTime(created.slotStart, timeZone),
            locationName: location.name,
            providerName: provider?.fullName ?? null,
            url,
            expiresAtLabel: format.longDateTime(expiresAt, timeZone),
          },
        });
      } catch (err) {
        // Sin email no hay enlace que aceptar: la oferta no puede quedar
        // PENDING («Oferta enviada») sin haberse enviado. Queda sin efecto
        // (EXPIRED, anotada por quien la envió y auditada) y se avisa.
        await this.markUndelivered(created.id, created.patientId, ctx);
        // DX-149-ter: el tope contado bajo candado al encolar (otra oferta al
        // mismo paciente ganó la carrera) es el 429 en español de siempre;
        // cualquier otro fallo, el 503.
        if (
          err instanceof HttpException &&
          err.getStatus() === Number(HttpStatus.TOO_MANY_REQUESTS)
        ) {
          throw err;
        }
        throw new ServiceUnavailableException(LINK_OFFER_EMAIL_FAILED_MESSAGE);
      }
      return { ...created, url: null, whatsappPhone: null, whatsappText: null };
    }
    const wa = whatsappOfferPhone(
      patient,
      phoneRegionOrNull(location.defaultPhoneRegion),
    );
    return {
      ...created,
      url,
      whatsappPhone: wa.phone,
      whatsappText: composeWhatsApp?.(url, expiresAt) ?? null,
    };
  }

  /**
   * DX-565: el texto de `wa.me` en la API (antes lo componía la web): el de
   * la clínica (oferta de hueco por WhatsApp) o el de siempre. DX-565-bis: en
   * el idioma del paciente. Sin
   * zona, formato o reloj de la sede no hay texto (como en la web, que no
   * pintaba el botón): nunca el 409 de la sede. Lee todo ahora (antes de
   * crear la oferta, H6) y devuelve cómo componerlo con el enlace.
   */
  private async whatsappComposer(
    input: { locationId: string; slotStart: Date; providerId: string },
    patient: { firstName: string; preferredLanguage: string | null },
  ): Promise<((url: string, expiresAt: Date) => string | null) | null> {
    const location = await this.locations.findById(input.locationId);
    const regional = location ? locationRegionalOrNull(location) : null;
    if (!location || !regional) return null;
    const fmt = regionalFormat(regional);
    // DX-565-bis: en el idioma del paciente, con el texto de la clínica de ese idioma.
    const language = confirmationMessageLanguage(patient.preferredLanguage);
    const [provider, clinic, override] = await Promise.all([
      this.staff.findById(input.providerId),
      this.slotOffers.findClinicBranding(),
      this.templates?.find({
        key: 'slot-offer',
        channel: 'WHATSAPP',
        language,
      }) ?? null,
    ]);
    return (url, expiresAt) =>
      linkOfferWhatsAppText(
        {
          firstName: patient.firstName,
          patientLanguage: patient.preferredLanguage,
          ...sedeDayAndTime(input.slotStart, regional.timeZone, fmt),
          locationName: location.name,
          providerName: provider?.fullName ?? null,
          clinicName: clinic?.name ?? location.name,
          url,
          expiresAtLabel: fmt.longDateTime(expiresAt, regional.timeZone),
        },
        override,
      );
  }

  private async markUndelivered(
    offerId: string,
    patientId: string,
    ctx: AuditRequestContext,
  ): Promise<void> {
    const updated = await this.repo.recordOutcome(
      offerId,
      'EXPIRED',
      ctx.actor.userId,
    );
    if (!updated) return;
    await this.audit.record({
      tenantId: ctx.tenantId,
      locationId: updated.locationId,
      actor: { kind: 'user', userId: ctx.actor.userId, role: ctx.actor.role },
      action: 'UPDATE',
      resourceType: 'WAITLIST_OFFER',
      resourceId: offerId,
      patient: { kind: 'patient', id: patientId },
      requestId: ctx.requestId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      metadata: { reason: 'OFFER_LINK_EMAIL_FAILED' },
    });
  }
}
