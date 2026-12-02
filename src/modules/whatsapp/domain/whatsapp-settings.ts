import {
  ENABLED_WITHOUT_LEADS_MESSAGE,
  leadHoursError,
} from '../../reminders/domain/reminder-lead-hours';
import { parseRateUsd } from './whatsapp-cost';

/** DX-126: antelaciones por defecto del recordatorio por WhatsApp. */
export const DEFAULT_WHATSAPP_LEAD_HOURS = [48, 2] as const;
export const MAX_MONTHLY_CAP = 1_000_000;

export const MONTHLY_CAP_MESSAGE = `El tope mensual debe ser un número entero de 1 a ${MAX_MONTHLY_CAP.toLocaleString('es')} (o vacío para no tener tope).`;
export const CHANNEL_REQUIRED_MESSAGE =
  'Configura primero el canal de WhatsApp de la clínica (número, plantilla y credenciales).';

export interface WhatsappLocationSettingsInput {
  enabled: boolean;
  leadHours: number[];
  /** null = sin tope. */
  monthlyCap: number | null;
}

export function whatsappLocationSettingsError(
  input: WhatsappLocationSettingsInput,
): string | null {
  const leads = leadHoursError(input.leadHours);
  if (leads) return leads;
  if (input.enabled && input.leadHours.length === 0) {
    return ENABLED_WITHOUT_LEADS_MESSAGE;
  }
  const cap = input.monthlyCap;
  if (
    cap !== null &&
    (!Number.isInteger(cap) || cap < 1 || cap > MAX_MONTHLY_CAP)
  ) {
    return MONTHLY_CAP_MESSAGE;
  }
  return null;
}

/** Lo que manda el ADMIN al guardar el canal. Los secretos, solo si cambian. */
export interface WhatsappChannelInput {
  phoneNumberId: string;
  businessAccountId: string | null;
  /** E.164 del número de la clínica, para mostrarlo (opcional). */
  displayPhone: string | null;
  templateName: string;
  templateLanguage: string | null;
  /** Texto decimal («0.0080»); null = la tarifa de la plataforma. */
  utilityRateUsd: string | null;
  /** Sin el campo (undefined): se conserva el guardado. */
  accessToken?: string;
  appSecret?: string;
  verifyToken?: string;
}

const META_ID = /^[0-9]{5,30}$/;
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(_[A-Za-z]{2,4})?$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
/** Tokens de Meta: imprimibles sin espacios; 20..2048. */
const TOKEN = /^[\x21-\x7e]{20,2048}$/;
/** El verify token lo elige la clínica: 16..256 imprimibles sin espacios. */
const VERIFY_TOKEN = /^[\x21-\x7e]{16,256}$/;
const APP_SECRET = /^[0-9a-fA-F]{32,64}$/;

export const CHANNEL_MESSAGES = {
  phoneNumberId:
    'El identificador del número (phone number ID) son solo dígitos, como lo muestra Meta.',
  businessAccountId:
    'El identificador de la cuenta de WhatsApp Business (WABA ID) son solo dígitos.',
  displayPhone:
    'Escribe el número de la clínica en formato internacional, con «+» y el código del país (p. ej. +584141234567).',
  templateName:
    'El nombre de la plantilla va en minúsculas, con números y guiones bajos, tal como está aprobada en Meta.',
  templateLanguage:
    'El idioma de la plantilla es un código de Meta como «es», «en_US» o «pt_BR» (o vacío para usar el de cada sede).',
  utilityRateUsd:
    'La tarifa por mensaje es un importe en USD de 0 a 10 con hasta 4 decimales (p. ej. 0.0080), o vacía para usar la de la plataforma.',
  accessToken:
    'El token de acceso no parece válido: cópialo completo desde Meta, sin espacios.',
  appSecret:
    'El app secret son 32 caracteres hexadecimales (Meta › Configuración de la app › Básica).',
  verifyToken:
    'El verify token debe tener de 16 a 256 caracteres sin espacios: invéntalo y escribe el mismo en Meta.',
  secretsRequired:
    'Para dar de alta el canal hacen falta el token de acceso, el app secret y el verify token.',
} as const;

/**
 * Valida el canal. `creating` = aún no hay canal: los tres secretos son
 * obligatorios; al editar, el que no llega se conserva.
 */
export function whatsappChannelError(
  input: WhatsappChannelInput,
  creating: boolean,
): string | null {
  if (!META_ID.test(input.phoneNumberId)) return CHANNEL_MESSAGES.phoneNumberId;
  if (
    input.businessAccountId !== null &&
    !META_ID.test(input.businessAccountId)
  ) {
    return CHANNEL_MESSAGES.businessAccountId;
  }
  if (input.displayPhone !== null && !E164.test(input.displayPhone)) {
    return CHANNEL_MESSAGES.displayPhone;
  }
  if (!TEMPLATE_NAME.test(input.templateName)) {
    return CHANNEL_MESSAGES.templateName;
  }
  if (
    input.templateLanguage !== null &&
    !TEMPLATE_LANGUAGE.test(input.templateLanguage)
  ) {
    return CHANNEL_MESSAGES.templateLanguage;
  }
  if (
    input.utilityRateUsd !== null &&
    parseRateUsd(input.utilityRateUsd) === null
  ) {
    return CHANNEL_MESSAGES.utilityRateUsd;
  }
  if (
    creating &&
    (input.accessToken === undefined ||
      input.appSecret === undefined ||
      input.verifyToken === undefined)
  ) {
    return CHANNEL_MESSAGES.secretsRequired;
  }
  if (input.accessToken !== undefined && !TOKEN.test(input.accessToken)) {
    return CHANNEL_MESSAGES.accessToken;
  }
  if (input.appSecret !== undefined && !APP_SECRET.test(input.appSecret)) {
    return CHANNEL_MESSAGES.appSecret;
  }
  if (
    input.verifyToken !== undefined &&
    !VERIFY_TOKEN.test(input.verifyToken)
  ) {
    return CHANNEL_MESSAGES.verifyToken;
  }
  return null;
}
