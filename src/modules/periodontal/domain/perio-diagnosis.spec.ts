import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PERIO_DIAGNOSIS_VECTORS,
  buildExam,
  contextOf,
} from './__fixtures__/perio-diagnosis-cases';
import {
  EMPTY_PERIO_DIAGNOSIS_INPUTS,
  suggestPerioDiagnosis,
  type PerioDiagnosisContext,
} from './perio-diagnosis';

// Lo que propone la API para cada vector; la web prueba sus textos con una
// copia de este fichero. Tras cambiar las reglas a propósito:
// PERIO_VECTORS_UPDATE=1 npx jest perio-diagnosis.spec
const SUGGESTIONS = join(
  __dirname,
  '__fixtures__/perio-diagnosis-suggestions.json',
);

const DEEP = { '16': [6, 0], '26': [6, 0] };

function suggest(over: Partial<PerioDiagnosisContext> = {}) {
  return suggestPerioDiagnosis({
    exam: buildExam({ interdental: DEEP }),
    previousExams: [],
    inputs: EMPTY_PERIO_DIAGNOSIS_INPUTS,
    ageYears: 50,
    previousStage: null,
    ...over,
  });
}
const inputs = (over: Partial<typeof EMPTY_PERIO_DIAGNOSIS_INPUTS>) => ({
  ...EMPTY_PERIO_DIAGNOSIS_INPUTS,
  ...over,
});

