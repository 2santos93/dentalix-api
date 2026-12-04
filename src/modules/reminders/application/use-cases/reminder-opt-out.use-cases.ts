import type { DocumentRegionalDto } from '../../../../shared/locations/document-regional.dto';
import { ConfigService } from '@nestjs/config';
import { optOutPositiveInteger } from '../opt-out-config';
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ReminderOptOutSource } from '@prisma/client';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import {
  firstNameOnly,
  hashConfirmationToken,
  isWellFormedConfirmationToken,
} from '../../../appointment-confirmations/application/confirmation-token';
import { RecordAuditEventUseCase } from '../../../audit/application/record-audit-event.use-case';
import {
  callingCodeOf,
  parsePhone,
  phoneReadings,
  type CountryCode,
  type PhoneRegion,
} from '../../../../shared/phone/phone-number';
import {
  REMINDER_OPT_OUT_REPOSITORY,
  type OptOutClinicBranding,
  type OptOutLinkLookup,
  type ReminderOptOutRepository,
} from '../../domain/ports/reminder-opt-out-repository.port';
import { isOptOutMessage } from '../../domain/opt-out-keywords';
import { ReminderClock } from '../reminder-clock';

const LINK_NOT_FOUND = 'Enlace de baja no encontrado';

/** Lo que ve el paciente en `/baja/[token]`: nada más que su nombre de pila. */
export interface PublicOptOutView {
  /** ACTIVE: sigue recibiendo recordatorios. OPTED_OUT: se dio de baja. */
  status: 'ACTIVE' | 'OPTED_OUT';
  patientFirstName: string | null;
  optedOutAt: Date | null;
  clinic: OptOutClinicBranding | null;
  /** DX-354: región de la sede principal de la clínica, para pintar `optedOutAt`. */
  regional: DocumentRegionalDto | null;
}

export interface OptOutRequestMeta {
  ip: string | null;
  userAgent: string | null;
  requestId: string | null;
}

/**
 * Evento de auditoría de una baja que hizo el PROPIO paciente: sin usuario de
 * la clínica (actor `patient`), con el origen y el campo que cambió.
 */
function patientOptOutAudit(
  tenantId: string,
  patientId: string,
  origin: Extract<ReminderOptOutSource, 'LINK' | 'MESSAGE'>,
  meta: OptOutRequestMeta,
) {
  return {
    tenantId,
    locationId: null,
    actor: { kind: 'patient' as const },
    action: 'UPDATE' as const,
    resourceType: 'PATIENT' as const,
    resourceId: patientId,
    patient: { kind: 'patient' as const, id: patientId },
    requestId: meta.requestId,
    ip: meta.ip,
    userAgent: meta.userAgent,
    metadata: {
      reason: 'REMINDER_OPT_OUT',
      origin,
      changedFields: ['reminderOptOutAt'],
    },
  };
}

/**
 * Búsqueda común de GET y POST públicos, como la confirmación de DX-005: el
 * tenant sale SOLO del host; sin él, o con un token que no puede ser nuestro,
 * 404 sin consultar. La RLS hace invisible un enlace de otra clínica (→ el
 * mismo 404 que uno inventado).
 */
async function findLink(
  tenantContext: TenantContextService,
  repo: ReminderOptOutRepository,
  token: string,
  at: Date,
): Promise<{ tenantId: string; link: OptOutLinkLookup }> {
  const tenantId = tenantContext.getTenantId();
  if (!tenantId || !isWellFormedConfirmationToken(token)) {
    throw new NotFoundException(LINK_NOT_FOUND);
  }
  const link = await repo.findLinkByTokenHash(hashConfirmationToken(token), at);
  if (!link) throw new NotFoundException(LINK_NOT_FOUND);
  return { tenantId, link };
}

function toView(
  link: OptOutLinkLookup,
  optedOutAt: Date | null,
  clinic: OptOutClinicBranding | null,
  regional: DocumentRegionalDto | null,
): PublicOptOutView {
  return {
    status: optedOutAt ? 'OPTED_OUT' : 'ACTIVE',
    patientFirstName: firstNameOnly(link.patientFirstName),
    optedOutAt,
    clinic,
    regional,
  };
}

/**
 * PÚBLICO, solo lectura: abrir el enlace no da de baja (los antivirus y los
 * previsualizadores de correo abren los enlaces solos). La baja exige el POST
 * del botón de la página.
 */
@Injectable()
export class GetPublicOptOutUseCase {
  constructor(
    private readonly tenantContext: TenantContextService,
    @Inject(REMINDER_OPT_OUT_REPOSITORY)
    private readonly repo: ReminderOptOutRepository,
    private readonly clock: ReminderClock,
  ) {}

  async execute(token: string): Promise<PublicOptOutView> {
    const { link } = await findLink(
      this.tenantContext,
      this.repo,
      token,
      this.clock.now(),
    );
    const [clinic, regional] = await Promise.all([
      this.repo.clinicBranding(),
      this.repo.principalRegional(),
    ]);
    return toView(link, link.optedOutAt, clinic, regional);
  }
}

