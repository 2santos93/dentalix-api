import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ageInYears } from '../../../odontogram/domain/dentition';
import {
  MEDICAL_HISTORY_REPOSITORY,
  type MedicalHistoryRepository,
} from '../../../medical-history/domain/ports/medical-history-repository.port';
import type { MedicalHistory } from '../../../medical-history/domain/entities/medical-history.entity';
import {
  PATIENT_REPOSITORY,
  type PatientRepository,
} from '../../../patients/domain/ports/patient-repository.port';
import type {
  PerioDiagnosisAnamnesis,
  PerioDiagnosisDecision,
  PerioDiagnosisView,
} from '../../domain/entities/perio-diagnosis.entity';
import {
  EMPTY_PERIO_DIAGNOSIS_INPUTS,
  suggestPerioDiagnosis,
  type PerioDiagnosisInputs,
} from '../../domain/perio-diagnosis';
import {
  PERIO_DIAGNOSIS_REPOSITORY,
  type PerioDiagnosisRepository,
  type PerioDiagnosisSource,
} from '../../domain/ports/perio-diagnosis-repository.port';
import { PERIO_EXAM_NOT_FOUND_MESSAGE } from './perio-exams.use-cases';

export const PERIO_DIAGNOSIS_REASON = { min: 10, max: 500 } as const;

export const PERIO_DIAGNOSIS_MESSAGES = {
  draft: 'Finaliza el examen antes de diagnosticar',
  conflict:
    'Otra persona guardó antes un diagnóstico de este examen. Recarga para verlo y añade una adenda si hace falta.',
  periodontitisFields:
    'Con periodontitis hay que indicar el estadio, la extensión y el grado',
  noPeriodontitisFields:
    'Sin periodontitis no se indica estadio, extensión ni grado',
  reasonRequired: `Para cambiar un diagnóstico confirmado, escribe el motivo de la adenda (${PERIO_DIAGNOSIS_REASON.min} a ${PERIO_DIAGNOSIS_REASON.max} caracteres)`,
  reasonNotAllowed: 'El motivo solo se escribe al cambiar un diagnóstico',
} as const;

/** Lo que la anamnesis vigente responde sobre tabaco y diabetes. */
export function anamnesisForPerio(
  history: MedicalHistory | null,
): PerioDiagnosisAnamnesis {
  const smoking = history?.habits?.tabaquismo;
  return {
    smoking: smoking?.estado ?? null,
    cigarettesPerDay: smoking?.porDia ?? null,
    diabetes:
      history?.conditions.find((c) => c.codigo === 'DIABETES')?.estado ?? null,
  };
}

/**
 * Respuestas de partida. Solo lo que la anamnesis deja claro: quien fuma sin
 * decir cuánto, o tiene diabetes (falta su HbA1c), queda sin contestar.
 */
export function inputsFromAnamnesis(
  a: PerioDiagnosisAnamnesis,
): PerioDiagnosisInputs {
  const cigarettes = a.cigarettesPerDay;
  return {
    ...EMPTY_PERIO_DIAGNOSIS_INPUTS,
    smoking:
      a.smoking === 'NO'
        ? 'NON_SMOKER'
        : a.smoking === 'SI' && cigarettes !== null && cigarettes > 0
          ? cigarettes >= 10
            ? 'TEN_OR_MORE'
            : 'LESS_THAN_10'
          : null,
    diabetes: a.diabetes === 'NO' ? 'NO_DIABETES' : null,
  };
}

/** Carga el examen FINAL y arma la vista con esos datos de entrada. */
@Injectable()
export class PerioDiagnosisReader {
  constructor(
    @Inject(PERIO_DIAGNOSIS_REPOSITORY)
    private readonly diagnoses: PerioDiagnosisRepository,
    @Inject(PATIENT_REPOSITORY) private readonly patients: PatientRepository,
    @Inject(MEDICAL_HISTORY_REPOSITORY)
    private readonly histories: MedicalHistoryRepository,
  ) {}

