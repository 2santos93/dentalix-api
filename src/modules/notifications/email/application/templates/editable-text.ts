import {
  MESSAGE_CATALOG,
  type MessageKey,
  type MessageText,
} from '../../../../message-templates/domain/message-catalog';
import { messageParagraphs } from '../../../../message-templates/domain/message-template-engine';
import { renderClinicText } from '../../../../message-templates/domain/clinic-text';
import type { MessageValues } from '../../../../message-templates/domain/message-variables';
import type {
  EmailLocale,
  EmailTemplateName,
  EmailVarsByTemplate,
} from '../../domain/email-message';
import type { EmailBlock } from './layout';

/**
 * DX-565: las plantillas de email cuyo asunto y cuerpo puede reescribir la
 * clínica (la clave del catálogo de mensajes es el nombre de la plantilla).
 */
export const EDITABLE_EMAIL_TEMPLATES = [
  'appointment-reminder',
  'slot-offer',
  'quote-follow-up',
  'appointment-series',
  'signature-request',
  // DX-565-ter
  'payment-link',
  'payment-report-rejected',
  'post-op-instructions',
  'signed-consent-copy',
  'external-order-copy',
  'online-booking-received',
  // DX-171
  'satisfaction-survey',
] as const satisfies readonly EmailTemplateName[];
export type EditableEmailTemplate = (typeof EDITABLE_EMAIL_TEMPLATES)[number];

/** La clave del recordatorio, para la plantilla (que no lleva literales: DX-497). */
export const APPOINTMENT_REMINDER_TEMPLATE = EDITABLE_EMAIL_TEMPLATES[0];

export function isEditableEmailTemplate(
  template: EmailTemplateName,
): template is EditableEmailTemplate {
  return (EDITABLE_EMAIL_TEMPLATES as readonly string[]).includes(template);
}

/**
 * DX-565-bis: ¿este envío va al responsable de un menor? (recordatorio: con
 * `guardianName`; indicaciones: con `responsibleName`; seguimiento, serie,
 * firma, copia firmada y orden externa: con el nombre del menor).
 */
function toGuardian(
  template: EditableEmailTemplate,
  vars: EmailVarsByTemplate[EditableEmailTemplate],
): boolean {
  switch (template) {
    case 'appointment-reminder':
      return !!(
        vars as EmailVarsByTemplate[typeof template]
      ).guardianName?.trim();
    case 'post-op-instructions':
      return !!(
        vars as EmailVarsByTemplate[typeof template]
      ).responsibleName?.trim();
    case 'quote-follow-up':
    case 'appointment-series':
    case 'signature-request':
    case 'signed-consent-copy':
    case 'external-order-copy':
    case 'satisfaction-survey':
      return !!(
        vars as EmailVarsByTemplate[typeof template]
      ).patientFirstName?.trim();
    default:
      return false;
  }
}

/** DX-565-ter: la clave de cada estado del acuse de la reserva online. */
const ONLINE_BOOKING_KEYS: Record<
  EmailVarsByTemplate['online-booking-received']['state'],
  MessageKey
> = {
  BOOKED: 'online-booking-received-booked',
  ACCEPTED: 'online-booking-received-accepted',
  REQUESTED: 'online-booking-received-requested',
};

/**
 * DX-565-bis: la clave del catálogo con la que sale este envío: la de la
 * plantilla o, si va al responsable de un menor, la de su variante. La leen
 * el outbox (qué fila buscar) y la plantilla (con qué valores renderizar).
 * DX-565-ter: el acuse de la reserva online, la de su estado.
 */
export function emailMessageKey<T extends EditableEmailTemplate>(
  template: T,
  vars: EmailVarsByTemplate[T],
): MessageKey {
  const name: EditableEmailTemplate = template;
  if (name === 'online-booking-received') {
    return ONLINE_BOOKING_KEYS[
      (vars as EmailVarsByTemplate['online-booking-received']).state
    ];
  }
  // DX-563: el recordatorio único de las citas del grupo familiar.
  if (
    name === 'appointment-reminder' &&
    (vars as EmailVarsByTemplate[typeof name]).family?.length
  ) {
    return 'appointment-reminder-family';
  }
  const key = name as MessageKey;
  if (!toGuardian(template, vars)) return key;
  return MESSAGE_CATALOG[key].guardianVariant ?? key;
}

