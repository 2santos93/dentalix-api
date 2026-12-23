import {
  DEFAULT_EMAIL_LOCALE,
  EMAIL_LOCALES,
  EmailBrand,
  EmailLocale,
  EmailTemplateName,
  EmailVarsByTemplate,
  EmailVerifyEmailVars,
  InvitationEmailVars,
  MfaEnrollmentCodeEmailVars,
  MfaNoticeEmailVars,
  NewLoginEmailVars,
  ClinicExportReadyEmailVars,
  PasswordResetEmailVars,
  PaymentReceiptEmailVars,
  PaymentReceiptSummaryEmailVars,
  PostOpInstructionsEmailVars,
  LOCALIZED_EMAIL_TEMPLATES,
  RegistrationNoticeEmailVars,
  RenderedEmail,
  SignatureBudgetAcceptedEmailVars,
  SignatureCodeEmailVars,
  SignatureRequestEmailVars,
  SlotOfferEmailVars,
  OnlineBookingCodeEmailVars,
  OnlineBookingReceivedEmailVars,
  SignedConsentCopyEmailVars,
  PrescriptionCopyEmailVars,
  ExternalOrderCopyEmailVars,
  PaymentLinkEmailVars,
  PaymentReportRejectedEmailVars,
  WeeklyDigestEmailVars,
  QuoteFollowUpEmailVars,
  AppointmentSeriesEmailVars,
  SatisfactionSurveyEmailVars,
  RecallNoticeEmailVars,
} from '../../domain/email-message';
import { PRESCRIPTION_COPY_CATALOG } from './catalog/prescription-copy.catalog';
import { QUOTE_FOLLOW_UP_CATALOG } from './catalog/quote-follow-up.catalog';
import { APPOINTMENT_SERIES_CATALOG } from './catalog/appointment-series.catalog';
import { SIGNATURE_REQUEST_CATALOG } from './catalog/signature-request.catalog';
import { EmailBlock, EmailTable, renderLayout } from './layout';
import { appointmentReminder } from './appointment-reminder.template';
import type { MessageText } from '../../../../message-templates/domain/message-catalog';
import type { MessageValues } from '../../../../message-templates/domain/message-variables';
import {
  customEmailText,
  emailMessageKey,
  splitDateTimeLabel,
} from './editable-text';
import { SLOT_OFFER_CATALOG } from './catalog/slot-offer.catalog';
import { PAYMENT_LINK_CATALOG } from './catalog/payment-link.catalog';
import { POST_OP_INSTRUCTIONS_CATALOG } from './catalog/post-op-instructions.catalog';
import { SIGNED_CONSENT_COPY_CATALOG } from './catalog/signed-consent-copy.catalog';
import { EXTERNAL_ORDER_COPY_CATALOG } from './catalog/external-order-copy.catalog';
import { ONLINE_BOOKING_RECEIVED_CATALOG } from './catalog/online-booking-received.catalog';
import { SATISFACTION_SURVEY_CATALOG } from './catalog/satisfaction-survey.catalog';
import { RECALL_NOTICE_CATALOG } from './catalog/recall-notice.catalog';

// DX-497: re-exportado para quien ya lo importaba de aquí (vista previa).
export { cancellationPolicyText } from './appointment-reminder.template';

const PRODUCT_NAME = 'Dentalix';

const plural = (n: number, one: string, many: string): string =>
  `${n} ${n === 1 ? one : many}`;

function invitation(
  vars: InvitationEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  const clinic = brand?.clinicName ?? PRODUCT_NAME;
  return renderLayout({
    brand,
    subject: `Te invitaron a unirte a ${clinic}`,
    heading: `Hola, ${vars.inviteeName}`,
    blocks: [
      {
        kind: 'paragraph',
        text: `${clinic} te invitó a unirte a su equipo en ${PRODUCT_NAME} con el rol de ${vars.roleLabel}.`,
      },
      {
        kind: 'paragraph',
        text: 'Para aceptar, abre el enlace y crea tu contraseña (o entra con la tuya si ya tienes cuenta).',
      },
      {
        kind: 'note',
        text: `El enlace caduca en ${plural(vars.expiresInDays, 'día', 'días')} y solo sirve una vez. Si no esperabas esta invitación, ignora este correo.`,
      },
    ],
    action: { label: 'Aceptar invitación', url: vars.acceptUrl },
  });
}

function passwordReset(
  vars: PasswordResetEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  return renderLayout({
    brand,
    subject: 'Restablece tu contraseña',
    heading: `Hola, ${vars.userName}`,
    blocks: [
      {
        kind: 'paragraph',
        text: 'Recibimos una solicitud para restablecer la contraseña de tu cuenta.',
      },
      {
        kind: 'note',
        text: `El enlace caduca en ${plural(vars.expiresInMinutes, 'minuto', 'minutos')}. Si no lo pediste tú, ignora este correo: tu contraseña no cambia.`,
      },
    ],
    action: { label: 'Restablecer contraseña', url: vars.resetUrl },
  });
}

function emailVerify(
  vars: EmailVerifyEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  return renderLayout({
    brand,
    subject: 'Confirma tu correo electrónico',
    heading: 'Hola:',
    blocks: [
      {
        kind: 'paragraph',
        text: 'Confirma que este correo es tuyo para terminar de configurar tu cuenta.',
      },
      {
        kind: 'note',
        text: `El enlace caduca en ${plural(vars.expiresInHours, 'hora', 'horas')}. Para confirmar te pediremos la contraseña que elegiste. Si no has pedido crear una clínica en Dentalix, ignora este correo.`,
      },
    ],
    action: { label: 'Confirmar correo', url: vars.verifyUrl },
  });
}

