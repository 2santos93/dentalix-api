import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { EXCHANGE_RATE_PROVIDER } from './domain/ports/exchange-rate-provider.port';
import { OpenExchangeRatesProvider } from './infrastructure/providers/open-exchange-rates.provider';
import { EXCHANGE_RATE_REPOSITORY } from './domain/ports/exchange-rate-repository.port';
import { PrismaExchangeRateRepository } from './infrastructure/repositories/prisma-exchange-rate.repository';
import { GetRatesForDateUseCase } from './application/use-cases/get-rates-for-date.use-case';
import { ConvertAmountUseCase } from './application/use-cases/convert-amount.use-case';
import { ExchangeController } from './presentation/exchange.controller';
import { TokenService } from '../../shared/crypto/token.service';
import { JobsModule } from '../jobs/jobs.module';
import { ExchangePrefetchJobs } from './application/jobs/exchange-prefetch.jobs';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { CLINIC_EXCHANGE_SETTINGS_REPOSITORY } from './domain/ports/clinic-exchange-settings-repository.port';
import { MANUAL_EXCHANGE_RATE_REPOSITORY } from './domain/ports/manual-exchange-rate-repository.port';
import { PrismaClinicExchangeSettingsRepository } from './infrastructure/repositories/prisma-clinic-exchange-settings.repository';
import { PrismaManualExchangeRateRepository } from './infrastructure/repositories/prisma-manual-exchange-rate.repository';
import {
  GetExchangeRateSettingsUseCase,
  UpdateExchangeRateSettingsUseCase,
} from './application/use-cases/exchange-rate-settings.use-cases';
import {
  CorrectManualExchangeRateUseCase,
  ListManualExchangeRatesUseCase,
  EXCHANGE_RATE_CLOCK,
  RegisterManualExchangeRateUseCase,
} from './application/use-cases/manual-exchange-rates.use-cases';
import { ExchangeSettingsController } from './presentation/exchange-settings.controller';
import { ClinicCurrencyTextsController } from './presentation/clinic-currency-texts.controller';
import {
  GetClinicCurrencyTextsUseCase,
  UpdateClinicCurrencyTextsUseCase,
} from './application/use-cases/clinic-currency-texts.use-cases';
import { CLINIC_CURRENCY_TEXTS_REPOSITORY } from './domain/ports/clinic-currency-texts-repository.port';
import { PrismaClinicCurrencyTextsRepository } from './infrastructure/repositories/prisma-clinic-currency-texts.repository';
import { ExchangeSourceChangeHooks } from './application/exchange-source-change-hooks';
import { CLINIC_CURRENCIES_REPOSITORY } from './domain/ports/clinic-currencies-repository.port';
import { PrismaClinicCurrenciesRepository } from './infrastructure/repositories/prisma-clinic-currencies.repository';
import { AcceptedCurrenciesGate } from './application/accepted-currencies-gate';
import { GetExchangeHeaderUseCase } from './application/use-cases/get-exchange-header.use-case';
import { ExchangeHeaderController } from './presentation/exchange-header.controller';
import { ConfigService } from '@nestjs/config';
import {
  loadProviderRatesLimits,
  PROVIDER_RATES_LIMITS,
  ProviderRatesGate,
} from './application/provider-rates-gate';
import { PROVIDER_RATES_BUDGET } from './application/provider-rates-budget';
import { ProviderRatesCallerScope } from './application/provider-rates-caller-scope';
import { PrismaProviderRatesBudget } from './infrastructure/repositories/prisma-provider-rates-budget';
import { BCV_RATE_PROVIDER } from './domain/ports/bcv-rate-provider.port';
import { BCV_RATE_REPOSITORY } from './domain/ports/bcv-rate-repository.port';
import { BcvOfficialRateProvider } from './infrastructure/providers/bcv-rate.provider';
import { PrismaBcvRateRepository } from './infrastructure/repositories/prisma-bcv-rate.repository';
import { RefreshBcvRateUseCase } from './application/use-cases/refresh-bcv-rate.use-case';
import { BcvRateJobs } from './application/jobs/bcv-rate.jobs';
import { RefreshExchangeRateUseCase } from './application/use-cases/refresh-exchange-rate.use-case';
import { EXCHANGE_REFRESH_COOLDOWN } from './domain/ports/exchange-refresh-cooldown.port';
import { PrismaExchangeRefreshCooldown } from './infrastructure/repositories/prisma-exchange-refresh-cooldown';
import { ExchangeRefreshController } from './presentation/exchange-refresh.controller';