/**
 * PÚBLICO: el paciente confirma la baja desde el enlace del email (DX-128).
 * Consume el enlace una sola vez. Si la baja ya estaba vigente por otra vía,
 * conserva su fecha y no audita de nuevo; un enlace usado devuelve404.
 */
@Injectable()
export class ConfirmPublicOptOutUseCase {
  constructor(
    private readonly tenantContext: TenantContextService,
    @Inject(REMINDER_OPT_OUT_REPOSITORY)
    private readonly repo: ReminderOptOutRepository,
    private readonly audit: RecordAuditEventUseCase,
    private readonly clock: ReminderClock,
  ) {}

  async execute(
    token: string,
    meta: OptOutRequestMeta,
  ): Promise<PublicOptOutView> {
    const { tenantId, link } = await findLink(
      this.tenantContext,
      this.repo,
      token,
      this.clock.now(),
    );
    const [clinic, regional] = await Promise.all([
      this.repo.clinicBranding(),
      this.repo.principalRegional(),
    ]);

    const now = this.clock.now();
    const registered = await this.repo.optOut(link.patientId, {
      source: 'LINK',
      at: now,
      linkId: link.linkId,
    });
    if (registered === null) throw new NotFoundException(LINK_NOT_FOUND);
    if (!registered)
      return toView(link, link.optedOutAt ?? now, clinic, regional);
    await this.audit.record(
      patientOptOutAudit(tenantId, link.patientId, 'LINK', meta),
    );
    return toView(link, now, clinic, regional);
  }
}

export interface InboundReply {
  /** Clínica de la conversación (la resuelve el webhook de DX-126). */
  tenantId: string;
  /** Número del remitente tal como lo da el proveedor (E.164, con o sin `+`). */
  fromPhone: string;
  text: string;
  requestId?: string | null;
}

export interface InboundReplyResult {
  /** ¿El texto es una palabra de baja? */
  isOptOut: boolean;
  /** Pacientes a los que ESTA respuesta dio de baja (los ya dados de baja no). */
  optedOut: string[];
}

/**
 * El remitente en E.164 (DX-329, R8): el de la librería si lo da por válido;
 * si no, `+` y sus dígitos tal cual, con 8 a 15 (el proveedor ya lo entrega
 * en E.164). No se exige un móvil: darse de baja nunca es más difícil.
 */
function senderE164(digits: string): string | null {
  const parsed = parsePhone(`+${digits}`, null);
  if (parsed) return parsed.e164;
  return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
}

/**
 * La lectura de antes de DX-329 de un número nacional con el indicativo de
 * una región: sin todos los `0` iniciales y con el indicativo delante (sin
 * repetirlo si ya venía escrito). Solo sirve para casar una baja, nunca para
 * guardar ni para enviar: así darse de baja nunca es más difícil que antes
 * (R8), aunque la librería no dé el número por válido.
 */
function previousNationalReading(digits: string, region: PhoneRegion): string {
  const code = callingCodeOf(region as CountryCode);
  const national = digits.replace(/^0+/, '');
  return national.startsWith(code) && national.length - code.length >= 8
    ? `+${national}`
    : `+${code}${national}`;
}

/**
 * ¿El número guardado es el del remitente? (DX-329, R8, pre-flight I7) Lo es
 * si se guardó con `+` o `00` y sus dígitos son exactamente los del
 * remitente; si alguna lectura con la región de alguna sede viva (las dos,
 * si es ambiguo) da su E.164; o, sin `+` ni `00`, si lo da la lectura de
 * antes con el indicativo de una región con la que la librería no lo lee
 * de ninguna forma: si lo lee como otro número válido, ese es el número.
 */
function storedPhoneMatches(
  stored: string,
  from: string,
  regions: readonly PhoneRegion[],
): boolean {
  const text = stored.trim();
  const digits = text.replace(/\D/g, '');
  const international = text.startsWith('+')
    ? digits
    : digits.startsWith('00')
      ? digits.slice(2)
      : null;
  if (international !== null && `+${international}` === from) return true;
  if (
    [null, ...regions].some((region) =>
      phoneReadings(stored, region).includes(from),
    )
  ) {
    return true;
  }
  return (
    international === null &&
    !/[a-z]/i.test(text) &&
    regions.some(
      (region) =>
        phoneReadings(stored, region).length === 0 &&
        previousNationalReading(digits, region) === from,
    )
  );
}

/**
 * Respuesta entrante al recordatorio (DX-128), lista para que el webhook de
 * WhatsApp Business de DX-126 la invoque al recibir cada mensaje. Si es una
 * palabra de baja («BAJA», «STOP», «NO MÁS»), registra la baja de TODOS los
 * pacientes vivos de la clínica con ese móvil (una madre que recibe los de sus
 * hijos pidió parar todos) y la audita con origen MESSAGE. Síncrono: la baja
 * queda escrita antes de responder al webhook, y el siguiente recordatorio la
 * relee al enviarse.
 */
