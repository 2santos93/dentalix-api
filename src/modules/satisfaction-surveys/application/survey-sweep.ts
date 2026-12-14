import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { resolveCatalogLanguage } from '../../../shared/i18n/patient-language';
import { requireLocationFormat } from '../../../shared/locations/location-regional';
import { whatsAppDigits } from '../../../shared/phone/phone-number';
import { maskEmail } from '../../../shared/privacy/mask-email';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { TenantLinkBaseService } from '../../../shared/tenancy/tenant-link-base.service';
import { civilDateIn } from '../../../shared/time/civil-day';
import {
  generateConfirmationToken,
  hashConfirmationToken,
} from '../../appointment-confirmations/application/confirmation-token';
import { EmailOutbox } from '../../notifications/email/application/email-outbox.service';
import { EmailQuotaExceededError } from '../../notifications/email/domain/email-quota-exceeded.error';
import {
  DEFAULT_EMAIL_LOCALE,
  EMAIL_LOCALES,
} from '../../notifications/email/domain/email-message';
import { noticeRecipient } from '../../patients/domain/communication/notice-recipient';
import { maskPhoneDigits } from '../../prescriptions/domain/prescription-copy-link';
import { optOutPositiveInteger } from '../../reminders/application/opt-out-config';
import { OPT_OUT_PATH } from '../../reminders/application/reminder-opt-out-links';
import { uuidV7 } from '../../weekly-digest/domain/uuid-v7';
import {
  SURVEY_CLOCK,
  SURVEY_REPOSITORY,
  SURVEY_TOKEN_KEY,
  type DispatchOutcome,
  type SurveyCandidateFacts,
  type SurveyClock,
  type SurveyRepository,
  type SweepLocation,
} from '../domain/ports/survey-repository.port';
import {
  decideSurvey,
  SURVEY_LATE_GRACE_HOURS,
  SURVEY_LINK_TTL_DAYS,
  surveyLinkExpiry,
} from '../domain/survey-rules';
import {
  buildSurveyUrl,
  hashSurveyToken,
  surveyToken,
} from '../domain/survey-token';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const SATISFACTION_SURVEY_SWEEP_JOB = 'satisfaction-survey.sweep';
export const SATISFACTION_SURVEY_SWEEP_SCHEDULE =
  'satisfaction-survey.sweep.quarter-hourly';
/** Cada 15 minutos: cada sede envía los suyos dentro de SU franja. */
export const SATISFACTION_SURVEY_SWEEP_CRON = '7,22,37,52 * * * *';

/** Lo que pasó con una cita en una pasada (solo para el registro y las pruebas). */
export type SurveyCandidateOutcome =
  | 'SENT'
  | 'PENDING_WHATSAPP'
  | 'SKIPPED'
  | 'WAIT'
  | 'ALREADY_DONE'
  | 'RECENT'
  | 'QUOTA'
  | 'GONE';

export interface SurveySweepResult {
  outcomes: Partial<Record<SurveyCandidateOutcome, number>>;
  failedTenants: number;
}

/**
 * Barrido de la encuesta de satisfacción (DX-171) en la cola de DX-085: por
 * clínica y sede con la encuesta activa, las citas COMPLETADAS hace al menos
 * `delayHours` (y no más de 48 h después, para no escribir días tarde) que aún
 * no tienen envío. Cada una se decide con la hora de la BD y se registra en
 * su propia transacción: enviada por email, pendiente de WhatsApp (recepción
 * la manda desde la cita) u omitida con su motivo. Idempotente: el UNIQUE por
 * cita y el candado por paciente; si el tope de emails no deja, no queda nada
 * y la pasada siguiente lo reintenta. No escribe el comentario ni el email en
 * los registros.
 */
@Injectable()
export class SatisfactionSurveySweep {
  private readonly logger = new Logger('SatisfactionSurvey');
  private readonly optOutTtlDays: number;

