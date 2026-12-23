import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { resolveCatalogLanguage } from '../../../shared/i18n/patient-language';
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
import {
  DEFAULT_EMAIL_LOCALE,
  EMAIL_LOCALES,
} from '../../notifications/email/domain/email-message';
import { EmailQuotaExceededError } from '../../notifications/email/domain/email-quota-exceeded.error';
import {
  MAIL_CONFIG,
  type MailConfig,
} from '../../notifications/email/infrastructure/mail-config';
import { noticeRecipient } from '../../patients/domain/communication/notice-recipient';
import { optOutPositiveInteger } from '../../reminders/application/opt-out-config';
import { OPT_OUT_PATH } from '../../reminders/application/reminder-opt-out-links';
import { uuidV7 } from '../../weekly-digest/domain/uuid-v7';
import {
  RECALL_NOTICE_CLOCK,
  RECALL_NOTICE_REPOSITORY,
  RecallNoticeQuotaExceededError,
  type RecallNoticeClock,
  type RecallNoticeRecord,
  type RecallNoticeRepository,
  type RecallNoticeSnapshot,
} from '../domain/ports/recall-notice-repository.port';
import {
  decideRecallNotice,
  withinNoticeWindow,
  type RecallNoticeDecision,
} from '../domain/recall-notice-schedule';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Vigencia del enlace de autorreserva del aviso. */
export const RECALL_BOOKING_LINK_TTL_DAYS = 14;
/** La página de la web que lo abre. */
export const RECALL_BOOKING_PATH = '/reservar/aviso';

/**
 * Los avisos gastan como mucho una cuarta parte del tope diario de emails de
 * la clínica: activarlos en una sede con muchos vencidos no deja sin correo a
 * recepción.
 */
export const RECALL_NOTICE_DAILY_SHARE = 0.25;
export function recallNoticeDailyCap(config: MailConfig): number {
  return Math.max(
    1,
    Math.floor(config.quotas.tenantDaily * RECALL_NOTICE_DAILY_SHARE),
  );
}

/**
 * Lo que pasó con un recall en una pasada (registro y pruebas). QUOTA: un
 * tope de ese destinatario; DAILY_CAP: el cupo de la clínica para avisos.
 */
export type RecallNoticeOutcome =
  | 'SENT'
  | 'MANUAL'
  | 'SKIPPED'
  | 'NOOP'
  | 'CHANGED'
  | 'ALREADY_DONE'
  | 'QUOTA'
  | 'DAILY_CAP'
  | 'GONE';

export interface RecallNoticeSweepResult {
  outcomes: Partial<Record<RecallNoticeOutcome, number>>;
  failures: number;
}

type Plan =
  | Exclude<RecallNoticeDecision, { kind: 'SEND' }>
  | {
      kind: 'SEND';
      stage: number;
      to: string;
      recipientName: string | null;
      /** Va al responsable: el email nombra al paciente. */
      toGuardian: boolean;
      /** Reservable online: el email lleva el enlace de autorreserva. */
      onlineAppointmentTypeId: string | null;
    };

/** La decisión con el destinatario resuelto (sin email o móvil, se omite). */
function planNotice(snapshot: RecallNoticeSnapshot, now: Date): Plan {
  const { patient, location } = snapshot;
  const decision = decideRecallNotice({
    now,
    timeZone: location.timeZone,
    settings: snapshot.settings,
    facts: snapshot.facts,
    contact: snapshot.contact,
  });
  if (decision.kind === 'MANUAL') {
    return whatsAppDigits(patient.phone, location.defaultPhoneRegion)
      ? decision
      : { kind: 'SKIP', stage: decision.stage, reason: 'NO_PHONE' };
  }
  if (decision.kind !== 'SEND') return decision;
  const recipient = noticeRecipient({
    patient: {
      firstName: patient.firstName,
      birthDate: patient.birthDate,
      email: patient.email,
      emergencyContactName: patient.emergencyContactName,
    },
    responsibles: snapshot.responsibles,
    majorityAge: snapshot.majorityAge,
    today: civilDateIn(now, location.timeZone),
    timeZone: location.timeZone,
    majorityReview: snapshot.majorityReview,
    automatic: true,
  });
  if (!recipient.email) {
    return { kind: 'SKIP', stage: decision.stage, reason: 'NO_EMAIL' };
  }
  return {
    kind: 'SEND',
    stage: decision.stage,
    to: recipient.email,
    recipientName: recipient.name,
    toGuardian: recipient.kind !== 'PATIENT',
    onlineAppointmentTypeId: snapshot.onlineAppointmentTypeId,
  };
}

