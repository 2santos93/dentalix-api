import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  EmailBrand,
  EmailLocale,
  EmailTemplateName,
  EmailVarsByTemplate,
  RenderedEmail,
  TENANT_DAILY_BUDGET,
} from '../domain/email-message';
import { EMAIL_OUTBOX_REPOSITORY } from '../domain/ports/email-outbox-repository.port';
import type {
  EmailOutboxRepository,
  OutboxQuotaGuard,
  QuotaLockScope,
  RecentSends,
} from '../domain/ports/email-outbox-repository.port';
import { EmailPayloadCipher } from '../infrastructure/email-payload-cipher';
import { MAIL_CONFIG } from '../infrastructure/mail-config';
import type { MailConfig } from '../infrastructure/mail-config';
import { EmailQuotaExceededError } from '../domain/email-quota-exceeded.error';
import { maskEmail } from '../../../../shared/privacy/mask-email';
import { EmailDispatcher } from './email-dispatcher.service';
import { renderEmail } from './templates/templates';
import {
  emailMessageKey,
  isEditableEmailTemplate,
} from './templates/editable-text';
import type { MessageText } from '../../../message-templates/domain/message-catalog';

/** Email de plataforma (sin clínica): firma Dentalix y tiene tope propio. */
export interface EnqueuePlatformEmailInput<T extends EmailTemplateName> {
  to: string;
  template: T;
  vars: EmailVarsByTemplate[T];
  locale?: EmailLocale;
  /** Entidad que lo origina (p. ej. la invitación), para su estado de envío. */
  referenceId?: string;
}

/** DX-565: el texto de la clínica con el que se renderiza (solo plantillas editables). */
export interface EmailTextChoice {
  /**
   * Sin el campo: el que la clínica guardó para la plantilla y el idioma (se
   * lee al encolar, en el mismo momento que la marca), o el de siempre.
   * `null`: el de siempre. Un texto (el borrador de la vista previa o de la
   * prueba): ese, tal cual.
   */
  messageText?: MessageText | null;
  /** «[Prueba] » delante del asunto (la prueba de Ajustes › Mensajes). */
  subjectPrefix?: string;
}

export interface EnqueueEmailInput<T extends EmailTemplateName>
  extends EnqueuePlatformEmailInput<T>, EmailTextChoice {
  /** Clínica que envía (marca y RLS). Sin clínica: `enqueuePlatform`. */
  tenantId: string;
  /**
   * DX-149-bis: vuelve a aplicar los topes de `assertWithinQuota` al
   * insertar, contados en la MISMA transacción bajo el candado de la clínica
   * y del destinatario (lo que de verdad frena N peticiones a la vez). Si se
   * superan, lanza EmailQuotaExceededError y no encola nada. Lo piden quienes
   * comprueban el tope antes; sin él (p. ej. recordatorios) no se cuenta.
   *
   * DX-149-ter: `'recipient'` aplica los mismos topes pero toma SOLO el
   * candado del destinatario (endpoint público: restablecer la contraseña;
   * ver `QuotaLockScope`). DX-149-quater: el tope diario de la clínica solo
   * cuenta y frena las plantillas que lo gastan (`TENANT_DAILY_BUDGET`).
   */
  enforceQuota?: boolean | 'recipient';
}

/** Un email listo para encolar dentro de una transacción ajena (DX-463). */
export interface PreparedEmail {
  insert(tx: Prisma.TransactionClient): Promise<{ id: string }>;
  /** Despierta al despachador: llamar solo tras el COMMIT de la transacción. */
  kick(): void;
}

/**
 * Puerta de entrada para enviar un email: renderiza la plantilla con la marca
 * de la clínica, cifra el mensaje, lo deja PENDING en `email_outbox` y
 * despierta al despachador. Devuelve en cuanto la fila está guardada: el
 * proveedor nunca está en el camino de la petición.
 */
@Injectable()
export class EmailOutbox {
  private readonly logger = new Logger('Email');

  constructor(
    @Inject(EMAIL_OUTBOX_REPOSITORY)
    private readonly repo: EmailOutboxRepository,
    private readonly cipher: EmailPayloadCipher,
    private readonly dispatcher: EmailDispatcher,
    @Inject(MAIL_CONFIG) private readonly config: MailConfig,
  ) {}