/**
 * DX-565-bis: la plantilla de email de una clave del catálogo (la variante del
 * responsable sale con la plantilla de su mensaje) y si es la del responsable.
 */
export function emailTemplateOf(
  key: MessageKey,
): { template: EditableEmailTemplate; guardian: boolean } | null {
  const spec = MESSAGE_CATALOG[key];
  const template = spec.emailTemplate ?? spec.variantOf ?? key;
  if (!spec.channels.EMAIL || !isEditableTemplateName(template)) return null;
  return { template, guardian: spec.audience === 'GUARDIAN' };
}

function isEditableTemplateName(key: string): key is EditableEmailTemplate {
  return (EDITABLE_EMAIL_TEMPLATES as readonly string[]).includes(key);
}

/** El texto de la clínica ya renderizado: el asunto y los párrafos editables. */
export interface CustomEmailText {
  subject: string;
  blocks: EmailBlock[];
}

/**
 * DX-565-ter: una lista de varias líneas del envío (las fechas de una serie
 * o, en DX-563, las citas del grupo familiar): la variable y sus líneas ya escritas.
 */
export interface EmailTextList {
  variable: 'fechas' | 'citas';
  lines: readonly string[];
}

/**
 * DX-565-ter: marca de la lista en el texto renderizado. Es un carácter de
 * control: el texto de la clínica nunca lo lleva (la normalización los quita).
 */
const LIST_MARK = '\u0000';

/**
 * El texto de la clínica para este envío, o `null` = el texto de siempre:
 * sin plantilla guardada o si lo guardado ya no es válido para el catálogo.
 * `key` es la de `emailMessageKey` (DX-565-bis: el responsable de un menor
 * tiene su variante). Cada párrafo conserva sus saltos de línea.
 * DX-565-ter: con `list`, la variable va sola en su línea y sale como lista;
 * la línea de encima, si la hay, es su rótulo en negrita («Fechas y horas:»).
 */
export function customEmailText(
  key: MessageKey,
  locale: EmailLocale,
  override: MessageText | null | undefined,
  values: MessageValues,
  list?: EmailTextList,
): CustomEmailText | null {
  if (!override) return null;
  const full = list
    ? { ...values, [list.variable]: list.lines.join('\n') }
    : values;
  const rendered = renderClinicText(key, 'EMAIL', locale, override, full);
  if (!rendered?.subject) return null;
  // Con lista, el mismo texto con la marca en su sitio: así se sabe qué
  // líneas son la lista (ya se comprobó con los valores reales).
  const marked = list
    ? renderClinicText(key, 'EMAIL', locale, override, {
        ...values,
        [list.variable]: LIST_MARK,
      })
    : rendered;
  if (!marked) return null;
  const blocks = messageParagraphs(marked.body).flatMap((text) =>
    list && text.includes(LIST_MARK)
      ? listBlocks(text, list.lines)
      : [paragraph(text)],
  );
  if (blocks.length === 0) return null;
  return { subject: rendered.subject, blocks };
}

function paragraph(text: string): EmailBlock {
  return { kind: 'paragraph', text, multiline: true };
}

/** DX-565-ter: el párrafo de la lista: lo de encima, el rótulo y la lista. */
function listBlocks(text: string, lines: readonly string[]): EmailBlock[] {
  const all = text.split('\n');
  const at = all.findIndex((line) => line.trim() === LIST_MARK);
  if (at === -1)
    return [paragraph(text.split(LIST_MARK).join(lines.join('\n')))];
  const before = all.slice(0, at);
  const lead = before.pop() ?? null;
  return [
    ...(before.length > 0 ? [paragraph(before.join('\n'))] : []),
    {
      kind: 'paragraph',
      lead,
      multiline: true,
      text: [...lines, ...all.slice(at + 1)].join('\n'),
    },
  ];
}

/**
 * «martes 20 de octubre de 2026 a las 9:30 a. m.» → fecha y hora. La etiqueta
 * la escribe SIEMPRE `RegionalFormat.longDateTime` («{día} a las {hora}»):
 * la prueba de este fichero fija ese contrato con el formato real.
 */
export function splitDateTimeLabel(label: string): {
  fecha: string;
  hora: string;
} {
  const at = label.lastIndexOf(' a las ');
  return at === -1
    ? { fecha: label, hora: '' }
    : { fecha: label.slice(0, at), hora: label.slice(at + ' a las '.length) };
}