  async read(
    patientId: string,
    examId: string,
    answered?: PerioDiagnosisInputs,
  ): Promise<PerioDiagnosisView> {
    const source = await this.diagnoses.load(patientId, examId);
    if (!source) throw new NotFoundException(PERIO_EXAM_NOT_FOUND_MESSAGE);
    if (source.exam.status !== 'FINAL') {
      throw new ConflictException(PERIO_DIAGNOSIS_MESSAGES.draft);
    }
    const [patient, history] = await Promise.all([
      this.patients.findById(patientId),
      this.histories.getLatest(patientId),
    ]);
    const anamnesis = anamnesisForPerio(history);
    const [current = null, ...older] = source.versions;
    const inputs =
      answered ?? current?.inputs ?? inputsFromAnamnesis(anamnesis);
    return {
      examId,
      current,
      history: older,
      inputs,
      anamnesis,
      suggestion: this.suggest(source, inputs, patient?.birthDate ?? null),
    };
  }

  private suggest(
    source: PerioDiagnosisSource,
    inputs: PerioDiagnosisInputs,
    birthDate: Date | null,
  ) {
    const { exam, previousExams, previousStage } = source;
    return suggestPerioDiagnosis({
      exam,
      previousExams,
      previousStage,
      inputs,
      ageYears: birthDate
        ? ageInYears(birthDate.toISOString().slice(0, 10), exam.examDate)
        : null,
    });
  }
}

@Injectable()
export class GetPerioDiagnosisUseCase {
  constructor(private readonly reader: PerioDiagnosisReader) {}

  /** Con `inputs`, la sugerencia para esas respuestas; no guarda nada. */
  execute(
    patientId: string,
    examId: string,
    inputs?: PerioDiagnosisInputs,
  ): Promise<PerioDiagnosisView> {
    return this.reader.read(patientId, examId, inputs);
  }
}

export interface ConfirmPerioDiagnosisInput extends PerioDiagnosisDecision {
  inputs: PerioDiagnosisInputs;
  /** La versión que el profesional tenía delante (0: ninguna). */
  expectedVersion: number;
  reason: string | null;
}

@Injectable()
export class ConfirmPerioDiagnosisUseCase {
  constructor(
    private readonly reader: PerioDiagnosisReader,
    @Inject(PERIO_DIAGNOSIS_REPOSITORY)
    private readonly diagnoses: PerioDiagnosisRepository,
  ) {}

  /**
   * Guarda lo que el profesional confirma. La primera vez es la versión 1; las
   * siguientes son adendas, con motivo. La sugerencia que se archiva la
   * calcula el servidor con los mismos datos: nunca llega del cliente.
   */
  async execute(
    patientId: string,
    examId: string,
    input: ConfirmPerioDiagnosisInput,
    authorId: string,
  ): Promise<PerioDiagnosisView> {
    const { condition, stage, extent, grade, inputs, expectedVersion } = input;
    const values = [stage, extent, grade];
    if (condition === 'PERIODONTITIS' && values.some((v) => v === null)) {
      throw new BadRequestException(
        PERIO_DIAGNOSIS_MESSAGES.periodontitisFields,
      );
    }
    if (condition !== 'PERIODONTITIS' && values.some((v) => v !== null)) {
      throw new BadRequestException(
        PERIO_DIAGNOSIS_MESSAGES.noPeriodontitisFields,
      );
    }
    const reason = input.reason?.trim() || null;
    if (expectedVersion === 0 && reason !== null) {
      throw new BadRequestException(PERIO_DIAGNOSIS_MESSAGES.reasonNotAllowed);
    }
    if (
      expectedVersion > 0 &&
      (reason === null ||
        reason.length < PERIO_DIAGNOSIS_REASON.min ||
        reason.length > PERIO_DIAGNOSIS_REASON.max)
    ) {
      throw new BadRequestException(PERIO_DIAGNOSIS_MESSAGES.reasonRequired);
    }
    const view = await this.reader.read(patientId, examId, inputs);
    if ((view.current?.version ?? 0) !== expectedVersion) {
      throw new ConflictException(PERIO_DIAGNOSIS_MESSAGES.conflict);
    }
    const saved = await this.diagnoses.add({
      examId,
      version: expectedVersion + 1,
      condition,
      stage,
      extent,
      grade,
      inputs,
      suggestion: view.suggestion,
      reason,
      authorId,
    });
    if (saved === 'conflict') {
      throw new ConflictException(PERIO_DIAGNOSIS_MESSAGES.conflict);
    }
    return this.reader.read(patientId, examId);
  }
}
