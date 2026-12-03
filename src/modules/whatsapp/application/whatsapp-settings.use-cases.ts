import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { normalizeLeadHours } from '../../reminders/domain/reminder-lead-hours';
import {
  WHATSAPP_REPOSITORY,
  type LocationMonthStats,
  type LocationWhatsappSettingsView,
  type StoredWhatsappChannel,
  type WhatsappChannelProblem,
  type WhatsappMessagePage,
  type WhatsappRepository,
} from '../domain/ports/whatsapp-repository.port';
import { CHANNEL_CONFIG_REASONS } from '../domain/whatsapp-failure';
import { parseRateUsd } from '../domain/whatsapp-cost';
import {
  CHANNEL_REQUIRED_MESSAGE,
  whatsappChannelError,
  whatsappLocationSettingsError,
  type WhatsappChannelInput,
  type WhatsappLocationSettingsInput,
} from '../domain/whatsapp-settings';
import {
  WHATSAPP_CIPHER,
  WhatsappCipher,
} from '../infrastructure/whatsapp-cipher';
import {
  WHATSAPP_CONFIG,
  type WhatsappConfig,
} from '../infrastructure/whatsapp-config';
import { WhatsappClock } from './whatsapp-clock';

/** Lo que la web ve del canal: nunca un secreto. */
export interface WhatsappChannelView {
  configured: boolean;
  provider: 'META';
  phoneNumberId: string | null;
  businessAccountId: string | null;
  displayPhone: string | null;
  templateName: string | null;
  templateLanguage: string | null;
  utilityRateUsd: string | null;
  /** La de la plataforma (para mostrarla si la clínica no tiene propia). */
  platformUtilityRateUsd: string | null;
  accessTokenLast4: string | null;
  updatedAt: Date | null;
  /**
   * DX-126-bis: fallos permanentes recientes de autenticación o plantilla
   * (7 días, posteriores al último cambio del canal); null si no hay.
   */
  configProblem: WhatsappChannelProblem | null;
}

/** DX-126-bis: ventana de los fallos que avisan en la tarjeta del canal. */
export const CHANNEL_PROBLEM_WINDOW_MS = 7 * 24 * 3_600_000;
/** DX-126-bis: tamaño de página del detalle del panel. */
export const MESSAGES_PAGE_SIZE = 20;

export const PHONE_NUMBER_TAKEN_MESSAGE =
  'Ese número de WhatsApp ya está configurado en otra clínica.';
export const VERIFY_TOKEN_TAKEN_MESSAGE =
  'Ese verify token ya lo usa otra clínica: inventa otro.';

function rateText(rate: number | null): string | null {
  return rate === null ? null : String(rate);
}

/** DX-126: Ajustes › Recordatorios › WhatsApp (solo ADMIN). */
@Injectable()
export class WhatsappSettingsUseCases {
  constructor(
    @Inject(WHATSAPP_REPOSITORY) private readonly repo: WhatsappRepository,
    @Inject(WHATSAPP_CIPHER) private readonly cipher: WhatsappCipher,
    @Inject(WHATSAPP_CONFIG) private readonly config: WhatsappConfig,
    private readonly clock: WhatsappClock,
  ) {}

  private view(
    channel: StoredWhatsappChannel | null,
    configProblem: WhatsappChannelProblem | null = null,
  ): WhatsappChannelView {
    return {
      configured: channel !== null,
      provider: 'META',
      phoneNumberId: channel?.phoneNumberId ?? null,
      businessAccountId: channel?.businessAccountId ?? null,
      displayPhone: channel?.displayPhone ?? null,
      templateName: channel?.templateName ?? null,
      templateLanguage: channel?.templateLanguage ?? null,
      utilityRateUsd: rateText(channel?.utilityRateUsd ?? null),
      platformUtilityRateUsd: rateText(this.config.platformUtilityRateUsd),
      accessTokenLast4: channel?.accessTokenLast4 ?? null,
      updatedAt: channel?.updatedAt ?? null,
      configProblem,
    };
  }

  async getChannel(): Promise<WhatsappChannelView> {
    const channel = await this.repo.findChannel();
    if (!channel) return this.view(null);
    // Lo de antes del último cambio del canal ya no cuenta: la clínica
    // pudo arreglar el token o la plantilla.
    const since = new Date(
      Math.max(
        this.clock.now().getTime() - CHANNEL_PROBLEM_WINDOW_MS,
        channel.updatedAt.getTime(),
      ),
    );
    return this.view(
      channel,
      await this.repo.channelProblem(since, CHANNEL_CONFIG_REASONS),
    );
  }

