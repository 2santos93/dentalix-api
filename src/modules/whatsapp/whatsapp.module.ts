import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { TokenService } from '../../shared/crypto/token.service';
import { JobsModule } from '../jobs/jobs.module';
import { AppointmentConfirmationsModule } from '../appointment-confirmations/appointment-confirmations.module';
import { AppointmentsModule } from '../appointments/appointments.module';
import { OnlineBookingModule } from '../online-booking/online-booking.module';
import { RemindersModule } from '../reminders/reminders.module';
import { MESSAGING_PROVIDER } from './domain/messaging-provider.port';
import { WHATSAPP_REPOSITORY } from './domain/ports/whatsapp-repository.port';
import { PrismaWhatsappRepository } from './infrastructure/prisma-whatsapp.repository';
import { whatsappCipherProvider } from './infrastructure/whatsapp-cipher';
import {
  WHATSAPP_CONFIG,
  loadWhatsappConfig,
  type WhatsappConfig,
} from './infrastructure/whatsapp-config';
import { MetaCloudApiProvider } from './infrastructure/meta-cloud-api.provider';
import { FakeMessagingProvider } from './infrastructure/fake-messaging.provider';
import { WHATSAPP_ASSISTANT_REPOSITORY } from './domain/ports/whatsapp-assistant-repository.port';
import { PrismaWhatsappAssistantRepository } from './infrastructure/prisma-whatsapp-assistant.repository';
import { AssistantBooking } from './application/assistant-booking';
import { AssistantReschedule } from './application/assistant-reschedule';
import { AnswerWhatsappAssistantUseCase } from './application/answer-whatsapp-assistant.use-case';
import { WhatsappAssistantSettingsUseCases } from './application/whatsapp-assistant-settings.use-cases';
import { WhatsappAssistantSettingsController } from './presentation/whatsapp-assistant-settings.controller';
import { WhatsappClock } from './application/whatsapp-clock';
import { PlanWhatsappReminders } from './application/plan-whatsapp-reminders';
import { SendWhatsappReminder } from './application/send-whatsapp-reminder';
import { WhatsappJobs } from './application/whatsapp-jobs';
import { HandleWhatsappWebhookUseCase } from './application/handle-whatsapp-webhook.use-case';
import { WhatsappSettingsUseCases } from './application/whatsapp-settings.use-cases';
import { WhatsappSettingsController } from './presentation/whatsapp-settings.controller';
import { PublicWhatsappWebhookController } from './presentation/public-whatsapp-webhook.controller';
import { WhatsappReplyController } from './presentation/whatsapp-reply.controller';
import { ResolveWhatsappReplyUseCase } from './application/resolve-whatsapp-reply.use-case';
import { GetWhatsappReplyContactUseCase } from './application/get-whatsapp-reply-contact.use-case';

/**
 * DX-126: recordatorios automáticos de cita por WhatsApp Business, con
 * botones Confirmar, Cancelar y Llamarme. Reutiliza la cola y el cron de
 * DX-085, el registro de salientes (outbound_messages, que hace de cola de
 * WhatsApp), el enlace de confirmación de DX-005 (los botones lo responden),
 * la baja por mensaje de DX-128 y la auditoría de DX-009 (origen WHATSAPP).
 *
 * DX-575: con el asistente encendido en una sede, lo que el paciente escribe
 * fuera de un recordatorio lo contesta un menú fijo (sin IA).
 *
 * El proveedor va detrás del puerto MessagingProvider: hoy la Cloud API de
 * Meta (`WHATSAPP_TRANSPORT=meta`) o, en desarrollo y tests, el adaptador
 * falso (`console`/`file`). Sin canal configurado en la clínica no sale nada
 * y todo sigue como antes (email o wa.me manual).
 */
@Module({
  imports: [
    JwtAuthModule,
    JobsModule,
    AppointmentConfirmationsModule,
    // DX-128: la baja por mensaje («BAJA»).
    RemindersModule,
    // DX-575: horas libres y cambio de la cita desde el asistente.
    AppointmentsModule,
    OnlineBookingModule,
  ],
  controllers: [
    WhatsappSettingsController,
    WhatsappAssistantSettingsController,
    PublicWhatsappWebhookController,
    WhatsappReplyController,
  ],
  providers: [
    {
      provide: WHATSAPP_CONFIG,
      inject: [ConfigService],
      useFactory: (config: ConfigService): WhatsappConfig =>
        loadWhatsappConfig((key) => config.get<string>(key)),
    },
    {
      provide: MESSAGING_PROVIDER,
      inject: [WHATSAPP_CONFIG],
      useFactory: (config: WhatsappConfig) =>
        config.transport === 'meta'
          ? new MetaCloudApiProvider(
              config.graphBaseUrl,
              config.requestTimeoutMs,
            )
          : new FakeMessagingProvider(config.transport, config.fileDir),
    },
    whatsappCipherProvider,
    { provide: WHATSAPP_REPOSITORY, useClass: PrismaWhatsappRepository },
    {
      provide: WHATSAPP_ASSISTANT_REPOSITORY,
      useClass: PrismaWhatsappAssistantRepository,
    },
    WhatsappClock,
    AssistantReschedule,
    AssistantBooking,
    AnswerWhatsappAssistantUseCase,
    WhatsappAssistantSettingsUseCases,
    PlanWhatsappReminders,
    SendWhatsappReminder,
    WhatsappJobs,
    HandleWhatsappWebhookUseCase,
    WhatsappSettingsUseCases,
    ResolveWhatsappReplyUseCase,
    GetWhatsappReplyContactUseCase,
    TenantContextInterceptor,
    TokenService,
  ],
})
export class WhatsappModule {}