/**
 * Barrido horario de los avisos de recall (DX-391) en la cola de DX-085: por
 * clínica y sede con los avisos activos, los recalls con una etapa por
 * decidir. Cada uno se decide con la hora de la BD, se vuelve a decidir con
 * el recall bloqueado y se registra en su propia transacción: enviado por
 * email, tarea de WhatsApp para recepción u omitido con su motivo. Idempotente
 * por el UNIQUE (recall, vencimiento, etapa); si un tope de emails no deja, no
 * queda nada y la pasada siguiente lo reintenta. Un fallo no frena a los
 * demás; la pasada falla al final para que se vea en la cola.
 */
@Injectable()
export class RecallNoticeSweep {
  private readonly logger = new Logger('RecallNotice');
  private readonly optOutTtlDays: number;

  constructor(
    @Inject(RECALL_NOTICE_REPOSITORY)
    private readonly repo: RecallNoticeRepository,
    @Inject(RECALL_NOTICE_CLOCK) private readonly clock: RecallNoticeClock,
    private readonly tenantContext: TenantContextService,
    private readonly linkBases: TenantLinkBaseService,
    private readonly email: EmailOutbox,
    @Inject(MAIL_CONFIG) private readonly mailConfig: MailConfig,
    config: ConfigService,
  ) {
    this.optOutTtlDays = optOutPositiveInteger(
      config,
      'REMINDER_OPT_OUT_LINK_TTL_DAYS',
      60,
    );
  }

  async run(): Promise<RecallNoticeSweepResult> {
    const now = await this.clock();
    const result: RecallNoticeSweepResult = { outcomes: {}, failures: 0 };
    for (const tenantId of await this.repo.tenantIds()) {
      try {
        await this.tenantContext.run(tenantId, () =>
          this.sweepTenant(tenantId, now, result),
        );
      } catch (error) {
        this.failed(result, tenantId, error);
      }
    }
    this.logger.log({
      event: 'recall_notice.swept',
      ...result.outcomes,
      failures: result.failures,
    });
    if (result.failures > 0) {
      throw new Error(
        `El barrido de avisos de recall tuvo ${result.failures} fallo(s)`,
      );
    }
    return result;
  }

  private failed(
    result: RecallNoticeSweepResult,
    tenantId: string,
    error: unknown,
  ): void {
    result.failures += 1;
    this.logger.warn({
      event: 'recall_notice.sweep_failed',
      tenantId,
      error: error instanceof Error ? error.name : 'Error',
    });
  }

  private async sweepTenant(
    tenantId: string,
    now: Date,
    result: RecallNoticeSweepResult,
  ): Promise<void> {
    // Gastado el cupo, el resto de la pasada ya no intenta emails; las tareas
    // de WhatsApp y los omitidos siguen.
    let emailAllowed = true;
    for (const location of await this.repo.sweepLocations(tenantId)) {
      if (!withinNoticeWindow(location.settings, location.timeZone, now)) {
        continue;
      }
      for (const recallId of await this.repo.candidates(
        tenantId,
        location,
        now,
      )) {
        try {
          const outcome = await this.handle(tenantId, recallId, now, {
            emailAllowed,
          });
          result.outcomes[outcome] = (result.outcomes[outcome] ?? 0) + 1;
          if (outcome === 'DAILY_CAP') emailAllowed = false;
        } catch (error) {
          this.failed(result, tenantId, error);
        }
      }
    }
  }

