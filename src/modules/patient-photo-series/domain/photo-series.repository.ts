import type { PhotoSeriesTemplate } from '@prisma/client';

export const PHOTO_SERIES_REPOSITORY = Symbol('PHOTO_SERIES_REPOSITORY');

/** El documento que ocupa hoy una toma. */
export interface LinkedPhoto {
  position: number;
  documentId: string;
  originalName: string;
  mimeType: string;
  /** Anulado después de enlazarlo: la toma vuelve a contar como pendiente. */
  documentVoided: boolean;
  linkedAt: Date;
  linkedByName: string;
}

export interface PhotoSeries {
  id: string;
  patientId: string;
  locationId: string;
  template: PhotoSeriesTemplate;
  /** `YYYY-MM-DD`. */
  takenOn: string;
  label: string | null;
  createdById: string;
  createdByName: string;
  createdAt: Date;
  voidedAt: Date | null;
  voidedByName: string | null;
  voidReason: string | null;
  /** Solo los enlaces vigentes. */
  photos: LinkedPhoto[];
}

export type LinkPhotoOutcome =
  | 'LINKED'
  | 'REPLACED'
  /** Ya era la foto de esa toma: no se escribe nada. */
  | 'UNCHANGED'
  | 'SERIES_NOT_FOUND'
  | 'SERIES_VOIDED'
  | 'DOCUMENT_NOT_FOUND'
  | 'NOT_A_PHOTO'
  | 'DOCUMENT_VOIDED'
  | 'IN_ANOTHER_SLOT';

export interface PhotoSeriesRepository {
  /** De la más reciente a la más antigua; incluye anuladas. */
  listByPatient(patientId: string): Promise<PhotoSeries[]>;
  findById(patientId: string, id: string): Promise<PhotoSeries | null>;
  /** Sede de escritura y su día civil (`YYYY-MM-DD`) en `now`. */
  writeLocation(now: Date): Promise<{ locationId: string; today: string }>;
  create(input: {
    patientId: string;
    locationId: string;
    template: PhotoSeriesTemplate;
    takenOn: string;
    label: string | null;
    createdById: string;
  }): Promise<string>;
  linkPhoto(input: {
    patientId: string;
    seriesId: string;
    position: number;
    documentId: string;
    userId: string;
  }): Promise<LinkPhotoOutcome>;
  /** false: ya estaba anulada. */
  void(id: string, userId: string, reason: string): Promise<boolean>;
}
