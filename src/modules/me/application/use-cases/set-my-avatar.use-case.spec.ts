import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';
import { SetMyAvatarUseCase } from './set-my-avatar.use-case';
import {
  UPLOAD_STORAGE_BUDGET_MS,
  remainingStorageBudgetMs,
} from '../../../../shared/storage/storage-budget';
import { UserProfileRepository } from '../../domain/ports/user-profile-repository.port';
import { InMemoryFileStorage } from '../../../../shared/storage/__fixtures__/in-memory-file-storage';
import { SharpLogoImageCodec } from '../../../clinic-settings/infrastructure/sharp-logo-image-codec';
import {
  JPEG_WITH_EXIF,
  makePng,
  makeWebp,
} from '../../../clinic-settings/__fixtures__/logo-fixtures';

// Imágenes que decodifican de verdad: el caso de uso las re-codifica (SEC-012).
const PNG = makePng(4, 4);

/** `avatars/<16 hex aleatorios>-<16 hex del contenido>.<ext>` (SEC-012). */
const KEY = /^avatars\/([0-9a-f]{16})-([0-9a-f]{16})\.(png|jpg)$/;

const tag = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex').slice(0, 16);

let dir: string;
let seq = 0;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'avatar-spec-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const temps: string[] = [];
/** El temporal que dejaría multer en disco (DX-259). */
function tempFile(bytes: Buffer): string {
  seq += 1;
  const file = path.join(dir, `upload-${seq}`);
  writeFileSync(file, bytes);
  temps.push(file);
  return file;
}

function makeDeps(currentAvatarKey: string | null) {
  const calls = { avatarKey: undefined as string | null | undefined };
  const repo = {
    findUserById: () =>
      Promise.resolve({
        id: 'u1',
        email: 'a@b',
        fullName: 'A',
        avatarKey: currentAvatarKey,
        emailVerifiedAt: null,
      }),
    updateAvatarKey: (_id: string, key: string | null) => {
      calls.avatarKey = key;
      return Promise.resolve();
    },
  } as unknown as UserProfileRepository;
  const storage = new InMemoryFileStorage('https://api.a.app/api/v1/files');
  return { calls, repo, storage };
}

const codec = new SharpLogoImageCodec();

const run = (
  deps: ReturnType<typeof makeDeps>,
  bytes: Buffer,
  contentType: string,
) =>
  new SetMyAvatarUseCase(deps.repo, deps.storage, codec).execute({
    userId: '6f1c2b9e-1d2a-4c3b-8e7f-0a1b2c3d4e5f',
    filePath: tempFile(bytes),
    contentType,
  });

const onlyKey = (deps: ReturnType<typeof makeDeps>): string => {
  expect(deps.storage.saved).toHaveLength(1);
  return deps.storage.saved[0];
};