describe('suggestPerioDiagnosis (DX-573)', () => {
  it.each(PERIO_DIAGNOSIS_VECTORS.map((v) => [v.id, v] as const))(
    'vector %s',
    (_, vector) => {
      const s = suggestPerioDiagnosis(contextOf(vector));
      expect({
        outcome: s.outcome,
        stage: s.stage,
        extent: s.extent,
        grade: s.grade,
        decisiveStage: s.stageCriteria
          .filter((c) => c.decisive)
          .map((c) => c.code),
        decisiveGrade: s.gradeCriteria
          .filter((c) => c.decisive)
          .map((c) => c.code),
      }).toEqual(vector.expected);
    },
  );

  it('los vectores cubren los cuatro estadios y los tres grados', () => {
    const of = (key: 'stage' | 'grade') =>
      [
        ...new Set(
          PERIO_DIAGNOSIS_VECTORS.flatMap((v) => v.expected[key] ?? []),
        ),
      ].sort();
    expect(of('stage')).toEqual(['I', 'II', 'III', 'IV']);
    expect(of('grade')).toEqual(['A', 'B', 'C']);
  });

  it('las sugerencias completas son las que comparte con la web', () => {
    const now = Object.fromEntries(
      PERIO_DIAGNOSIS_VECTORS.map((v) => [
        v.id,
        suggestPerioDiagnosis(contextOf(v)),
      ]),
    );
    if (process.env.PERIO_VECTORS_UPDATE === '1') {
      writeFileSync(SUGGESTIONS, `${JSON.stringify(now, null, 1)}\n`);
    }
    expect(JSON.parse(readFileSync(SUGGESTIONS, 'utf8'))).toEqual(now);
  });

  describe('estadio', () => {
    it.each([
      [1, 'I'],
      [2, 'I'],
      [3, 'II'],
      [4, 'II'],
      [5, 'III'],
    ])('NIC interproximal máximo de %i mm → %s', (cal, stage) => {
      const m = [3, cal - 3];
      const exam = buildExam({ interdental: { '16': m, '26': m } });
      expect(suggest({ exam }).stage).toBe(stage);
    });

    it.each([
      [14, 'I'],
      [15, 'II'],
      [33, 'II'],
      [34, 'III'],
    ])('sin sondaje, pérdida ósea del %i %% → %s', (percent, stage) => {
      const s = suggest({
        exam: { examDate: '2026-10-01', sites: [], teeth: [] },
        inputs: inputs({ boneLossPercent: percent }),
      });
      expect(s).toMatchObject({ outcome: 'SUGGESTED', stage, extent: null });
      expect(s.missing).toContain('INTERDENTAL_PROBING');
    });

    it('los factores del IV no suben un caso sin la gravedad del III', () => {
      const s = suggest({
        exam: buildExam({
          interdental: { '16': [4, 0], '26': [4, 0] },
          mobility: { '31': 3 },
        }),
        inputs: inputs({ complexRehabilitation: true }),
      });
      expect(s.stage).toBe('II');
      expect(s.cautions).toContain('STAGE_IV_FACTORS_IGNORED');
    });

    it('de 1 a 4 dientes perdidos suben a III y no a IV', () => {
      const exam = buildExam({ interdental: { '16': [3, -2], '26': [3, -2] } });
      const at = (teethLostPerio: number) =>
        suggest({ exam, inputs: inputs({ teethLostPerio }) }).stage;
      expect([at(0), at(1), at(4), at(5)]).toEqual(['I', 'III', 'III', 'IV']);
    });

    it('NIC vestibular ≥ 3 con bolsa ≥ 3 en dos dientes es caso, pero el estadio pide la pérdida ósea', () => {
      const exam = buildExam({ interdental: {} });
      const sites = exam.sites.map((s) =>
        s.site === 'B' && [16, 15].includes(s.toothFdi)
          ? { ...s, probingMm: 3, recessionMm: 0 }
          : s,
      );
      const s = suggest({ exam: { ...exam, sites } });
      expect(s.outcome).toBe('INSUFFICIENT');
      expect(s.missing).toContain('BONE_LOSS');
      expect(
        suggest({
          exam: { ...exam, sites },
          inputs: inputs({ boneLossPercent: 20 }),
        }).stage,
      ).toBe('II');
    });

    it('un diente omitido no cuenta, aunque tenga medidas', () => {
      const exam = buildExam({ interdental: { '16': [9, 0], '26': [3, 0] } });
      const teeth = [{ toothFdi: 16, mobility: 3, skipped: true }];
      expect(suggest({ exam: { ...exam, teeth } }).outcome).toBe('NO_CASE');
    });

    it('los incisivos centrales son vecinos; arriba y abajo, no', () => {
      const at = (a: string, b: string) =>
        suggest({
          exam: buildExam({ interdental: { [a]: [4, 0], [b]: [4, 0] } }),
        }).outcome;
      expect(at('11', '21')).toBe('NO_CASE');
      expect(at('41', '31')).toBe('NO_CASE');
      expect(at('11', '41')).toBe('SUGGESTED');
      expect(at('11', '22')).toBe('SUGGESTED');
    });
  });

  it('la extensión pasa a generalizada desde el 30 % de los dientes', () => {
    const at = (teeth: number) =>
      suggest({
        exam: buildExam({
          interdental: Object.fromEntries(
            [17, 16, 15, 14, 24, 25, 26, 27, 36]
              .slice(0, teeth)
              .map((t) => [String(t), [6, 0]]),
          ),
          // 20 dientes en boca: 6 son justo el 30 %.
          skipped: [31, 32, 33, 41, 42, 43, 44, 34],
        }),
      });
    expect(at(5).extent).toBe('LOCALIZED');
    expect(at(6).extent).toBe('GENERALIZED');
    expect(at(6).extentDetail).toEqual({
      affectedTeeth: 6,
      examinedTeeth: 20,
      percent: 30,
      thresholdMm: 5,
    });
  });

  describe('grado', () => {
    const before = (examDate: string, mm: number) =>
      buildExam({ interdental: { '16': [mm, 0], '26': [6, 0] } }, examDate);

    it('un histórico corto y estable no baja a A: se avisa', () => {
      const s = suggest({ previousExams: [before('2025-10-01', 6)] });
      expect(s.grade).toBe('B');
      expect(s.gradeCriteria[0].code).toBe('ASSUMED_B');
      expect(s.cautions).toContain('SHORT_FOLLOW_UP');
    });

    it('5 años justos con 1 mm → B; con 2 mm → C', () => {
      const at = (mm: number) =>
        suggest({ previousExams: [before('2021-10-01', mm)] });
      expect(at(5).gradeCriteria[0]).toMatchObject({
        code: 'PROGRESSION',
        grade: 'B',
        value: 1,
        teeth: [16],
        baselineExamDate: '2021-10-01',
      });
      expect(at(4).grade).toBe('C');
    });

    it('2 mm repartidos en más de 5 años no prueban un C', () => {
      const s = suggest({ previousExams: [before('2016-10-01', 4)] });
      expect(s.gradeCriteria[0].code).toBe('ASSUMED_B');
    });

    it.each([
      [12, 'A'],
      [12.5, 'B'],
      [50, 'B'],
      [51, 'C'],
    ])('pérdida ósea del %d %% a los 50 años → %s', (percent, grade) => {
      const s = suggest({ inputs: inputs({ boneLossPercent: percent }) });
      expect(s.grade).toBe(grade);
    });

    it('sin fecha de nacimiento no usa el % por edad: la pide', () => {
      const s = suggest({
        ageYears: null,
        inputs: inputs({ boneLossPercent: 90 }),
      });
      expect(s.gradeCriteria[0].code).toBe('ASSUMED_B');
      expect(s.missing).toContain('BIRTH_DATE');
    });

    it('fumar poco sube de A a B, y nunca baja un C', () => {
      const at = (boneLossPercent: number) =>
        suggest({
          inputs: inputs({ boneLossPercent, smoking: 'LESS_THAN_10' }),
        }).grade;
      expect(at(5)).toBe('B');
      expect(at(80)).toBe('C');
    });
  });

  describe('lo que falta y los avisos', () => {
    it('pide todos los datos que nadie ha contestado', () => {
      expect(suggest({ ageYears: null }).missing).toEqual([
        'BONE_LOSS',
        'TEETH_LOST',
        'VERTICAL_BONE_LOSS',
        'COMPLEX_REHABILITATION',
        'SMOKING',
        'DIABETES',
        'BIRTH_DATE',
      ]);
    });

    it('a medio medir no descarta: faltan datos', () => {
      const exam = buildExam({ interdental: {} });
      const s = suggest({
        exam: { ...exam, sites: exam.sites.filter((x) => x.toothFdi !== 17) },
      });
      expect(s.outcome).toBe('INSUFFICIENT');
      expect(s.cautions).toEqual(['PARTIAL_EXAM']);
    });

    it('avisa si el NIC que decide sale de una recesión sin anotar', () => {
      const exam = buildExam({ interdental: DEEP });
      const sites = exam.sites.map((s) => ({ ...s, recessionMm: null }));
      expect(suggest({ exam: { ...exam, sites } }).cautions).toContain(
        'RECESSION_NOT_RECORDED',
      );
      expect(suggest().cautions).toEqual([]);
    });

    it('avisa si todo sondea 3 mm o menos y no hay recesión', () => {
      const s = suggest({
        exam: buildExam({ interdental: { '16': [3, 0], '26': [2, 0] } }),
      });
      expect(s.stage).toBe('II');
      expect(s.cautions).toContain('SHALLOW_POCKETS');
    });

    it('avisa si antes se confirmó un estadio mayor, también si ya no es caso', () => {
      expect(suggest({ previousStage: 'IV' }).cautions).toEqual([
        'PREVIOUS_STAGE_HIGHER',
      ]);
      expect(suggest({ previousStage: 'III' }).cautions).toEqual([]);
      const healthy = suggest({
        previousStage: 'II',
        exam: buildExam({ interdental: {} }),
      });
      expect(healthy).toMatchObject({
        outcome: 'NO_CASE',
        cautions: ['PREVIOUS_STAGE_HIGHER'],
      });
    });
  });
});
