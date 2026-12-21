import { resolveLocalizedText } from '../../../shared/i18n/localized-text';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClinicCurrencyTextsReader } from '../../../shared/money/clinic-currency-texts.reader';
import { CreateConfirmationLinkUseCase } from '../../appointment-confirmations/application/use-cases/create-confirmation-link.use-case';
import { OutboundMessages } from '../../notifications/outbound/application/outbound-messages.service';
import { EmailOutbox } from '../../notifications/email/application/email-outbox.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { describeJobError } from '../../jobs/domain/backoff';
import type { JobContext, JobPayload } from '../../jobs/domain/job';
import {
  REMINDER_REPOSITORY,
  type ReminderClaim,
  type ReminderRepository,
  type ReminderSendContext,
} from '../domain/ports/reminder-repository.port';
import {
  decideReminder,
  type ReminderDecision,
} from '../domain/reminder-window';
import {
  familyNoticeGroup,
  type FamilyNotice,
} from '../domain/family-notice-group';
import { startsAtLabel } from '../domain/starts-at-label';
import { MAX_LEAD_HOURS, MIN_LEAD_HOURS } from '../domain/reminder-lead-hours';
import {
  CALENDAR_ICS_PATH,
  CONFIRMATION_PATH,
} from '../../appointment-confirmations/presentation/confirmation-url';
import { TenantLinkBaseService } from '../../../shared/tenancy/tenant-link-base.service';
import {
  AnamnesisReminderLinks,
  anamnesisUrlFromBase,
} from '../../medical-history-submissions/application/anamnesis-reminder-links';
import { ReminderClock } from './reminder-clock';
import { OPT_OUT_PATH, ReminderOptOutLinks } from './reminder-opt-out-links';
import {
  noticeRecipient,
  type NoticeRecipient,
} from '../../patients/domain/communication/notice-recipient';
import { civilDateIn } from '../../../shared/time/civil-day';
import { reminderPolicyVars } from '../../cancellation-policies/domain/reminder-policy-vars';
import { resolveCatalogLanguage } from '../../../shared/i18n/patient-language';
import {
  DEFAULT_EMAIL_LOCALE,
  EMAIL_LOCALES,
  type FamilyReminderMember,
} from '../../notifications/email/domain/email-message';

const TEMPLATE = 'appointment-reminder';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ParsedPayload {
  appointmentId: string;
  leadHours: number;
  start: Date;
}

function parsePayload(payload: JobPayload): ParsedPayload {
  const { appointmentId, leadHours, start } = payload;
  const startDate = typeof start === 'string' ? new Date(start) : null;
  if (
    typeof appointmentId !== 'string' ||
    !UUID.test(appointmentId) ||
    typeof leadHours !== 'number' ||
    !Number.isInteger(leadHours) ||
    leadHours < MIN_LEAD_HOURS ||
    leadHours > MAX_LEAD_HOURS ||
    !startDate ||
    Number.isNaN(startDate.getTime())
  ) {
    throw new Error('reminders.send-email: payload inválido');
  }
  return { appointmentId, leadHours, start: startDate };
}

/** DX-272: el worker perdió la reserva del trabajo (o se apaga). */
function assertLeaseHeld(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Intento abortado');
}

/**
 * DX-203: un menor (por la mayoría de edad de la clínica y el día civil de la
 * sede de la cita) o un paciente sin email lo recibe en el email de su
 * responsable que recibe avisos. El canal y la baja siguen siendo los del
 * PACIENTE.
 */
function recipientOf(ctx: ReminderSendContext, now: Date): NoticeRecipient {
  return noticeRecipient({
    patient: { ...ctx.recipient, email: ctx.contact.email },
    responsibles: ctx.responsibles,
    majorityAge: ctx.majorityAge,
    today: civilDateIn(now, ctx.locationTimeZone),
    timeZone: ctx.locationTimeZone,
    majorityReview: ctx.majorityReview,
    automatic: true,
  });
}

function decide(
  ctx: ReminderSendContext,
  recipient: NoticeRecipient,
  expectedStart: Date,
  leadHours: number,
  now: Date,
): ReminderDecision {
  return decideReminder({
    appointment: ctx.appointment,
    expectedStart,
    leadHours,
    settings: ctx.settings,
    contact: { ...ctx.contact, email: recipient.email },
    now,
  });
}

/** DX-564: las indicaciones previas que le llegarían a este paciente. */
function instructionsOf(ctx: ReminderSendContext) {
  return resolveLocalizedText(ctx.preVisitInstructions, ctx.preferredLanguage);
}