function registrationNotice(
  vars: RegistrationNoticeEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  return renderLayout({
    brand,
    subject: 'Intento de registro con tu correo',
    heading: `Hola, ${vars.userName}`,
    blocks: [
      {
        kind: 'paragraph',
        text: `Alguien intentó registrar una clínica nueva en ${PRODUCT_NAME} con este correo, que ya tiene una cuenta. No creamos nada nuevo.`,
      },
      {
        kind: 'note',
        text: 'Si eras tú, inicia sesión en tu clínica o recupera tu contraseña desde la pantalla de inicio de sesión. Si no fuiste tú, ignora este correo: tu cuenta no cambia.',
      },
    ],
    action: { label: 'Ir a Dentalix', url: vars.loginUrl },
  });
}

function paymentReceipt(
  vars: PaymentReceiptEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  const clinic = brand?.clinicName ?? PRODUCT_NAME;
  const where = vars.locationAddress
    ? `${vars.locationName} (${vars.locationAddress})`
    : vars.locationName;
  const responsible = vars.responsibleName?.trim() || null;
  // DX-515-bis: el título congelado en el recibo, o el de siempre.
  const title = vars.title ?? 'Recibo de caja';
  const blocks: EmailBlock[] = [
    {
      kind: 'paragraph',
      text: responsible
        ? `Te enviamos el recibo del abono de ${vars.patientName} en ${clinic}.`
        : `Te enviamos el recibo de tu abono en ${clinic}.`,
    },
    {
      kind: 'paragraph',
      text: vars.legacy
        ? `${title} N.º ${vars.reference} (abono anterior a la numeración consecutiva: sin serie).`
        : `${title} N.º ${vars.reference}`,
    },
  ];
  // DX-515-bis: la leyenda congelada, justo bajo el título (como en el papel).
  if (vars.legend) blocks.push({ kind: 'paragraph', text: vars.legend });
  if (vars.voided) {
    blocks.push({
      kind: 'paragraph',
      text: `ANULADO el ${vars.voided.dateLabel}. Motivo: ${vars.voided.reason}`,
    });
  }
  if (vars.patientDocLabel) {
    blocks.push({
      kind: 'paragraph',
      text: `Documento: ${vars.patientDocLabel}`,
    });
  }
  blocks.push(
    {
      kind: 'paragraph',
      text: `Valor: ${vars.amountLabel} · ${vars.methodLabel} · ${vars.paidOnLabel}`,
    },
    {
      kind: 'paragraph',
      text: `${vars.toOpeningBalance ? 'Concepto' : 'Plan'}: ${vars.planLabel}`,
    },
  );
  // DX-586: qué tasa se usó (fuente y fecha valor u hora).
  for (const label of vars.rateUsedLabels ?? []) {
    blocks.push({ kind: 'paragraph', text: `Tasa usada: ${label}` });
  }
  // DX-570: recibido, aplicado y vuelto (con su tasa y su día).
  if (vars.cashChange) {
    blocks.push(
      {
        kind: 'paragraph',
        text: `Recibido: ${vars.cashChange.tenderedLabel} · Aplicado: ${vars.cashChange.appliedLabel}`,
      },
      ...vars.cashChange.changeLines.map((line): EmailBlock => ({
        kind: 'paragraph',
        text: `Vuelto: ${line}`,
      })),
    );
    if (vars.cashChange.remainderLabel) {
      blocks.push({
        kind: 'paragraph',
        text: `Sin devolver, sumado al abono: ${vars.cashChange.remainderLabel}`,
      });
    }
  }
  if (vars.balanceLabel) {
    blocks.push({
      kind: 'paragraph',
      text: `${vars.toOpeningBalance ? 'Saldo pendiente tras este abono' : 'Saldo del plan tras el abono'}: ${vars.balanceLabel}`,
    });
  }
  blocks.push({ kind: 'paragraph', text: `Sede: ${where}` });
  if (vars.cashierName) {
    blocks.push({ kind: 'paragraph', text: `Recibió: ${vars.cashierName}` });
  }
  blocks.push(
    { kind: 'note', text: vars.fiscalLine ?? 'Datos fiscales pendientes' },
    { kind: 'note', text: vars.legalNotice },
  );
  return renderLayout({
    brand,
    subject: `${title} ${vars.reference}${vars.voided ? ' (ANULADO)' : ''} · ${clinic}`,
    heading: `Hola, ${responsible ?? vars.patientName}`,
    blocks,
    action: null,
  });
}

/**
 * DX-401: el resumen de abonos de un período. Una línea por forma de pago con
 * su número de recibo (los anulados, marcados y fuera de los totales) y el
 * total de cada moneda por separado: USD y VES nunca se suman.
 */
function paymentReceiptSummary(
  vars: PaymentReceiptSummaryEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  const clinic = brand?.clinicName ?? PRODUCT_NAME;
  const responsible = vars.responsibleName?.trim() || null;
  const blocks: EmailBlock[] = [
    {
      kind: 'paragraph',
      text: responsible
        ? `Te enviamos el resumen de los abonos de ${vars.patientName} en ${clinic} del ${vars.periodLabel}.`
        : `Te enviamos el resumen de tus abonos en ${clinic} del ${vars.periodLabel}.`,
    },
  ];
  if (vars.patientDocLabel) {
    blocks.push({
      kind: 'paragraph',
      text: `Documento: ${vars.patientDocLabel}`,
    });
  }
  for (const line of vars.lines) {
    blocks.push({
      kind: 'paragraph',
      text:
        `Recibo N.º ${line.receiptNumber} · ${line.dateLabel} · ${line.locationName} · ` +
        `${line.methodLabel} · ${line.amountLabel}${line.voided ? ' (ANULADO)' : ''}`,
    });
  }
  blocks.push({
    kind: 'paragraph',
    text:
      vars.totalLabels.length > 0
        ? `Total abonado: ${vars.totalLabels.join(' · ')}`
        : 'Total abonado: sin abonos vigentes en el período',
  });
  if (vars.voidedCount > 0) {
    blocks.push({
      kind: 'paragraph',
      text: `${plural(vars.voidedCount, 'recibo anulado', 'recibos anulados')}: no suman en el total.`,
    });
  }
  blocks.push(
    { kind: 'note', text: vars.fiscalLine ?? 'Datos fiscales pendientes' },
    { kind: 'note', text: vars.notice },
  );
  return renderLayout({
    brand,
    subject: `Resumen de abonos del ${vars.periodLabel} · ${clinic}`,
    heading: `Hola, ${responsible ?? vars.patientName}`,
    blocks,
    action: null,
  });
}

