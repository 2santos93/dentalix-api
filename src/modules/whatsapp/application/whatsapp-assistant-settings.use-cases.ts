import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  WHATSAPP_ASSISTANT_REPOSITORY,
  type AssistantSettingsView,
  type WhatsappAssistantRepository,
} from '../domain/ports/whatsapp-assistant-repository.port';
import {
  WHATSAPP_REPOSITORY,
  type WhatsappRepository,
} from '../domain/ports/whatsapp-repository.port';
import {
  assistantSettingsError,
  normalizeAssistantSettings,
  type AssistantSettingsInput,
} from '../domain/whatsapp-assistant-settings';
import { CHANNEL_REQUIRED_MESSAGE } from '../domain/whatsapp-settings';

/** DX-575: Ajustes › WhatsApp › Asistente, por sede. Solo ADMIN. */
@Injectable()
export class WhatsappAssistantSettingsUseCases {
  constructor(
    @Inject(WHATSAPP_ASSISTANT_REPOSITORY)
    private readonly repo: WhatsappAssistantRepository,
    @Inject(WHATSAPP_REPOSITORY) private readonly whatsapp: WhatsappRepository,
  ) {}

  list(): Promise<AssistantSettingsView[]> {
    return this.repo.listSettings();
  }

  async save(
    locationId: string,
    raw: AssistantSettingsInput,
    audit: AuditRequestContext,
  ): Promise<AssistantSettingsView> {
    const input = normalizeAssistantSettings(raw);
    const error = assistantSettingsError(input);
    if (error) throw new BadRequestException(error);
    if (input.enabled && !(await this.whatsapp.findChannel())) {
      throw new ConflictException(CHANNEL_REQUIRED_MESSAGE);
    }
    const saved = await this.repo.saveSettings(locationId, input, audit);
    if (!saved) throw new NotFoundException('Sede no encontrada');
    return saved;
  }
}
