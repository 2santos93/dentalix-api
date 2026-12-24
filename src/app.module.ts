import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ErrorReportingShutdown } from './shared/observability/error-reporting/error-reporting-shutdown';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { HealthController } from './health/health.controller';
import { ShutdownState } from './shared/lifecycle/shutdown-state';
import { ConfigModule } from './config/config.module';
import { PrismaModule } from './shared/prisma/prisma.module';
import { MoneyModule } from './shared/money/money.module';
import { TenantContextModule } from './shared/tenancy/tenant-context.module';
import { AuthModule } from './modules/auth/auth.module';
import { MeModule } from './modules/me/me.module';
import { PatientsModule } from './modules/patients/patients.module';
import { CallerLookupModule } from './modules/caller-lookup/caller-lookup.module';
import { DentalCatalogModule } from './modules/dental-catalog/dental-catalog.module';
import { MedicalHistoryModule } from './modules/medical-history/medical-history.module';
import { ClinicalEntriesModule } from './modules/clinical-entries/clinical-entries.module';
import { AnesthesiaModule } from './modules/anesthesia/anesthesia.module';
import { SedationModule } from './modules/sedation/sedation.module';
import { ClinicalNoteTemplatesModule } from './modules/clinical-note-templates/clinical-note-templates.module';
import { TreatmentPlanTemplatesModule } from './modules/treatment-plan-templates/treatment-plan-templates.module';
import { OdontogramModule } from './modules/odontogram/odontogram.module';
import { AppointmentsModule } from './modules/appointments/appointments.module';
import { AppointmentTypesModule } from './modules/appointment-types/appointment-types.module';
import { ChairsModule } from './modules/chairs/chairs.module';
import { EquipmentModule } from './modules/equipment/equipment.module';
import { PaymentMethodsModule } from './modules/payment-methods/payment-methods.module';
import { PayersModule } from './modules/payers/payers.module';
import { PriceListsModule } from './modules/price-lists/price-lists.module';
import { AgreementsModule } from './modules/agreements/agreements.module';
import { PatientCoveragesModule } from './modules/patient-coverages/patient-coverages.module';
import { PatientAgreementsModule } from './modules/patient-agreements/patient-agreements.module';
import { PatientMergeModule } from './modules/patient-merge/patient-merge.module';
import { ScheduleBlocksModule } from './modules/schedule-blocks/schedule-blocks.module';
import { WaitlistModule } from './modules/waitlist/waitlist.module';
import { OnlineBookingModule } from './modules/online-booking/online-booking.module';
import { AppointmentConfirmationsModule } from './modules/appointment-confirmations/appointment-confirmations.module';
import { TreatmentPlansModule } from './modules/treatment-plans/treatment-plans.module';
import { StaffModule } from './modules/staff/staff.module';
import { InvitationsModule } from './modules/invitations/invitations.module';
import { DomainsModule } from './modules/domains/domains.module';
import { PublicBrandingModule } from './modules/public-branding/public-branding.module';
import { ExchangeModule } from './modules/exchange/exchange.module';
import { ClinicSettingsModule } from './modules/clinic-settings/clinic-settings.module';
import { FinancialLockModule } from './modules/financial-lock/financial-lock.module';
import { ReferenceModule } from './modules/reference/reference.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { PaymentPlansModule } from './modules/payment-plans/payment-plans.module';
import { AccountStatementModule } from './modules/account-statement/account-statement.module';
import { ReceivablesModule } from './modules/receivables/receivables.module';
import { DiscountsModule } from './modules/discounts/discounts.module';
import { PatientCreditModule } from './modules/patient-credit/patient-credit.module';
import { ReportsModule } from './modules/reports/reports.module';
import { ClosingQueueModule } from './modules/closing-queue/closing-queue.module';
import { ContingencyAgendaModule } from './modules/contingency-agenda/contingency-agenda.module';
import { WeeklyDigestModule } from './modules/weekly-digest/weekly-digest.module';
import { MessageTemplatesModule } from './modules/message-templates/message-templates.module';
import { BankReconciliationModule } from './modules/bank-reconciliation/bank-reconciliation.module';
import { PublicApiModule } from './modules/public-api/public-api.module';
import { WaitingRoomModule } from './modules/waiting-room/waiting-room.module';
import { SelfCheckInModule } from './modules/self-check-in/self-check-in.module';
import { SelfCheckInPublicModule } from './modules/self-check-in/self-check-in-public.module';
import { ClinicExportsModule } from './modules/clinic-exports/clinic-exports.module';
import { QuoteFollowUpModule } from './modules/quote-follow-up/quote-follow-up.module';
import { SatisfactionSurveysModule } from './modules/satisfaction-surveys/satisfaction-surveys.module';
import { CollectionsModule } from './modules/collections/collections.module';
import { CashSessionsModule } from './modules/cash-sessions/cash-sessions.module';
import { DataConsentsModule } from './modules/data-consents/data-consents.module';
import { MembershipsModule } from './modules/memberships/memberships.module';
import { ProductSalesModule } from './modules/product-sales/product-sales.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { LocationsModule } from './modules/locations/locations.module';
import { CancellationPoliciesModule } from './modules/cancellation-policies/cancellation-policies.module';
import { CancellationFeesModule } from './modules/cancellation-fees/cancellation-fees.module';
import { LocationScheduleModule } from './modules/location-schedule/location-schedule.module';
import { LocationCalendarModule } from './modules/location-calendar/location-calendar.module';
import { ProviderScheduleModule } from './modules/provider-schedule/provider-schedule.module';
import { PlatformModule } from './modules/platform/platform.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { ConsentsModule } from './modules/consents/consents.module';
import { PostOpInstructionsModule } from './modules/post-op-instructions/post-op-instructions.module';
import { MedicalHistorySubmissionsModule } from './modules/medical-history-submissions/medical-history-submissions.module';
import { SignatureRequestsModule } from './modules/signature-requests/signature-requests.module';
import { PeriodontalModule } from './modules/periodontal/periodontal.module';
import { PrescriptionsModule } from './modules/prescriptions/prescriptions.module';
import { PatientCertificatesModule } from './modules/patient-certificates/patient-certificates.module';
import { ExternalOrdersModule } from './modules/external-orders/external-orders.module';
import { ClinicalRecordCopiesModule } from './modules/clinical-record-copies/clinical-record-copies.module';
import { ImplantsModule } from './modules/implants/implants.module';
import { OrthodonticsModule } from './modules/orthodontics/orthodontics.module';
import { LabOrdersModule } from './modules/lab-orders/lab-orders.module';
import { PostOpChecksModule } from './modules/post-op-checks/post-op-checks.module';
import { LeadsModule } from './modules/leads/leads.module';
import { StaffTasksModule } from './modules/staff-tasks/staff-tasks.module';
import { SterilizationModule } from './modules/sterilization/sterilization.module';
import { PatientSourcesModule } from './modules/patient-sources/patient-sources.module';
import { CommissionsModule } from './modules/commissions/commissions.module';
import { PatientPhotoSeriesModule } from './modules/patient-photo-series/patient-photo-series.module';
import { PatientDocumentsModule } from './modules/patient-documents/patient-documents.module';
import { ExpensesModule } from './modules/expenses/expenses.module';
import { PatientImportsModule } from './modules/patient-imports/patient-imports.module';
import { AuditModule } from './modules/audit/audit.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { OutboundMessagesModule } from './modules/notifications/outbound/outbound-messages.module';
import { RemindersModule } from './modules/reminders/reminders.module';
import { WhatsappModule } from './modules/whatsapp/whatsapp.module';
import { SecurityModule } from './shared/security/security.module';
import { VerifiedDomainOriginsModule } from './shared/security/verified-domain-origins.module';
import { SupportAccessesModule } from './modules/support-accesses/support-accesses.module';
import { WorkQueuesModule } from './modules/work-queues/work-queues.module';
import { PaymentLinksModule } from './modules/payment-links/payment-links.module';
import { PatientAccessModule } from './modules/patient-access/patient-access.module';
import { OnboardingModule } from './modules/onboarding/onboarding.module';
import { RecallModule } from './modules/recall/recall.module';
import { TenantHostMiddleware } from './shared/tenancy/tenant-host.middleware';

