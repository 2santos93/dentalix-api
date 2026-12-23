import type { Prisma, SignatureRequestType } from '@prisma/client';
import type { LivePublicLinkCounts } from '../domain/live-public-links';

type Tx = Prisma.TransactionClient;

interface Scope {
  tenantId: string;
  patientId: string;
  now: Date;
}

/**
 * DX-461: qué es un enlace público «vivo» del paciente, en UN sitio para que
 * contar (el aviso del diálogo) y anular (archivar) digan lo mismo. Cada
 * filtro lo sirve un índice que empieza por (tenantId, patientId).
 */
function liveSlotOffers({
  tenantId,
  patientId,
  now,
}: Scope): Prisma.WaitlistOfferWhereInput {
  // Solo las ofertas con enlace (DX-435); las de teléfono no tienen token.
  return {
    tenantId,
    patientId,
    outcome: 'PENDING',
    tokenHash: { not: null },
    expiresAt: { gt: now },
  };
}

function liveSignatures(
  { tenantId, patientId, now }: Scope,
  type: SignatureRequestType,
): Prisma.SignatureRequestWhereInput {
  // Bloqueada (5 códigos fallidos) ya no sirve: no cuenta como viva.
  return {
    tenantId,
    patientId,
    type,
    signedAt: null,
    revokedAt: null,
    lockedAt: null,
    expiresAt: { gt: now },
  };
}

function liveSignedPdfCopies({
  tenantId,
  patientId,
  now,
}: Scope): Prisma.SignedConsentPdfLinkWhereInput {
  return {
    tenantId,
    patientId,
    usedAt: null,
    revokedAt: null,
    expiresAt: { gt: now },
  };
}

function liveAnamnesis({
  tenantId,
  patientId,
  now,
}: Scope): Prisma.MedicalHistorySubmissionWhereInput {
  return {
    tenantId,
    patientId,
    status: 'PENDING_PATIENT',
    revokedAt: null,
    expiresAt: { gt: now },
  };
}

function livePrescriptionCopies({
  tenantId,
  patientId,
  now,
}: Scope): Prisma.PrescriptionCopyLinkWhereInput {
  // DX-468: no se gasta al abrirse; vivo mientras no caduque ni se invalide.
  return {
    tenantId,
    patientId,
    revokedAt: null,
    expiresAt: { gt: now },
  };
}

function liveCertificateCopies({
  tenantId,
  patientId,
  now,
}: Scope): Prisma.PatientCertificateCopyLinkWhereInput {
  // DX-306: como la copia de la receta, vivo mientras no caduque ni se invalide.
  return {
    tenantId,
    patientId,
    revokedAt: null,
    expiresAt: { gt: now },
  };
}

function livePaymentLinks({
  tenantId,
  patientId,
  now,
}: Scope): Prisma.PaymentLinkWhereInput {
  // DX-569: sin reporte (usado), sin anular y sin caducar.
  return {
    tenantId,
    patientId,
    usedAt: null,
    revokedAt: null,
    expiresAt: { gt: now },
  };
}

function liveExternalOrderCopies({
  tenantId,
  patientId,
  now,
}: Scope): Prisma.ExternalOrderCopyLinkWhereInput {
  // DX-572: de un solo uso, como la copia del PDF firmado.
  return {
    tenantId,
    patientId,
    usedAt: null,
    revokedAt: null,
    expiresAt: { gt: now },
  };
}

function livePatientAccessLinks({
  tenantId,
  patientId,
  now,
}: Scope): Prisma.PatientAccessLinkWhereInput {
  // DX-101: vivo mientras no se revoque ni caduque (el bloqueo de 30 min
  // pasa solo: sigue vivo).
  return {
    tenantId,
    patientId,
    revokedAt: null,
    expiresAt: { gt: now },
  };
}

function liveRecallBookingLinks({
  tenantId,
  patientId,
  now,
}: Scope): Prisma.RecallBookingLinkWhereInput {
  // DX-391: abrirlo no lo gasta; vivo hasta que reserva, se anula o caduca.
  return {
    tenantId,
    patientId,
    usedAt: null,
    revokedAt: null,
    expiresAt: { gt: now },
  };
}