/** DX-563: una cita del bloque familiar con quién recibe su recordatorio. */
interface FamilyAppointment extends FamilyNotice {
  ctx: ReminderSendContext;
}

function familyAppointment(
  ctx: ReminderSendContext,
  recipient: NoticeRecipient,
): FamilyAppointment {
  return {
    ctx,
    patientId: ctx.patientId,
    recipient,
    responsiblePatientId:
      ctx.responsibles.find((r) => r.id === recipient.responsiblePartyId)
        ?.patientId ?? null,
  };
}

/**
 * Handler del envío de UN recordatorio (DX-026). Corre como trabajo de la
 * cola con el tenant del trabajo en el contexto, y NO se fía del payload
 * (SEC-036: `jobs` no tiene RLS): relee cita, paciente y ajustes de la sede
 * bajo RLS, así que un id de otra clínica no encuentra nada y no se envía.
 *
 * Idempotente (la cola entrega «al menos una vez»): la fila de
 * appointment_reminders, única por (cita, antelación, hora de inicio), es el
 * reclamo. Un intento caído a mitad se retoma donde quedó: si el email ya
 * está en email_outbox no se vuelve a encolar. Si dos workers lo intentan a la
 * vez (reserva perdida), la clave estable es el id del mensaje saliente de la
 * ventana (cita, antelación, hora de inicio): email_outbox es único por
 * (clínica, ese id) para esta plantilla.
 */
@Injectable()
export class SendAppointmentReminder {
  private readonly logger = new Logger('Reminders');

  constructor(
    @Inject(REMINDER_REPOSITORY) private readonly repo: ReminderRepository,
    private readonly createLink: CreateConfirmationLinkUseCase,
    private readonly outbound: OutboundMessages,
    private readonly email: EmailOutbox,
    private readonly links: TenantLinkBaseService,
    private readonly clock: ReminderClock,
    private readonly tenantContext: TenantContextService,
    private readonly optOutLinks: ReminderOptOutLinks,
    // DX-517: opcional para los tests que construyen el caso a mano.
    @Optional() private readonly currencyTexts?: ClinicCurrencyTextsReader,
    // DX-290: opcional por la misma razón.
    @Optional() private readonly anamnesisLinks?: AnamnesisReminderLinks,
  ) {}

  async handle(payload: JobPayload, context?: JobContext): Promise<void> {
    const parsed = parsePayload(payload);
    try {
      await this.send(parsed, context?.signal);
    } catch (error) {
      if (
        context &&
        context.attempt >= context.maxAttempts &&
        !context.signal.aborted
      ) {
        await this.repo.markFailed(
          parsed.appointmentId,
          parsed.leadHours,
          parsed.start,
          describeJobError(error),
          this.clock.now(),
        );
      }
      // El worker persiste el fallo del job con la misma descripción segura.
      throw error;
    }
  }

