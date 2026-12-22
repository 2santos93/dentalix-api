import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ClinicRole, type PhotoSeriesTemplate } from '@prisma/client';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { isInlineViewable } from '../../patient-documents/domain/document-content';
import {
  assertNoControlChars,
  PatientDocumentRuleError,
  validateClinicalDate,
  validateVoidReason,
} from '../../patient-documents/domain/document-rules';
import type { DetectedType } from '../../patient-documents/domain/document-content';
import { assertPatientInClinic } from '../../patients/application/assert-patient-in-clinic';
import {
  PATIENT_REPOSITORY,
  type PatientRepository,
} from '../../patients/domain/ports/patient-repository.port';
import {
  PHOTO_SERIES_REPOSITORY,
  type LinkPhotoOutcome,
  type PhotoSeries,
  type PhotoSeriesRepository,
} from '../domain/photo-series.repository';
import {
  PHOTO_SERIES_TEMPLATES,
  type PhotoSlotKind,
} from '../domain/photo-series-templates';

export const PHOTO_SERIES_CLOCK = Symbol('PHOTO_SERIES_CLOCK');
export const PHOTO_SERIES_LABEL_MAX = 80;

export const SERIES_NOT_FOUND_MESSAGE = 'Serie fotográfica no encontrada';
export const SLOT_NOT_FOUND_MESSAGE = 'Esa toma no existe en esta serie.';
export const SERIES_VOIDED_MESSAGE = 'La serie está anulada.';
export const SERIES_VOID_FORBIDDEN_MESSAGE =
  'Solo quien creó la serie o un administrador puede anularla.';

export interface PhotoSeriesSlotView {
  position: number;
  label: string;
  kind: PhotoSlotKind;
  photo: {
    documentId: string;
    originalName: string;
    inlineViewable: boolean;
    documentVoided: boolean;
    linkedAt: Date;
    linkedByName: string;
  } | null;
}

export interface PhotoSeriesView extends Omit<PhotoSeries, 'photos'> {
  slots: PhotoSeriesSlotView[];
  /** Tomas con una foto vigente. */
  completed: number;
}

function toView({ photos, ...series }: PhotoSeries): PhotoSeriesView {
  const slots = PHOTO_SERIES_TEMPLATES[series.template].map((slot) => {
    const linked = photos.find((p) => p.position === slot.position);
    return {
      ...slot,
      photo: linked
        ? {
            documentId: linked.documentId,
            originalName: linked.originalName,
            inlineViewable: isInlineViewable(linked.mimeType as DetectedType),
            documentVoided: linked.documentVoided,
            linkedAt: linked.linkedAt,
            linkedByName: linked.linkedByName,
          }
        : null,
    };
  });
  return {
    ...series,
    slots,
    completed: slots.filter((s) => s.photo && !s.photo.documentVoided).length,
  };
}

/** Las reglas de texto y fecha de los documentos, como 400 en español. */
function rule<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof PatientDocumentRuleError) {
      throw new BadRequestException(error.message);
    }
    throw error;
  }
}

function linkError(
  outcome: Exclude<LinkPhotoOutcome, 'LINKED' | 'REPLACED' | 'UNCHANGED'>,
) {
  switch (outcome) {
    case 'SERIES_NOT_FOUND':
      return new NotFoundException(SERIES_NOT_FOUND_MESSAGE);
    case 'DOCUMENT_NOT_FOUND':
      return new NotFoundException('Documento no encontrado');
    case 'NOT_A_PHOTO':
      return new BadRequestException(
        'Solo se puede enlazar una imagen de la categoría «Foto».',
      );
    case 'SERIES_VOIDED':
      return new ConflictException(SERIES_VOIDED_MESSAGE);
    case 'DOCUMENT_VOIDED':
      return new ConflictException('Esa foto está anulada.');
    case 'IN_ANOTHER_SLOT':
      return new ConflictException('Esa foto ya ocupa otra toma de la serie.');
  }
}