/**
 * DX-565-ter: valores del texto de la clínica; al responsable de un menor,
 * los de su variante (`{paciente}` es el menor).
 */
export function postOpInstructionsValues(
  vars: PostOpInstructionsEmailVars,
): MessageValues {
  const responsible = vars.responsibleName?.trim();
  return responsible
    ? {
        paciente: vars.patientFirstName,
        responsable: responsible,
        clinica: vars.clinicName,
      }
    : { paciente: vars.patientFirstName, clinica: vars.clinicName };
}

/**
 * DX-222: las indicaciones de cuidado. DX-565-ter: en el idioma del paciente
 * y con el asunto y la introducción de la clínica si los guardó; el teléfono
 * de la sede y el botón son fijos.
 */
function postOpInstructions(
  vars: PostOpInstructionsEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = POST_OP_INSTRUCTIONS_CATALOG[locale];
  // La clínica sale de las variables (la del contexto), no de `brand`, que
  // puede faltar.
  const clinic = vars.clinicName;
  const responsible = vars.responsibleName?.trim() || null;
  const custom = customEmailText(
    emailMessageKey('post-op-instructions', vars),
    locale,
    override,
    postOpInstructionsValues(vars),
  );
  const blocks: EmailBlock[] = [
    ...(custom?.blocks ?? [
      {
        kind: 'paragraph' as const,
        text: t.intro(clinic, responsible ? vars.patientFirstName : null),
      },
    ]),
  ];
  const phone = vars.locationPhone?.trim() || null;
  if (phone) blocks.push({ kind: 'note', text: t.phone(phone) });
  return renderLayout({
    brand,
    chrome: t,
    subject: custom?.subject ?? t.subject(clinic),
    heading: t.heading(responsible ?? vars.patientFirstName),
    blocks,
    action: { label: t.action, url: vars.url },
  });
}

/**
 * DX-565: valores del texto de la clínica. DX-565-bis: al responsable de un
 * menor, los de su variante (`{paciente}` es el menor).
 */
export function signatureRequestValues(
  vars: SignatureRequestEmailVars,
): MessageValues {
  const minor = vars.patientFirstName?.trim();
  return minor
    ? {
        paciente: minor,
        responsable: vars.recipientFirstName,
        clinica: vars.clinicName,
        caduca: vars.expiresAtLabel,
      }
    : {
        paciente: vars.recipientFirstName,
        clinica: vars.clinicName,
        caduca: vars.expiresAtLabel,
      };
}

/**
 * DX-243: el enlace para firmar a distancia. DX-565: en el idioma del
 * paciente (catálogo por clave) y con el asunto y la introducción de la
 * clínica si los guardó; el aviso del código y la caducidad son fijos.
 */
function signatureRequest(
  vars: SignatureRequestEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = SIGNATURE_REQUEST_CATALOG[locale];
  const clinic = vars.clinicName;
  const patient = vars.patientFirstName?.trim() || null;
  const custom = customEmailText(
    emailMessageKey('signature-request', vars),
    locale,
    override,
    signatureRequestValues(vars),
  );
  return renderLayout({
    brand,
    chrome: t,
    subject: custom?.subject ?? t.subject(clinic),
    heading: t.heading(vars.recipientFirstName),
    blocks: [
      ...(custom?.blocks ?? [
        { kind: 'paragraph' as const, text: t.intro(clinic, patient) },
      ]),
      { kind: 'paragraph', text: t.code },
      { kind: 'note', text: t.note(vars.expiresAtLabel) },
    ],
    action: { label: t.action, url: vars.url },
  });
}

function signatureCode(
  vars: SignatureCodeEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  return renderLayout({
    brand,
    subject: `Tu código para firmar en ${vars.clinicName}`,
    heading: `Hola, ${vars.recipientFirstName}`,
    blocks: [
      { kind: 'paragraph', text: `Tu código de verificación es: ${vars.code}` },
      {
        kind: 'note',
        text: `Caduca en ${plural(vars.expiresInMinutes, 'minuto', 'minutos')}. No lo compartas con nadie: la clínica nunca te lo pedirá. Si no lo pediste tú, ignora este correo.`,
      },
    ],
    action: null,
  });
}

/** DX-021-bis: solo el hecho; nunca códigos, secretos ni quién lo hizo. */
function mfaNoticeText(vars: MfaNoticeEmailVars): {
  subject: string;
  body: string;
  note: string;
} {
  switch (vars.kind) {
    case 'ENABLED':
      return {
        subject: 'Se activó la verificación en dos pasos en tu cuenta',
        body: `Acaban de activar la verificación en dos pasos de tu cuenta de ${PRODUCT_NAME}.`,
        note: 'Si no fuiste tú, cambia tu contraseña ahora y avisa a la administración de tu clínica.',
      };
    case 'RECOVERY_CODE_USED':
      return {
        subject: 'Se usó un código de recuperación en tu cuenta',
        body: `Acabas de entrar a ${PRODUCT_NAME} con un código de recuperación. Te ${vars.recoveryCodesRemaining === 1 ? 'queda' : 'quedan'} ${plural(vars.recoveryCodesRemaining ?? 0, 'código', 'códigos')}.`,
        note: 'Si no fuiste tú, cambia tu contraseña ahora y genera códigos nuevos desde tu perfil.',
      };
    case 'RESET_BY_ADMIN':
      return {
        subject: 'Se restableció tu verificación en dos pasos',
        body: `Un administrador de tu clínica restableció la verificación en dos pasos de tu cuenta de ${PRODUCT_NAME}. Tus códigos de recuperación y tus dispositivos de confianza ya no sirven, y tus sesiones se cerraron.`,
        note: 'Vuelve a activarla desde tu perfil. Si no lo pediste, avisa a la administración de tu clínica.',
      };
    case 'ATTEMPTS_LOCKED':
      return {
        subject: 'Intentos fallidos en la verificación de tu cuenta',
        body: `Alguien escribió tu contraseña de ${PRODUCT_NAME} correctamente y falló varias veces el código de verificación. Por seguridad, los códigos quedan en espera unos minutos.`,
        note: 'Si no fuiste tú, cambia tu contraseña ahora: eso corta el intento y te deja entrar enseguida.',
      };
  }
}

