import { MessageTemplatesModule } from '../message-templates/message-templates.module';
import { Module } from '@nestjs/common';
import { ProviderScheduleModule } from '../provider-schedule/provider-schedule.module';
import { ConfigService } from '@nestjs/config';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { AppointmentsModule } from '../appointments/appointments.module';
import { AppointmentTypesModule } from '../appointment-types/appointment-types.module';
import { LocationsModule } from '../locations/locations.module';
import { PatientsModule } from '../patients/patients.module';
import { StaffModule } from '../staff/staff.module';
import { WaitlistController } from './presentation/waitlist.controller';
import { PublicSlotOffersController } from './presentation/public-slot-offers.controller';
import { PublicTenantContextInterceptor } from '../../shared/tenancy/public-tenant-context.interceptor';
import { EmailModule } from '../notifications/email/email.module';
import { JobsModule } from '../jobs/jobs.module';
import { ExpireSlotOffers } from './application/expire-slot-offers';
import { WaitlistJobs } from './application/waitlist-jobs';
import { LocationScheduleModule } from '../location-schedule/location-schedule.module';
import { ScheduleBlocksModule } from '../schedule-blocks/schedule-blocks.module';
import { CreateLinkOfferUseCase } from './application/use-cases/link-offers.use-cases';
import {
  AcceptSlotOfferUseCase,
  DeclineSlotOfferUseCase,
  GetPublicSlotOfferUseCase,
} from './application/use-cases/public-slot-offers.use-cases';
import {
  OutboxSlotOfferEmailSender,
  SLOT_OFFER_EMAIL_SENDER,
} from './application/slot-offer-email';
import { SLOT_OFFER_REPOSITORY } from './domain/ports/slot-offer-repository.port';
import { PrismaSlotOfferRepository } from './infrastructure/repositories/prisma-slot-offer.repository';
import {
  LINK_OFFER_CONFIG,
  loadLinkOfferConfig,
} from './domain/slot-offer-link';
import { OpeningCandidatesController } from './presentation/opening-candidates.controller';
import { SlotOfferSettingsController } from './presentation/slot-offer-settings.controller';
import {
  GetSlotOfferSettingsUseCase,
  UpdateSlotOfferSettingsUseCase,
} from './application/use-cases/slot-offer-settings.use-cases';
import { SLOT_OFFER_SETTINGS_REPOSITORY } from './domain/ports/slot-offer-settings-repository.port';
import { PrismaSlotOfferSettingsRepository } from './infrastructure/repositories/prisma-slot-offer-settings.repository';
import {
  CreateWaitlistOfferUseCase,
  ListOpeningCandidatesUseCase,
  OPENING_CLOCK,
  RecordWaitlistOfferOutcomeUseCase,
} from './application/use-cases/opening-candidates.use-cases';
import { OPENING_CANDIDATES_REPOSITORY } from './domain/ports/opening-candidates-repository.port';
import { PrismaOpeningCandidatesRepository } from './infrastructure/repositories/prisma-opening-candidates.repository';
import {
  WAITLIST_OFFER_CONFIG,
  loadWaitlistOfferConfig,
} from './domain/waitlist-offer-rules';
import {
  CreateWaitlistEntryUseCase,
  DismissWaitlistEntryUseCase,
  ListWaitlistUseCase,
  ScheduleFromWaitlistUseCase,
} from './application/use-cases/waitlist.use-cases';
import { WAITLIST_REPOSITORY } from './domain/ports/waitlist-repository.port';
import { PrismaWaitlistRepository } from './infrastructure/repositories/prisma-waitlist.repository';

/**
 * «Pendientes por agendar» (DX-122). Agendar desde una entrada reutiliza
 * CreateAppointmentUseCase (todas las reglas de una cita nueva); el alta
 * automática al cancelar vive en la transacción de la cita
 * (`waitlist-transitions.ts`), así que AppointmentsModule no depende de este.
 * DX-210: también «Ocupar este hueco» (candidatos de un hueco libre y las
 * ofertas que se les hacen).
 */
@Module({
  imports: [
    JwtAuthModule,
    AppointmentsModule,
    AppointmentTypesModule,
    LocationsModule,
    PatientsModule,
    StaffModule,
    // DX-233: horario de cada profesional por sede.
    ProviderScheduleModule,
    // DX-435: email de la oferta con enlace (outbox, DX-088) y reglas de
    // agenda al aceptar desde el enlace (horario de la sede y bloqueos).
    EmailModule,
    // DX-435: barrido de ofertas con enlace caducadas.
    JobsModule,
    LocationScheduleModule,
    ScheduleBlocksModule,
    // DX-565: el texto de la clínica para el wa.me de la oferta con enlace.
    MessageTemplatesModule,
  ],
  controllers: [
    WaitlistController,
    OpeningCandidatesController,
    PublicSlotOffersController,
    SlotOfferSettingsController,
  ],
  providers: [
    ListWaitlistUseCase,
    CreateWaitlistEntryUseCase,
    DismissWaitlistEntryUseCase,
    ScheduleFromWaitlistUseCase,
    TokenService,
    TenantContextInterceptor,
    { provide: WAITLIST_REPOSITORY, useClass: PrismaWaitlistRepository },
    // DX-210: «Ocupar este hueco» (candidatos y ofertas).
    ListOpeningCandidatesUseCase,
    CreateWaitlistOfferUseCase,
    RecordWaitlistOfferOutcomeUseCase,
    {
      provide: OPENING_CANDIDATES_REPOSITORY,
      useClass: PrismaOpeningCandidatesRepository,
    },
    // Tope de ofertas por paciente y día (WAITLIST_OFFERS_PER_PATIENT_PER_DAY,
    // 2 por defecto). Un valor inválido hace fallar el arranque.
    {
      provide: WAITLIST_OFFER_CONFIG,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        loadWaitlistOfferConfig((key) => config.get<string>(key)),
    },
    { provide: OPENING_CLOCK, useValue: () => new Date() },
    // DX-435: oferta de hueco por enlace (el primero que acepta se lo queda).
    PublicTenantContextInterceptor,
    CreateLinkOfferUseCase,
    GetPublicSlotOfferUseCase,
    AcceptSlotOfferUseCase,
    DeclineSlotOfferUseCase,
    ExpireSlotOffers,
    WaitlistJobs,
    { provide: SLOT_OFFER_REPOSITORY, useClass: PrismaSlotOfferRepository },
    { provide: SLOT_OFFER_EMAIL_SENDER, useClass: OutboxSlotOfferEmailSender },
    // DX-448: caducidad anticipada y antelación mínima de cada clínica
    // (Ajustes › Agenda › Ofertas de hueco).
    GetSlotOfferSettingsUseCase,
    UpdateSlotOfferSettingsUseCase,
    {
      provide: SLOT_OFFER_SETTINGS_REPOSITORY,
      useClass: PrismaSlotOfferSettingsRepository,
    },
    // Minutos antes del hueco en que caduca el enlace por defecto
    // (WAITLIST_LINK_OFFER_EXPIRY_LEAD_MINUTES, 0 = al empezar). Desde DX-448
    // solo rige en las clínicas que no eligieron la suya.
    {
      provide: LINK_OFFER_CONFIG,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        loadLinkOfferConfig((key) => config.get<string>(key)),
    },
  ],
  // DX-503: «Mi día» cuenta la lista de espera con el mismo caso de uso.
  exports: [ListWaitlistUseCase],
})
export class WaitlistModule {}