/**
 * Series fotográficas del paciente (DX-444). La foto se sube por el flujo de
 * documentos de siempre (`patient-documents`); aquí solo se dice qué toma
 * ocupa. Se leen desde toda la clínica, como los documentos; se escriben
 * desde una sede permitida (SEC-014).
 */
@Injectable()
export class PhotoSeriesService {
  constructor(
    @Inject(PHOTO_SERIES_REPOSITORY)
    private readonly repo: PhotoSeriesRepository,
    @Inject(PATIENT_REPOSITORY) private readonly patients: PatientRepository,
    @Inject(PHOTO_SERIES_CLOCK) private readonly now: () => Date,
    private readonly tenantContext: TenantContextService,
  ) {}

  async list(patientId: string): Promise<PhotoSeriesView[]> {
    await assertPatientInClinic(this.patients, patientId);
    return (await this.repo.listByPatient(patientId)).map(toView);
  }

  async create(
    patientId: string,
    input: { template: PhotoSeriesTemplate; takenOn: string; label?: string },
    userId: string,
  ): Promise<PhotoSeriesView> {
    await assertPatientInClinic(this.patients, patientId);
    const { locationId, today } = await this.repo.writeLocation(this.now());
    const takenOn = rule(() => validateClinicalDate(input.takenOn, today));
    if (!takenOn) throw new BadRequestException('Falta la fecha de la serie.');
    const label = input.label?.trim() || null;
    if (label) rule(() => assertNoControlChars(label));
    const id = await this.repo.create({
      patientId,
      locationId,
      template: input.template,
      takenOn,
      label,
      createdById: userId,
    });
    return toView(await this.require(patientId, id));
  }

  /** `changed: false` si esa foto ya ocupaba la toma (un reintento). */
  async linkPhoto(
    patientId: string,
    seriesId: string,
    position: number,
    documentId: string,
    userId: string,
  ): Promise<{ view: PhotoSeriesView; changed: boolean }> {
    await assertPatientInClinic(this.patients, patientId);
    const series = await this.require(patientId, seriesId);
    this.tenantContext.assertRecordLocationAllowed(series.locationId);
    const slots = PHOTO_SERIES_TEMPLATES[series.template];
    if (!slots.some((slot) => slot.position === position)) {
      throw new NotFoundException(SLOT_NOT_FOUND_MESSAGE);
    }
    const outcome = await this.repo.linkPhoto({
      patientId,
      seriesId,
      position,
      documentId,
      userId,
    });
    if (
      outcome !== 'LINKED' &&
      outcome !== 'REPLACED' &&
      outcome !== 'UNCHANGED'
    ) {
      throw linkError(outcome);
    }
    return {
      view: toView(await this.require(patientId, seriesId)),
      changed: outcome !== 'UNCHANGED',
    };
  }

  async void(
    patientId: string,
    seriesId: string,
    reason: string,
    actor: { userId: string; role: ClinicRole },
  ): Promise<PhotoSeriesView> {
    const trimmed = rule(() => validateVoidReason(reason));
    await assertPatientInClinic(this.patients, patientId);
    const series = await this.require(patientId, seriesId);
    this.tenantContext.assertRecordLocationAllowed(series.locationId);
    if (
      actor.role !== ClinicRole.ADMIN &&
      series.createdById !== actor.userId
    ) {
      throw new ForbiddenException(SERIES_VOID_FORBIDDEN_MESSAGE);
    }
    if (!(await this.repo.void(seriesId, actor.userId, trimmed))) {
      throw new ConflictException('La serie ya está anulada.');
    }
    return toView(await this.require(patientId, seriesId));
  }

  private async require(patientId: string, id: string): Promise<PhotoSeries> {
    const series = await this.repo.findById(patientId, id);
    if (!series) throw new NotFoundException(SERIES_NOT_FOUND_MESSAGE);
    return series;
  }
}