function mfaNotice(
  vars: MfaNoticeEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  const { subject, body, note } = mfaNoticeText(vars);
  return renderLayout({
    brand,
    subject,
    heading: 'Aviso de seguridad',
    blocks: [
      { kind: 'paragraph', text: body },
      { kind: 'note', text: note },
    ],
    action: null,
  });
}

/**
 * DX-053: la exportación de los datos de la clínica está lista. Sin enlace al
 * fichero: el botón lleva a Ajustes › Exportar datos (exige sesión de ADMIN).
 */
function clinicExportReady(
  vars: ClinicExportReadyEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  const who = vars.requestedByName ?? 'Un administrador';
  const when = vars.requestedAtLabel ? ` el ${vars.requestedAtLabel}` : '';
  const until = vars.expiresAtLabel
    ? `hasta el ${vars.expiresAtLabel}`
    : 'durante 24 horas';
  return renderLayout({
    brand,
    subject: `La exportación de datos de ${vars.clinicName} está lista`,
    heading: 'Exportación de datos lista',
    blocks: [
      {
        kind: 'paragraph',
        text: `${who} pidió${when} una exportación completa de los datos de ${vars.clinicName}. Ya está lista (${vars.sizeLabel}).`,
      },
      {
        kind: 'paragraph',
        text: `Cualquier administrador puede descargarla una sola vez desde Ajustes › Exportar datos ${until}. Después hay que pedir otra.`,
      },
      {
        kind: 'note',
        text: 'Contiene datos de salud de tus pacientes: guárdala en un lugar seguro. Si nadie de la clínica la pidió, revisa el personal y la auditoría.',
      },
    ],
    action: vars.settingsUrl
      ? { label: 'Ir a Exportar datos', url: vars.settingsUrl }
      : null,
  });
}

/** DX-137: inicio de sesión desde un dispositivo nuevo, con «No fui yo». */
function newLogin(
  vars: NewLoginEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  const where = vars.ipPrefix ? ` (red ${vars.ipPrefix})` : '';
  const when = vars.whenLabel ? ` el ${vars.whenLabel}` : '';
  return renderLayout({
    brand,
    subject: `Nuevo inicio de sesión en ${vars.clinicName}`,
    heading: `Hola, ${vars.userName}`,
    blocks: [
      {
        kind: 'paragraph',
        text: `Se inició sesión con tu cuenta en ${vars.clinicName}${when} desde un dispositivo que no habíamos visto: ${vars.deviceLabel}${where}.`,
      },
      {
        kind: 'paragraph',
        text: 'Si fuiste tú, no tienes que hacer nada.',
      },
      {
        kind: 'note',
        text: `Si no fuiste tú, pulsa «No fui yo»: cerramos todas tus sesiones y te llevamos a cambiar la contraseña. El enlace vale ${plural(vars.expiresInHours, 'hora', 'horas')} y una sola vez.`,
      },
    ],
    action: { label: 'No fui yo', url: vars.notMeUrl },
  });
}

function mfaEnrollmentCode(
  vars: MfaEnrollmentCodeEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  return renderLayout({
    brand,
    subject: 'Tu código para activar la verificación en dos pasos',
    heading: 'Activa la verificación en dos pasos',
    blocks: [
      { kind: 'paragraph', text: `Tu código es: ${vars.code}` },
      { kind: 'paragraph', text: `Referencia: ${vars.ref}` },
      {
        kind: 'note',
        text: `Vale solo para el intento que muestra esta referencia y admite 10 intentos. Caduca en ${plural(vars.expiresInMinutes, 'minuto', 'minutos')}. Se pidió con tu contraseña correcta: si no fuiste tú, tu contraseña está comprometida. No compartas el código y avisa al equipo de seguridad de ${PRODUCT_NAME}.`,
      },
    ],
    action: null,
  });
}

function signatureBudgetAccepted(
  vars: SignatureBudgetAcceptedEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  return renderLayout({
    brand,
    subject: `${vars.clinicName} recibió tu aceptación`,
    heading: `Hola, ${vars.recipientFirstName}`,
    blocks: [
      {
        kind: 'paragraph',
        text: `El ${vars.acceptedAtLabel} registramos tu aceptación del presupuesto que te envió ${vars.clinicName}.`,
      },
      vars.viaPortal
        ? {
            // DX-101-bis: el portal sigue abierto mientras el enlace viva;
            // sin enlace en el email (como el resto).
            kind: 'paragraph',
            text: `Lo verás como aceptado en tu portal de paciente mientras el enlace que te compartió la clínica siga activo. Si necesitas una copia del presupuesto firmado, pídesela a ${vars.clinicName}.`,
          }
        : {
            // DX-514: nunca se manda a la página en la que firmó (ese enlace
            // ya está usado y dice «Enlace no válido»); la copia la da la
            // clínica.
            kind: 'paragraph',
            text: `El enlace con el que firmaste ya no se puede volver a usar. Si necesitas una copia del presupuesto firmado, pídesela a ${vars.clinicName}.`,
          },
      {
        kind: 'note',
        text: 'Si no fuiste tú, avisa a la clínica cuanto antes.',
      },
    ],
    action: null,
  });
}

