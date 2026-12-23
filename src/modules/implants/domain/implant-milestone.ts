import { BadRequestException, ConflictException } from '@nestjs/common';
import type {
  ImplantMilestoneKind,
  ImplantProsthesisType,
  PatientImplantKind,
} from '@prisma/client';
import { isCalendarDay } from './implant-rules';

/** Hito de un implante (DX-296): se añade o se anula; nunca se edita. */
export interface ImplantMilestone {
  id: string;
  kind: ImplantMilestoneKind;
  /** Día civil en la sede, `YYYY-MM-DD`. */
  occurredOn: string;
  /** Solo en LOADING. */
  prosthesisType: ImplantProsthesisType | null;
  /** Nota; en REMOVED y FAILED es el motivo. */
  note: string | null;
  locationId: string;
  locationName: string;
  professionalId: string;
  professionalName: string;
  createdAt: Date;
  voidedAt: Date | null;
  voidedById: string | null;
  voidedByName: string | null;
  voidReason: string | null;
}

export const IMPLANT_STATUSES = [
  'PLACED',
  'LOADED',
  'REMOVED',
  'FAILED',
] as const;
export type ImplantStatus = (typeof IMPLANT_STATUSES)[number];

/** Rótulos del CSV de la búsqueda por lote. */
export const IMPLANT_STATUS_LABEL: Record<ImplantStatus, string> = {
  PLACED: 'Colocado',
  LOADED: 'Cargado',
  REMOVED: 'Retirado',
  FAILED: 'Fracasado',
};

type DatedMilestone = Pick<
  ImplantMilestone,
  'kind' | 'occurredOn' | 'voidedAt'
>;

function isEnd(kind: ImplantMilestoneKind): kind is 'REMOVED' | 'FAILED' {
  return kind === 'REMOVED' || kind === 'FAILED';
}

/**
 * Estado derivado de los hitos vivos: el final manda sobre la carga. Sin hitos
 * (los implantes anteriores a DX-296), «colocado».
 */
export function deriveImplantStatus(
  milestones: readonly DatedMilestone[],
): ImplantStatus {
  const live = milestones.filter((m) => m.voidedAt === null);
  for (const { kind } of live) if (isEnd(kind)) return kind;
  return live.some((m) => m.kind === 'LOADING') ? 'LOADED' : 'PLACED';
}

/** Lo que llega del formulario «Añadir hito». */
export interface MilestoneInput {
  kind?: ImplantMilestoneKind;
  occurredOn?: string;
  prosthesisType?: ImplantProsthesisType;
  note?: string;
}

export interface NormalizedMilestone {
  kind: ImplantMilestoneKind;
  occurredOn: string;
  prosthesisType: ImplantProsthesisType | null;
  note: string | null;
}

export const MILESTONE_NOTE_MAX = 500;

/** Valida lo que no depende del implante. `today`: hoy en la sede. */
export function normalizeMilestone(
  input: MilestoneInput,
  today: string,
): NormalizedMilestone {
  const { kind } = input;
  if (!kind) throw new BadRequestException('Indica el tipo de hito');
  const occurredOn = input.occurredOn ?? today;
  if (!isCalendarDay(occurredOn)) {
    throw new BadRequestException(
      'La fecha del hito no existe en el calendario',
    );
  }
  if (occurredOn > today) {
    throw new BadRequestException(
      'La fecha del hito no puede ser posterior a hoy',
    );
  }
  if (kind === 'LOADING' && !input.prosthesisType) {
    throw new BadRequestException(
      'Indica el tipo de prótesis con el que se cargó el implante',
    );
  }
  if (kind !== 'LOADING' && input.prosthesisType) {
    throw new BadRequestException(
      'El tipo de prótesis solo se indica en la carga',
    );
  }
  const note = input.note?.trim() ?? '';
  if (note.length > MILESTONE_NOTE_MAX) {
    throw new BadRequestException(
      `La nota admite como mucho ${MILESTONE_NOTE_MAX} caracteres`,
    );
  }
  if (isEnd(kind) && note.length < 3) {
    throw new BadRequestException(
      'El motivo del retiro o del fracaso es obligatorio (al menos 3 caracteres)',
    );
  }
  return {
    kind,
    occurredOn,
    prosthesisType: input.prosthesisType ?? null,
    note: note === '' ? null : note,
  };
}

/**
 * Valida el hito contra su implante (con la fila bloqueada): vigente, ni antes
 * de la colocación ni después de su final, y un solo final.
 */
export function assertMilestoneFits(
  implant: {
    kind: PatientImplantKind;
    placedOn: string;
    voidedAt: Date | null;
    milestones: readonly DatedMilestone[];
  },
  milestone: NormalizedMilestone,
): void {
  if (implant.voidedAt) {
    throw new ConflictException(
      'El implante está anulado: no admite hitos nuevos',
    );
  }
  const ending = isEnd(milestone.kind);
  if (!ending && implant.kind !== 'IMPLANT') {
    throw new BadRequestException(
      'La segunda fase, la carga y el control solo se registran en un implante',
    );
  }
  if (milestone.occurredOn < implant.placedOn) {
    throw new BadRequestException(
      'La fecha del hito no puede ser anterior a la colocación',
    );
  }
  const live = implant.milestones.filter((m) => m.voidedAt === null);
  const end = live.find((m) => isEnd(m.kind));
  if (end && ending) {
    throw new ConflictException(
      'El implante ya consta como retirado o fracasado',
    );
  }
  if (end && milestone.occurredOn > end.occurredOn) {
    throw new BadRequestException(
      'La fecha del hito no puede ser posterior al retiro o fracaso del implante',
    );
  }
  if (ending && live.some((m) => m.occurredOn > milestone.occurredOn)) {
    throw new BadRequestException(
      'Hay hitos posteriores a esa fecha: revisa la fecha o anula esos hitos',
    );
  }
}
