import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { JobsModule } from '../jobs/jobs.module';
import { DocumentTypeNamesModule } from '../document-type-names/document-type-names.module';
import { AppointmentsModule } from '../appointments/appointments.module';
import { TokenService } from '../../shared/crypto/token.service';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { StorageModule } from '../../shared/storage/storage.module';
import {
  loadImportReadConcurrency,
  loadUploadMaxConcurrency,
  loadUploadTimeouts,
} from '../../shared/storage/storage-config';
import {
  DEFAULT_UPLOAD_TIMEOUTS,
  UploadSlots,
} from '../../shared/storage/upload-slots';
import {
  IMPORT_READ_SLOTS,
  IMPORT_UPLOAD_SLOTS,
  ImportReadSlotInterceptor,
  ImportUploadSlotGuard,
} from './presentation/import-read-slots';
import { PatientImportsController } from './presentation/patient-imports.controller';
import { PatientImportsService } from './application/patient-imports.use-cases';
import { PatientImportJobs } from './application/patient-import-jobs';
import { PrismaPatientImportRepository } from './infrastructure/prisma-patient-import.repository';

/**
 * Importación de pacientes desde CSV/XLSX (DX-107): dry-run, confirmación en
 * la cola de DX-085 (por bloques, sin bloquear la clínica), informe de
 * errores, historial y deshacer. Con la hoja de saldos (DX-262) y la de
 * citas futuras (DX-263).
 */
@Module({
  // JwtAuthModule: JwtAuthGuard -> TokenService -> JwtService.
  imports: [
    JwtAuthModule,
    JobsModule,
    StorageModule,
    // DX-327 (R19): el dry-run reconoce los nombres locales de la clínica.
    DocumentTypeNamesModule,
    // DX-263: las citas importadas usan la regla de agendar a mano.
    AppointmentsModule,
  ],
  controllers: [PatientImportsController],
  providers: [
    PatientImportsService,
    PatientImportJobs,
    PrismaPatientImportRepository,
    TokenService,
    TenantContextInterceptor,
    {
      // SEC-046: lecturas de ficheros de importación a la vez (réplica y
      // clínica). Se toman con el cuerpo ya recibido: los plazos de
      // recepción son los del semáforo de subidas (StorageModule, DX-259).
      provide: IMPORT_READ_SLOTS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): UploadSlots => {
        const { perReplica, perClinic } = loadImportReadConcurrency((key) =>
          config.get<string>(key),
        );
        return new UploadSlots(perReplica, DEFAULT_UPLOAD_TIMEOUTS, perClinic);
      },
    },
    {
      // SEC-046 (revisión rev1): la recepción del cuerpo de las importaciones
      // va en un semáforo propio, con el tope y los plazos de DX-259, para que
      // no gaste las plazas del avatar, los documentos y /files/uploads.
      provide: IMPORT_UPLOAD_SLOTS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): UploadSlots => {
        const get = (key: string) => config.get<string>(key);
        return new UploadSlots(
          loadUploadMaxConcurrency(get),
          loadUploadTimeouts(get),
        );
      },
    },
    ImportUploadSlotGuard,
    ImportReadSlotInterceptor,
  ],
  // DX-571: la lectura del extracto del banco usa las MISMAS plazas de
  // recepción y de lectura (SEC-046): es la misma CPU y el mismo lector.
  exports: [IMPORT_READ_SLOTS, IMPORT_UPLOAD_SLOTS],
})
export class PatientImportsModule {}