/** DX-016: el código de un solo uso de la reserva online. */
function onlineBookingCode(
  vars: OnlineBookingCodeEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  return renderLayout({
    brand,
    subject: `Tu código para reservar en ${vars.clinicName}`,
    heading: `Hola, ${vars.recipientFirstName}`,
    blocks: [
      { kind: 'paragraph', text: `Tu código de verificación es: ${vars.code}` },
      {
        kind: 'note',
        text: `Caduca en ${plural(vars.expiresInMinutes, 'minuto', 'minutos')} y solo sirve una vez. No lo compartas con nadie: la clínica nunca te lo pedirá. Si no lo pediste tú, ignora este correo.`,
      },
    ],
    action: null,
  });
}

/** DX-565-ter: valores del texto de la clínica del acuse de la reserva online. */
export function onlineBookingReceivedValues(
  vars: OnlineBookingReceivedEmailVars,
): MessageValues {
  return {
    paciente: vars.recipientFirstName,
    clinica: vars.clinicName,
    sede: vars.locationName,
    ...splitDateTimeLabel(vars.slotLabel),
    profesional: vars.providerName,
  };
}

/**
 * DX-016: acuse de la reserva o de la solicitud online. DX-565-ter: en el
 * idioma del paciente y con el texto de la clínica para su estado.
 */
function onlineBookingReceived(
  vars: OnlineBookingReceivedEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = ONLINE_BOOKING_RECEIVED_CATALOG[locale];
  const when = t.when({
    slotLabel: vars.slotLabel,
    location: vars.locationName,
    provider: vars.providerName,
  });
  const custom = customEmailText(
    emailMessageKey('online-booking-received', vars),
    locale,
    override,
    onlineBookingReceivedValues(vars),
  );
  const requested = vars.state === 'REQUESTED';
  return renderLayout({
    brand,
    chrome: t,
    subject:
      custom?.subject ??
      (requested
        ? t.requestedSubject(vars.clinicName)
        : t.bookedSubject(vars.clinicName)),
    heading: t.heading(vars.recipientFirstName),
    blocks: [
      ...(custom?.blocks ??
        (requested
          ? [
              { kind: 'paragraph' as const, text: t.requested(when) },
              { kind: 'paragraph' as const, text: t.requestedHowTo },
            ]
          : [
              { kind: 'paragraph' as const, text: t.booked(when) },
              { kind: 'paragraph' as const, text: t.bookedHowTo },
            ])),
      {
        kind: 'note',
        text: requested ? t.requestedNote : t.bookedNote,
      },
    ],
    action:
      !requested && vars.manageUrl
        ? { label: t.action, url: vars.manageUrl }
        : null,
  });
}

/** DX-565: valores del texto de la clínica para la oferta de hueco. */
export function slotOfferValues(vars: SlotOfferEmailVars): MessageValues {
  return {
    paciente: vars.patientFirstName,
    clinica: vars.clinicName,
    sede: vars.locationName,
    ...splitDateTimeLabel(vars.slotLabel),
    profesional: vars.providerName,
    caduca: vars.expiresAtLabel,
  };
}

/** DX-435: la oferta de hueco con enlace. DX-565-bis: en el idioma del paciente. */
function slotOffer(
  vars: SlotOfferEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = SLOT_OFFER_CATALOG[locale];
  const withWhom = vars.providerName ? t.withWhom(vars.providerName) : '';
  // DX-565: el asunto y los dos párrafos de la clínica, si los guardó.
  const custom = customEmailText(
    'slot-offer',
    locale,
    override,
    slotOfferValues(vars),
  );
  return renderLayout({
    brand,
    chrome: t,
    subject: custom?.subject ?? t.subject(vars.clinicName),
    heading: t.heading(vars.patientFirstName),
    blocks: [
      ...(custom?.blocks ?? [
        {
          kind: 'paragraph' as const,
          text: t.slot({
            slotLabel: vars.slotLabel,
            location: vars.locationName,
            withWhom,
          }),
        },
        { kind: 'paragraph' as const, text: t.howTo },
      ]),
      { kind: 'note', text: t.note(vars.expiresAtLabel) },
    ],
    action: { label: t.action, url: vars.url },
  });
}

/**
 * DX-565-ter: valores del texto de la clínica; si firmó el responsable de un
 * menor, los de su variante (`{paciente}` es el menor).
 */
export function signedConsentCopyValues(
  vars: SignedConsentCopyEmailVars,
): MessageValues {
  const minor = vars.patientFirstName?.trim();
  const common = { clinica: vars.clinicName, caduca: vars.expiresAtLabel };
  return minor
    ? { ...common, paciente: minor, responsable: vars.recipientFirstName }
    : { ...common, paciente: vars.recipientFirstName };
}

/**
 * DX-243: la copia del documento firmado a distancia. DX-565-ter: en el
 * idioma del paciente y con el texto de la clínica; la caducidad es fija.
 */
function signedConsentCopy(
  vars: SignedConsentCopyEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = SIGNED_CONSENT_COPY_CATALOG[locale];
  const custom = customEmailText(
    emailMessageKey('signed-consent-copy', vars),
    locale,
    override,
    signedConsentCopyValues(vars),
  );
  return renderLayout({
    brand,
    chrome: t,
    subject: custom?.subject ?? t.subject(vars.clinicName),
    heading: t.heading(vars.recipientFirstName),
    blocks: [
      ...(custom?.blocks ?? [
        {
          kind: 'paragraph' as const,
          text: t.intro(vars.clinicName, vars.patientFirstName),
        },
      ]),
      { kind: 'note', text: t.note(vars.expiresAtLabel) },
    ],
    action: { label: t.action, url: vars.url },
  });
}

/**
 * DX-468: la copia informativa de la receta, en el idioma del paciente
 * (catálogo por clave). Nada clínico en el email.
 */
function prescriptionCopy(
  vars: PrescriptionCopyEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
): RenderedEmail {
  const t = PRESCRIPTION_COPY_CATALOG[locale];
  return renderLayout({
    brand,
    chrome: t,
    subject: t.subject(vars.clinicName),
    heading: t.heading(vars.recipientFirstName),
    blocks: [
      {
        kind: 'paragraph',
        text: t.intro(vars.clinicName, vars.patientFirstName),
      },
      { kind: 'paragraph', text: t.notOfficial },
      { kind: 'note', text: t.note(vars.expiresAtLabel) },
    ],
    action: { label: t.action, url: vars.url },
  });
}

