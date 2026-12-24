import { Inject, Injectable } from '@nestjs/common';
import { AgreementKind } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { resolveLocationTimeZones } from '../../../../shared/locations/location-time-zone';
import { civilDateIn } from '../../../../shared/time/civil-day';
import {
  DENTAL_CATALOG_REPOSITORY,
  type DentalCatalogRepository,
} from '../../../dental-catalog/domain/ports/dental-catalog-repository.port';
import {
  PRICE_LIST_REPOSITORY,
  type PriceListRepository,
} from '../../../price-lists/domain/ports/price-list-repository.port';
import {
  AGREEMENT_REPOSITORY,
  type AgreementRepository,
} from '../../../agreements/domain/ports/agreement-repository.port';
import type { Agreement } from '../../../agreements/domain/entities/agreement.entity';
import {
  PATIENT_AGREEMENT_REPOSITORY,
  type PatientAgreementRepository,
} from '../../../patient-agreements/domain/ports/patient-agreement-repository.port';
import {
  MEMBERSHIP_REPOSITORY,
  type MembershipRepository,
} from '../../../memberships';
import type {
  PricingOptions,
  PricingSource,
} from '../../domain/ports/pricing-source.port';
import type { PricingContext } from '../../domain/pricing/resolve-item-price';
import { clinicCatalogCurrency } from '../../domain/pricing/catalog-currency';
import {
  TREATMENT_PLAN_CLOCK,
  type PlanClock,
} from '../../application/plan-clock';
import {
  CURRENCY_DIGITS_CATALOG,
  type CurrencyDigitsCatalog,
} from '../../../../shared/money/currency-digits';

/**
 * `PricingSource` sobre los repositorios de catálogo, listas, convenios y
 * asignaciones (DX-105), cada uno bajo su `runWithTenant` (RLS). No re-implementa
 * sus consultas: las compone. La sede y «hoy» salen de una transacción propia
 * con `writeLocationId` (un miembro restringido sin sede activa: 403, igual que
 * al sellar el descuento).
 */
@Injectable()
export class PrismaPricingSource implements PricingSource {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    @Inject(DENTAL_CATALOG_REPOSITORY)
    private readonly catalog: DentalCatalogRepository,
    @Inject(PRICE_LIST_REPOSITORY)
    private readonly priceLists: PriceListRepository,
    @Inject(AGREEMENT_REPOSITORY)
    private readonly agreements: AgreementRepository,
    @Inject(PATIENT_AGREEMENT_REPOSITORY)
    private readonly assignments: PatientAgreementRepository,
    @Inject(TREATMENT_PLAN_CLOCK)
    private readonly now: PlanClock,
    @Inject(CURRENCY_DIGITS_CATALOG)
    private readonly currencyDigits: CurrencyDigitsCatalog,
    @Inject(MEMBERSHIP_REPOSITORY)
    private readonly memberships: Pick<MembershipRepository, 'pricingFor'>,
  ) {}

  async contextFor(
    patientId: string,
    catalogItemId: string,
    planCurrency: string,
    options: PricingOptions = {},
  ): Promise<PricingContext | null> {
    const catalogItem = await this.catalog.findById(catalogItemId);
    if (!catalogItem) return null;

    const { locationId, today, catalogCurrency } =
      await this.writeLocationAndToday();
    const assignment = await this.assignments.currentLiveByPatient(patientId);
    // `findLiveById` no devuelve retirados: un convenio retirado no aplica.
    const agreement = assignment
      ? await this.agreements.findLiveById(assignment.agreementId)
      : null;
    const digits = await this.currencyDigits.table([planCurrency]);
    const membership = await this.memberships.pricingFor(
      patientId,
      catalogItemId,
    );

    return {
      catalogItem: {
        defaultPrice: catalogItem.defaultPrice,
        category: catalogItem.category,
        allowDiscount: catalogItem.allowDiscount,
      },
      planCurrency,
      planRoundingDigits: digits.roundingDigits(planCurrency),
      catalogCurrency,
      today,
      locationId,
      agreement:
        agreement && assignment
          ? {
              id: agreement.id,
              name: agreement.name,
              kind: agreement.kind,
              percent: agreement.percent,
              percentByCategory: agreement.percentByCategory,
              priceListId: agreement.priceList?.id ?? null,
              locationId: agreement.locationId,
              active: agreement.active,
              validFrom: agreement.validFrom,
              validTo: agreement.validTo,
              assignmentValidFrom: assignment.validFrom,
              assignmentValidTo: assignment.validTo,
            }
          : null,
      agreementListPrice: await this.agreementListPrice(
        agreement,
        catalogItemId,
      ),
      locationList: await this.locationList(locationId, catalogItemId),
      membership:
        membership && !options.membershipBenefit
          ? { ...membership, benefitRemaining: 0 }
          : membership,
    };
  }

  /**
   * Sede de escritura del request, su día civil de hoy (R8) y la moneda del
   * catálogo: la que fijó la clínica (DX-502-bis) o, sin ella, la común de
   * TODAS las sedes activas de la clínica (DX-502; la RLS es por clínica), no
   * solo las del miembro.
   */
  private writeLocationAndToday(): Promise<{
    locationId: string;
    today: string;
    catalogCurrency: string | null;
  }> {
    const tenantId = this.tenantContext.getTenantId();
    if (!tenantId) throw new Error('No tenant in context');
    return this.prisma.runWithTenant(async (tx) => {
      const locationId = await this.tenantContext.writeLocationId(tx);
      const zoneOf = await resolveLocationTimeZones(tx, tenantId, [locationId]);
      const active = await tx.location.findMany({
        where: { tenantId, isActive: true, deletedAt: null },
        select: { currency: true },
      });
      // `tenants` es global (sin RLS): por el id del contexto.
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { catalogCurrency: true },
      });
      return {
        locationId,
        today: civilDateIn(this.now(), zoneOf(locationId)),
        catalogCurrency: clinicCatalogCurrency(tenant.catalogCurrency, active),
      };
    });
  }

  /**
   * Precio del ítem en la lista de un convenio `PRICE_LIST`, con la moneda y el
   * estado de la lista. `priceFor` no mira si la lista está retirada: solo se
   * le pregunta por una lista que `findById` aún devuelve (viva).
   */
  private async agreementListPrice(
    agreement: Agreement | null,
    catalogItemId: string,
  ): Promise<PricingContext['agreementListPrice']> {
    if (agreement?.kind !== AgreementKind.PRICE_LIST || !agreement.priceList) {
      return null;
    }
    const list = await this.priceLists.findById(agreement.priceList.id);
    if (!list) return null;
    const price = await this.priceLists.priceFor(list.id, catalogItemId);
    return price === null
      ? null
      : { price, currency: list.currency, active: list.active };
  }

  /** Lista activa y viva de la sede, con el precio del ítem o `null`. */
  private async locationList(
    locationId: string,
    catalogItemId: string,
  ): Promise<PricingContext['locationList']> {
    const list = await this.priceLists.activeListForLocation(locationId);
    if (!list) return null;
    return {
      currency: list.currency,
      price: await this.priceLists.priceFor(list.id, catalogItemId),
    };
  }
}