describe('SetMyAvatarUseCase', () => {
  it('guardar y borrar el anterior comparten un presupuesto de almacén que cabe en los 30 s del proxy (revisión M-1)', async () => {
    const deps = makeDeps('avatars/u1-0000000000000000.png');
    const seen: (number | null)[] = [];
    const saveFile = deps.storage.saveFile.bind(deps.storage);
    jest.spyOn(deps.storage, 'saveFile').mockImplementation((...args) => {
      seen.push(remainingStorageBudgetMs());
      return saveFile(...args);
    });
    const del = deps.storage.delete.bind(deps.storage);
    jest.spyOn(deps.storage, 'delete').mockImplementation((key) => {
      seen.push(remainingStorageBudgetMs());
      return del(key);
    });
    await run(deps, PNG, 'image/png');
    expect(seen).toHaveLength(2);
    for (const ms of seen) {
      expect(ms).not.toBeNull();
      expect(ms!).toBeLessThanOrEqual(UPLOAD_STORAGE_BUDGET_MS);
    }
  });

  it('guarda avatars/<aleatorio>-<versión>.png con caché immutable, sin el id del usuario, y responde su URL (SEC-012, DX-259)', async () => {
    const deps = makeDeps(null);
    const res = await run(deps, PNG, 'image/png');
    const key = onlyKey(deps);
    expect(key).toMatch(KEY);
    expect(key).not.toContain('6f1c2b9e');
    const stored = deps.storage.files.get(key)!;
    // La versión es la del fichero GUARDADO (re-codificado), no la del subido.
    expect(KEY.exec(key)![2]).toBe(tag(stored.bytes));
    expect(stored.cacheControl).toBe('public, max-age=31536000, immutable');
    expect(stored.contentType).toBe('image/png');
    expect(deps.calls.avatarKey).toBe(key);
    expect(res.avatarUrl).toBe(`https://api.a.app/api/v1/files/${key}`);
  });

  it('el nombre no se puede adivinar: la misma imagen subida dos veces da dos claves distintas, y se borra la anterior (SEC-012)', async () => {
    const first = makeDeps(null);
    await run(first, PNG, 'image/png');
    const firstKey = onlyKey(first);

    const second = makeDeps(firstKey);
    await second.storage.save(firstKey, PNG, 'image/png');
    await run(second, PNG, 'image/png');
    const secondKey = second.storage.saved.at(-1)!;
    expect(secondKey).toMatch(KEY);
    expect(secondKey).not.toBe(firstKey);
    expect(KEY.exec(secondKey)![2]).toBe(KEY.exec(firstKey)![2]);
    expect(second.storage.deleted).toEqual([firstKey]);
    expect([...second.storage.files.keys()]).toEqual([secondKey]);
  });

  it('un avatar de antes (con el id del usuario, sin versión o con URL absoluta) se reduce a su clave y se borra', async () => {
    for (const previous of [
      'avatars/u1-0123456789abcdef.png',
      'avatars/u1.png',
      'http://localhost:3000/api/v1/files/avatars/u1.webp',
    ]) {
      const deps = makeDeps(previous);
      await run(deps, PNG, 'image/png');
      expect(deps.storage.deleted).toEqual([
        previous.startsWith('http') ? 'avatars/u1.webp' : previous,
      ]);
    }
  });

  it('una foto JPEG se guarda re-codificada y SIN EXIF (SEC-012)', async () => {
    expect((await sharp(JPEG_WITH_EXIF).metadata()).exif).toBeDefined();
    const deps = makeDeps(null);
    await run(deps, JPEG_WITH_EXIF, 'image/jpeg');
    const key = onlyKey(deps);
    expect(key).toMatch(/\.jpg$/);
    const stored = deps.storage.files.get(key)!;
    expect(stored.contentType).toBe('image/jpeg');
    expect(stored.bytes.equals(JPEG_WITH_EXIF)).toBe(false);
    const meta = await sharp(stored.bytes).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
  });

  it('un WebP con EXIF se guarda como PNG sin metadatos (SEC-012)', async () => {
    const webp = await makeWebp(4, 4, { exif: 'Clínica Caracas' });
    expect((await sharp(webp).metadata()).exif).toBeDefined();
    const deps = makeDeps(null);
    await run(deps, webp, 'image/webp');
    const key = onlyKey(deps);
    expect(key).toMatch(/\.png$/);
    const stored = deps.storage.files.get(key)!;
    expect(stored.contentType).toBe('image/png');
    const meta = await sharp(stored.bytes).metadata();
    expect(meta.format).toBe('png');
    expect(meta.exif).toBeUndefined();
    expect(stored.bytes.includes(Buffer.from('Caracas'))).toBe(false);
  });

  it('un políglota (PNG válido con HTML pegado detrás) se guarda sin el HTML (SEC-012)', async () => {
    const html = Buffer.from('<html><script>alert(document.cookie)</script>');
    const deps = makeDeps(null);
    await run(deps, makePng(4, 4, { after: html }), 'image/png');
    const stored = deps.storage.files.get(onlyKey(deps))!;
    expect(stored.bytes.includes(Buffer.from('<script>'))).toBe(false);
  });

  it('no deja el temporal re-codificado en disco', async () => {
    const deps = makeDeps(null);
    await run(deps, PNG, 'image/png');
    const upload = temps.at(-1)!;
    expect(existsSync(`${upload}.reencoded`)).toBe(false);
  });

  it('rechaza un tipo no admitido', async () => {
    const deps = makeDeps(null);
    await expect(
      run(deps, Buffer.from('x'), 'application/pdf'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(deps.storage.saved).toEqual([]);
  });

  it('rechaza un fichero cuyo contenido no es el tipo de imagen declarado (DX-084)', async () => {
    for (const [bytes, contentType] of [
      [Buffer.from('<html><script>alert(1)</script>'), 'image/png'],
      [JPEG_WITH_EXIF, 'image/png'],
      [PNG, 'image/webp'],
      [Buffer.from('RIFF0000AVI '), 'image/webp'],
      [Buffer.alloc(0), 'image/jpeg'],
    ] as const) {
      const deps = makeDeps('avatars/u1.jpg');
      await expect(run(deps, bytes, contentType)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(deps.storage.saved).toEqual([]);
      expect(deps.storage.deleted).toEqual([]);
      expect(deps.calls.avatarKey).toBeUndefined();
    }
  });

  it('rechaza con 400 una imagen con la cabecera bien pero que no decodifica, y no toca el avatar anterior (SEC-012)', async () => {
    const truncated = makePng(4, 4).subarray(0, 40);
    const deps = makeDeps('avatars/u1.jpg');
    await expect(run(deps, truncated, 'image/png')).rejects.toThrow(
      'La imagen no es válida o está dañada',
    );
    expect(deps.storage.saved).toEqual([]);
    expect(deps.storage.deleted).toEqual([]);
    expect(deps.calls.avatarKey).toBeUndefined();
  });

  it('rechaza una imagen de más de 4096 px de lado', async () => {
    const huge = await sharp({
      create: { width: 5000, height: 10, channels: 3, background: '#0e7490' },
    })
      .png()
      .toBuffer();
    const deps = makeDeps(null);
    await expect(run(deps, huge, 'image/png')).rejects.toThrow(
      'demasiado grande',
    );
    expect(deps.storage.saved).toEqual([]);
  });
});