  /**
   * Alta o cambio del canal. Los secretos que no llegan se conservan; los que
   * llegan se cifran con la clínica como AAD. El número y el verify token son
   * únicos en la plataforma (409 si otra clínica los usa).
   */
  async saveChannel(
    input: WhatsappChannelInput,
    audit: AuditRequestContext,
  ): Promise<WhatsappChannelView> {
    const current = await this.repo.findChannel();
    const error = whatsappChannelError(input, current === null);
    if (error) throw new BadRequestException(error);
    const tenantId = audit.tenantId;
    const enc = (
      value: string | undefined,
      field: 'accessToken' | 'appSecret' | 'verifyToken',
      stored: string | undefined,
    ): string =>
      value !== undefined
        ? this.cipher.encryptSecret(value, tenantId, field)
        : stored!;
    const verifyToken =
      input.verifyToken ??
      this.cipher.decryptSecret(
        current!.verifyTokenEnc,
        tenantId,
        'verifyToken',
      );
    const next = {
      phoneNumberId: input.phoneNumberId,
      businessAccountId: input.businessAccountId,
      displayPhone: input.displayPhone,
      templateName: input.templateName,
      templateLanguage: input.templateLanguage,
      utilityRateUsd:
        input.utilityRateUsd === null
          ? null
          : parseRateUsd(input.utilityRateUsd),
      accessTokenEnc: enc(
        input.accessToken,
        'accessToken',
        current?.accessTokenEnc,
      ),
      appSecretEnc: enc(input.appSecret, 'appSecret', current?.appSecretEnc),
      verifyTokenEnc: enc(
        input.verifyToken,
        'verifyToken',
        current?.verifyTokenEnc,
      ),
      accessTokenLast4:
        input.accessToken !== undefined
          ? input.accessToken.slice(-4)
          : current!.accessTokenLast4,
    };
    const changedFields = [
      ...(
        [
          'phoneNumberId',
          'businessAccountId',
          'displayPhone',
          'templateName',
          'templateLanguage',
          'utilityRateUsd',
        ] as const
      ).filter((f) => current === null || current[f] !== next[f]),
      ...(['accessToken', 'appSecret', 'verifyToken'] as const).filter(
        (f) => input[f] !== undefined,
      ),
    ];
    try {
      return this.view(
        await this.repo.saveChannel(
          {
            ...next,
            verifyTokenHash: this.cipher.hashVerifyToken(verifyToken),
          },
          audit,
          changedFields,
        ),
      );
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const target = JSON.stringify(e.meta ?? {});
        throw new ConflictException(
          target.includes('verify')
            ? VERIFY_TOKEN_TAKEN_MESSAGE
            : PHONE_NUMBER_TAKEN_MESSAGE,
        );
      }
      throw e;
    }
  }

  /** Quita el canal: ningún recordatorio por WhatsApp vuelve a salir. */
  async removeChannel(audit: AuditRequestContext): Promise<void> {
    if (!(await this.repo.deleteChannel(audit))) {
      throw new NotFoundException(
        'La clínica no tiene un canal de WhatsApp configurado.',
      );
    }
  }

  listLocations(): Promise<LocationWhatsappSettingsView[]> {
    return this.repo.listLocationSettings();
  }

  async saveLocation(
    locationId: string,
    input: WhatsappLocationSettingsInput,
    audit: AuditRequestContext,
  ): Promise<LocationWhatsappSettingsView> {
    const error = whatsappLocationSettingsError(input);
    if (error) throw new BadRequestException(error);
    if (input.enabled && !(await this.repo.findChannel())) {
      throw new ConflictException(CHANNEL_REQUIRED_MESSAGE);
    }
    const saved = await this.repo.saveLocationSettings(
      locationId,
      { ...input, leadHours: normalizeLeadHours(input.leadHours) },
      audit,
    );
    if (!saved) throw new NotFoundException('Sede no encontrada');
    return saved;
  }

  monthStats(): Promise<LocationMonthStats[]> {
    return this.repo.monthStats(this.clock.now());
  }

  /** DX-126-bis: el detalle del mes de una sede, paginado (desde 1). */
  async listMessages(
    locationId: string,
    page: number,
  ): Promise<WhatsappMessagePage & { page: number; pageSize: number }> {
    const found = await this.repo.listMessages(
      locationId,
      this.clock.now(),
      (page - 1) * MESSAGES_PAGE_SIZE,
      MESSAGES_PAGE_SIZE,
    );
    if (!found) throw new NotFoundException('Sede no encontrada');
    return { ...found, page, pageSize: MESSAGES_PAGE_SIZE };
  }
}
