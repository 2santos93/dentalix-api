import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  assertMilestoneFits,
  deriveImplantStatus,
  normalizeMilestone,
  type NormalizedMilestone,
} from './implant-milestone';

const TODAY = '2026-10-17';
const live = (
  kind: NormalizedMilestone['kind'],
  occurredOn = '2026-10-10',
) => ({ kind, occurredOn, voidedAt: null });
const voided = (kind: NormalizedMilestone['kind']) => ({
  ...live(kind),
  voidedAt: new Date('2026-10-11T00:00:00Z'),
});

describe('deriveImplantStatus (DX-296)', () => {
  it.each([
    ['sin hitos, colocado', [], 'PLACED'],
    [
      'segunda fase y control',
      [live('SECOND_STAGE'), live('CONTROL')],
      'PLACED',
    ],
    ['carga', [live('LOADING'), live('CONTROL')], 'LOADED'],
    ['carga anulada', [voided('LOADING')], 'PLACED'],
    ['el final manda', [live('LOADING'), live('FAILED')], 'FAILED'],
    ['retirado', [live('REMOVED')], 'REMOVED'],
    ['final anulado', [live('LOADING'), voided('REMOVED')], 'LOADED'],
  ] as const)('%s', (_name, milestones, status) => {
    expect(deriveImplantStatus(milestones)).toBe(status);
  });
});

describe('normalizeMilestone', () => {
  it('sin fecha, hoy en la sede; la nota vacía queda en null', () => {
    expect(normalizeMilestone({ kind: 'CONTROL', note: '  ' }, TODAY)).toEqual({
      kind: 'CONTROL',
      occurredOn: TODAY,
      prosthesisType: null,
      note: null,
    });
  });

  it.each([
    [{}, 'Indica el tipo de hito'],
    [
      { kind: 'CONTROL', occurredOn: '2026-02-30' },
      'La fecha del hito no existe en el calendario',
    ],
    [
      { kind: 'CONTROL', occurredOn: '2026-10-18' },
      'La fecha del hito no puede ser posterior a hoy',
    ],
    [
      { kind: 'LOADING' },
      'Indica el tipo de prótesis con el que se cargó el implante',
    ],
    [
      { kind: 'CONTROL', prosthesisType: 'OVERDENTURE' },
      'El tipo de prótesis solo se indica en la carga',
    ],
    [
      { kind: 'FAILED', note: ' x ' },
      'El motivo del retiro o del fracaso es obligatorio (al menos 3 caracteres)',
    ],
    [
      { kind: 'CONTROL', note: 'n'.repeat(501) },
      'La nota admite como mucho 500 caracteres',
    ],
  ] as const)('400: %j', (input, message) => {
    expect(() => normalizeMilestone(input, TODAY)).toThrow(
      new BadRequestException(message),
    );
  });
});

describe('assertMilestoneFits', () => {
  const implant = {
    kind: 'IMPLANT' as const,
    placedOn: '2026-10-01',
    voidedAt: null,
    milestones: [],
  };
  const milestone = (
    kind: NormalizedMilestone['kind'],
    occurredOn = '2026-10-10',
  ): NormalizedMilestone => ({
    kind,
    occurredOn,
    prosthesisType: null,
    note: null,
  });

  it('admite el mismo día de la colocación (carga inmediata)', () => {
    expect(() =>
      assertMilestoneFits(implant, milestone('LOADING', '2026-10-01')),
    ).not.toThrow();
  });

  it('un pilar se retira, pero no se carga ni se controla', () => {
    const abutment = { ...implant, kind: 'ABUTMENT' as const };
    expect(() =>
      assertMilestoneFits(abutment, milestone('REMOVED')),
    ).not.toThrow();
    expect(() => assertMilestoneFits(abutment, milestone('CONTROL'))).toThrow(
      BadRequestException,
    );
  });

  it('409 sobre un implante anulado o con un segundo final', () => {
    expect(() =>
      assertMilestoneFits(
        { ...implant, voidedAt: new Date() },
        milestone('CONTROL'),
      ),
    ).toThrow(ConflictException);
    expect(() =>
      assertMilestoneFits(
        { ...implant, milestones: [live('REMOVED')] },
        milestone('FAILED'),
      ),
    ).toThrow(ConflictException);
  });

  it('400 antes de la colocación, después del final o un final con hitos posteriores', () => {
    expect(() =>
      assertMilestoneFits(implant, milestone('CONTROL', '2026-09-30')),
    ).toThrow('La fecha del hito no puede ser anterior a la colocación');
    const ended = { ...implant, milestones: [live('REMOVED')] };
    expect(() =>
      assertMilestoneFits(ended, milestone('CONTROL', '2026-10-11')),
    ).toThrow(/posterior al retiro o fracaso/);
    // Un control anterior que faltaba por registrar sí cabe.
    expect(() =>
      assertMilestoneFits(ended, milestone('CONTROL', '2026-10-09')),
    ).not.toThrow();
    expect(() =>
      assertMilestoneFits(
        { ...implant, milestones: [live('CONTROL', '2026-10-12')] },
        milestone('FAILED'),
      ),
    ).toThrow(/Hay hitos posteriores/);
  });
});
