import type {
  AppointmentReminderEmailVars,
  EmailBrand,
  EmailLocale,
  FamilyReminderMember,
  RenderedEmail,
} from '../../domain/email-message';
import type { MessageText } from '../../../../message-templates/domain/message-catalog';
import { APPOINTMENT_REMINDER_CATALOG } from './catalog/appointment-reminder.catalog';
import {
  customEmailText,
  emailMessageKey,
  splitDateTimeLabel,
} from './editable-text';
import { type EmailBlock, renderLayout } from './layout';

/**
 * DX-563: UN recordatorio al responsable con las citas del bloque familiar.
 * De cada persona, solo su nombre, la hora y el profesional (y sus enlaces
 * propios): nunca las indicaciones del tipo de cita, que dirían qué se hace;
 * la cita que las tiene no llega aquí, sale en su recordatorio individual.
 * Los textos salen del catálogo del recordatorio (DX-497).
 */
export function appointmentReminderFamily(
  vars: AppointmentReminderEmailVars,
  family: readonly FamilyReminderMember[],
  policyText: string | null,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = APPOINTMENT_REMINDER_CATALOG[locale];
  const clinic = brand?.clinicName ?? 'Dentalix';
  const where = vars.locationAddress
    ? `${vars.locationName} (${vars.locationAddress})`
    : vars.locationName;
  // El bloque es siempre de un solo día (lo garantiza su alta).
  const { fecha } = splitDateTimeLabel(family[0].startsAtLabel);
  const lines = family.map((m) =>
    t.familyLine(
      m.firstName,
      splitDateTimeLabel(m.startsAtLabel).hora,
      m.providerName,
    ),
  );
  const custom = customEmailText(
    emailMessageKey('appointment-reminder', vars),
    locale,
    override,
    {
      clinica: clinic,
      sede: vars.locationName,
      direccion: vars.locationAddress,
      fecha,
      cantidad: String(family.length),
    },
    { variable: 'citas', lines },
  );
  const paragraphs: EmailBlock[] = custom?.blocks ?? [
    { kind: 'paragraph', text: t.familyIntro(clinic), multiline: true },
    { kind: 'paragraph', text: t.familyDate(fecha), multiline: true },
    { kind: 'paragraph', text: t.location(where), multiline: true },
    {
      kind: 'paragraph',
      lead: t.familyListLead,
      text: lines.join('\n'),
      multiline: true,
    },
  ];
  const linksOf = (
    lead: string,
    label: (name: string) => string,
    url: (m: FamilyReminderMember) => string | null | undefined,
  ) => ({
    lead,
    items: family.flatMap((m) => {
      const href = url(m);
      return href ? [{ label: label(m.firstName), url: href }] : [];
    }),
  });
  const confirm = linksOf(
    t.familyConfirmLead,
    t.familyConfirmLabel,
    (m) => m.confirmUrl,
  );
  const unsubscribe = linksOf(
    t.unsubscribeLead,
    t.familyUnsubscribeLabel,
    (m) => m.unsubscribeUrl,
  );
  const notes = [
    confirm.items.length > 0 ? t.familyNoteWithLinks : t.noteWithoutLink,
    vars.anamnesisPending ? t.anamnesisPending : null,
    policyText,
  ];
  return renderLayout({
    brand,
    chrome: t,
    subject: custom?.subject ?? t.familySubject(clinic),
    heading: t.heading(vars.guardianName?.trim() || vars.patientName),
    blocks: [
      ...paragraphs,
      ...notes.flatMap((text): EmailBlock[] =>
        text ? [{ kind: 'note', text }] : [],
      ),
    ],
    action: null,
    links: [
      confirm,
      linksOf(
        t.familyAnamnesisLead,
        t.familyAnamnesisLabel,
        (m) => m.anamnesisUrl,
      ),
    ],
    footerLink:
      unsubscribe.items.length > 0
        ? {
            lead: unsubscribe.lead,
            ...unsubscribe.items[0],
            more: unsubscribe.items.slice(1),
          }
        : null,
  });
}
