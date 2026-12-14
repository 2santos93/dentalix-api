import {
  AUTO_REJECTION,
  STERILIZATION_CODES,
  affectedWindow,
  autoRejectionReason,
  biFrequency,
  biMaxDaysValid,
  biResultDecision,
  cleanLine,
  cleanText,
  counterForNextLoad,
  defaultExpiresOn,
  expiresOnValid,
  inAffectedWindow,
  isExpired,
  nextSterilizerNumber,
  parseSterilizationCode,
  rejectDecision,
  releaseDecision,
  sterilizationCode,
  type LoadReleaseState,
} from './sterilization-rules';

const quarantine: LoadReleaseState = {
  status: 'QUARANTINE',
  physicalResult: 'OK',
  chemicalResult: 'OK',
  biologicalResult: 'NOT_RUN',
  containsImplants: false,
};

describe('DX-192 · reglas de liberación', () => {
  it('con químico y físico OK y sin implantables, se libera', () => {
    expect(releaseDecision(quarantine)).toEqual({ ok: true });
    expect(
      releaseDecision({ ...quarantine, biologicalResult: 'PENDING' }),
    ).toEqual({ ok: true });
  });

  it('con implantables no se libera hasta el biológico NEGATIVO', () => {
    for (const bi of ['NOT_RUN', 'PENDING'] as const) {
      expect(
        releaseDecision({
          ...quarantine,
          containsImplants: true,
          biologicalResult: bi,
        }),
      ).toMatchObject({
        ok: false,
        code: STERILIZATION_CODES.implantsNeedNegativeBi,
      });
    }
    expect(
      releaseDecision({
        ...quarantine,
        containsImplants: true,
        biologicalResult: 'NEGATIVE',
      }),
    ).toEqual({ ok: true });
  });

  it('un fallo físico o químico, o el biológico positivo, no se libera', () => {
    expect(
      releaseDecision({ ...quarantine, physicalResult: 'FAIL' }),
    ).toMatchObject({ ok: false, code: STERILIZATION_CODES.physicalFailed });
    expect(
      releaseDecision({ ...quarantine, chemicalResult: 'FAIL' }),
    ).toMatchObject({ ok: false, code: STERILIZATION_CODES.chemicalFailed });
    expect(
      releaseDecision({ ...quarantine, biologicalResult: 'POSITIVE' }),
    ).toMatchObject({
      ok: false,
      code: STERILIZATION_CODES.biologicalPositive,
    });
  });

  it('liberada o rechazada no se vuelve a decidir (ni liberar ni rechazar)', () => {
    for (const status of ['RELEASED', 'REJECTED'] as const) {
      expect(releaseDecision({ ...quarantine, status })).toMatchObject({
        ok: false,
        code: STERILIZATION_CODES.alreadyDecided,
      });
      expect(rejectDecision({ status })).toMatchObject({
        ok: false,
        code: STERILIZATION_CODES.alreadyDecided,
      });
    }
    expect(rejectDecision({ status: 'QUARANTINE' })).toEqual({ ok: true });
  });

  it('el fallo físico o químico al registrar da el motivo del rechazo automático', () => {
    expect(
      autoRejectionReason({ physicalResult: 'OK', chemicalResult: 'OK' }),
    ).toBeNull();
    expect(
      autoRejectionReason({ physicalResult: 'FAIL', chemicalResult: 'OK' }),
    ).toBe(AUTO_REJECTION.physical);
    expect(
      autoRejectionReason({ physicalResult: 'OK', chemicalResult: 'FAIL' }),
    ).toBe(AUTO_REJECTION.chemical);
    expect(
      autoRejectionReason({ physicalResult: 'FAIL', chemicalResult: 'FAIL' }),
    ).toBe(AUTO_REJECTION.physicalAndChemical);
  });
});

