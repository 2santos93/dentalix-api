import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
} from '@nestjs/common';
import {
  isLocationAllowed,
  locationNotAllowed,
  type AllowedLocations,
} from '../../../shared/tenancy/location-access';
import {
  checkPeriodDays,
  civilDateIn,
  civilRangeInZone,
  PERIOD_DAY_OUT_OF_RANGE_MESSAGE,
} from '../../../shared/time/civil-day';
import {
  SURVEY_REPOSITORY,
  type SurveyCounts,
  type SurveyRepository,
} from '../domain/ports/survey-repository.port';
import { npsOf, responseRate } from '../domain/survey-rules';

export const SURVEY_REPORT_MAX_DAYS = 366;
export const SURVEY_REPORT_INVALID_PERIOD_MESSAGE =
  'El período no es válido: usa fechas AAAA-MM-DD con «desde» anterior o igual a «hasta».';
export const SURVEY_REPORT_PERIOD_TOO_LONG_MESSAGE = `El período admite como mucho ${SURVEY_REPORT_MAX_DAYS} días.`;
export const SURVEY_REPORT_NO_TIME_ZONE_MESSAGE =
  'La sede no tiene zona horaria: configúrala en Ajustes › Sedes para ver la satisfacción.';

/** Cifras de un grupo: enviadas, respondidas, tasa, categorías y NPS. */
export interface SurveyFigures {
  sent: number;
  answered: number;
  /** % (una decimal); null sin envíos. */
  responseRate: number | null;
  promoters: number;
  passives: number;
  detractors: number;
  /** −100 a 100; null sin respuestas. */
  nps: number | null;
}

export interface SatisfactionReport {
  period: { from: string; to: string };
  filters: { locationId: string | null; providerId: string | null };
  restrictedToLocations: boolean;
  total: SurveyFigures;
  byMonth: (SurveyFigures & { month: string })[];
  byLocation: (SurveyFigures & { locationId: string; locationName: string })[];
  byProvider: (SurveyFigures & { providerId: string; providerName: string })[];
  /** Los comentarios más recientes (sin el paciente): nota, día, sede y profesional. */
  comments: {
    respondedOn: string;
    score: number;
    comment: string;
    locationName: string;
    providerName: string;
  }[];
  commentsTotal: number;
  definitions: { label: string; howItIsCalculated: string }[];
  options: {
    locations: { id: string; name: string }[];
    providers: { id: string; name: string }[];
  };
}

export const SATISFACTION_DEFINITIONS = [
  {
    label: 'NPS',
    howItIsCalculated:
      '% de promotores (9–10) menos % de detractores (0–6) sobre las respuestas, de −100 a 100. Los pasivos (7–8) solo cuentan en el total.',
  },
  {
    label: 'Tasa de respuesta',
    howItIsCalculated:
      'Encuestas respondidas sobre encuestas enviadas en el período (por email o por WhatsApp), según el día del envío en la zona de la sede.',
  },
  {
    label: 'Sin incentivos ni filtro',
    howItIsCalculated:
      'El enlace de reseña se muestra igual a todos después de responder, sea cual sea la nota.',
  },
] as const;

function figures(c: SurveyCounts): SurveyFigures {
  const { nps } = npsOf(c);
  return {
    sent: c.sent,
    answered: c.answered,
    responseRate: responseRate(c.sent, c.answered),
    promoters: c.promoters,
    passives: c.passives,
    detractors: c.detractors,
    nps,
  };
}

function sum(rows: readonly SurveyCounts[]): SurveyCounts {
  return rows.reduce<SurveyCounts>(
    (acc, r) => ({
      sent: acc.sent + r.sent,
      answered: acc.answered + r.answered,
      promoters: acc.promoters + r.promoters,
      passives: acc.passives + r.passives,
      detractors: acc.detractors + r.detractors,
    }),
    { sent: 0, answered: 0, promoters: 0, passives: 0, detractors: 0 },
  );
}

export interface SatisfactionReportInput {
  from: string;
  to: string;
  locationId?: string;
  providerId?: string;
  allowedLocationIds: AllowedLocations;
}

/**
 * «Satisfacción» (DX-171): NPS, tasa de respuesta y comentarios por mes, sede
 * y profesional en el período (día del envío en la zona de cada sede). Solo
 * ADMIN (el guard), y solo las sedes que ve. Los comentarios van sin el
 * nombre del paciente.
 */
@Injectable()
export class GetSatisfactionReportUseCase {
  constructor(
    @Inject(SURVEY_REPOSITORY) private readonly repo: SurveyRepository,
  ) {}

  async execute(input: SatisfactionReportInput): Promise<SatisfactionReport> {
    const period = checkPeriodDays(input.from, input.to);
    if (!period.ok) {
      throw new BadRequestException(
        period.problem === 'OUT_OF_RANGE'
          ? PERIOD_DAY_OUT_OF_RANGE_MESSAGE
          : SURVEY_REPORT_INVALID_PERIOD_MESSAGE,
      );
    }
    if (period.days > SURVEY_REPORT_MAX_DAYS) {
      throw new BadRequestException(SURVEY_REPORT_PERIOD_TOO_LONG_MESSAGE);
    }
    const locations = await this.repo.reportLocations(input.allowedLocationIds);
    if (
      input.locationId !== undefined &&
      (!isLocationAllowed(input.allowedLocationIds, input.locationId) ||
        !locations.some((l) => l.id === input.locationId))
    ) {
      throw locationNotAllowed();
    }
    const selected = locations.filter(
      (l) => input.locationId === undefined || l.id === input.locationId,
    );
    if (input.locationId !== undefined && selected[0]?.timeZone === null) {
      throw new ConflictException(SURVEY_REPORT_NO_TIME_ZONE_MESSAGE);
    }
    // Un profesional sin encuestas (o de otra clínica, invisible por la RLS)
    // da un informe vacío, no un error.
    const providers = await this.repo.reportProviders();
    const periods = selected
      .filter((l): l is typeof l & { timeZone: string } => l.timeZone !== null)
      .map((l) => {
        const range = civilRangeInZone(period.from, period.to, l.timeZone);
        return { locationId: l.id, from: range.start, to: range.end };
      });
    const rows = await this.repo.reportRows({
      periods,
      ...(input.providerId ? { providerId: input.providerId } : {}),
    });
    const nameOf = new Map(locations.map((l) => [l.id, l.name]));
    return {
      period: { from: period.from, to: period.to },
      filters: {
        locationId: input.locationId ?? null,
        providerId: input.providerId ?? null,
      },
      restrictedToLocations: input.allowedLocationIds !== 'ALL',
      total: figures(sum(rows.byLocation)),
      byMonth: rows.byMonth.map((r) => ({ month: r.month, ...figures(r) })),
      byLocation: rows.byLocation.map((r) => ({
        locationId: r.locationId,
        locationName: nameOf.get(r.locationId) ?? '',
        ...figures(r),
      })),
      byProvider: rows.byProvider.map((r) => ({
        providerId: r.providerId,
        providerName: r.providerName,
        ...figures(r),
      })),
      comments: rows.comments.map((c) => ({
        respondedOn: civilDateIn(c.respondedAt, c.timeZone),
        score: c.score,
        comment: c.comment,
        locationName: nameOf.get(c.locationId) ?? '',
        providerName: c.providerName,
      })),
      commentsTotal: rows.commentsTotal,
      definitions: SATISFACTION_DEFINITIONS.map((d) => ({ ...d })),
      options: {
        locations: locations.map((l) => ({ id: l.id, name: l.name })),
        providers,
      },
    };
  }
}
