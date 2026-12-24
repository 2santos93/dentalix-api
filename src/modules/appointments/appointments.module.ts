import { SelfCheckInModule } from '../self-check-in/self-check-in.module';
import { Module } from '@nestjs/common';
import { MembershipsModule } from '../memberships';
import { OrthodonticsModule } from '../orthodontics/orthodontics.module';
import { ProviderScheduleModule } from '../provider-schedule/provider-schedule.module';
import { WaitlistTransitionsModule } from '../waitlist/waitlist-transitions.module';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { AppointmentsController } from './presentation/appointments.controller';
import { CreateAppointmentUseCase } from './application/use-cases/create-appointment.use-case';
import { ListAppointmentsUseCase } from './application/use-cases/list-appointments.use-case';
import { ListUpcomingAppointmentsUseCase } from './application/use-cases/list-upcoming-appointments.use-case';
import { GetAppointmentUseCase } from './application/use-cases/get-appointment.use-case';
import { UpdateAppointmentUseCase } from './application/use-cases/update-appointment.use-case';
import { APPOINTMENT_REPOSITORY } from './domain/ports/appointment-repository.port';
import { PrismaAppointmentRepository } from './infrastructure/repositories/prisma-appointment.repository';
import { RESERVED_OVERRIDE_REPOSITORY } from './domain/ports/reserved-override-repository.port';
import { PrismaReservedOverrideRepository } from './infrastructure/repositories/prisma-reserved-override.repository';
import { WALK_IN_REPOSITORY } from './domain/ports/walk-in-repository.port';
import { PrismaWalkInRepository } from './infrastructure/repositories/prisma-walk-in.repository';
import { CreateWalkInUseCase } from './application/use-cases/create-walk-in.use-case';
import { PatientsModule } from '../patients/patients.module';
import { StaffModule } from '../staff/staff.module';
import { LocationScheduleModule } from '../location-schedule/location-schedule.module';
import { AppointmentTypesModule } from '../appointment-types/appointment-types.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { ScheduleBlocksModule } from '../schedule-blocks/schedule-blocks.module';
import { LocationsModule } from '../locations/locations.module';
import { CollectionsModule } from '../collections/collections.module';
import { FindOpeningsUseCase } from './application/use-cases/find-openings.use-case';
import { ListInClinicUseCase } from './application/use-cases/list-in-clinic.use-case';
import { GetCheckoutChecklistUseCase } from './application/use-cases/get-checkout-checklist.use-case';
import { PatientAttendanceController } from './presentation/patient-attendance.controller';
import {
  GetPatientAttendanceUseCase,
  PatientAttendanceFlags,
} from './application/attendance/patient-attendance';
import { PATIENT_ATTENDANCE_REPOSITORY } from './domain/ports/patient-attendance-repository.port';
import { PrismaPatientAttendanceRepository } from './infrastructure/repositories/prisma-patient-attendance.repository';

import { PatientCoveragesModule } from '../patient-coverages/patient-coverages.module';
import { MedicalHistoryModule } from '../medical-history/medical-history.module';
import { ChairsModule } from '../chairs/chairs.module';
import { ChairAssignmentService } from './application/chair-assignment';
import { EmailModule } from '../notifications/email/email.module';
import { OutboundMessagesModule } from '../notifications/outbound/outbound-messages.module';
import { AppointmentSeriesController } from './presentation/appointment-series.controller';
import { AppointmentSeriesUseCase } from './application/use-cases/appointment-series.use-case';
import { APPOINTMENT_SERIES_REPOSITORY } from './domain/ports/appointment-series-repository.port';
import { PrismaAppointmentSeriesRepository } from './infrastructure/repositories/prisma-appointment-series.repository';
import { FamilyBlockController } from './presentation/family-block.controller';
import { FamilyBlockUseCase } from './application/use-cases/family-block.use-case';
import { FAMILY_BLOCK_REPOSITORY } from './domain/ports/family-block-repository.port';
import { PrismaFamilyBlockRepository } from './infrastructure/repositories/prisma-family-block.repository';