describe('DX-192 · indicador biológico (evento nuevo, no edición)', () => {
  it('NEGATIVE en cuarentena no cambia el estado', () => {
    expect(
      biResultDecision(
        { status: 'QUARANTINE', biologicalResult: 'PENDING' },
        'NEGATIVE',
        null,
      ),
    ).toEqual({
      ok: true,
      correction: false,
      status: 'QUARANTINE',
      rejectionReason: null,
    });
  });

  it('POSITIVE rechaza la carga, también la liberada', () => {
    for (const status of ['QUARANTINE', 'RELEASED'] as const) {
      expect(
        biResultDecision(
          { status, biologicalResult: 'PENDING' },
          'POSITIVE',
          null,
        ),
      ).toEqual({
        ok: true,
        correction: false,
        status: 'REJECTED',
        rejectionReason: AUTO_REJECTION.biological,
      });
    }
  });

  it('corregir una lectura exige motivo; repetirla es 409', () => {
    expect(
      biResultDecision(
        { status: 'RELEASED', biologicalResult: 'NEGATIVE' },
        'POSITIVE',
        null,
      ),
    ).toMatchObject({
      ok: false,
      kind: 'bad-request',
      code: STERILIZATION_CODES.correctionReasonRequired,
    });
    expect(
      biResultDecision(
        { status: 'RELEASED', biologicalResult: 'NEGATIVE' },
        'POSITIVE',
        'Lectura equivocada',
      ),
    ).toMatchObject({ ok: true, correction: true, status: 'REJECTED' });
    expect(
      biResultDecision(
        { status: 'RELEASED', biologicalResult: 'NEGATIVE' },
        'NEGATIVE',
        null,
      ),
    ).toMatchObject({
      ok: false,
      kind: 'conflict',
      code: STERILIZATION_CODES.biSame,
    });
  });

  it('una rechazada sigue rechazada aunque el biológico se corrija a NEGATIVE', () => {
    expect(
      biResultDecision(
        { status: 'REJECTED', biologicalResult: 'POSITIVE' },
        'NEGATIVE',
        'Contaminación del vial',
      ),
    ).toEqual({
      ok: true,
      correction: true,
      status: 'REJECTED',
      rejectionReason: null,
    });
  });
});

describe('DX-192 · ventana de afectados por un biológico positivo', () => {
  it('desde el último negativo anterior hasta el siguiente negativo (excluidos)', () => {
    // Carga 130 positiva; negativos en 120, 126 y 133.
    const w = affectedWindow(130, [120, 126, 133]);
    expect(w).toEqual({ afterLoadNumber: 126, beforeLoadNumber: 133 });
    const affected = [125, 126, 127, 128, 129, 130, 131, 132, 133, 134].filter(
      (n) => inAffectedWindow(n, w),
    );
    expect(affected).toEqual([127, 128, 129, 130, 131, 132]);
  });

  it('sin negativo anterior: desde la primera carga; sin siguiente: hasta hoy', () => {
    expect(affectedWindow(5, [])).toEqual({
      afterLoadNumber: null,
      beforeLoadNumber: null,
    });
    const w = affectedWindow(5, [9]);
    expect(w).toEqual({ afterLoadNumber: null, beforeLoadNumber: 9 });
    expect([1, 5, 8, 9].filter((n) => inAffectedWindow(n, w))).toEqual([
      1, 5, 8,
    ]);
    expect(affectedWindow(5, [2, 3])).toEqual({
      afterLoadNumber: 3,
      beforeLoadNumber: null,
    });
  });

  it('el negativo de la propia carga (corregido) no cuenta como frontera', () => {
    expect(affectedWindow(7, [7, 4])).toEqual({
      afterLoadNumber: 4,
      beforeLoadNumber: null,
    });
  });
});