  /** Decide y registra UN recall. Público para las pruebas. */
  async handle(
    tenantId: string,
    recallId: string,
    now: Date,
    options: { emailAllowed: boolean } = { emailAllowed: true },
  ): Promise<RecallNoticeOutcome> {
    const snapshot = await this.repo.snapshot(tenantId, recallId, now);
    if (!snapshot) return 'GONE';
    const plan = planNotice(snapshot, now);
    if (plan.kind === 'NOOP') return 'NOOP';

    const id = uuidV7(now.getTime());
    const planned = JSON.stringify(plan);
    const record = async (
      notice: RecallNoticeRecord,
    ): Promise<RecallNoticeOutcome> => {
      const written = await this.repo.record(tenantId, {
        id,
        recallId,
        stage: plan.stage,
        now,
        stillHolds: (fresh) =>
          JSON.stringify(planNotice(fresh, now)) === planned,
        notice,
      });
      return written === 'DONE' ? notice.status : written;
    };
    if (plan.kind === 'SKIP') {
      return record({ status: 'SKIPPED', reason: plan.reason });
    }
    if (plan.kind === 'MANUAL') return record({ status: 'MANUAL' });

    if (!options.emailAllowed) return 'DAILY_CAP';
    // Sin dirección web no hay enlace de baja: el email no puede salir.
    const linkBase = await this.linkBases.forTenant(tenantId);
    if (!linkBase) return record({ status: 'SKIPPED', reason: 'NO_LINK_HOST' });

    const { language } = resolveCatalogLanguage(
      snapshot.patient.preferredLanguage,
      EMAIL_LOCALES,
      DEFAULT_EMAIL_LOCALE,
    );
    const lang = language === 'en' ? 'en' : 'es';
    const digits = whatsAppDigits(
      snapshot.location.phone,
      snapshot.location.defaultPhoneRegion,
    );
    const optOutToken = generateConfirmationToken();
    const bookingToken = generateConfirmationToken();
    const mail = await this.email.prepareInTx({
      tenantId,
      to: plan.to,
      template: 'recall-notice',
      referenceId: id,
      locale: lang,
      enforceQuota: true,
      vars: {
        recipientFirstName: plan.recipientName,
        patientFirstName: plan.toGuardian ? snapshot.patient.firstName : null,
        clinicName: snapshot.clinicName,
        bookingUrl: plan.onlineAppointmentTypeId
          ? `${linkBase}${RECALL_BOOKING_PATH}/${bookingToken}`
          : null,
        whatsappUrl: digits ? `https://wa.me/${digits}` : null,
        locationPhone: snapshot.location.phone,
        unsubscribeUrl: `${linkBase}${OPT_OUT_PATH}/${optOutToken}`,
      },
    });
    let outcome: RecallNoticeOutcome;
    try {
      outcome = await record({
        status: 'SENT',
        recipientMasked: maskEmail(plan.to),
        language: lang,
        insertEmail: (tx) => mail.insert(tx),
        optOut: {
          tokenHash: hashConfirmationToken(optOutToken),
          expiresAt: new Date(now.getTime() + this.optOutTtlDays * DAY_MS),
        },
        bookingLink: plan.onlineAppointmentTypeId
          ? {
              tokenHash: hashConfirmationToken(bookingToken),
              expiresAt: new Date(
                now.getTime() + RECALL_BOOKING_LINK_TTL_DAYS * DAY_MS,
              ),
              appointmentTypeId: plan.onlineAppointmentTypeId,
            }
          : null,
        dailyCap: recallNoticeDailyCap(this.mailConfig),
      });
    } catch (error) {
      if (error instanceof RecallNoticeQuotaExceededError) return 'DAILY_CAP';
      if (error instanceof EmailQuotaExceededError) return 'QUOTA';
      throw error;
    }
    if (outcome === 'SENT') mail.kick();
    return outcome;
  }
}
