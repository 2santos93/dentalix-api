import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CatalogKind } from '@prisma/client';
import { UpdateCatalogItemUseCase } from './update-catalog-item.use-case';
import { DentalCatalogItem } from '../../domain/entities/dental-catalog-item.entity';
import {
  CreateDentalCatalogItemRepoInput,
  DentalCatalogRepository,
  UpdateDentalCatalogItemRepoInput,
} from '../../domain/ports/dental-catalog-repository.port';
import type { CatalogNoteTemplateReader } from '../../domain/ports/catalog-note-template-reader.port';

const ACTOR = '00000000-0000-4000-8000-0000000000aa';

function fakeItem(
  overrides: Partial<DentalCatalogItem> = {},
): DentalCatalogItem {
  return {
    id: 'c1',
    tenantId: 't1',
    code: 'CAR-001',
    category: null,
    kind: CatalogKind.DIAGNOSIS,
    labelEs: 'Caries',
    labelEn: null,
    labelPt: null,
    color: '#FF0000',
    defaultPrice: null,
    allowDiscount: true,
    requiresPostOpCheck: false,
    postOpCheckAfterDays: 1,
    durationMinutes: null,
    warrantyMonths: null,
    warrantyConditions: null,
    active: true,
    clinicalNoteTemplateId: null,
    suggestedClinicalNoteTemplateId: null,
    patientDescription: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/** DX-455: sin plantillas; los casos del vínculo traen su propio lector. */
const noTemplates: CatalogNoteTemplateReader = {
  find: () => Promise.resolve(null),
};

function makeRepo(
  overrides: Partial<DentalCatalogRepository> = {},
): DentalCatalogRepository {
  return {
    create: (input: CreateDentalCatalogItemRepoInput) =>
      Promise.reject(
        new Error(
          `not implemented in this fake: create(${JSON.stringify(input)})`,
        ),
      ),
    findById: (): Promise<DentalCatalogItem | null> => Promise.resolve(null),
    list: (): Promise<DentalCatalogItem[]> => Promise.resolve([]),
    findByIds: () => Promise.resolve([]),
    listDirectory: () =>
      Promise.reject(new Error('not implemented in this fake')),
    update: (): Promise<DentalCatalogItem> =>
      Promise.reject(new Error('not implemented in this fake')),
    ...overrides,
  };
}

describe('UpdateCatalogItemUseCase', () => {
  it('updates fields and returns the updated entity', async () => {
    const existing = fakeItem();
    const updated = fakeItem({ labelEs: 'Caries profunda', active: false });
    let receivedId: string | undefined;
    let receivedPatch: UpdateDentalCatalogItemRepoInput | undefined;
    const repo = makeRepo({
      findById: (id: string) =>
        Promise.resolve(id === existing.id ? existing : null),
      update: (id: string, patch: UpdateDentalCatalogItemRepoInput) => {
        receivedId = id;
        receivedPatch = patch;
        return Promise.resolve(updated);
      },
    });
    const uc = new UpdateCatalogItemUseCase(repo, noTemplates);

    const result = await uc.execute(
      existing.id,
      {
        labelEs: 'Caries profunda',
        active: false,
      },
      ACTOR,
    );

    expect(result).toBe(updated);
    expect(receivedId).toBe(existing.id);
    expect(receivedPatch).toEqual({
      labelEs: 'Caries profunda',
      active: false,
    });
  });

  it('throws NotFoundException when the item does not exist (or belongs to another tenant)', async () => {
    const repo = makeRepo({
      findById: () => Promise.resolve(null),
      update: () => Promise.reject(new Error('update should not be called')),
    });
    const uc = new UpdateCatalogItemUseCase(repo, noTemplates);

    await expect(
      uc.execute('missing-id', { active: false }, ACTOR),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects an invalid hex color in the patch', async () => {
    const existing = fakeItem();
    const repo = makeRepo({
      findById: (id: string) =>
        Promise.resolve(id === existing.id ? existing : null),
      update: () => Promise.reject(new Error('update should not be called')),
    });
    const uc = new UpdateCatalogItemUseCase(repo, noTemplates);

    await expect(
      uc.execute(existing.id, { color: 'not-a-color' }, ACTOR),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an invalid kind in the patch', async () => {
    const existing = fakeItem();
    const repo = makeRepo({
      findById: (id: string) =>
        Promise.resolve(id === existing.id ? existing : null),
      update: () => Promise.reject(new Error('update should not be called')),
    });
    const uc = new UpdateCatalogItemUseCase(repo, noTemplates);

    const maliciousPatch = {
      kind: 'NOT_A_KIND',
    } as unknown as Parameters<typeof uc.execute>[1];

    await expect(
      uc.execute(existing.id, maliciousPatch, ACTOR),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows a patch without color/kind to pass through untouched', async () => {
    const existing = fakeItem();
    let receivedPatch: UpdateDentalCatalogItemRepoInput | undefined;
    const repo = makeRepo({
      findById: (id: string) =>
        Promise.resolve(id === existing.id ? existing : null),
      update: (_id: string, patch: UpdateDentalCatalogItemRepoInput) => {
        receivedPatch = patch;
        return Promise.resolve(fakeItem({ category: 'X' }));
      },
    });
    const uc = new UpdateCatalogItemUseCase(repo, noTemplates);

    await uc.execute(existing.id, { category: 'X' }, ACTOR);

    expect(receivedPatch).toEqual({ category: 'X' });
  });

  it('normalizes code (trim) in the patch when present', async () => {
    const existing = fakeItem();
    let receivedPatch: UpdateDentalCatalogItemRepoInput | undefined;
    const repo = makeRepo({
      findById: (id: string) =>
        Promise.resolve(id === existing.id ? existing : null),
      update: (_id: string, patch: UpdateDentalCatalogItemRepoInput) => {
        receivedPatch = patch;
        return Promise.resolve(fakeItem({ code: 'CAR-002' }));
      },
    });
    const uc = new UpdateCatalogItemUseCase(repo, noTemplates);

    await uc.execute(existing.id, { code: '  CAR-002  ' }, ACTOR);

    expect(receivedPatch?.code).toBe('CAR-002');
  });
});

describe('UpdateCatalogItemUseCase · allowDiscount (DX-105)', () => {
  it('pasa allowDiscount al repositorio y devuelve la entidad actualizada', async () => {
    let received: UpdateDentalCatalogItemRepoInput | undefined;
    const repo = makeRepo({
      findById: () => Promise.resolve(fakeItem()),
      update: (_id: string, patch: UpdateDentalCatalogItemRepoInput) => {
        received = patch;
        return Promise.resolve(
          fakeItem({ allowDiscount: patch.allowDiscount ?? true }),
        );
      },
    });
    const uc = new UpdateCatalogItemUseCase(repo, noTemplates);

    const result = await uc.execute('c1', { allowDiscount: false }, ACTOR);

    expect(received).toEqual({ allowDiscount: false });
    expect(result.allowDiscount).toBe(false);
  });
});

describe('UpdateCatalogItemUseCase — plantilla de evolución (DX-455)', () => {
  const templates = (
    rows: { id: string; name: string; active: boolean }[],
  ): CatalogNoteTemplateReader => ({
    find: (id) => Promise.resolve(rows.find((r) => r.id === id) ?? null),
  });
  const procedure = fakeItem({ kind: CatalogKind.PROCEDURE });

  function capture() {
    const patches: UpdateDentalCatalogItemRepoInput[] = [];
    const repo = makeRepo({
      findById: () => Promise.resolve(procedure),
      update: (_id, patch) => {
        patches.push(patch);
        return Promise.resolve(procedure);
      },
    });
    return { repo, patches };
  }

  it('liga una plantilla activa de la clínica', async () => {
    const { repo, patches } = capture();
    const uc = new UpdateCatalogItemUseCase(
      repo,
      templates([{ id: 'tpl-1', name: 'Resina', active: true }]),
    );
    await uc.execute('c1', { clinicalNoteTemplateId: 'tpl-1' }, ACTOR);
    expect(patches).toEqual([{ clinicalNoteTemplateId: 'tpl-1' }]);
  });

  it('null quita el vínculo sin leer la plantilla', async () => {
    const { repo, patches } = capture();
    const uc = new UpdateCatalogItemUseCase(repo, {
      find: () => Promise.reject(new Error('no debe leerse')),
    });
    await uc.execute('c1', { clinicalNoteTemplateId: null }, ACTOR);
    expect(patches).toEqual([{ clinicalNoteTemplateId: null }]);
  });

  it('404 si no existe o es de otra clínica', async () => {
    const { repo, patches } = capture();
    const uc = new UpdateCatalogItemUseCase(repo, templates([]));
    await expect(
      uc.execute('c1', { clinicalNoteTemplateId: 'tpl-x' }, ACTOR),
    ).rejects.toThrow(
      new NotFoundException(
        'Plantilla de evolución no encontrada en esta clínica',
      ),
    );
    expect(patches).toEqual([]);
  });

  it('400 si la plantilla está desactivada', async () => {
    const { repo, patches } = capture();
    const uc = new UpdateCatalogItemUseCase(
      repo,
      templates([{ id: 'tpl-1', name: 'Resina', active: false }]),
    );
    await expect(
      uc.execute('c1', { clinicalNoteTemplateId: 'tpl-1' }, ACTOR),
    ).rejects.toThrow(
      'La plantilla «Resina» está desactivada: actívala en Ajustes → Plantillas de evolución o elige otra.',
    );
    expect(patches).toEqual([]);
  });

  it('400 en un diagnóstico, o al pasar a diagnóstico con el vínculo puesto', async () => {
    const diagnosis = fakeItem({ kind: CatalogKind.DIAGNOSIS });
    const reader = templates([{ id: 'tpl-1', name: 'Resina', active: true }]);
    const onDiagnosis = new UpdateCatalogItemUseCase(
      makeRepo({ findById: () => Promise.resolve(diagnosis) }),
      reader,
    );
    await expect(
      onDiagnosis.execute('c1', { clinicalNoteTemplateId: 'tpl-1' }, ACTOR),
    ).rejects.toThrow(/Solo un procedimiento/);

    const linked = fakeItem({
      kind: CatalogKind.PROCEDURE,
      clinicalNoteTemplateId: 'tpl-1',
    });
    const toDiagnosis = new UpdateCatalogItemUseCase(
      makeRepo({ findById: () => Promise.resolve(linked) }),
      reader,
    );
    await expect(
      toDiagnosis.execute('c1', { kind: CatalogKind.DIAGNOSIS }, ACTOR),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('UpdateCatalogItemUseCase · control postoperatorio (DX-566)', () => {
  function capture(existing: DentalCatalogItem) {
    const patches: UpdateDentalCatalogItemRepoInput[] = [];
    const repo = makeRepo({
      findById: () => Promise.resolve(existing),
      update: (_id, patch) => {
        patches.push(patch);
        const { patientDescription: _description, ...rest } = patch;
        return Promise.resolve({ ...existing, ...rest });
      },
    });
    return { uc: new UpdateCatalogItemUseCase(repo, noTemplates), patches };
  }

  it('un procedimiento lo activa con sus días', async () => {
    const { uc, patches } = capture(fakeItem({ kind: CatalogKind.PROCEDURE }));
    await uc.execute(
      'c1',
      { requiresPostOpCheck: true, postOpCheckAfterDays: 3 },
      ACTOR,
    );
    expect(patches).toEqual([
      { requiresPostOpCheck: true, postOpCheckAfterDays: 3 },
    ]);
  });

  it('en un diagnóstico: 400', async () => {
    const { uc, patches } = capture(fakeItem());
    await expect(
      uc.execute('c1', { requiresPostOpCheck: true }, ACTOR),
    ).rejects.toThrow(BadRequestException);
    expect(patches).toEqual([]);
  });

  it('un procedimiento con control que pasa a diagnóstico deja de pedirlo', async () => {
    const { uc, patches } = capture(
      fakeItem({ kind: CatalogKind.PROCEDURE, requiresPostOpCheck: true }),
    );
    await uc.execute('c1', { kind: CatalogKind.DIAGNOSIS }, ACTOR);
    expect(patches).toEqual([
      { kind: CatalogKind.DIAGNOSIS, requiresPostOpCheck: false },
    ]);
  });

  it('días fuera de 1–30: 400', async () => {
    const { uc } = capture(fakeItem({ kind: CatalogKind.PROCEDURE }));
    await expect(
      uc.execute('c1', { postOpCheckAfterDays: 31 }, ACTOR),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('UpdateCatalogItemUseCase · descripción para el paciente (DX-560)', () => {
  function capture(existing: DentalCatalogItem, languages: string[]) {
    const patches: UpdateDentalCatalogItemRepoInput[] = [];
    const repo = makeRepo({
      findById: () => Promise.resolve(existing),
      update: (_id, patch) => {
        patches.push(patch);
        const { patientDescription: _description, ...rest } = patch;
        return Promise.resolve({ ...existing, ...rest });
      },
    });
    const uc = new UpdateCatalogItemUseCase(repo, noTemplates, {
      list: () => Promise.resolve(languages),
    });
    return { uc, patches };
  }

  it('la lista es el mapa entero: un idioma que no viene se quita', async () => {
    const { uc, patches } = capture(
      fakeItem({
        patientDescription: [
          { language: 'es', text: 'Antes.' },
          { language: 'en', text: 'Before.' },
        ],
      }),
      ['es', 'en'],
    );
    await uc.execute(
      'c1',
      { patientDescription: [{ language: 'es', text: 'Después.' }] },
      ACTOR,
    );
    expect(patches[0].patientDescription).toEqual({ es: 'Después.' });
  });

  it('un idioma retirado de la clínica se conserva si su texto no cambia', async () => {
    const { uc, patches } = capture(
      fakeItem({ patientDescription: [{ language: 'pt', text: 'Limpeza.' }] }),
      ['es'],
    );
    await uc.execute(
      'c1',
      { patientDescription: [{ language: 'pt', text: 'Limpeza.' }] },
      ACTOR,
    );
    expect(patches[0].patientDescription).toEqual({ pt: 'Limpeza.' });
    await expect(
      uc.execute(
        'c1',
        { patientDescription: [{ language: 'pt', text: 'Outra.' }] },
        ACTOR,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('sin el campo no se toca', async () => {
    const { uc, patches } = capture(fakeItem(), ['es']);
    await uc.execute('c1', { labelEs: 'Otra' }, ACTOR);
    expect('patientDescription' in patches[0]).toBe(false);
  });
});

describe('UpdateCatalogItemUseCase · duración (DX-283-bis)', () => {
  function capture(existing: DentalCatalogItem) {
    const patches: UpdateDentalCatalogItemRepoInput[] = [];
    const repo = makeRepo({
      findById: () => Promise.resolve(existing),
      update: (_id, patch) => {
        patches.push(patch);
        return Promise.resolve({ ...existing, ...patch } as DentalCatalogItem);
      },
    });
    return { uc: new UpdateCatalogItemUseCase(repo, noTemplates), patches };
  }

  it('fija la duración', async () => {
    const { uc, patches } = capture(fakeItem({ kind: CatalogKind.PROCEDURE }));
    const result = await uc.execute('c1', { durationMinutes: 60 }, ACTOR);
    expect(patches).toEqual([{ durationMinutes: 60 }]);
    expect(result.durationMinutes).toBe(60);
  });

  it('null la quita', async () => {
    const { uc, patches } = capture(
      fakeItem({ kind: CatalogKind.PROCEDURE, durationMinutes: 60 }),
    );
    await uc.execute('c1', { durationMinutes: null }, ACTOR);
    expect(patches).toEqual([{ durationMinutes: null }]);
  });

  it('sin el campo no la toca', async () => {
    const { uc, patches } = capture(
      fakeItem({ kind: CatalogKind.PROCEDURE, durationMinutes: 60 }),
    );
    await uc.execute('c1', { labelEs: 'Endodoncia' }, ACTOR);
    expect(patches[0]).not.toHaveProperty('durationMinutes');
  });

  it.each([0, 12, 481])('fuera de rango (%p): 400', async (m) => {
    const { uc, patches } = capture(fakeItem({ kind: CatalogKind.PROCEDURE }));
    await expect(
      uc.execute('c1', { durationMinutes: m }, ACTOR),
    ).rejects.toThrow(
      'La duración debe ser un múltiplo de 5 entre 5 y 480 minutos.',
    );
    expect(patches).toHaveLength(0);
  });
});
