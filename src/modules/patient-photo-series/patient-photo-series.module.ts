import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { PatientsModule } from '../patients/patients.module';
import {
  PHOTO_SERIES_CLOCK,
  PhotoSeriesService,
} from './application/photo-series.service';
import { PHOTO_SERIES_REPOSITORY } from './domain/photo-series.repository';
import { PrismaPhotoSeriesRepository } from './infrastructure/prisma-photo-series.repository';
import { PhotoSeriesController } from './presentation/photo-series.controller';

/** Series fotográficas del paciente (DX-444). */
@Module({
  imports: [JwtAuthModule, PatientsModule],
  controllers: [PhotoSeriesController],
  providers: [
    PhotoSeriesService,
    TokenService,
    TenantContextInterceptor,
    { provide: PHOTO_SERIES_CLOCK, useValue: () => new Date() },
    { provide: PHOTO_SERIES_REPOSITORY, useClass: PrismaPhotoSeriesRepository },
  ],
})
export class PatientPhotoSeriesModule {}