// ConfigModule (ConfigService, used by OpenExchangeRatesProvider) and
// PrismaModule (PrismaService, used by PrismaExchangeRateRepository) are both
// @Global/isGlobal in this app (see config.module.ts / prisma.module.ts), so
// — same as PatientsModule/StaffModule — they don't need to be imported here.
@Module({
  // JwtAuthModule mirrors PatientsModule/StaffModule: JwtAuthGuard
  // depends on TokenService, which depends on JwtService — must be available
  // here since the guard is applied on this module's controller.
  // JobsModule: precarga diaria de los tipos de cambio (DX-085).
  imports: [JwtAuthModule, JobsModule],
  // DX-374: fuente de la tasa de la clínica y tasas manuales (solo ADMIN).
  // DX-517: texto propio de cada moneda (solo ADMIN).
  controllers: [
    ExchangeController,
    ExchangeSettingsController,
    ClinicCurrencyTextsController,
    // DX-584: la tasa del menú (cualquier miembro).
    ExchangeHeaderController,
    // DX-586: «Actualizar tasa» (quien cobra).
    ExchangeRefreshController,
  ],
  providers: [
    // GetRatesForDateUseCase must be registered explicitly as a provider (not
    // only implicitly constructed): ConvertAmountUseCase injects it directly
    // (Task 2 note), and the controller also injects it for GET /exchange/rates.
    GetRatesForDateUseCase,
    ConvertAmountUseCase,
    TokenService,
    TenantContextInterceptor,
    ExchangePrefetchJobs,
    GetExchangeRateSettingsUseCase,
    UpdateExchangeRateSettingsUseCase,
    ListManualExchangeRatesUseCase,
    RegisterManualExchangeRateUseCase,
    CorrectManualExchangeRateUseCase,
    ExchangeSourceChangeHooks,
    GetClinicCurrencyTextsUseCase,
    UpdateClinicCurrencyTextsUseCase,
    {
      provide: CLINIC_CURRENCY_TEXTS_REPOSITORY,
      useClass: PrismaClinicCurrencyTextsRepository,
    },
    // DX-584: monedas de la clínica, el control del cobro y la tasa del menú.
    {
      provide: CLINIC_CURRENCIES_REPOSITORY,
      useClass: PrismaClinicCurrenciesRepository,
    },
    AcceptedCurrenciesGate,
    GetExchangeHeaderUseCase,
    { provide: EXCHANGE_RATE_CLOCK, useValue: () => new Date() },
    // SEC-054: caché negativa, single-flight y presupuestos de las llamadas
    // al proveedor (una instancia por proceso: compartida por todas las
    // clínicas). Un test cambia los topes con overrideProvider.
    ProviderRatesGate,
    // SEC-058: los contadores del presupuesto, en la BD (los de todas las
    // réplicas), y el ámbito del barrido de reintentos (su cupo reservado).
    { provide: PROVIDER_RATES_BUDGET, useClass: PrismaProviderRatesBudget },
    ProviderRatesCallerScope,
    {
      provide: PROVIDER_RATES_LIMITS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        loadProviderRatesLimits((key) => config.get<string>(key)),
    },
    {
      provide: CLINIC_EXCHANGE_SETTINGS_REPOSITORY,
      useClass: PrismaClinicExchangeSettingsRepository,
    },
    {
      provide: MANUAL_EXCHANGE_RATE_REPOSITORY,
      useClass: PrismaManualExchangeRateRepository,
    },
    {
      provide: EXCHANGE_RATE_PROVIDER,
      useClass: OpenExchangeRatesProvider,
    },
    {
      provide: EXCHANGE_RATE_REPOSITORY,
      useClass: PrismaExchangeRateRepository,
    },
    // DX-585: la tasa oficial del BCV (fuente BCV): su consulta, su tabla y
    // el trabajo programado que la guarda.
    { provide: BCV_RATE_PROVIDER, useClass: BcvOfficialRateProvider },
    { provide: BCV_RATE_REPOSITORY, useClass: PrismaBcvRateRepository },
    RefreshBcvRateUseCase,
    // DX-586: «Actualizar tasa», una vez cada 5 min por clínica.
    RefreshExchangeRateUseCase,
    {
      provide: EXCHANGE_REFRESH_COOLDOWN,
      useClass: PrismaExchangeRefreshCooldown,
    },
    BcvRateJobs,
  ],
  // Exported so other modules (PaymentsModule -> RecordPayment/GetPlanBalance/
  // GetPaymentsTotals) can inject ConvertAmountUseCase to convert each
  // payment at its own paidAt date without duplicating the exchange
  // lookup/conversion logic.
  // DX-375: ExchangeSourceChangeHooks, para que los pagos congelen la tasa
  // de sus abonos pendientes antes de un cambio de fuente.
  // SEC-058: ProviderRatesCallerScope, para que el barrido de pagos gaste de
  // su cupo reservado.
  // DX-513-bis: GetExchangeRateSettingsUseCase, para que el alta de ítems
  // sepa la fuente de la tasa (el día de la del proveedor es el UTC).
  exports: [
    ConvertAmountUseCase,
    // DX-569: las tasas ya guardadas del día (el enlace de pago público).
    GetRatesForDateUseCase,
    ExchangeSourceChangeHooks,
    ProviderRatesCallerScope,
    GetExchangeRateSettingsUseCase,
    // DX-584: el alta de abonos solo admite las monedas de la clínica.
    AcceptedCurrenciesGate,
  ],
})
export class ExchangeModule {}
