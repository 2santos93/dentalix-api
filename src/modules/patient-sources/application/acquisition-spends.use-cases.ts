import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  isLocationAllowed,
  locationNotAllowed,
} from '../../../shared/tenancy/location-access';
import { checkPeriodDays } from '../../../shared/time/civil-day';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import {
  CURRENCY_WHITELIST,
  type CurrencyWhitelist,
} from '../../treatment-plans/domain/ports/currency-whitelist.port';
import {
  ACQUISITION_SPEND_MESSAGES,
  ACQUISITION_SPEND_REPOSITORY,
  type AcquisitionSpendInput,
  type AcquisitionSpendLine,
  type AcquisitionSpendMonth,
  type AcquisitionSpendRepository,
  type AcquisitionSpendTarget,
} from '../domain/acquisition-spend';

/** Lo invertido cada mes en cada fuente de captación (DX-557). */
@Injectable()
export class AcquisitionSpendsUseCases {
  constructor(
    @Inject(ACQUISITION_SPEND_REPOSITORY)
    private readonly repo: AcquisitionSpendRepository,
    @Inject(CURRENCY_WHITELIST)
    private readonly currencies: CurrencyWhitelist,
  ) {}

  /**
   * El mes y la sede pedidos. Lo de «toda la clínica» es de quien ve todas
   * las sedes; una sede ajena o no permitida, el MISMO 403.
   */
  private async target(
    input: AcquisitionSpendInput,
  ): Promise<AcquisitionSpendTarget> {
    const day = `${input.month}-01`;
    if (!checkPeriodDays(day, day).ok) {
      throw new BadRequestException(ACQUISITION_SPEND_MESSAGES.month);
    }
    const locationId = input.locationId ?? null;
    const allowed =
      locationId === null
        ? input.allowedLocationIds === 'ALL'
        : isLocationAllowed(input.allowedLocationIds, locationId) &&
          (await this.repo.locationInClinic(locationId));
    if (!allowed) throw locationNotAllowed();
    return { month: input.month, locationId };
  }

  async read(input: AcquisitionSpendInput): Promise<AcquisitionSpendMonth> {
    return this.repo.read(await this.target(input));
  }

  async save(
    input: AcquisitionSpendInput & { items: readonly AcquisitionSpendLine[] },
    audit: AuditRequestContext,
  ): Promise<AcquisitionSpendMonth> {
    const target = await this.target(input);
    const { items } = input;
    if (new Set(items.map((i) => i.sourceId)).size !== items.length) {
      throw new BadRequestException(ACQUISITION_SPEND_MESSAGES.repeated);
    }
    for (const code of new Set(items.map((i) => i.currency))) {
      if (!(await this.currencies.has(code))) {
        throw new BadRequestException(ACQUISITION_SPEND_MESSAGES.currency);
      }
    }
    if (!(await this.repo.save(target, items, audit))) {
      throw new BadRequestException(ACQUISITION_SPEND_MESSAGES.source);
    }
    return this.repo.read(target);
  }
}
