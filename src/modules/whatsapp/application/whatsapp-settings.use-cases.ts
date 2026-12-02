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
  type WhatsappRepository,
} from '../domain/ports/whatsapp-repository.port';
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
}

export const PHONE_NUMBER_TAKEN_MESSAGE =
  'Ese número de WhatsApp ya está configurado en otra clínica.';
export const VERIFY_TOKEN_TAKEN_MESSAGE =
  'Ese verify token ya lo usa otra clínica: inventa otro.';

function rateText(rate: number | null): string | null {
  return rate === null ? null : rate.toFixed(4);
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

  private view(channel: StoredWhatsappChannel | null): WhatsappChannelView {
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
    };
  }

  async getChannel(): Promise<WhatsappChannelView> {
    return this.view(await this.repo.findChannel());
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
}
