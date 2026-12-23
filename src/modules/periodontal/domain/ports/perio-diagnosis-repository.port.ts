import type { PerioStage } from '@prisma/client';
import type { PerioExamRecord } from '../entities/perio-exam.entity';
import type {
  PerioDiagnosisDecision,
  PerioDiagnosisVersion,
} from '../entities/perio-diagnosis.entity';
import type {
  PerioDiagnosisInputs,
  PerioDiagnosisSuggestion,
} from '../perio-diagnosis';

export const PERIO_DIAGNOSIS_REPOSITORY = Symbol('PERIO_DIAGNOSIS_REPOSITORY');

export interface PerioDiagnosisSource {
  exam: PerioExamRecord;
  /** FINAL anteriores: los de los últimos 5 años y el último de antes. */
  previousExams: PerioExamRecord[];
  /** El mayor estadio vigente en exámenes anteriores del paciente. */
  previousStage: PerioStage | null;
  /** De más reciente a más antigua. */
  versions: PerioDiagnosisVersion[];
}

export interface AddPerioDiagnosisInput extends PerioDiagnosisDecision {
  examId: string;
  version: number;
  inputs: PerioDiagnosisInputs;
  suggestion: PerioDiagnosisSuggestion;
  reason: string | null;
  authorId: string;
}

export interface PerioDiagnosisRepository {
  /** `null` si el examen no existe, es de otro paciente o de otra clínica. */
  load(patientId: string, examId: string): Promise<PerioDiagnosisSource | null>;
  /** `conflict` si esa versión ya existe (otra persona guardó antes). */
  add(input: AddPerioDiagnosisInput): Promise<'ok' | 'conflict'>;
}
