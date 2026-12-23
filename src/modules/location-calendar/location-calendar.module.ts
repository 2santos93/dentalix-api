import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { StorageModule } from '../../shared/storage/storage.module';
import { ImportHolidaysUseCase } from './application/import-holidays.use-case';
import {
  CreateHolidayUseCase,
  FindHolidayOnDayUseCase,
  GetLocationCalendarUseCase,
  RetireHolidayUseCase,
  SetWorkingWeekdaysUseCase,
  UpdateHolidayUseCase,
} from './application/location-calendar.use-cases';
import { LOCATION_CALENDAR_REPOSITORY } from './domain/ports/location-calendar-repository.port';
import { PrismaLocationCalendarRepository } from './infrastructure/prisma-location-calendar.repository';
import { LocationCalendarController } from './presentation/location-calendar.controller';

/** DX-316: días hábiles y festivos por sede (Ajustes, solo ADMIN). */
@Module({
  imports: [JwtAuthModule, StorageModule],
  controllers: [LocationCalendarController],
  providers: [
    GetLocationCalendarUseCase,
    FindHolidayOnDayUseCase,
    SetWorkingWeekdaysUseCase,
    CreateHolidayUseCase,
    UpdateHolidayUseCase,
    RetireHolidayUseCase,
    ImportHolidaysUseCase,
    TenantContextInterceptor,
    {
      provide: LOCATION_CALENDAR_REPOSITORY,
      useClass: PrismaLocationCalendarRepository,
    },
  ],
})
export class LocationCalendarModule {}