  constructor(
    @Inject(SURVEY_REPOSITORY) private readonly repo: SurveyRepository,
    @Inject(SURVEY_CLOCK) private readonly clock: SurveyClock,
    @Inject(SURVEY_TOKEN_KEY) private readonly tokenKey: Buffer,
    private readonly tenantContext: TenantContextService,
    private readonly linkBases: TenantLinkBaseService,
    private readonly email: EmailOutbox,
    config: ConfigService,
  ) {
    // El mismo TTL que el enlace de baja del recordatorio (DX-128).
    this.optOutTtlDays = optOutPositiveInteger(
      config,
      'REMINDER_OPT_OUT_LINK_TTL_DAYS',
      60,
    );
  }

  async run(): Promise<SurveySweepResult> {
    const now = await this.clock();
    const outcomes: SurveySweepResult['outcomes'] = {};
    let failedTenants = 0;
    for (const tenantId of await this.repo.tenantIds()) {
      try {
        await this.tenantContext.run(tenantId, async () => {
          for (const location of await this.repo.sweepLocations(tenantId)) {
            await this.sweepLocation(tenantId, location, now, outcomes);
          }
        });
      } catch (error) {
        failedTenants += 1;
        this.logger.warn({
          event: 'satisfaction_survey.sweep_failed',
          tenantId,
          error: error instanceof Error ? error.name : 'Error',
        });
      }
    }
    this.logger.log({
      event: 'satisfaction_survey.swept',
      ...outcomes,
      failedTenants,
    });
    if (failedTenants > 0) {
      throw new Error(
        `Barrido de la encuesta de satisfacción falló en ${failedTenants} clínica(s)`,
      );
    }
    return { outcomes, failedTenants };
  }

  private async sweepLocation(
    tenantId: string,
    location: SweepLocation,
    now: Date,
    outcomes: SurveySweepResult['outcomes'],
  ): Promise<void> {
    const { delayHours } = location.settings;
    const until = new Date(now.getTime() - delayHours * HOUR_MS);
    const earliest = new Date(
      until.getTime() - SURVEY_LATE_GRACE_HOURS * HOUR_MS,
    );
    // Solo las completadas desde que se activó: activarla no manda encuestas
    // de visitas viejas.
    const since = earliest > location.enabledAt ? earliest : location.enabledAt;
    if (since > until) return;
    const candidates = await this.repo.sweepCandidates(
      tenantId,
      location.locationId,
      since,
      until,
    );
    for (const c of candidates) {
      const outcome = await this.handle(
        tenantId,
        c.appointmentId,
        location,
        now,
      );
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      if (outcome === 'QUOTA') break;
    }
  }

