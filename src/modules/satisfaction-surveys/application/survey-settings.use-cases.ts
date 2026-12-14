import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  SURVEY_CLOCK,
  SURVEY_REPOSITORY,
  type LocationSurveySettingsView,
  type SurveyClock,
  type SurveyRepository,
} from '../domain/ports/survey-repository.port';
import {
  surveySettingsError,
  type SurveySettingsInput,
} from '../domain/survey-settings';

export const SURVEY_LOCATION_NOT_FOUND_MESSAGE = 'Sede no encontrada';

/** Ajustes de la encuesta de cada sede viva de la clínica (DX-171). */
@Injectable()
export class ListSurveySettingsUseCase {
  constructor(
    @Inject(SURVEY_REPOSITORY) private readonly repo: SurveyRepository,
  ) {}

  execute(): Promise<LocationSurveySettingsView[]> {
    return this.repo.listSettings();
  }
}

/**
 * Reemplaza los ajustes de UNA sede. La sede se comprueba bajo RLS: un id de
 * otra clínica da 404, igual que uno inexistente. Auditado en la transacción
 * (UPDATE CLINIC_SETTINGS) con el antes y el después.
 */
@Injectable()
export class UpdateSurveySettingsUseCase {
  constructor(
    @Inject(SURVEY_REPOSITORY) private readonly repo: SurveyRepository,
    @Inject(SURVEY_CLOCK) private readonly clock: SurveyClock,
  ) {}

  async execute(
    locationId: string,
    input: SurveySettingsInput,
    audit: AuditRequestContext,
  ): Promise<LocationSurveySettingsView> {
    const error = surveySettingsError(input);
    if (error) throw new BadRequestException(error);
    const saved = await this.repo.saveSettings(
      locationId,
      input,
      audit,
      await this.clock(),
    );
    if (!saved) throw new NotFoundException(SURVEY_LOCATION_NOT_FOUND_MESSAGE);
    return saved;
  }
}
