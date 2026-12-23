import type {
  PerioCondition,
  PerioExtent,
  PerioGrade,
  PerioStage,
} from '@prisma/client';
import type { AnswerStatus } from '../../../medical-history/domain/entities/medical-history.entity';
import type {
  PerioDiagnosisInputs,
  PerioDiagnosisSuggestion,
} from '../perio-diagnosis';

/** Lo que el profesional da por bueno. */
export interface PerioDiagnosisDecision {
  condition: PerioCondition;
  stage: PerioStage | null;
  extent: PerioExtent | null;
  grade: PerioGrade | null;
}

/** Una versión guardada: la 1 es la confirmación; las demás, adendas. */
export interface PerioDiagnosisVersion extends PerioDiagnosisDecision {
  id: string;
  version: number;
  inputs: PerioDiagnosisInputs;
  /** Lo que se sugirió al guardarla. */
  suggestion: PerioDiagnosisSuggestion;
  /** Motivo de la adenda; `null` en la versión 1. */
  reason: string | null;
  authorId: string;
  authorName: string;
  createdAt: Date;
}

/** Lo que dice la anamnesis vigente, para contestar con ello a la vista. */
export interface PerioDiagnosisAnamnesis {
  smoking: AnswerStatus | null;
  cigarettesPerDay: number | null;
  diabetes: AnswerStatus | null;
}

export interface PerioDiagnosisView {
  examId: string;
  /** La vigente (la de mayor versión), o `null` si nadie ha confirmado. */
  current: PerioDiagnosisVersion | null;
  /** Las anteriores a la vigente, de más reciente a más antigua. */
  history: PerioDiagnosisVersion[];
  /** Datos con los que se calculó `suggestion`. */
  inputs: PerioDiagnosisInputs;
  anamnesis: PerioDiagnosisAnamnesis;
  suggestion: PerioDiagnosisSuggestion;
}