/** Enlaces vivos del paciente por tipo (todas las sedes). */
export async function countLivePublicLinks(
  tx: Tx,
  scope: Scope,
): Promise<LivePublicLinkCounts> {
  const [
    slotOffers,
    consentSignatures,
    budgetSignatures,
    signedPdfCopies,
    anamnesis,
    prescriptionCopies,
    certificateCopies,
    paymentLinks,
    externalOrderCopies,
    patientAccessLinks,
    recallBookingLinks,
  ] = await Promise.all([
    tx.waitlistOffer.count({ where: liveSlotOffers(scope) }),
    tx.signatureRequest.count({ where: liveSignatures(scope, 'CONSENT') }),
    tx.signatureRequest.count({ where: liveSignatures(scope, 'BUDGET') }),
    tx.signedConsentPdfLink.count({ where: liveSignedPdfCopies(scope) }),
    tx.medicalHistorySubmission.count({ where: liveAnamnesis(scope) }),
    tx.prescriptionCopyLink.count({ where: livePrescriptionCopies(scope) }),
    tx.patientCertificateCopyLink.count({
      where: liveCertificateCopies(scope),
    }),
    tx.paymentLink.count({ where: livePaymentLinks(scope) }),
    tx.externalOrderCopyLink.count({
      where: liveExternalOrderCopies(scope),
    }),
    tx.patientAccessLink.count({ where: livePatientAccessLinks(scope) }),
    tx.recallBookingLink.count({ where: liveRecallBookingLinks(scope) }),
  ]);
  return {
    slotOffers,
    consentSignatures,
    budgetSignatures,
    signedPdfCopies,
    anamnesis,
    prescriptionCopies,
    certificateCopies,
    paymentLinks,
    externalOrderCopies,
    patientAccessLinks,
    recallBookingLinks,
  };
}

/**
 * Anula los enlaces vivos del paciente dentro de `tx` (la de archivar) y
 * devuelve cuántos de cada tipo. Cada anulación es la misma que ya usa su
 * módulo: la oferta pasa a EXPIRED, la solicitud de firma queda anulada por
 * quien archiva (sin código ni sesión vigentes), la copia del PDF invalidada,
 * la anamnesis EXPIRED y las copias de la receta (DX-468) y del certificado
 * (DX-306) invalidadas, el enlace de pago anulado (DX-569) y la copia de la
 * orden externa invalidada (DX-572) y el enlace de acceso del paciente
 * revocado por quien archiva (DX-101); el de autorreserva del recall, anulado
 * con las sesiones que abrió (DX-391). Ninguna vuelve atrás: desarchivar no las reactiva.
 */
export async function revokeLivePublicLinks(
  tx: Tx,
  scope: Scope & { actorId: string },
): Promise<LivePublicLinkCounts> {
  const { now, actorId } = scope;
  const slotOffers = await tx.waitlistOffer.updateMany({
    where: liveSlotOffers(scope),
    data: { outcome: 'EXPIRED', outcomeAt: now, outcomeById: actorId },
  });
  const revokedSignature = {
    revokedAt: now,
    revokedById: actorId,
    codeHash: null,
    codeExpiresAt: null,
    sessionHash: null,
    sessionExpiresAt: null,
  };
  const consentSignatures = await tx.signatureRequest.updateMany({
    where: liveSignatures(scope, 'CONSENT'),
    data: revokedSignature,
  });
  const budgetSignatures = await tx.signatureRequest.updateMany({
    where: liveSignatures(scope, 'BUDGET'),
    data: revokedSignature,
  });
  const signedPdfCopies = await tx.signedConsentPdfLink.updateMany({
    where: liveSignedPdfCopies(scope),
    data: { revokedAt: now },
  });
  const anamnesis = await tx.medicalHistorySubmission.updateMany({
    where: liveAnamnesis(scope),
    data: { status: 'EXPIRED', revokedAt: now },
  });
  const prescriptionCopies = await tx.prescriptionCopyLink.updateMany({
    where: livePrescriptionCopies(scope),
    data: { revokedAt: now },
  });
  const certificateCopies = await tx.patientCertificateCopyLink.updateMany({
    where: liveCertificateCopies(scope),
    data: { revokedAt: now },
  });
  const paymentLinks = await tx.paymentLink.updateMany({
    where: livePaymentLinks(scope),
    data: { revokedAt: now },
  });
  const externalOrderCopies = await tx.externalOrderCopyLink.updateMany({
    where: liveExternalOrderCopies(scope),
    data: { revokedAt: now },
  });
  const patientAccessLinks = await tx.patientAccessLink.updateMany({
    where: livePatientAccessLinks(scope),
    data: { revokedAt: now, revokedById: actorId },
  });
  const recallBookingLinks = await tx.recallBookingLink.updateMany({
    where: liveRecallBookingLinks(scope),
    data: { revokedAt: now },
  });
  return {
    slotOffers: slotOffers.count,
    consentSignatures: consentSignatures.count,
    budgetSignatures: budgetSignatures.count,
    signedPdfCopies: signedPdfCopies.count,
    anamnesis: anamnesis.count,
    prescriptionCopies: prescriptionCopies.count,
    certificateCopies: certificateCopies.count,
    paymentLinks: paymentLinks.count,
    externalOrderCopies: externalOrderCopies.count,
    patientAccessLinks: patientAccessLinks.count,
    recallBookingLinks: recallBookingLinks.count,
  };
}