  private async send(
    { appointmentId, leadHours, start }: ParsedPayload,
    signal?: AbortSignal,
  ): Promise<void> {
    const ctx = await this.repo.loadSendContext(appointmentId);
    if (!ctx) {
      this.logger.warn({
        event: 'reminders.appointment_missing',
        appointmentId,
      });
      return;
    }
    const now = this.clock.now();
    const recipient = recipientOf(ctx, now);
    const decision = decide(ctx, recipient, start, leadHours, now);
    if (decision.action === 'SKIP') {
      const recorded = await this.repo.recordSkipped(
        appointmentId,
        leadHours,
        start,
        decision.reason,
      );
      this.logger.log({
        event: 'reminders.skipped',
        appointmentId,
        leadHours,
        reason: decision.reason,
        recorded,
      });
      return;
    }

    // DX-272: con la reserva perdida otro worker ya tiene el trabajo; este
    // intento no produce más efectos (claim, enlace, constancia, email).
    assertLeaseHeld(signal);
    const claim = await this.repo.claim(appointmentId, leadHours, start);
    if (claim.status !== 'SENDING') return;
    if (
      claim.outboundMessageId &&
      (await this.repo.emailQueuedFor(claim.outboundMessageId))
    ) {
      await this.finish(
        claim.id,
        claim.outboundMessageId,
        appointmentId,
        leadHours,
      );
      return;
    }

    const to = recipient.email ?? '';
    const tenantId = this.tenantContext.getTenantId();
    // El trabajo corre bajo su clínica (su repositorio ya lo exige); el email
    // es de la clínica, nunca de plataforma (DX-144: EmailOutbox.enqueue la
    // pide).
    if (!tenantId) throw new Error('No tenant in context');
    // Sin petición: el host de PLATAFORMA de la clínica (`<sub>.<base>`),
    // nunca su dominio personalizado (SEC-033). null = sale sin enlace.
    const linkBase = await this.links.forTenant(tenantId);
    // DX-563: las citas del bloque familiar que van al mismo responsable
    // salen en un solo email, con el primero que le toca a cualquiera (las que
    // llevan indicaciones previas, no: salen solas, por el camino de abajo).
    const family = await this.familyGroup(
      ctx,
      recipient,
      claim,
      leadHours,
      now,
    );
    if (family.length > 0) {
      await this.sendFamily(family, claim, {
        tenantId,
        linkBase,
        leadHours,
        now,
        signal,
      });
      return;
    }
    assertLeaseHeld(signal);
    const link = await this.createLink.execute({
      appointmentId,
      automatic: true,
    });
    // DX-128: cada email lleva su enlace de baja (sin host seguro no hay
    // enlaces: tampoco el de confirmar).
    const optOutToken = linkBase
      ? await this.optOutLinks.issue(ctx.patientId)
      : null;
    // DX-290: con el ajuste de la sede, un paciente nuevo o con la anamnesis
    // caducada el día de la cita recibe su enlace (un solo uso; anula el que
    // aún esperaba respuesta). Sin host seguro no hay enlaces: tampoco este.
    // Va al mismo destinatario que el email (el responsable de un menor).
    const anamnesis = await this.anamnesisLink(ctx, linkBase, now, signal);
    // DX-497: el idioma del paciente si hay catálogo para él; si no, el de la
    // clínica, y el registro de envíos lo dice («sin traducción: ca → es»).
    // La fecha y la hora siguen el locale y la zona de la sede (DX-315).
    const { language, fallbackFrom } = this.languageOf(ctx);
    const instructions = instructionsOf(ctx);
    const outboundId =
      claim.outboundMessageId ??
      (
        await this.outbound.record(
          {
            channel: 'EMAIL',
            template: TEMPLATE,
            recipient: to,
            recipientKind:
              recipient.kind === 'RESPONSIBLE' ? 'RESPONSIBLE' : 'PATIENT',
            appointmentId,
            language,
            languageFallbackFrom: fallbackFrom,
          },
          (id, tx) => this.repo.attachOutbound(claim.id, id, tx),
        )
      ).id;
    // DX-291: constancia de la versión de la política que lleva el email, en
    // el recordatorio y en la cita (la comunicada al paciente), ANTES de
    // encolarlo: un reintento que la encuentre cambiada la reescribe y manda
    // el email con la nueva.
    if (ctx.cancellationPolicy) {
      await this.repo.recordPolicyVersion(
        claim.id,
        appointmentId,
        ctx.cancellationPolicy.id,
      );
    }
    // DX-272: última puerta antes del efecto externo. Si aun así la reserva
    // se pierde justo después, el índice único de email_outbox por
    // recordatorio (`referenceId` = outbound) hace que el segundo `enqueue`
    // devuelva el email ya encolado en vez de crear otro.
    assertLeaseHeld(signal);
    // DX-128: la de un menor saluda a su responsable (o contacto principal)
    // y nombra al paciente.
    await this.email.enqueue({
      tenantId,
      to,
      template: TEMPLATE,
      referenceId: outboundId,
      locale: language,
      vars: {
        patientName: link.appointment.patientFirstName ?? '',
        guardianName: recipient.kind === 'PATIENT' ? null : recipient.name,
        startsAtLabel: startsAtLabel(
          ctx.appointment.start,
          ctx.locationTimeZone,
          ctx.locationFormat,
        ),
        locationName: link.appointment.locationName,
        locationAddress: link.appointment.locationAddress,
        providerName: link.appointment.providerName,
        confirmUrl: linkBase
          ? `${linkBase}${CONFIRMATION_PATH}/${link.token}`
          : null,
        unsubscribeUrl:
          linkBase && optOutToken
            ? `${linkBase}${OPT_OUT_PATH}/${optOutToken}`
            : null,
        // DX-469: el .ics por el MISMO host de la clínica (la web reenvía /api/v1).
        calendar: linkBase
          ? {
              icsUrl: `${linkBase}${CALENDAR_ICS_PATH}/${link.token}/calendar.ics`,
              start: link.appointment.start.toISOString(),
              end: link.appointment.end.toISOString(),
            }
          : null,
        // DX-564: las indicaciones del tipo de cita en el idioma del paciente
        // (o en español); solo cuando las hay (el resto, sin la clave). Quedan
        // congeladas: el email se renderiza al encolarlo.
        ...(instructions ? { preVisitInstructions: instructions.text } : {}),
        // DX-290: solo cuando lo lleva (el resto de emails, sin la clave).
        ...(anamnesis.url ? { anamnesisUrl: anamnesis.url } : {}),
        ...(anamnesis.pending ? { anamnesisPending: true } : {}),
        cancellationPolicy: await this.policyVars(ctx, tenantId),
      },
    });
    await this.finish(claim.id, outboundId, appointmentId, leadHours);
  }