/** DX-565-ter: valores del texto de la clínica del enlace de pago. */
export function paymentLinkValues(vars: PaymentLinkEmailVars): MessageValues {
  return {
    paciente: vars.patientFirstName,
    clinica: vars.clinicName,
    caduca: vars.expiresAtLabel,
  };
}

/** DX-569: el enlace de pago. DX-565-ter: en el idioma del paciente. */
function paymentLink(
  vars: PaymentLinkEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = PAYMENT_LINK_CATALOG[locale];
  const custom = customEmailText(
    'payment-link',
    locale,
    override,
    paymentLinkValues(vars),
  );
  return renderLayout({
    brand,
    chrome: t,
    subject: custom?.subject ?? t.subject(vars.clinicName),
    heading: t.heading(vars.patientFirstName),
    blocks: [
      ...(custom?.blocks ?? [
        { kind: 'paragraph' as const, text: t.intro(vars.clinicName) },
      ]),
      { kind: 'note', text: t.note(vars.expiresAtLabel) },
    ],
    action: { label: t.action, url: vars.url },
  });
}

/** DX-569: el pago reportado que la clínica no pudo confirmar. */
function paymentReportRejected(
  vars: PaymentReportRejectedEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = PAYMENT_LINK_CATALOG[locale];
  const custom = customEmailText('payment-report-rejected', locale, override, {
    paciente: vars.patientFirstName,
    clinica: vars.clinicName,
  });
  return renderLayout({
    brand,
    chrome: t,
    subject: custom?.subject ?? t.rejectedSubject(vars.clinicName),
    heading: t.heading(vars.patientFirstName),
    blocks: [
      ...(custom?.blocks ?? [
        { kind: 'paragraph' as const, text: t.rejectedIntro(vars.clinicName) },
      ]),
      { kind: 'note', text: t.rejectedNote },
    ],
    action: null,
  });
}

/**
 * DX-565-ter: valores del texto de la clínica; al responsable de un menor,
 * los de su variante (`{paciente}` es el menor). `{documento}` es solo el
 * tipo de documento.
 */
export function externalOrderCopyValues(
  vars: ExternalOrderCopyEmailVars,
): MessageValues {
  const minor = vars.patientFirstName?.trim();
  const common = {
    clinica: vars.clinicName,
    documento: vars.documentLabel,
    caduca: vars.expiresAtLabel,
  };
  return minor
    ? { ...common, paciente: minor, responsable: vars.recipientFirstName }
    : { ...common, paciente: vars.recipientFirstName };
}

/**
 * DX-572: la copia de una orden de estudios o referencia, por un enlace de un
 * solo uso. Nada clínico en el email: ni los estudios, ni el centro, ni la
 * nota (van en el PDF tras abrir el enlace). DX-565-ter: en el idioma del
 * paciente y con el texto de la clínica.
 */
function externalOrderCopy(
  vars: ExternalOrderCopyEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = EXTERNAL_ORDER_COPY_CATALOG[locale];
  const custom = customEmailText(
    emailMessageKey('external-order-copy', vars),
    locale,
    override,
    externalOrderCopyValues(vars),
  );
  return renderLayout({
    brand,
    chrome: t,
    subject: custom?.subject ?? t.subject(vars.clinicName),
    heading: t.heading(vars.recipientFirstName),
    blocks: [
      ...(custom?.blocks ?? [
        {
          kind: 'paragraph' as const,
          text: t.intro(
            vars.clinicName,
            vars.documentLabel,
            vars.patientFirstName,
          ),
        },
      ]),
      { kind: 'note', text: t.note(vars.expiresAtLabel) },
    ],
    action: { label: t.action, url: vars.url },
  });
}

/** DX-568: las columnas de cada tabla del resumen semanal. */
export const WEEKLY_DIGEST_COLUMNS = [
  'Cifra',
  'Esta semana',
  'Semana anterior',
  'Variación',
] as const;

/**
 * DX-568: el resumen semanal para los ADMIN. Solo recuentos e importes por
 * sede (ningún dato de pacientes); cada cifra enlaza al informe con el mismo
 * filtro. La prueba lleva «[Prueba]» en el asunto y no lleva baja.
 */
function weeklyDigest(
  vars: WeeklyDigestEmailVars,
  brand: EmailBrand | null,
): RenderedEmail {
  const hasLinks = vars.sections.some((s) => s.rows.some((r) => r.url));
  const tables: EmailTable[] = vars.sections.map((section) => ({
    title: section.title,
    columns: [...WEEKLY_DIGEST_COLUMNS],
    rows: section.rows.map((row) => ({
      cells: [
        { text: row.label },
        { text: row.current, url: row.url },
        { text: row.previous },
        { text: row.change },
      ],
      note: row.note,
    })),
  }));
  const blocks: EmailBlock[] = [
    {
      kind: 'paragraph',
      text: `Estas son las cifras de ${vars.clinicName} de la semana ${vars.periodLongLabel}, por sede y para toda la clínica, frente a la semana anterior.${hasLinks ? ' Cada cifra abre el informe con la misma semana.' : ''}`,
    },
  ];
  if (vars.isTest) {
    blocks.push({
      kind: 'note',
      text: 'Es una prueba que pediste desde Ajustes: el resumen de verdad les llega a los destinatarios elegidos el día y a la hora configurados.',
    });
  }
  return renderLayout({
    brand,
    subject: `${vars.isTest ? '[Prueba] ' : ''}Resumen semanal de ${vars.clinicName}: ${vars.periodLabel}`,
    heading: 'Resumen semanal',
    blocks,
    tables,
    closingBlocks: vars.notes.map((text) => ({ kind: 'note', text })),
    action: null,
    links: vars.settingsUrl
      ? {
          lead: 'Para cambiar el día, la hora o quién lo recibe:',
          items: [{ label: 'Cambiar los ajustes', url: vars.settingsUrl }],
        }
      : null,
    footerLink: vars.unsubscribeUrl
      ? {
          lead: 'Te llega porque eres administrador de la clínica.',
          label: 'Dejar de recibir este resumen',
          url: vars.unsubscribeUrl,
        }
      : null,
  });
}