  /**
   * Topes anti-abuso (DX-088, revisión B1), contados en la BD (valen con
   * varias réplicas): como mucho un email cada N s y M al día al MISMO
   * destinatario de la clínica (cubre reenviar e invitar otra vez al mismo
   * correo), y un máximo diario por clínica. Se llama ANTES de cambiar nada
   * (crear la invitación, regenerar el token). Lanza EmailQuotaExceededError.
   *
   * DX-149-quater: `template` dice si el tope diario de la clínica aplica
   * (`TENANT_DAILY_BUDGET`); el del destinatario aplica siempre.
   */
  async assertWithinQuota(
    tenantId: string,
    to: string,
    template: EmailTemplateName,
  ): Promise<void> {
    this.quotaGuardFor(template)(
      await this.repo.recentSends(tenantId, this.cipher.hashRecipient(to)),
    );
  }

  /**
   * Los topes sobre un recuento (DX-088). `assertWithinQuota` lo usa como
   * aviso temprano, antes de cambiar nada; con `enforceQuota`, el insert lo
   * vuelve a aplicar bajo candado (DX-149-bis) y ese es el que manda. El tope
   * diario de la clínica, solo para las plantillas que lo gastan
   * (DX-149-quater, `TENANT_DAILY_BUDGET`).
   */
  private quotaGuardFor(template: EmailTemplateName): OutboxQuotaGuard {
    const tenantDaily = TENANT_DAILY_BUDGET[template] === 'clinic';
    return (sends: RecentSends) => {
      const { quotas } = this.config;
      if (
        sends.secondsSinceLastToRecipient !== null &&
        quotas.recipientCooldownSeconds > 0
      ) {
        const elapsed = Math.floor(sends.secondsSinceLastToRecipient);
        if (elapsed < quotas.recipientCooldownSeconds) {
          const wait = quotas.recipientCooldownSeconds - elapsed;
          throw new EmailQuotaExceededError(
            `Ya enviamos un correo a esta persona hace un momento. Espera ${wait} ${wait === 1 ? 'segundo' : 'segundos'} antes de volver a enviarlo.`,
            wait,
          );
        }
      }
      if (sends.recipient >= quotas.recipientDaily) {
        throw new EmailQuotaExceededError(
          `Ya enviamos ${quotas.recipientDaily} correos a esta persona en las últimas 24 horas. Vuelve a intentarlo mañana.`,
          60 * 60,
        );
      }
      if (tenantDaily && sends.tenant >= quotas.tenantDaily) {
        throw new EmailQuotaExceededError(
          `La clínica alcanzó el máximo de ${quotas.tenantDaily} correos en 24 horas. Vuelve a intentarlo más tarde o escribe a soporte si necesitas más.`,
          60 * 60,
        );
      }
    };
  }

  private guardOf(input: {
    template: EmailTemplateName;
    enforceQuota?: boolean | 'recipient';
  }): {
    guard?: OutboxQuotaGuard;
    scope?: QuotaLockScope;
  } {
    if (!input.enforceQuota) return {};
    // DX-149-quater (I2): `'recipient'` no toma el candado de la clínica, así
    // que solo vale para plantillas que no cuentan en su tope diario; con una
    // de clínica, ese tope se podría saltar con envíos a la vez.
    if (
      input.enforceQuota === 'recipient' &&
      TENANT_DAILY_BUDGET[input.template] !== 'self-service'
    ) {
      throw new Error(
        `enforceQuota 'recipient' solo para plantillas fuera del tope de la clínica (${input.template})`,
      );
    }
    return {
      guard: this.quotaGuardFor(input.template),
      scope:
        input.enforceQuota === 'recipient'
          ? 'recipient'
          : 'recipient-and-tenant',
    };
  }