describe('DX-192 · numeración correlativa', () => {
  it('el autoclave nuevo toma el siguiente número de la sede', () => {
    expect(nextSterilizerNumber([])).toBe(1);
    expect(nextSterilizerNumber([1, 2])).toBe(3);
    expect(nextSterilizerNumber([3, 1])).toBe(4);
  });

  it('continuar la numeración del papel: el contador solo sube', () => {
    expect(counterForNextLoad(1, 0)).toBe(0);
    expect(counterForNextLoad(125, 0)).toBe(124);
    expect(counterForNextLoad(125, 124)).toBe(124);
    expect(counterForNextLoad(124, 124)).toBeNull();
    expect(counterForNextLoad(0, 0)).toBeNull();
    expect(counterForNextLoad(1.5, 0)).toBeNull();
  });

  it('el código de la etiqueta se escribe y se lee igual', () => {
    const code = sterilizationCode({ sede: 1, sterilizer: 1, loadNumber: 125 });
    expect(code).toBe('S1-A1-125');
    expect(parseSterilizationCode(code)).toEqual({
      sede: 1,
      sterilizer: 1,
      loadNumber: 125,
    });
    expect(parseSterilizationCode('  s2-a3-0007 ')).toEqual({
      sede: 2,
      sterilizer: 3,
      loadNumber: 7,
    });
    // Guion tipográfico de un lector con otra distribución de teclado.
    expect(parseSterilizationCode('S1\u2013A1\u2013125')).toEqual({
      sede: 1,
      sterilizer: 1,
      loadNumber: 125,
    });
    for (const bad of [
      '',
      'S1-A1',
      'A1-S1-1',
      'S0-A1-1',
      'S1-A1-x',
      'S1-A1-0',
    ]) {
      expect(parseSterilizationCode(bad)).toBeNull();
    }
  });
});

describe('DX-192 · aviso de frecuencia del biológico y vencimiento', () => {
  const now = new Date('2027-02-19T12:00:00Z');
  const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);

  it('avisa si pasan MÁS de los días de la clínica sin un negativo', () => {
    expect(
      biFrequency({
        maxDays: 7,
        now,
        lastNegativeAt: daysAgo(7),
        firstLoadAt: daysAgo(30),
      }),
    ).toMatchObject({ overdue: false, daysWithoutNegative: 7 });
    expect(
      biFrequency({
        maxDays: 7,
        now,
        lastNegativeAt: daysAgo(8),
        firstLoadAt: daysAgo(30),
      }),
    ).toMatchObject({ overdue: true, daysWithoutNegative: 8 });
  });

  it('sin ningún negativo cuenta desde la primera carga; sin cargas, no avisa', () => {
    expect(
      biFrequency({
        maxDays: 7,
        now,
        lastNegativeAt: null,
        firstLoadAt: daysAgo(2),
      }),
    ).toMatchObject({ overdue: false, daysWithoutNegative: 2 });
    expect(
      biFrequency({
        maxDays: 7,
        now,
        lastNegativeAt: null,
        firstLoadAt: daysAgo(9),
      }),
    ).toMatchObject({ overdue: true });
    expect(
      biFrequency({ maxDays: 7, now, lastNegativeAt: null, firstLoadAt: null }),
    ).toEqual({
      overdue: false,
      lastNegativeAt: null,
      daysWithoutNegative: null,
      maxDays: 7,
    });
  });

  it('la frecuencia de la clínica va de 1 a 30 días', () => {
    expect([0, 1, 7, 30, 31, 2.5].map(biMaxDaysValid)).toEqual([
      false,
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it('vencimiento: día del ciclo + 30 por defecto, hasta un año, vencido el día siguiente', () => {
    expect(defaultExpiresOn('2027-02-19')).toBe('2027-03-21');
    expect(expiresOnValid('2027-02-19', '2027-02-19')).toBe(true);
    expect(expiresOnValid('2027-02-18', '2027-02-19')).toBe(false);
    expect(expiresOnValid('2028-02-20', '2027-02-19')).toBe(false);
    expect(isExpired('2027-03-21', '2027-03-21')).toBe(false);
    expect(isExpired('2027-03-21', '2027-03-22')).toBe(true);
  });

  it('textos: una línea con su tope; el contenido admite saltos de línea', () => {
    expect(cleanLine('  Autoclave 1 ', 120, 'x')).toEqual({
      ok: true,
      value: 'Autoclave 1',
    });
    expect(cleanLine('a\nb', 120, 'x')).toEqual({ ok: false, message: 'x' });
    expect(cleanLine('   ', 120, 'x')).toEqual({ ok: false, message: 'x' });
    expect(cleanText('Fresas\nCuretas', 1000, 'x')).toEqual({
      ok: true,
      value: 'Fresas\nCuretas',
    });
  });
});
