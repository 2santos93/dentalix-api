import type { PerioSite } from '@prisma/client';
import type {
  PerioDiagnosisContext,
  PerioDiagnosisExam,
  PerioDiagnosisInputs,
  PerioDiagnosisSuggestion,
} from '../perio-diagnosis';
import data from './perio-diagnosis-vectors.json';

/** [sondaje, recesión] de los cuatro sitios interproximales de cada diente. */
interface VectorExam {
  interdental: Record<string, number[] | undefined>;
  furcation?: Record<string, number | undefined>;
  mobility?: Record<string, number | undefined>;
  skipped?: number[];
}

export interface PerioDiagnosisVector {
  id: string;
  source: string;
  ageYears: number | null;
  exam: VectorExam;
  previousExams?: (VectorExam & { examDate: string })[];
  inputs: PerioDiagnosisInputs;
  expected: Pick<
    PerioDiagnosisSuggestion,
    'outcome' | 'stage' | 'extent' | 'grade'
  > & { decisiveStage: string[]; decisiveGrade: string[] };
}

export const PERIO_DIAGNOSIS_VECTORS =
  data.vectors as unknown as PerioDiagnosisVector[];

const TEETH_28 = [1, 2, 3, 4].flatMap((q) =>
  [1, 2, 3, 4, 5, 6, 7].map((t) => q * 10 + t),
);
const SITES: PerioSite[] = ['MB', 'B', 'DB', 'ML', 'L', 'DL'];

export function buildExam(
  exam: VectorExam,
  examDate: string = data.examDate,
): PerioDiagnosisExam {
  const skipped = new Set(exam.skipped ?? []);
  return {
    examDate,
    sites: TEETH_28.filter((t) => !skipped.has(t)).flatMap((toothFdi) =>
      SITES.map((site) => {
        const measured = exam.interdental[String(toothFdi)];
        const facial = site === 'B' || site === 'L';
        const [probingMm, recessionMm] =
          measured && !facial ? measured : [2, -2];
        return {
          toothFdi,
          site,
          probingMm,
          recessionMm,
          furcation:
            site === 'B' ? (exam.furcation?.[String(toothFdi)] ?? null) : null,
          bleeding: false,
          suppuration: false,
          plaque: false,
          calculus: false,
        };
      }),
    ),
    teeth: [
      ...[...skipped].map((toothFdi) => ({
        toothFdi,
        mobility: null,
        skipped: true,
      })),
      ...Object.entries(exam.mobility ?? {}).map(([tooth, mobility]) => ({
        toothFdi: Number(tooth),
        mobility: mobility ?? null,
        skipped: false,
      })),
    ],
  };
}

export function contextOf(vector: PerioDiagnosisVector): PerioDiagnosisContext {
  return {
    exam: buildExam(vector.exam),
    previousExams: (vector.previousExams ?? []).map((p) =>
      buildExam(p, p.examDate),
    ),
    inputs: vector.inputs,
    ageYears: vector.ageYears,
    previousStage: null,
  };
}
