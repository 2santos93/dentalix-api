import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { DentalCatalogController } from './presentation/dental-catalog.controller';
import { CatalogPriceChangesController } from './presentation/catalog-price-changes.controller';
import {
  ApplyCatalogPriceChangeUseCase,
  GetCatalogPriceHistoryUseCase,
  PreviewCatalogPriceChangeUseCase,
} from './application/use-cases/catalog-price-change.use-cases';
import { CATALOG_PRICE_CHANGE_REPOSITORY } from './domain/ports/catalog-price-change-repository.port';
import { PrismaCatalogPriceChangeRepository } from './infrastructure/repositories/prisma-catalog-price-change.repository';
import { CreateCatalogItemUseCase } from './application/use-cases/create-catalog-item.use-case';
import { ListCatalogItemsUseCase } from './application/use-cases/list-catalog-items.use-case';
import { ListCatalogDirectoryUseCase } from './application/use-cases/list-catalog-directory.use-case';
import { UpdateCatalogItemUseCase } from './application/use-cases/update-catalog-item.use-case';
import { DENTAL_CATALOG_REPOSITORY } from './domain/ports/dental-catalog-repository.port';
import { CATALOG_CURRENCY_READER } from './domain/ports/catalog-currency-reader.port';
import { PrismaCatalogCurrencyReader } from './infrastructure/prisma-catalog-currency-reader';
import { CATALOG_NOTE_TEMPLATE_READER } from './domain/ports/catalog-note-template-reader.port';
import { PrismaCatalogNoteTemplateReader } from './infrastructure/prisma-catalog-note-template-reader';
import { CATALOG_PATIENT_LANGUAGES_READER } from './domain/ports/catalog-patient-languages-reader.port';
import { PrismaCatalogPatientLanguagesReader } from './infrastructure/prisma-catalog-patient-languages-reader';
import { PrismaDentalCatalogRepository } from './infrastructure/repositories/prisma-dental-catalog.repository';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';

@Module({
  // JwtAuthModule mirrors PatientsModule: JwtAuthGuard depends on
  // TokenService, which depends on JwtService — must be available here since
  // the guard is applied on this module's controller.
  imports: [JwtAuthModule],
  controllers: [DentalCatalogController, CatalogPriceChangesController],
  providers: [
    CreateCatalogItemUseCase,
    ListCatalogItemsUseCase,
    ListCatalogDirectoryUseCase,
    UpdateCatalogItemUseCase,
    // DX-205: «Actualizar precios» en bloque e historial de precios.
    PreviewCatalogPriceChangeUseCase,
    ApplyCatalogPriceChangeUseCase,
    GetCatalogPriceHistoryUseCase,
    {
      provide: CATALOG_PRICE_CHANGE_REPOSITORY,
      useClass: PrismaCatalogPriceChangeRepository,
    },
    // TenantContextInterceptor only depends on the @Global TenantContextService;
    // listing it here makes it resolvable for @UseInterceptors on DentalCatalogController.
    TenantContextInterceptor,
    {
      provide: DENTAL_CATALOG_REPOSITORY,
      useClass: PrismaDentalCatalogRepository,
    },
    {
      provide: CATALOG_CURRENCY_READER,
      useClass: PrismaCatalogCurrencyReader,
    },
    {
      provide: CATALOG_NOTE_TEMPLATE_READER,
      useClass: PrismaCatalogNoteTemplateReader,
    },
    // DX-560: idiomas de los pacientes para validar la descripción.
    {
      provide: CATALOG_PATIENT_LANGUAGES_READER,
      useClass: PrismaCatalogPatientLanguagesReader,
    },
  ],
  // Exported so other modules (TreatmentPlansModule ->
  // AddTreatmentPlanItemUseCase) can inject DENTAL_CATALOG_REPOSITORY to
  // validate `catalogItemId` / resolve `defaultPrice` without duplicating the
  // catalog repository.
  // CATALOG_CURRENCY_READER (DX-579): la moneda del precio de un producto.
  exports: [DENTAL_CATALOG_REPOSITORY, CATALOG_CURRENCY_READER],
})
export class DentalCatalogModule {}