  /** Decide y registra UNA cita. Público para las pruebas. */
  async handle(
    tenantId: string,
    appointmentId: string,
    location: SweepLocation,
    now: Date,
  ): Promise<SurveyCandidateOutcome> {
    const facts = await this.repo.candidateFacts(tenantId, appointmentId);
    if (!facts) return 'GONE';
    if (facts.alreadyDecided) return 'ALREADY_DONE';
    const { settings } = location;
    const recipient = this.recipientOf(facts, now);
    const decision = decideSurvey({
      now,
      completedAt: facts.completedAt,
      settings,
      contact: {
        contactChannel: facts.patient.contactChannel,
        reminderOptOutAt: facts.patient.reminderOptOutAt,
        consentRevoked: facts.patient.consentRevoked,
        email: recipient.email,
        whatsappDigits: whatsAppDigits(
          facts.patient.phone,
          facts.location.defaultPhoneRegion,
        ),
      },
      lastSurveyAt: facts.lastSurveyAt,
    });
    if (decision.kind === 'WAIT') return 'WAIT';

    const id = uuidV7(now.getTime());
    const base = {
      id,
      appointmentId: facts.appointmentId,
      patientId: facts.patientId,
      locationId: facts.locationId,
      providerId: facts.providerId,
      now,
      minIntervalDays: settings.minIntervalDays,
    };
    const record = async (
      outcome: DispatchOutcome,
    ): Promise<SurveyCandidateOutcome> => {
      const written = await this.repo.recordDispatch(tenantId, {
        ...base,
        outcome,
      });
      if (written !== 'DONE') return written;
      return outcome.status;
    };
    if (decision.kind === 'SKIP') {
      return record({ status: 'SKIPPED', reason: decision.reason });
    }
    const linkBase = await this.linkBases.forTenant(tenantId);
    if (!linkBase) return record({ status: 'SKIPPED', reason: 'NO_LINK_HOST' });

    // DX-497: el idioma del paciente si hay catálogo para él; si no, el de
    // la clínica.
    const { language } = resolveCatalogLanguage(
      facts.patient.preferredLanguage,
      EMAIL_LOCALES,
      DEFAULT_EMAIL_LOCALE,
    );
    const lang = language === 'en' ? 'en' : 'es';
    const token = surveyToken(this.tokenKey, id);
    const tokenHash = hashSurveyToken(token);

    if (decision.channel === 'WHATSAPP') {
      // wa.me: recepción lo abre desde la cita; el enlace no corre hasta que
      // lo manda (sentAt al marcarlo).
      const digits = whatsAppDigits(
        facts.patient.phone,
        facts.location.defaultPhoneRegion,
      ) as string;
      return record({
        status: 'PENDING_WHATSAPP',
        channel: 'WHATSAPP',
        tokenHash,
        recipientMasked: maskPhoneDigits(digits),
        language: lang,
      });
    }

    const to = recipient.email as string;
    const fmt = requireLocationFormat({
      id: facts.locationId,
      locale: facts.location.locale,
      hourCycle: facts.location.hourCycle,
    });
    const optOutToken = generateConfirmationToken();
    const toGuardian = recipient.kind !== 'PATIENT';
    const mail = await this.email.prepareInTx({
      tenantId,
      to,
      template: 'satisfaction-survey',
      referenceId: id,
      locale: lang,
      // Lo dispara la clínica: cuenta y se frena en sus topes.
      enforceQuota: true,
      vars: {
        recipientFirstName: recipient.name,
        // Con el responsable, el email nombra al paciente (variante).
        patientFirstName: toGuardian ? facts.patient.firstName : null,
        clinicName: facts.clinicName,
        visitDateLabel: fmt.longDate(facts.start, facts.location.timeZone),
        url: buildSurveyUrl(linkBase, token),
        expiresInDays: SURVEY_LINK_TTL_DAYS,
        unsubscribeUrl: `${linkBase}${OPT_OUT_PATH}/${optOutToken}`,
      },
    });
    let outcome: SurveyCandidateOutcome;
    try {
      outcome = await record({
        status: 'SENT',
        channel: 'EMAIL',
        tokenHash,
        recipientMasked: maskEmail(to),
        language: lang,
        toGuardian,
        expiresAt: surveyLinkExpiry(now),
        insertEmail: (tx) => mail.insert(tx),
        optOut: {
          tokenHash: hashConfirmationToken(optOutToken),
          expiresAt: new Date(now.getTime() + this.optOutTtlDays * DAY_MS),
        },
      });
    } catch (error) {
      if (error instanceof EmailQuotaExceededError) return 'QUOTA';
      throw error;
    }
    if (outcome === 'SENT') mail.kick();
    return outcome;
  }

  /** A quién va el email (DX-203): el paciente o su responsable. */
  private recipientOf(facts: SurveyCandidateFacts, now: Date) {
    const timeZone = facts.location.timeZone;
    return noticeRecipient({
      patient: {
        firstName: facts.patient.firstName,
        birthDate: facts.patient.birthDate,
        email: facts.patient.email,
        emergencyContactName: facts.patient.emergencyContactName,
      },
      responsibles: facts.responsibles,
      majorityAge: facts.majorityAge,
      today: civilDateIn(now, timeZone),
      timeZone,
      majorityReview: facts.majorityReview,
      automatic: true,
    });
  }
}