@Module({
  // JwtAuthModule mirrors PatientsModule/OdontogramModule:
  // JwtAuthGuard depends on TokenService, which depends on JwtService — must
  // be available here since the guard is applied on this module's controller.
  // PatientsModule/StaffModule se importan (no se re-implementan) para que
  // CreateAppointmentUseCase valide que paciente y profesional pertenezcan a la
  // clínica; ambos exportan su repositorio para exactamente este caso.
  imports: [
    JwtAuthModule,
    WaitlistTransitionsModule,
    PatientsModule,
    StaffModule,
    LocationScheduleModule,
    // DX-121: valida el tipo de cita y toma su duración al agendar.
    AppointmentTypesModule,
    // DX-122: bloqueos al agendar/mover y «Buscar hueco» (sede y su zona).
    ScheduleBlocksModule,
    LocationsModule,
    // DX-150: marca «Saldo vencido» de las tarjetas, por lote.
    CollectionsModule,
    // DX-153: resumen `coverage` de las tarjetas, por lote.
    PatientCoveragesModule,
    // DX-233: horario de cada profesional por sede.
    ProviderScheduleModule,
    // DX-247: banderas médicas mínimas de las tarjetas y de «En clínica».
    MedicalHistoryModule,
    // DX-211: sillón de la cita (de la sede, activo y libre).
    ChairsModule,
    // DX-285: «Ortodoncia: saldo vencido» de las tarjetas y de «En clínica».
    OrthodonticsModule,
    MembershipsModule,
    // DX-562: el aviso único de una serie de citas y su registro de envío.
    EmailModule,
    OutboundMessagesModule,
    // DX-265: marca «Llegó por su cuenta» y pendientes en «En clínica».
    SelfCheckInModule,
  ],
  // DX-562, DX-563: series y bloque familiar antes que el de citas (rutas más
  // concretas).
  controllers: [
    FamilyBlockController,
    AppointmentSeriesController,
    AppointmentsController,
    PatientAttendanceController,
  ],
  providers: [
    CreateAppointmentUseCase,
    ListAppointmentsUseCase,
    ListUpcomingAppointmentsUseCase,
    GetAppointmentUseCase,
    UpdateAppointmentUseCase,
    FindOpeningsUseCase,
    // DX-200: panel «En clínica».
    ListInClinicUseCase,
    GetCheckoutChecklistUseCase,
    // DX-211: sillón de la cita al agendar o mover.
    ChairAssignmentService,
    // TenantContextInterceptor only depends on the @Global TenantContextService;
    // listing it here makes it resolvable for @UseInterceptors on AppointmentsController.
    TenantContextInterceptor,
    // DX-562: la serie usa `updateInTx` del mismo repositorio (una instancia).
    PrismaAppointmentRepository,
    {
      provide: APPOINTMENT_REPOSITORY,
      useExisting: PrismaAppointmentRepository,
    },
    // DX-562: citas en serie.
    AppointmentSeriesUseCase,
    {
      provide: APPOINTMENT_SERIES_REPOSITORY,
      useClass: PrismaAppointmentSeriesRepository,
    },
    // DX-563: citas del grupo familiar en un paso.
    FamilyBlockUseCase,
    {
      provide: FAMILY_BLOCK_REPOSITORY,
      useClass: PrismaFamilyBlockRepository,
    },
    // DX-446: motivo de «Agendar igualmente» en un hueco reservado.
    {
      provide: RESERVED_OVERRIDE_REPOSITORY,
      useClass: PrismaReservedOverrideRepository,
    },
    // DX-470: «Atender sin cita» (paciente, cita ARRIVED y triaje en un paso).
    CreateWalkInUseCase,
    { provide: WALK_IN_REPOSITORY, useClass: PrismaWalkInRepository },
    // DX-279: asistencia del paciente (resumen de 12 meses e insignia).
    PatientAttendanceFlags,
    GetPatientAttendanceUseCase,
    {
      provide: PATIENT_ATTENDANCE_REPOSITORY,
      useClass: PrismaPatientAttendanceRepository,
    },
  ],
  // ListUpcomingAppointmentsUseCase exportado para las «próximas citas» del
  // dashboard: la BD devuelve ya cortado en `limit` (DX-043, DB-008).
  // DX-122: «Agendar aquí» desde pendientes reutiliza CreateAppointmentUseCase.
  // DX-016: la reserva online calcula huecos con el mismo repositorio.
  exports: [
    ListUpcomingAppointmentsUseCase,
    CreateAppointmentUseCase,
    APPOINTMENT_REPOSITORY,
    // DX-265: «Ya llegué» del paciente por el mismo camino que recepción.
    UpdateAppointmentUseCase,
    // DX-471: «Agendar igualmente» desde pendientes guarda el motivo igual.
    RESERVED_OVERRIDE_REPOSITORY,
    // DX-578: los huecos libres de la API pública.
    FindOpeningsUseCase,
  ],
})
export class AppointmentsModule {}