  /**
   * DX-563: las citas del bloque familiar que salen en el mismo email que la
   * de `ctx` (que va primera), o ninguna si sale sola: solo las del mismo día
   * que, por su cuenta, también se enviarían ahora al mismo responsable.
   *
   * Una cita con indicaciones previas (DX-564, p. ej. ayuno) nunca se agrupa,
   * sea la propia o una hermana: el email del grupo no las lleva (dirían qué
   * se hace) y el paciente las perdería.
   */
  private async familyGroup(
    ctx: ReminderSendContext,
    recipient: NoticeRecipient,
    claim: ReminderClaim,
    leadHours: number,
    now: Date,
  ): Promise<FamilyAppointment[]> {
    if (!ctx.familyBlockId) return [];
    const siblings = await this.repo.loadFamilySiblings(
      ctx.appointment.id,
      ctx.familyBlockId,
      leadHours,
      claim.outboundMessageId,
    );
    const day = (c: ReminderSendContext) =>
      civilDateIn(c.appointment.start, ctx.locationTimeZone);
    const group = instructionsOf(ctx)
      ? []
      : familyNoticeGroup(
          familyAppointment(ctx, recipient),
          siblings
            .filter((s) => !instructionsOf(s))
            .map((s) => familyAppointment(s, recipientOf(s, now)))
            .filter(
              (s) =>
                day(s.ctx) === day(ctx) &&
                decide(
                  s.ctx,
                  s.recipient,
                  s.ctx.appointment.start,
                  leadHours,
                  now,
                ).action === 'SEND',
            ),
        );
    // Un intento caído a mitad pudo asociar a este mensaje una cita que ya no
    // va en él (se canceló, cambió de email, ahora lleva indicaciones): la
    // suelta para que su propio trabajo decida, en vez de darla por enviada.
    if (claim.outboundMessageId) {
      await this.repo.releaseFamilyOutbound(claim.outboundMessageId, [
        ctx.appointment.id,
        ...group.map((m) => m.ctx.appointment.id),
      ]);
    }
    return group;
  }

