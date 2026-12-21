/**
 * DX-565: las variables que puede llevar el texto de un mensaje al paciente.
 * Es una lista CERRADA y es también el tipo del contexto de render
 * (`MessageValues`): un importe, un tratamiento, un diagnóstico o un dato de
 * otro paciente no tienen ni campo donde ir (defensa estructural, no solo de
 * validación). Añadir una variable aquí obliga a darle descripción y ejemplo
 * (`MESSAGE_VARIABLE_INFO`) y la prueba del catálogo la revisa.
 */
export const MESSAGE_VARIABLES = [
  'paciente',
  'clinica',
  'sede',
  'direccion',
  'fecha',
  'hora',
  'profesional',
  'enlace',
  'caduca',
  'cantidad',
  'responsable',
  'documento',
  'fechas',
  'citas',
] as const;
export type MessageVariable = (typeof MESSAGE_VARIABLES)[number];

/**
 * Lo único que llega al render: texto ya formateado (fecha y hora con el
 * formato y la zona de la sede). Una variable sin valor sale vacía y hace que
 * su tramo opcional («[ con {profesional}]») no salga.
 */
export type MessageValues = { readonly [K in MessageVariable]?: string | null };

export interface MessageVariableInfo {
  /** Qué es, para la clínica (chips del editor). */
  description: string;
  /** Valor de ejemplo de la vista previa: ficticio (Venezuela). */
  sample: string;
  /**
   * Largo máximo razonable de un valor real (caracteres): con él se calcula
   * al guardar el peor caso del texto renderizado (asunto y WhatsApp).
   */
  maxLength: number;
  /**
   * DX-565-ter: una lista de varias líneas (las fechas de una serie). Va sola
   * en su línea, fuera de un tramo opcional y nunca en el asunto.
   */
  block?: boolean;
}

/** DX-565-ter: el ejemplo de `{fechas}`: cuatro fechas, numeradas. */
const SAMPLE_DATES_LIST = [
  '1. martes 20 de octubre de 2026 a las 9:30 a. m.',
  '2. martes 27 de octubre de 2026 a las 9:30 a. m.',
  '3. martes 3 de noviembre de 2026 a las 9:30 a. m.',
  '4. martes 10 de noviembre de 2026 a las 9:30 a. m.',
].join('\n');

/**
 * DX-565-ter: el largo máximo de `{fechas}`: 26 líneas («26. » y una fecha
 * larga con su hora) y sus saltos.
 */
const MAX_SERIES_DATES_LENGTH = 26 * (4 + 60) + 25;

/** DX-563: el ejemplo de `{citas}`: una línea por persona. */
const SAMPLE_FAMILY_LIST = [
  'Ana: 9:30 a. m. con Dra. Laura Gómez',
  'Luis: 10:00 a. m. con Dra. Laura Gómez',
].join('\n');

/** DX-563: seis líneas (nombre, hora y profesional) y sus saltos. */
const MAX_FAMILY_LIST_LENGTH = 6 * (60 + 2 + 12 + 6 + 120) + 5;

export const MESSAGE_VARIABLE_INFO: Readonly<
  Record<MessageVariable, MessageVariableInfo>
> = {
  paciente: {
    description:
      'Nombre de pila del paciente que recibe el mensaje. Al responsable de un menor le llega su propia versión del mensaje.',
    sample: 'Ana',
    maxLength: 60,
  },
  clinica: {
    description: 'Nombre de la clínica.',
    sample: 'Clínica Dental Altamira',
    maxLength: 120,
  },
  sede: {
    description: 'Nombre de la sede de la cita o del hueco.',
    sample: 'Sede Altamira',
    maxLength: 120,
  },
  direccion: {
    description: 'Dirección de la sede (puede faltar).',
    sample: 'Av. Francisco de Miranda 93, Caracas',
    maxLength: 200,
  },
  fecha: {
    description: 'Día de la cita o del hueco, con el formato de la sede.',
    sample: 'martes 20 de octubre de 2026',
    maxLength: 40,
  },
  hora: {
    description: 'Hora de la cita o del hueco, con el reloj de la sede.',
    sample: '9:30 a. m.',
    maxLength: 12,
  },
  profesional: {
    description: 'Profesional de la cita o del hueco (puede faltar).',
    sample: 'Dra. Laura Gómez',
    maxLength: 120,
  },
  enlace: {
    description: 'Enlace personal del paciente para responder.',
    // RFC 2606: un dominio reservado, que nunca puede ser una clínica.
    sample: 'https://example.com/dentalix/vista-previa',
    maxLength: 200,
  },
  caduca: {
    description: 'Cuándo deja de valer el enlace, con el formato de la sede.',
    sample: 'lunes 19 de octubre de 2026 a las 6:00 p. m.',
    maxLength: 60,
  },
  cantidad: {
    description: 'Cuántas citas tiene la serie.',
    sample: '4',
    maxLength: 2,
  },
  // DX-565-bis: solo en las variantes para el responsable de un menor.
  responsable: {
    description:
      'Nombre de pila de quien responde por el menor y recibe el mensaje.',
    sample: 'Carlos',
    maxLength: 60,
  },
  // DX-565-ter: solo el TIPO de documento de la orden externa (la etiqueta que
  // ya ve el paciente), nunca los estudios, el centro ni la nota.
  documento: {
    description:
      'Qué documento es, como «la orden de laboratorio clínico» o «la referencia al especialista». Solo el tipo: nunca los estudios ni el centro.',
    sample: 'la orden de laboratorio clínico',
    maxLength: 40,
  },
  // DX-565-ter: la lista de fechas y horas de una serie (de 2 a 26 líneas).
  fechas: {
    description:
      'La lista de fechas y horas de la serie, numerada y una por línea. Va sola en su línea; la línea de encima sale como rótulo, en negrita.',
    sample: SAMPLE_DATES_LIST,
    maxLength: MAX_SERIES_DATES_LENGTH,
    block: true,
  },
  // DX-563: solo nombre, hora y profesional de cada persona (de 2 a 6).
  citas: {
    description:
      'La lista de citas del grupo familiar: nombre, hora y profesional, una por línea. Va sola en su línea; la línea de encima sale como rótulo, en negrita.',
    sample: SAMPLE_FAMILY_LIST,
    maxLength: MAX_FAMILY_LIST_LENGTH,
    block: true,
  },
};

/**
 * Nombres que alguien podría probar y que NUNCA van en un mensaje al paciente
 * (importes, datos clínicos): se reconocen para decir «no se puede usar» en
 * vez de «no existe». No son variables: no tienen valor en ningún contexto.
 */
export const FORBIDDEN_MESSAGE_VARIABLES: readonly string[] = [
  'importe',
  'monto',
  'saldo',
  'deuda',
  'precio',
  'total',
  'pago',
  'cargo',
  'tratamiento',
  'diagnostico',
  'procedimiento',
  'motivo',
  'nota',
  'notas',
  'medicamento',
  'receta',
];

/** DX-565-ter: ¿es una lista de varias líneas (va sola en su línea)? */
export function isBlockMessageVariable(name: string): boolean {
  return isMessageVariable(name) && MESSAGE_VARIABLE_INFO[name].block === true;
}

export function isMessageVariable(name: string): name is MessageVariable {
  return (MESSAGE_VARIABLES as readonly string[]).includes(name);
}
