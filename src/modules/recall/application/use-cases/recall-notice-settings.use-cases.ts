import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import {
  RECALL_NOTICE_CLOCK,
  RECALL_NOTICE_REPOSITORY,
  type LocationRecallNoticeSettingsView,
  type RecallNoticeClock,
  type RecallNoticeRepository,
} from '../../domain/ports/recall-notice-repository.port';
import {
  recallNoticeSettingsError,
  type RecallNoticeSettingsValues,
} from '../../domain/recall-notice-settings';

export const RECALL_NOTICE_LOCATION_NOT_FOUND_MESSAGE = 'Sede no encontrada';

/** Ajustes de los avisos automáticos de cada sede viva (DX-391). */
@Injectable()
export class ListRecallNoticeSettingsUseCase {
  constructor(
    @Inject(RECALL_NOTICE_REPOSITORY)
    private readonly repo: RecallNoticeRepository,
  ) {}

  execute(): Promise<LocationRecallNoticeSettingsView[]> {
    return this.repo.listSettings();
  }
}

/** Reemplaza los de UNA sede; la de otra clínica da 404, como una inexistente. */
@Injectable()
export class UpdateRecallNoticeSettingsUseCase {
  constructor(
    @Inject(RECALL_NOTICE_REPOSITORY)
    private readonly repo: RecallNoticeRepository,
    @Inject(RECALL_NOTICE_CLOCK) private readonly clock: RecallNoticeClock,
  ) {}

  async execute(
    locationId: string,
    input: RecallNoticeSettingsValues,
    audit: AuditRequestContext,
  ): Promise<LocationRecallNoticeSettingsView> {
    const error = recallNoticeSettingsError(input);
    if (error) throw new BadRequestException(error);
    const saved = await this.repo.saveSettings(
      locationId,
      input,
      audit,
      await this.clock(),
    );
    if (!saved) {
      throw new NotFoundException(RECALL_NOTICE_LOCATION_NOT_FOUND_MESSAGE);
    }
    return saved;
  }
}
