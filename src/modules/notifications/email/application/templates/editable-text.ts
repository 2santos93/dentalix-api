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
 * `guardianName`; seguimiento, serie y firma: con el nombre del menor).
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
    case 'slot-offer':
      return false;
    default:
      return !!(
        vars as EmailVarsByTemplate[typeof template]
      ).patientFirstName?.trim();
  }
}

/**
 * DX-565-bis: la clave del catálogo con la que sale este envío: la de la
 * plantilla o, si va al responsable de un menor, la de su variante. La leen
 * el outbox (qué fila buscar) y la plantilla (con qué valores renderizar).
 */
export function emailMessageKey<T extends EditableEmailTemplate>(
  template: T,
  vars: EmailVarsByTemplate[T],
): MessageKey {
  if (!toGuardian(template, vars)) return template;
  return MESSAGE_CATALOG[template].guardianVariant ?? template;
}

/**
 * DX-565-bis: la plantilla de email de una clave del catálogo (la variante del
 * responsable sale con la plantilla de su mensaje) y si es la del responsable.
 */
export function emailTemplateOf(
  key: MessageKey,
): { template: EditableEmailTemplate; guardian: boolean } | null {
  const spec = MESSAGE_CATALOG[key];
  const template = spec.variantOf ?? key;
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
 * El texto de la clínica para este envío, o `null` = el texto de siempre:
 * sin plantilla guardada o si lo guardado ya no es válido para el catálogo.
 * `key` es la de `emailMessageKey` (DX-565-bis: el responsable de un menor
 * tiene su variante). Cada párrafo conserva sus saltos de línea.
 */
export function customEmailText(
  key: MessageKey,
  locale: EmailLocale,
  override: MessageText | null | undefined,
  values: MessageValues,
): CustomEmailText | null {
  if (!override) return null;
  const rendered = renderClinicText(key, 'EMAIL', locale, override, values);
  if (!rendered?.subject) return null;
  const blocks = messageParagraphs(rendered.body).map((text): EmailBlock => ({
    kind: 'paragraph',
    text,
    multiline: true,
  }));
  if (blocks.length === 0) return null;
  return { subject: rendered.subject, blocks };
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
