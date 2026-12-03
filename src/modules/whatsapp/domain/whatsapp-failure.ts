/**
 * DX-126: el motivo de un fallo del proveedor en español, para el panel y el
 * registro de envíos (`outbound_messages.lastError`, ≤ 200). Solo códigos y
 * textos propios: nunca el mensaje crudo del proveedor (puede llevar el
 * número del paciente). `permanent` = reintentar no lo arregla.
 */
export interface FailureReason {
  code: string;
  reason: string;
  permanent: boolean;
}

const PERMANENT: Record<string, string> = {
  '0': 'Meta rechazó las credenciales del canal: revisa el token de acceso.',
  '190':
    'El token de acceso del canal caducó o no es válido: cámbialo en Ajustes.',
  '10': 'El token de acceso no tiene permiso para enviar con este número.',
  '100': 'Meta rechazó el mensaje por un parámetro no válido.',
  '368':
    'La cuenta de WhatsApp Business está bloqueada temporalmente por Meta.',
  '131031': 'La cuenta de WhatsApp Business está restringida por Meta.',
  '131026':
    'El número del paciente no tiene WhatsApp o no puede recibir el mensaje.',
  '131030':
    'El número del paciente no está en la lista de números de prueba de Meta.',
  '131050':
    'El paciente pidió no recibir mensajes de esta empresa en WhatsApp.',
  '132000': 'La plantilla no admite las variables enviadas.',
  '132001': 'La plantilla no existe o no está aprobada en ese idioma.',
  '132005': 'El texto de la plantilla con sus variables es demasiado largo.',
  '132007': 'La plantilla infringe la política de Meta.',
  '132012': 'La plantilla no admite las variables enviadas.',
  '132015': 'La plantilla está en pausa por baja calidad.',
  '132016': 'La plantilla está desactivada por baja calidad.',
};

const TRANSIENT: Record<string, string> = {
  '4': 'Meta limitó las llamadas del canal; se reintentará.',
  '80007': 'Meta limitó los envíos de la cuenta; se reintentará.',
  '130429': 'Meta limitó los envíos por volumen; se reintentará.',
  '131048': 'Meta limitó los envíos por calidad del número; se reintentará.',
  '131056': 'Demasiados mensajes seguidos al mismo paciente; se reintentará.',
  '131000': 'WhatsApp tuvo un error interno; se reintentará.',
  '131016': 'WhatsApp no está disponible ahora; se reintentará.',
  '133004': 'WhatsApp no está disponible ahora; se reintentará.',
};

export function failureReasonFor(code: string | null): FailureReason {
  const c = code && /^\d{1,10}$/.test(code) ? code : null;
  if (c && PERMANENT[c]) {
    return { code: c, reason: PERMANENT[c], permanent: true };
  }
  if (c && TRANSIENT[c]) {
    return { code: c, reason: TRANSIENT[c], permanent: false };
  }
  return {
    code: c ?? 'UNKNOWN',
    reason: c
      ? `WhatsApp no pudo enviar el mensaje (código ${c}).`
      : 'WhatsApp no pudo enviar el mensaje.',
    permanent: false,
  };
}

/** No se pudo ni conectar con el proveedor: el mensaje no salió. */
export const NETWORK_FAILURE: FailureReason = {
  code: 'NETWORK',
  reason: 'No pudimos conectar con WhatsApp; se reintentará.',
  permanent: false,
};

/**
 * DX-126-bis: el proveedor no contestó (tiempo de espera, conexión cortada,
 * 5xx o 2xx sin id): el mensaje PUDO salir. No se reintenta.
 */
export const UNKNOWN_OUTCOME_REASON =
  'WhatsApp no confirmó el envío; esperamos su aviso de estado y no se reintenta para no duplicarlo.';

/**
 * DX-126-bis: venció el plazo del envío sin que el proveedor ni su webhook
 * lo confirmaran (p. ej. el worker murió a mitad). Queda FAILED con esto y
 * NO se reenvía: un doble recordatorio al paciente es peor que uno perdido.
 */
export const UNCONFIRMED_SEND_REASON =
  'Envío sin confirmar: no sabemos si WhatsApp lo entregó y no se reintentó para no enviarlo dos veces.';

/** Tras el último intento, lo que queda en el registro. */
export function finalFailureReason(reason: string): string {
  return reason.replace(/;? ?se reintentará\.?$/, '.').slice(0, 200);
}

/** El tope mensual de la sede cortó el envío (no es un fallo del proveedor). */
export const MONTHLY_CAP_REASON =
  'No se envió: la sede llegó a su tope mensual de mensajes de WhatsApp.';

/**
 * DX-126-bis: códigos permanentes que dicen que el CANAL está mal
 * configurado (credenciales, permisos, cuenta o plantilla), no el número de
 * un paciente. Con uno reciente, la tarjeta del canal avisa.
 */
const CHANNEL_CONFIG_CODES = [
  '0',
  '190',
  '10',
  '368',
  '131031',
  '132000',
  '132001',
  '132005',
  '132007',
  '132012',
  '132015',
  '132016',
] as const;

/** Los motivos (tal como quedan en el registro) de esos códigos. */
export const CHANNEL_CONFIG_REASONS: readonly string[] = [
  ...new Set(
    CHANNEL_CONFIG_CODES.map((code) =>
      finalFailureReason(failureReasonFor(code).reason),
    ),
  ),
];