@Injectable()
export class OptOutByMessageUseCase {
  private readonly logger = new Logger('Reminders');
  private readonly maxMatches: number;
  constructor(
    private readonly tenantContext: TenantContextService,
    @Inject(REMINDER_OPT_OUT_REPOSITORY)
    private readonly repo: ReminderOptOutRepository,
    private readonly audit: RecordAuditEventUseCase,
    private readonly clock: ReminderClock,
    private readonly config: ConfigService = new ConfigService(),
  ) {
    this.maxMatches = optOutPositiveInteger(
      this.config,
      'REMINDER_OPT_OUT_MESSAGE_MAX_MATCHES',
      5,
    );
  }
  async execute(reply: InboundReply): Promise<InboundReplyResult> {
    if (!isOptOutMessage(reply.text)) return { isOptOut: false, optedOut: [] };
    const digits = reply.fromPhone.replace(/\D/g, '');
    const from = senderE164(digits);
    if (!from) return { isOptOut: true, optedOut: [] };

    return this.tenantContext.run(reply.tenantId, async () => {
      const candidates = await this.repo.findByPhoneTail(digits.slice(-8));
      const regions = candidates.length
        ? await this.repo.liveLocationPhoneRegions()
        : [];
      const matches = candidates.filter((c) =>
        storedPhoneMatches(c.phone, from, regions),
      );
      const limit = this.maxMatches;
      if (matches.length > limit) {
        await this.repo.recordMatchWarnings(
          matches.map((match) => match.patientId),
          matches.length,
          limit,
        );
        this.logger.warn({
          event: 'reminders.opt_out_match_limit',
          tenantId: reply.tenantId,
          matches: matches.length,
          limit,
        });
        return { isOptOut: true, optedOut: [] };
      }
      const now = this.clock.now();
      const optedOut: string[] = [];
      for (const { patientId } of matches) {
        if (await this.repo.optOut(patientId, { source: 'MESSAGE', at: now })) {
          optedOut.push(patientId);
          await this.audit.record(
            patientOptOutAudit(reply.tenantId, patientId, 'MESSAGE', {
              ip: null,
              userAgent: null,
              requestId: reply.requestId ?? null,
            }),
          );
        }
      }
      return { isOptOut: true, optedOut };
    });
  }

  /**
   * DX-126-ter: la baja de VARIOS pacientes concretos por una palabra de baja
   * que llegó desde el móvil de su responsable de avisos (los recordatorios
   * de todos ellos van a ese móvil). Misma baja y misma auditoría (MESSAGE)
   * por paciente; idempotente (los ya dados de baja no se tocan ni se
   * auditan). Con el mismo tope que la búsqueda por teléfono: si son más,
   * no se da de baja a ninguno y quedan los avisos de coincidencia para que
   * la clínica lo revise. Devuelve a quiénes dio de baja ESTA llamada.
   */
  async optOutPatients(input: {
    tenantId: string;
    patientIds: readonly string[];
    requestId?: string | null;
  }): Promise<string[]> {
    const patientIds = [...new Set(input.patientIds)];
    if (patientIds.length === 0) return [];
    return this.tenantContext.run(input.tenantId, async () => {
      if (patientIds.length > this.maxMatches) {
        await this.repo.recordMatchWarnings(
          patientIds,
          patientIds.length,
          this.maxMatches,
        );
        this.logger.warn({
          event: 'reminders.opt_out_match_limit',
          tenantId: input.tenantId,
          matches: patientIds.length,
          limit: this.maxMatches,
          via: 'RESPONSIBLE',
        });
        return [];
      }
      const optedOut: string[] = [];
      for (const patientId of patientIds) {
        if (await this.optOutPatient({ ...input, patientId })) {
          optedOut.push(patientId);
        }
      }
      return optedOut;
    });
  }

  /**
   * DX-126-bis: la baja de UN paciente concreto por una palabra de baja que
   * llegó desde el móvil de su RESPONSABLE (el recordatorio del menor se le
   * mandó a él): ese móvil no es el de la ficha del paciente y la búsqueda
   * por teléfono no lo encontraría. Misma baja y misma auditoría (MESSAGE).
   * false = ya estaba dado de baja o está retirado.
   */
  async optOutPatient(input: {
    tenantId: string;
    patientId: string;
    requestId?: string | null;
  }): Promise<boolean> {
    return this.tenantContext.run(input.tenantId, async () => {
      const done = await this.repo.optOut(input.patientId, {
        source: 'MESSAGE',
        at: this.clock.now(),
      });
      if (done === true) {
        await this.audit.record(
          patientOptOutAudit(input.tenantId, input.patientId, 'MESSAGE', {
            ip: null,
            userAgent: null,
            requestId: input.requestId ?? null,
          }),
        );
      }
      return done === true;
    });
  }
}
