import type { PhotoSeriesTemplate } from '@prisma/client';

export type PhotoSlotKind = 'EXTRAORAL' | 'INTRAORAL';

export interface PhotoSlot {
  /** Base 1. Es lo que se guarda: nunca se reordena ni se reutiliza. */
  position: number;
  label: string;
  kind: PhotoSlotKind;
}

const slots = (...rows: [PhotoSlotKind, string][]): PhotoSlot[] =>
  rows.map(([kind, label], i) => ({ position: i + 1, label, kind }));

/**
 * DX-444: plantillas de plataforma, iguales para todas las clínicas. Las
 * series ya tomadas guardan solo la posición: una toma nueva va al FINAL; si
 * hay que cambiar el orden o el significado, se crea otra plantilla.
 */
export const PHOTO_SERIES_TEMPLATES: Record<PhotoSeriesTemplate, PhotoSlot[]> =
  {
    ORTHODONTICS: slots(
      ['EXTRAORAL', 'Frontal en reposo'],
      ['EXTRAORAL', 'Frontal sonriendo'],
      ['EXTRAORAL', 'Perfil derecho'],
      ['INTRAORAL', 'Intraoral frontal'],
      ['INTRAORAL', 'Lateral derecha'],
      ['INTRAORAL', 'Lateral izquierda'],
      ['INTRAORAL', 'Oclusal superior'],
      ['INTRAORAL', 'Oclusal inferior'],
    ),
    AESTHETIC_BEFORE_AFTER: slots(
      ['EXTRAORAL', 'Sonrisa, antes'],
      ['EXTRAORAL', 'Sonrisa, después'],
      ['INTRAORAL', 'Intraoral frontal, antes'],
      ['INTRAORAL', 'Intraoral frontal, después'],
    ),
  };