  async enqueue<T extends EmailTemplateName>(
    input: EnqueueEmailInput<T>,
  ): Promise<{ id: string }> {
    const brand = await this.brandOf(input.tenantId);
    const text = await this.clinicTextOf(input.tenantId, input);
    const row = this.prepare(input, brand, text, input.subjectPrefix);
    const { guard, scope } = this.guardOf(input);
    const { id } = await this.repo.insert(
      { ...row, tenantId: input.tenantId },
      guard,
      scope,
    );
    this.enqueued(id, input.tenantId, input.template, row.toMasked);
    return { id };
  }

  /**
   * DX-463: encolar DENTRO de la transacción de quien llama (p. ej. revocar
   * un enlace y encolar el email del nuevo): si la transacción se deshace, el
   * email no existe; si confirma, ya está encolado. Se hace en dos pasos para
   * no pedir otra conexión (la marca de la clínica) con la transacción
   * abierta: `prepareInTx` antes de abrirla, `insert(tx)` dentro y `kick()`
   * DESPUÉS del commit.
   */
  async prepareInTx<T extends EmailTemplateName>(
    input: EnqueueEmailInput<T>,
  ): Promise<PreparedEmail> {
    const brand = await this.brandOf(input.tenantId);
    const text = await this.clinicTextOf(input.tenantId, input);
    const row = {
      ...this.prepare(input, brand, text, input.subjectPrefix),
      tenantId: input.tenantId,
    };
    const { guard, scope } = this.guardOf(input);
    let outboxId: string | null = null;
    return {
      insert: async (tx) => {
        const { id } = await this.repo.insertInTx(tx, row, guard, scope);
        outboxId = id;
        return { id };
      },
      // Tras el COMMIT: el log solo afirma lo que de verdad quedó encolado.
      kick: () => {
        this.logger.log({
          event: 'email.enqueued',
          outboxId,
          tenantId: input.tenantId,
          template: input.template,
          to: row.toMasked,
        });
        this.dispatcher.kick();
      },
    };
  }

  /**
   * DX-291: el email tal como saldría para la clínica (asunto, HTML y texto
   * con su marca), SIN encolarlo ni registrarlo: la vista previa de Ajustes.
   * DX-565: con el texto que la clínica guardó (o el borrador de `choice`).
   */
  async preview<T extends EmailTemplateName>(
    tenantId: string,
    template: T,
    vars: EmailVarsByTemplate[T],
    options: EmailTextChoice & { locale?: EmailLocale } = {},
  ): Promise<RenderedEmail> {
    const brand = await this.brandOf(tenantId);
    const locale = options.locale ?? 'es';
    const text = await this.clinicTextOf(tenantId, {
      template,
      vars,
      locale,
      ...('messageText' in options ? { messageText: options.messageText } : {}),
    });
    return renderEmail(template, vars, brand, locale, text);
  }

  /**
   * DX-565: el texto de la clínica para (plantilla, idioma), leído AL
   * ENCOLAR: cambiarlo afecta a los siguientes envíos, nunca a lo ya
   * encolado (el payload guarda el email ya renderizado).
   */
  private async clinicTextOf<T extends EmailTemplateName>(
    tenantId: string,
    input: {
      template: T;
      vars: EmailVarsByTemplate[T];
      locale?: EmailLocale;
    } & EmailTextChoice,
  ): Promise<MessageText | null> {
    const template: EmailTemplateName = input.template;
    if (!isEditableEmailTemplate(template)) return null;
    if ('messageText' in input && input.messageText !== undefined) {
      return input.messageText;
    }
    // DX-565-bis: al responsable de un menor, el texto de su variante.
    return this.repo.findMessageTemplate(
      tenantId,
      emailMessageKey(
        template,
        input.vars as EmailVarsByTemplate[typeof template],
      ),
      input.locale ?? 'es',
    );
  }

  /**
   * Segundos mínimos entre dos emails de plataforma al mismo destinatario
   * (DX-144). El registro no reemplaza un pendiente más joven que esto.
   */
  get platformRecipientCooldownSeconds(): number {
    return this.config.platformQuotas.recipientCooldownSeconds;
  }

  /**
   * ¿Cabe otro email de plataforma a `to`? Lo cuenta la BD por el hash del
   * destinatario (vale entre réplicas). No escribe nada.
   */
  withinPlatformRecipientQuota(to: string): Promise<boolean> {
    return this.repo.platformRecipientAllowed(
      this.cipher.hashRecipient(to),
      this.config.platformQuotas,
    );
  }

