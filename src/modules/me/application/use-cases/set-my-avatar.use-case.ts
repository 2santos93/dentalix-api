import { randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { UserProfileRepository } from '../../domain/ports/user-profile-repository.port';
import { USER_PROFILE_REPOSITORY } from '../../domain/ports/user-profile-repository.port';
import type { FileStoragePort } from '../../../../shared/storage/file-storage.port';
import { FILE_STORAGE } from '../../../../shared/storage/file-storage.port';
import { IMMUTABLE_CACHE_CONTROL } from '../../../../shared/storage/public-file-cache';
import { hashLocalFile } from '../../../../shared/storage/local-file';
import { avatarKeyOf } from '../avatar-url.util';
import { sniffAvatarImage } from '../avatar-image';
import {
  LOGO_EXTENSION,
  LOGO_MAX_SIDE,
  LOGO_OUTPUT_TYPE,
} from '../../../clinic-settings/domain/logo-image';
import type { LogoImageCodec } from '../../../clinic-settings/domain/ports/logo-image-codec.port';
import { LOGO_IMAGE_CODEC } from '../../../clinic-settings/domain/ports/logo-image-codec.port';
import {
  UPLOAD_STORAGE_BUDGET_MS,
  withStorageBudget,
} from '../../../../shared/storage/storage-budget';

const ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export const AVATAR_MESSAGES = {
  type: 'Formato de imagen no admitido.',
  mismatch: 'El contenido del archivo no coincide con el tipo de imagen.',
  damaged:
    'La imagen no es válida o está dañada. Expórtala de nuevo y vuelve a subirla.',
  dimensions: `La imagen es demasiado grande: como mucho ${LOGO_MAX_SIDE} × ${LOGO_MAX_SIDE} píxeles.`,
} as const;

export interface SetMyAvatarInput {
  userId: string;
  /** Temporal en disco que dejó multer (DX-259: nada en memoria). */
  filePath: string;
  contentType: string;
}

@Injectable()
export class SetMyAvatarUseCase {
  constructor(
    @Inject(USER_PROFILE_REPOSITORY)
    private readonly repo: UserProfileRepository,
    @Inject(FILE_STORAGE) private readonly storage: FileStoragePort,
    // SEC-012: el mismo re-codificado que el logo (DX-019-bis).
    @Inject(LOGO_IMAGE_CODEC) private readonly codec: LogoImageCodec,
  ) {}

  /** Revisión M-1: guardar y borrar el anterior caben en el proxy de la web. */
  execute(input: SetMyAvatarInput): Promise<{ avatarUrl: string }> {
    return withStorageBudget(UPLOAD_STORAGE_BUDGET_MS, () => this.set(input));
  }

  private async set(input: SetMyAvatarInput): Promise<{ avatarUrl: string }> {
    if (!ACCEPTED_TYPES.has(input.contentType)) {
      throw new BadRequestException(AVATAR_MESSAGES.type);
    }
    // El multer ya cortó en 2 MB: leerlo entero para decodificarlo es acotado.
    const original = await readFile(input.filePath);
    // DX-084: el contenido debe ser de verdad el tipo declarado (la etiqueta
    // del multipart la pone el cliente).
    const type = sniffAvatarImage(original);
    if (type !== input.contentType) {
      throw new BadRequestException(AVATAR_MESSAGES.mismatch);
    }
    // SEC-012: el avatar es PÚBLICO; nunca se guarda lo que manda el
    // navegador tal cual. Se re-codifica desde los píxeles: sin EXIF (la
    // ubicación de la foto), sin lo pegado tras el final (un «políglota»), con
    // la orientación aplicada y ≤ 1024 px de lado. WebP sale PNG.
    const output = LOGO_OUTPUT_TYPE[type];
    const result = await this.codec
      .reencode(original, { input: type, output })
      .catch(() => ({ ok: false as const, reason: 'damaged' as const }));
    if (!result.ok) {
      throw new BadRequestException(AVATAR_MESSAGES[result.reason]);
    }
    const encodedPath = `${input.filePath}.reencoded`;
    await writeFile(encodedPath, result.bytes);
    try {
      return await this.store(input.userId, encodedPath, output);
    } finally {
      await rm(encodedPath, { force: true });
    }
  }

  private async store(
    userId: string,
    filePath: string,
    contentType: keyof typeof LOGO_EXTENSION,
  ): Promise<{ avatarUrl: string }> {
    // SEC-012: el nombre no lleva el id del usuario ni se puede adivinar
    // (64 bits aleatorios). DX-259 (OPS-039): detrás, la versión del contenido
    // (16 hex de su SHA-256): la URL de un avatar no cambia nunca de contenido
    // y el navegador lo guarda en caché sin volver a pedirlo.
    const { sha256 } = await hashLocalFile(filePath);
    const key = `avatars/${randomBytes(8).toString('hex')}-${sha256.toString('hex').slice(0, 16)}.${LOGO_EXTENSION[contentType]}`;
    const current = await this.repo.findUserById(userId);
    const previous = avatarKeyOf(current?.avatarKey ?? null);

    // Primero el nuevo y la columna; si algo falla, el avatar anterior sigue
    // intacto y referenciado.
    await this.storage.saveFile(key, filePath, contentType, {
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    });
    await this.repo.updateAvatarKey(userId, key);

    if (previous && previous !== key) {
      // Excepción justificada al borrado blando: borra el FICHERO anterior del
      // bucket al reemplazar el avatar, no una fila. Cada versión tiene su
      // clave, así que el blob viejo quedaría huérfano ocupando espacio (el
      // versionado del bucket guarda la copia).
      // eslint-disable-next-line no-restricted-syntax
      await this.storage.delete(previous);
    }
    return { avatarUrl: this.storage.publicUrl(key) };
  }
}