/** DX-561: letra de cada opción del aviso (A, B, C), por su orden. */
const OPTION_LETTERS = ['A', 'B', 'C'] as const;

/**
 * DX-561: el aviso de seguimiento de un presupuesto presentado, en el idioma
 * del paciente. Una opción: un botón. Varias (A/B): un enlace por opción con
 * su letra, nunca su etiqueta (puede nombrar el tratamiento). La baja, al pie.
 */
/**
 * DX-565: valores del texto de la clínica. DX-565-bis: al responsable de un
 * menor, los de su variante (`{paciente}` es el menor).
 */
export function quoteFollowUpValues(
  vars: QuoteFollowUpEmailVars,
): MessageValues {
  const minor = vars.patientFirstName?.trim();
  return minor
    ? {
        paciente: minor,
        responsable: vars.recipientFirstName,
        clinica: vars.clinicName,
      }
    : { paciente: vars.recipientFirstName, clinica: vars.clinicName };
}

function quoteFollowUp(
  vars: QuoteFollowUpEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  if (vars.urls.length < 1 || vars.urls.length > OPTION_LETTERS.length) {
    throw new Error('El aviso de seguimiento lleva de 1 a 3 enlaces');
  }
  const t = QUOTE_FOLLOW_UP_CATALOG[locale];
  const single = vars.urls.length === 1;
  // DX-565: el asunto y la introducción de la clínica, si los guardó.
  const custom = customEmailText(
    emailMessageKey('quote-follow-up', vars),
    locale,
    override,
    quoteFollowUpValues(vars),
  );
  return renderLayout({
    brand,
    chrome: t,
    subject:
      custom?.subject ?? t.subject(vars.clinicName, vars.patientFirstName),
    heading: t.heading(vars.recipientFirstName),
    blocks: [
      ...(custom?.blocks ?? [
        {
          kind: 'paragraph' as const,
          text: t.intro(vars.clinicName, vars.patientFirstName),
        },
      ]),
      { kind: 'note', text: t.expires(vars.expiresInHours) },
      { kind: 'note', text: t.note },
    ],
    action: single ? { label: t.action, url: vars.urls[0] } : null,
    links: single
      ? null
      : {
          lead: t.optionsLead,
          items: vars.urls.map((url, i) => ({
            label: t.option(OPTION_LETTERS[i]),
            url,
          })),
        },
    footerLink: vars.unsubscribeUrl
      ? {
          lead: t.unsubscribeLead,
          label: t.unsubscribeLabel,
          url: vars.unsubscribeUrl,
        }
      : null,
  });
}

/**
 * DX-562: el aviso único de una serie de citas, en el idioma del paciente:
 * dónde, con quién y la lista de fechas (numeradas, una por línea). Sin
 * botón: cada cita lleva su enlace de confirmación en su recordatorio.
 */
/**
 * DX-565: valores del texto de la clínica. DX-565-bis: al responsable de un
 * menor, los de su variante (`{paciente}` es el menor).
 */
export function appointmentSeriesValues(
  vars: AppointmentSeriesEmailVars,
): MessageValues {
  const minor = vars.patientFirstName?.trim();
  const common = {
    clinica: vars.clinicName,
    sede: vars.locationName,
    profesional: vars.providerName,
    cantidad: String(vars.dateLabels.length),
  };
  return minor
    ? { ...common, paciente: minor, responsable: vars.recipientFirstName }
    : { ...common, paciente: vars.recipientFirstName };
}

function appointmentSeries(
  vars: AppointmentSeriesEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  if (vars.dateLabels.length < 2 || vars.dateLabels.length > 26) {
    throw new Error('El aviso de una serie lleva de 2 a 26 fechas');
  }
  const t = APPOINTMENT_SERIES_CATALOG[locale];
  const dates = vars.dateLabels.map((label, i) => `${i + 1}. ${label}`);
  // DX-565: el asunto y la introducción de la clínica, si los guardó.
  // DX-565-ter: la lista de fechas va en su texto como {fechas} (obligatoria).
  const custom = customEmailText(
    emailMessageKey('appointment-series', vars),
    locale,
    override,
    appointmentSeriesValues(vars),
    { variable: 'fechas', lines: dates },
  );
  return renderLayout({
    brand,
    chrome: t,
    subject:
      custom?.subject ?? t.subject(vars.clinicName, vars.patientFirstName),
    heading: t.heading(vars.recipientFirstName),
    blocks: [
      ...(custom?.blocks ?? [
        {
          kind: 'paragraph' as const,
          text: t.intro({
            count: vars.dateLabels.length,
            location: vars.locationName,
            provider: vars.providerName,
            patient: vars.patientFirstName,
          }),
        },
        {
          kind: 'paragraph' as const,
          lead: t.datesLead,
          multiline: true,
          text: dates.join('\n'),
        },
      ]),
      { kind: 'note', text: t.note },
    ],
    action: null,
    // DX-128: como el recordatorio, la baja al pie.
    footerLink: vars.unsubscribeUrl
      ? {
          lead: t.unsubscribeLead,
          label: t.unsubscribeLabel,
          url: vars.unsubscribeUrl,
        }
      : null,
  });
}

/**
 * DX-171: valores del texto de la clínica. Al responsable de un menor, los de
 * su variante (`{paciente}` es el menor).
 */
export function satisfactionSurveyValues(
  vars: SatisfactionSurveyEmailVars,
): MessageValues {
  const minor = vars.patientFirstName?.trim();
  const common = { clinica: vars.clinicName, fecha: vars.visitDateLabel };
  return minor
    ? { ...common, paciente: minor, responsable: vars.recipientFirstName }
    : { ...common, paciente: vars.recipientFirstName };
}