  /**
   * Email de PLATAFORMA (sin clínica, firma Dentalix: verificación y aviso del
   * registro público). Solo sale si cabe en el tope por destinatario
   * (DX-144, SEC-034: el alta pública no puede servir para bombardear un
   * buzón con el DKIM de Dentalix); la comprobación y la escritura son una
   * sola operación en la BD. `null` si el tope lo frenó: quien llama decide
   * qué hacer, y NUNCA se lo dice a quien hizo la petición pública.
   */
  async enqueuePlatform<T extends EmailTemplateName>(
    input: EnqueuePlatformEmailInput<T>,
  ): Promise<{ id: string } | null> {
    const row = this.prepare(input, null);
    const created = await this.repo.insertPlatform(
      row,
      this.config.platformQuotas,
    );
    if (!created) {
      this.logger.log({
        event: 'email.platform_recipient_capped',
        template: input.template,
        to: row.toMasked,
      });
      return null;
    }
    this.enqueued(created.id, null, input.template, row.toMasked);
    return created;
  }

  /**
   * Correo de seguridad de plataforma (DX-021-bis): fuera del tope por
   * destinatario, que quien conoce una contraseña podría agotar para dejar al
   * titular sin código. `null`: ya salió uno en `minIntervalSeconds`.
   */
  async enqueuePlatformSecurity<T extends 'mfa-notice' | 'mfa-enrollment-code'>(
    input: EnqueuePlatformEmailInput<T>,
    minIntervalSeconds: number,
  ): Promise<{ id: string } | null> {
    const row = this.prepare(input, null);
    const created = await this.repo.insertPlatformSecurity(
      row,
      minIntervalSeconds,
    );
    if (created) this.enqueued(created.id, null, input.template, row.toMasked);
    return created;
  }

  private prepare<T extends EmailTemplateName>(
    input: EnqueuePlatformEmailInput<T>,
    brand: EmailBrand | null,
    text: MessageText | null = null,
    subjectPrefix?: string,
  ) {
    const email = renderEmail(
      input.template,
      input.vars,
      brand,
      input.locale ?? 'es',
      text,
    );
    const rendered = subjectPrefix
      ? { ...email, subject: `${subjectPrefix}${email.subject}` }
      : email;
    const to = input.to.trim();
    return {
      template: input.template,
      toHash: this.cipher.hashRecipient(to),
      toMasked: maskEmail(to),
      referenceId: input.referenceId ?? null,
      payload: this.cipher.encrypt({ to, ...rendered }),
    };
  }

  private enqueued(
    id: string,
    tenantId: string | null,
    template: EmailTemplateName,
    toMasked: string,
  ): void {
    this.logger.log({
      event: 'email.enqueued',
      outboxId: id,
      tenantId,
      template,
      to: toMasked,
    });
    // La fila ya está confirmada (el insert cerró su transacción).
    this.dispatcher.kick();
  }

  /**
   * Cancela los envíos aún PENDING de una referencia: p. ej. el email con el
   * enlace anterior al reenviar o revocar una invitación (ese enlace ya no
   * sirve). Los que ya están saliendo no se pueden parar.
   */
  supersedePending(
    tenantId: string,
    referenceId: string,
    template: EmailTemplateName,
  ): Promise<number> {
    return this.repo.supersedePending(tenantId, referenceId, template);
  }

  /** DX-149-bis: `supersedePending` dentro de la transacción de quien llama. */
  supersedePendingInTx(
    tx: Prisma.TransactionClient,
    referenceId: string,
    template: EmailTemplateName,
  ): Promise<number> {
    return this.repo.supersedePendingInTx(tx, referenceId, template);
  }

  private async brandOf(tenantId: string): Promise<EmailBrand | null> {
    const tenant = await this.repo.findBrand(tenantId);
    return tenant
      ? {
          clinicName: tenant.name,
          logoUrl: tenant.logoUrl,
          primaryColor: tenant.primaryColor,
        }
      : null;
  }
}