@Module({
  imports: [
    ConfigModule,
    SecurityModule,
    PrismaModule,
    VerifiedDomainOriginsModule,
    // Global (DX-340): decimales por moneda de `currencies`.
    MoneyModule,
    TenantContextModule,
    // Global: el AuditInterceptor de `@Audit(...)` se instancia en los
    // controladores de muchos módulos (DX-009).
    AuditModule,
    AuthModule,
    // InvitationsModule ANTES que cualquier módulo que registre StaffModule
    // (AppointmentsModule lo importa): Express casa las rutas en orden de
    // registro y `GET /staff/:userId` capturaría `GET /staff/invitations`
    // (400 por ParseUUIDPipe, DX-068). Lo vigila src/auth-matrix.spec.ts.
    InvitationsModule,
    MeModule,
    PatientsModule,
    CallerLookupModule,
    DentalCatalogModule,
    MedicalHistoryModule,
    ClinicalEntriesModule,
    AnesthesiaModule,
    SedationModule,
    ClinicalNoteTemplatesModule,
    // DX-559: plantillas de plan de tratamiento.
    TreatmentPlanTemplatesModule,
    OdontogramModule,
    AppointmentsModule,
    AppointmentTypesModule,
    // DX-211: sillones de cada sede.
    ChairsModule,
    EquipmentModule,
    PaymentMethodsModule,
    PayersModule,
    PriceListsModule,
    AgreementsModule,
    PatientCoveragesModule,
    PatientAgreementsModule,
    // DX-266: posibles duplicados y fusión segura.
    PatientMergeModule,
    ScheduleBlocksModule,
    WaitlistModule,
    // DX-016: reserva online (página pública /reservar y bandeja).
    OnlineBookingModule,
    AppointmentConfirmationsModule,
    TreatmentPlansModule,
    StaffModule,
    DomainsModule,
    PublicBrandingModule,
    // DX-019: Ajustes › Datos de la clínica (marca, datos fiscales y logo).
    ClinicSettingsModule,
    FinancialLockModule,
    ExchangeModule,
    ReferenceModule,
    PaymentsModule,
    PaymentPlansModule,
    AccountStatementModule,
    ReceivablesModule,
    DiscountsModule,
    // DX-253: saldo a favor (traspaso y devolución).
    PatientCreditModule,
    ReportsModule,
    ClosingQueueModule,
    ContingencyAgendaModule,
    // DX-568: resumen semanal por email para el dueño.
    WeeklyDigestModule,
    // DX-565: textos de los mensajes al paciente editables (Ajustes › Mensajes).
    MessageTemplatesModule,
    // DX-571: Caja › Conciliación contra el extracto del banco.
    BankReconciliationModule,
    // DX-588: pantalla de sala de espera (el televisor).
    PublicApiModule,
    WaitingRoomModule,
    // DX-265: «Ya llegué» (ajustes, enlace de la cita y QR de la sede).
    SelfCheckInModule,
    SelfCheckInPublicModule,
    ClinicExportsModule,
    // DX-561: seguimiento automático de presupuestos presentados.
    QuoteFollowUpModule,
    SatisfactionSurveysModule,
    // DX-150: cobranza (notas, compromisos de pago y marca «Saldo vencido»).
    CollectionsModule,
    // DX-027: caja por turno (apertura, cierre con arqueo, reapertura).
    CashSessionsModule,
    // DX-274: gastos de la sede, sus pagos, categorías y soporte.
    ExpensesModule,
    DataConsentsModule,
    InventoryModule,
    MembershipsModule,
    ProductSalesModule,
    LocationsModule,
    // DX-279: política de cancelación por sede (versiones append-only).
    CancellationPoliciesModule,
    CancellationFeesModule,
    LocationScheduleModule,
    LocationCalendarModule,
    // DX-233: horario de cada profesional por sede y cuadrante.
    ProviderScheduleModule,
    PlatformModule,
    // Accesos de soporte (break-glass) visibles para el ADMIN (SEC-008).
    SupportAccessesModule,
    DashboardModule,
    ConsentsModule,
    PostOpInstructionsModule,
    // DX-099: anamnesis previa a la cita por enlace seguro.
    MedicalHistorySubmissionsModule,
    // DX-243: firma a distancia de consentimientos por enlace con código.
    SignatureRequestsModule,
    PeriodontalModule,
    PrescriptionsModule,
    PatientCertificatesModule,
    ExternalOrdersModule,
    ClinicalRecordCopiesModule,
    ImplantsModule,
    // DX-190: caso de ortodoncia, control estructurado y lista de seguimiento.
    OrthodonticsModule,
    // DX-017: laboratorio dental (laboratorios, servicios y órdenes).
    LabOrdersModule,
    // DX-566: control postoperatorio (llamada tras los procedimientos marcados).
    PostOpChecksModule,
    // DX-556: prospectos (bandeja comercial antes de ser paciente).
    LeadsModule,
    // DX-201: tareas internas dentro de «Pendientes».
    StaffTasksModule,
    // DX-192: libro de esterilización por autoclave.
    SterilizationModule,
    // DX-172: «¿Cómo nos conoció?» y la captación del paciente.
    PatientSourcesModule,
    CommissionsModule,
    PatientDocumentsModule,
    // DX-444: series fotográficas (qué foto ocupa cada toma).
    PatientPhotoSeriesModule,
    // DX-107: importación de pacientes desde CSV/XLSX (trabajo en la cola).
    PatientImportsModule,
    // Trabajos en segundo plano (DX-085): cola, tareas programadas y worker
    // (APP_ROLE=worker|all), y el registro de mensajes salientes.
    JobsModule,
    OutboundMessagesModule,
    // Recordatorio automático de cita por email, por sede (DX-026).
    RemindersModule,
    // DX-126: recordatorios automáticos por WhatsApp Business.
    WhatsappModule,
    // DX-503: «Mi día», los recuentos de las listas de trabajo por rol y sede.
    // El ÚLTIMO: importa seis módulos y, si fuera antes, adelantaría el registro
    // de sus rutas (y cambiaría el orden del OpenAPI sin cambiar nada más).
    RecallModule,
    WorkQueuesModule,
    // DX-569: el paciente reporta su pago por enlace.
    PaymentLinksModule,
    // DX-101: estado de cuenta del paciente por enlace seguro.
    PatientAccessModule,
    // DX-020: tarjeta «Pon en marcha tu clínica» del panel del ADMIN.
    OnboardingModule,
  ],
  controllers: [AppController, HealthController],
  // DX-087: vacía la cola del servicio de errores al cerrar.
  providers: [AppService, ShutdownState, ErrorReportingShutdown],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Las sondas no resuelven tenant: la liveness no puede depender de la
    // base y la readiness ya la consulta ella misma (DX-023).
    consumer
      .apply(TenantHostMiddleware)
      .exclude('health', 'health/ready')
      .forRoutes('*');
  }
}
