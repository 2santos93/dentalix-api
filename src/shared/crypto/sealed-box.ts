import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * AES-256-GCM con una clave DERIVADA (HKDF) de la maestra: cada uso lleva su
 * `info`, así que la clave de uno no abre lo de otro. Lo comparten los
 * secretos de WhatsApp (DX-126) y los de los avisos de la API (DX-578).
 */
export function deriveKey(master: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
}

/** `iv | tag | cifrado`. `aad` ata el dato a su dueño: movido, no abre. */
export function seal(key: Buffer, plain: Buffer, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

/** Lanza si está truncado, alterado o no es de esta clave y este `aad`. */
export function open(key: Buffer, blob: Buffer, aad: string): Buffer {
  if (blob.length <= IV_BYTES + TAG_BYTES) {
    throw new Error('dato cifrado truncado');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    blob.subarray(0, IV_BYTES),
  );
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([
    decipher.update(blob.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]);
}