  /** DX-563: un solo mensaje y un solo email para todas las citas de `group`. */
  private async sendFamily(
    group: readonly FamilyAppointment[],
    claim: ReminderClaim,
    run: {
      tenantId: string;
      linkBase: string | null;
      leadHours: number;
      now: Date;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    const { tenantId, linkBase, leadHours, now, signal } = run;
    const [own] = group;
    const { ctx } = own;
    const to = own.recipient.email ?? '';
    const members = [...group].sort(
      (a, b) =>
        a.ctx.appointment.start.getTime() - b.ctx.appointment.start.getTime(),
    );
    const family: FamilyReminderMember[] = [];
    let place = { locationName: '', locationAddress: null as string | null };
    let anamnesisPending = false;
    for (const member of members) {
      assertLeaseHeld(signal);
      const link = await this.createLink.execute({
        appointmentId: member.ctx.appointment.id,
        automatic: true,
      });
      const optOutToken = linkBase
        ? await this.optOutLinks.issue(member.ctx.patientId)
        : null;
      const anamnesis = await this.anamnesisLink(
        member.ctx,
        linkBase,
        now,
        signal,
      );
      anamnesisPending ||= anamnesis.pending;
      place = link.appointment;
      family.push({
        firstName: link.appointment.patientFirstName ?? '',
        startsAtLabel: startsAtLabel(
          member.ctx.appointment.start,
          ctx.locationTimeZone,
          ctx.locationFormat,
        ),
        providerName: link.appointment.providerName,
        confirmUrl: linkBase
          ? `${linkBase}${CONFIRMATION_PATH}/${link.token}`
          : null,
        unsubscribeUrl:
          linkBase && optOutToken
            ? `${linkBase}${OPT_OUT_PATH}/${optOutToken}`
            : null,
        anamnesisUrl: anamnesis.url,
      });
    }
    const { language, fallbackFrom } = this.languageOf(ctx);
    const outboundId =
      claim.outboundMessageId ??
      (
        await this.outbound.record(
          {
            channel: 'EMAIL',
            template: TEMPLATE,
            recipient: to,
            recipientKind: 'RESPONSIBLE',
            appointmentId: ctx.appointment.id,
            language,
            languageFallbackFrom: fallbackFrom,
          },
          (id, tx) =>
            this.repo.attachFamilyOutbound(
              members.map((m) => m.ctx.appointment),
              leadHours,
              id,
              tx,
            ),
        )
      ).id;
    const reminders: { id: string; appointmentId: string }[] = [];
    for (const { ctx: c } of members) {
      const { id } = await this.repo.claim(
        c.appointment.id,
        leadHours,
        c.appointment.start,
      );
      reminders.push({ id, appointmentId: c.appointment.id });
      if (c.cancellationPolicy) {
        await this.repo.recordPolicyVersion(
          id,
          c.appointment.id,
          c.cancellationPolicy.id,
        );
      }
    }
    assertLeaseHeld(signal);
    // Se saluda a quien lo recibe: el responsable de los demás.
    const responsible = group.find((m) => m.recipient.kind !== 'PATIENT');
    await this.email.enqueue({
      tenantId,
      to,
      template: TEMPLATE,
      referenceId: outboundId,
      locale: language,
      vars: {
        patientName: family[0].firstName,
        guardianName: responsible?.recipient.name ?? null,
        startsAtLabel: family[0].startsAtLabel,
        locationName: place.locationName,
        locationAddress: place.locationAddress,
        providerName: family[0].providerName,
        confirmUrl: null,
        unsubscribeUrl: null,
        calendar: null,
        ...(anamnesisPending ? { anamnesisPending: true } : {}),
        cancellationPolicy: await this.policyVars(ctx, tenantId),
        family,
      },
    });
    for (const { id, appointmentId } of reminders) {
      await this.finish(id, outboundId, appointmentId, leadHours);
    }
  }

  private languageOf(ctx: ReminderSendContext) {
    const resolved = resolveCatalogLanguage(
      ctx.preferredLanguage,
      EMAIL_LOCALES,
      DEFAULT_EMAIL_LOCALE,
    );
    if (resolved.fallbackFrom) {
      this.logger.log({
        event: 'reminders.language_fallback',
        appointmentId: ctx.appointment.id,
        requested: resolved.fallbackFrom,
        language: resolved.language,
      });
    }
    return resolved;
  }

  private async policyVars(ctx: ReminderSendContext, tenantId: string) {
    return reminderPolicyVars(
      ctx.cancellationPolicy,
      ctx.locationFormat,
      ctx.cancellationPolicy?.suggestedFee
        ? await this.currencyTexts?.forTenant(tenantId)
        : null,
    );
  }

  /**
   * `url`: el enlace recién emitido. `pending`: el paciente ya tenía uno vivo
   * (DX-290: no se emite otro ni se anula): el email solo lo recuerda.
   */
  private async anamnesisLink(
    ctx: ReminderSendContext,
    linkBase: string | null,
    now: Date,
    signal?: AbortSignal,
  ): Promise<{ url: string | null; pending: boolean }> {
    const none = { url: null, pending: false };
    if (!linkBase || !this.anamnesisLinks || !ctx.settings?.sendAnamnesis) {
      return none;
    }
    assertLeaseHeld(signal);
    const outcome = await this.anamnesisLinks.issueFor(
      {
        id: ctx.appointment.id,
        patientId: ctx.patientId,
        locationId: ctx.locationId,
        start: ctx.appointment.start,
        timeZone: ctx.locationTimeZone,
      },
      { kind: 'REMINDER' },
      now,
    );
    if (!outcome.issued) {
      this.logger.log({
        event: 'reminders.anamnesis_skipped',
        appointmentId: ctx.appointment.id,
        reason: outcome.reason,
      });
      return outcome.reason === 'LIVE_LINK'
        ? { url: null, pending: true }
        : none;
    }
    return {
      url: anamnesisUrlFromBase(linkBase, outcome.token),
      pending: false,
    };
  }

  private async finish(
    reminderId: string,
    outboundId: string,
    appointmentId: string,
    leadHours: number,
  ): Promise<void> {
    await this.outbound.settle(outboundId, { status: 'QUEUED' });
    await this.repo.markSent(reminderId, this.clock.now());
    this.logger.log({
      event: 'reminders.sent',
      appointmentId,
      leadHours,
      outboundId,
    });
  }
}