/**
 * DX-171: la encuesta de satisfacción tras la visita, en el idioma del
 * paciente y con el asunto y la introducción de la clínica si los guardó. El
 * botón, la vigencia y la baja son fijos.
 */
function satisfactionSurvey(
  vars: SatisfactionSurveyEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
  override?: MessageText | null,
): RenderedEmail {
  const t = SATISFACTION_SURVEY_CATALOG[locale];
  const custom = customEmailText(
    emailMessageKey('satisfaction-survey', vars),
    locale,
    override,
    satisfactionSurveyValues(vars),
  );
  return renderLayout({
    brand,
    chrome: t,
    subject:
      custom?.subject ?? t.subject(vars.clinicName, vars.patientFirstName),
    heading: t.heading(vars.recipientFirstName),
    blocks: [
      ...(custom?.blocks ?? [
        {
          kind: 'paragraph' as const,
          text: t.intro(
            vars.clinicName,
            vars.visitDateLabel,
            vars.patientFirstName,
          ),
        },
      ]),
      { kind: 'note', text: t.expires(vars.expiresInDays) },
      { kind: 'note', text: t.note },
    ],
    action: { label: t.action, url: vars.url },
    footerLink: vars.unsubscribeUrl
      ? {
          lead: t.unsubscribeLead,
          label: t.unsubscribeLabel,
          url: vars.unsubscribeUrl,
        }
      : null,
  });
}

/** DX-391: el aviso automático de recall, en el idioma del paciente. */
function recallNotice(
  vars: RecallNoticeEmailVars,
  brand: EmailBrand | null,
  locale: EmailLocale,
): RenderedEmail {
  const t = RECALL_NOTICE_CATALOG[locale];
  const blocks: EmailBlock[] = [
    {
      kind: 'paragraph',
      text: (vars.bookingUrl ? t.introOnline : t.intro)(
        vars.clinicName,
        vars.patientFirstName,
      ),
    },
  ];
  if (vars.bookingUrl) {
    if (vars.locationPhone) {
      blocks.push({ kind: 'paragraph', text: t.orCallUs(vars.locationPhone) });
    }
    blocks.push({ kind: 'note', text: t.bookNote });
  } else if (!vars.whatsappUrl) {
    blocks.push({
      kind: 'paragraph',
      text: vars.locationPhone ? t.callUs(vars.locationPhone) : t.contactUs,
    });
  }
  blocks.push({ kind: 'note', text: t.note });
  return renderLayout({
    brand,
    chrome: t,
    subject: t.subject(vars.clinicName, vars.patientFirstName),
    heading: t.heading(vars.recipientFirstName),
    blocks,
    action: vars.bookingUrl
      ? { label: t.bookAction, url: vars.bookingUrl }
      : vars.whatsappUrl
        ? { label: t.whatsappAction, url: vars.whatsappUrl }
        : null,
    footerLink: {
      lead: t.unsubscribeLead,
      label: t.unsubscribeLabel,
      url: vars.unsubscribeUrl,
    },
  });
}

type Renderer<T extends EmailTemplateName> = (
  vars: EmailVarsByTemplate[T],
  brand: EmailBrand | null,
  locale: EmailLocale,
  /** DX-565: el texto de la clínica (solo las plantillas editables lo leen). */
  override?: MessageText | null,
) => RenderedEmail;

const RENDERERS: { [T in EmailTemplateName]: Renderer<T> } = {
  invitation,
  'password-reset': passwordReset,
  'email-verify': emailVerify,
  'appointment-reminder': appointmentReminder,
  'registration-notice': registrationNotice,
  'payment-receipt': paymentReceipt,
  'payment-receipt-summary': paymentReceiptSummary,
  'post-op-instructions': postOpInstructions,
  'signature-request': signatureRequest,
  'signature-code': signatureCode,
  'signature-budget-accepted': signatureBudgetAccepted,
  'slot-offer': slotOffer,
  'signed-consent-copy': signedConsentCopy,
  'prescription-copy': prescriptionCopy,
  'payment-link': paymentLink,
  'payment-report-rejected': paymentReportRejected,
  'external-order-copy': externalOrderCopy,
  'weekly-digest': weeklyDigest,
  'quote-follow-up': quoteFollowUp,
  'new-login': newLogin,
  'mfa-notice': mfaNotice,
  'mfa-enrollment-code': mfaEnrollmentCode,
  'online-booking-code': onlineBookingCode,
  'online-booking-received': onlineBookingReceived,
  'appointment-series': appointmentSeries,
  'clinic-export-ready': clinicExportReady,
  'satisfaction-survey': satisfactionSurvey,
  'recall-notice': recallNotice,
};

/**
 * Renderiza una plantilla en el idioma pedido. Solo las de
 * `LOCALIZED_EMAIL_TEMPLATES` tienen catálogo por idioma (DX-497); las demás
 * existen solo en el de la clínica. La marca de la clínica firma el email
 * cuando hay tenant; sin ella firma Dentalix. DX-565: `override` = el texto
 * que la clínica guardó para esa plantilla e idioma (solo lo leen las
 * editables, `EDITABLE_EMAIL_TEMPLATES`); null = el de siempre.
 */
export function renderEmail<T extends EmailTemplateName>(
  template: T,
  vars: EmailVarsByTemplate[T],
  brand: EmailBrand | null,
  locale: EmailLocale = DEFAULT_EMAIL_LOCALE,
  override: MessageText | null = null,
): RenderedEmail {
  if (
    !EMAIL_LOCALES.includes(locale) ||
    (locale !== DEFAULT_EMAIL_LOCALE &&
      !LOCALIZED_EMAIL_TEMPLATES.includes(template))
  ) {
    throw new Error(`Idioma de email no soportado: ${String(locale)}`);
  }
  const render = RENDERERS[template] as Renderer<T>;
  return render(vars, brand, locale, override);
}
