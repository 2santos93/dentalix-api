import type { RegionalFormat } from '../../../shared/format/regional-format';

/**
 * Variables que admite el texto de una plantilla de consentimiento (DX-006).
 * Se escriben `{{nombre}}`; dentro de las llaves se toleran espacios y
 * mayúsculas (`{{ Paciente }}`).
 */
export const CONSENT_VARIABLES = [
  'paciente',
  'documento',
  'profesional',
  'clinica',
  'fecha',
  'tratamiento',
] as const;

export type ConsentVariable = (typeof CONSENT_VARIABLES)[number];
export type ConsentVariables = Record<ConsentVariable, string>;

const KNOWN: ReadonlySet<string> = new Set(CONSENT_VARIABLES);
const VARIABLE_PATTERN = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

function isKnown(name: string): name is ConsentVariable {
  return KNOWN.has(name);
}

/**
 * Sustituye las variables en UNA pasada: el valor de una variable nunca se
 * vuelve a interpretar como plantilla (un paciente llamado "{{clinica}}" sale
 * tal cual). Una variable desconocida se deja literal; el alta/edición de la
 * plantilla ya la rechaza con `findUnknownVariables`.
 */
export function renderConsent(body: string, values: ConsentVariables): string {
  return body.replace(VARIABLE_PATTERN, (match, raw: string) => {
    const name = raw.toLowerCase();
    return isKnown(name) ? values[name] : match;
  });
}

/**
 * DX-421: «Yo, {{paciente}}» (o «Yo {{paciente}}», en cualquier mayúscula)
 * al hablar en primera persona. Con un responsable que firma por el paciente,
 * esa apertura pasa a ser suya.
 */
const FIRST_PERSON_PATIENT =
  /\b(yo)(?:[ \t]*,[ \t]*|[ \t]+)\{\{\s*paciente\s*\}\}/gi;

/**
 * DX-421: como `renderConsent`, pero el documento lo otorga un responsable
 * (tutor o representante) en nombre del paciente: cada «Yo, {{paciente}}» se
 * escribe «Yo, <responsable>, en representación de <paciente>». El resto del
 * texto (y cualquier otro `{{paciente}}`) se pinta igual. El nombre del
 * responsable no se interpreta como variable: los tramos entre aperturas se
 * renderizan por separado y la apertura se escribe tal cual. Una plantilla
 * sin esa apertura sale idéntica a `renderConsent` (la cláusula de
 * representación del principio sigue diciendo quién firma).
 */
export function renderConsentAsRepresentative(
  body: string,
  values: ConsentVariables,
  representativeName: string,
): string {
  let out = '';
  let last = 0;
  for (const match of body.matchAll(FIRST_PERSON_PATIENT)) {
    const at = match.index;
    out += renderConsent(body.slice(last, at), values);
    out += `${match[1]}, ${representativeName}, en representación de ${values.paciente}`;
    last = at + match[0].length;
  }
  return out + renderConsent(body.slice(last), values);
}

/**
 * El texto usa la variable `name` (en cualquier forma: `{{ Fecha }}`). Quien
 * renderiza la calcula solo si aparece: una plantilla sin `{{fecha}}` no exige
 * el formato de la sede (G1-B, pre-flight I4).
 */
export function usesVariable(body: string, name: ConsentVariable): boolean {
  for (const [, raw] of body.matchAll(VARIABLE_PATTERN)) {
    if (raw.toLowerCase() === name) return true;
  }
  return false;
}

/**
 * DX-060 (m-2): una línea que solo rotula el tratamiento («Tratamiento:
 * {{tratamiento}}») no aporta nada sin plan: se quita, con el renglón en
 * blanco que la separaba de la siguiente. El rótulo es corto (≤ 60 caracteres)
 * y sin puntuación de frase; un `{{tratamiento}}` dentro de una frase se queda
 * y lo rellena quien renderiza.
 */
const TREATMENT_LABEL_LINE =
  /^[ \t]*[^\n.:;{}]{1,60}:[ \t]*\{\{\s*tratamiento\s*\}\}[ \t]*\.?[ \t]*$/i;

export function withoutTreatmentLabelLines(body: string): string {
  const lines = body.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!TREATMENT_LABEL_LINE.test(lines[i])) {
      kept.push(lines[i]);
      continue;
    }
    const nextBlank = (lines[i + 1] ?? '').trim() === '';
    const prevBlank = kept.length === 0 || kept[kept.length - 1].trim() === '';
    // Un solo separador entre lo de antes y lo de después.
    if (nextBlank && prevBlank) i += 1;
  }
  return kept.join('\n');
}

/** Variables del texto que no existen (en minúscula, sin repetir, en orden). */
export function findUnknownVariables(body: string): string[] {
  const unknown = new Set<string>();
  for (const [, raw] of body.matchAll(VARIABLE_PATTERN)) {
    const name = raw.toLowerCase();
    if (!isKnown(name)) unknown.add(name);
  }
  return [...unknown];
}

/**
 * «16 de octubre de 2026», en la zona horaria de la sede, sin día de la
 * semana. Las palabras son siempre en español, sea cual sea el locale.
 */
export function formatConsentDate(
  date: Date,
  timeZone: string,
  fmt: RegionalFormat,
): string {
  return fmt.longDate(date, timeZone, { weekday: false });
}
