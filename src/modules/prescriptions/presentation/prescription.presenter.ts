/**
 * Excepción G5.3 (DX-334): recetas emitidas antes de DX-324. El presenter
 * devuelve el `country` legado de una receta anterior a la receta única (spec
 * R12). Ninguna regla decide con él.
 */
import type {
  Prescription,
  PrescriptionDocument,
} from '../domain/entities/prescription.entity';
import type { PrescriptionVerification } from '../domain/prescription-verification';
import type { PublicPrescriptionVerificationDto } from './dto/public-prescription-verification.dto';
import type { PublicPrescriptionCopyView } from '../application/use-cases/prescription-copies.use-cases';
import type { PublicPrescriptionCopyDto } from './dto/prescription-copy.dto';
import { civilDateIn, isValidTimeZone } from '../../../shared/time/civil-day';
import type {
  PrescriptionDocumentDto,
  PrescriptionDto,
} from './dto/prescription.dto';

/**
 * Lo que la API devuelve de una receta (spec §4.6, R5). Una receta única
 * anterior a DX-373 guarda también el país de su sede y las letras apagadas;
 * la respuesta solo los da cuando la receta los usa:
 * - `country`: la plantilla de una receta legada; `null` en la receta única;
 * - `quantityInWords`: la guardada en una legada; en la receta única, solo si
 *   su foto dice que se imprimen.
 * `singleFormat` y `printQuantityInWords` no salen: los dos se leen en esto.
 */
export function presentPrescription(rx: Prescription): PrescriptionDto {
  const { singleFormat, printQuantityInWords, country, items, ...snapshot } =
    rx;
  const showsWords = !singleFormat || printQuantityInWords === true;
  return {
    ...snapshot,
    country: singleFormat ? null : country,
    items: items.map((item) => ({
      ...item,
      quantityInWords: showsWords ? item.quantityInWords : null,
    })),
  };
}

export function presentPrescriptionDocument(
  doc: PrescriptionDocument,
): PrescriptionDocumentDto {
  return {
    ...presentPrescription(doc),
    clinicLogoUrl: doc.clinicLogoUrl,
    locationFormat: doc.locationFormat,
    integrityOk: doc.integrityOk,
  };
}

/** DX-467: la respuesta pública, plana; lo que no toca al estado, `null`. */
export function presentPublicVerification(
  v: PrescriptionVerification,
): PublicPrescriptionVerificationDto {
  const empty: PublicPrescriptionVerificationDto = {
    status: v.status,
    issuedOn: null,
    voidedOn: null,
    professionalName: null,
    professionalLicense: null,
    clinicName: null,
    patientInitials: null,
    locale: null,
    hourCycle: null,
  };
  if (v.status === 'UNVERIFIABLE') return empty;
  if (v.status === 'VOIDED') {
    return {
      ...empty,
      voidedOn: v.voidedOn,
      locale: v.locale,
      hourCycle: v.hourCycle,
    };
  }
  return {
    ...empty,
    issuedOn: v.issuedOn,
    professionalName: v.professionalName,
    professionalLicense: v.professionalLicense,
    clinicName: v.clinicName,
    patientInitials: v.patientInitials,
    locale: v.locale,
    hourCycle: v.hourCycle,
  };
}

/** Día civil de un instante en la zona de la sede, o `null` sin zona válida. */
function civilDayIn(
  instant: Date | null,
  timeZone: string | null,
): string | null {
  if (!instant || !timeZone || !isValidTimeZone(timeZone)) return null;
  return civilDateIn(instant, timeZone);
}

/**
 * DX-468: la respuesta pública de la copia, plana. La receta, solo vigente;
 * sin las notas internas de seguridad (avisos, alergias cruzadas, motivo de
 * la confirmación) ni los datos de una anulación: lo que el paciente necesita
 * es lo que se imprime.
 */
export function presentPublicPrescriptionCopy(
  view: PublicPrescriptionCopyView,
): PublicPrescriptionCopyDto {
  const base: PublicPrescriptionCopyDto = {
    status: view.status,
    clinic: view.clinic,
    expiresAt: view.expiresAt,
    footer: null,
    prescription: null,
    voidedOn: null,
    locale: null,
    hourCycle: null,
  };
  if (view.status === 'UNVERIFIABLE') return base;
  if (view.status === 'VOIDED') {
    return {
      ...base,
      voidedOn: civilDayIn(view.voidedAt, view.locationFormat.timeZone),
      locale: view.locationFormat.locale,
      hourCycle: view.locationFormat.hourCycle,
    };
  }
  const doc = presentPrescriptionDocument(view.prescription);
  return {
    ...base,
    footer: view.footer,
    locale: doc.locationFormat.locale,
    hourCycle: doc.locationFormat.hourCycle,
    prescription: {
      ...doc,
      allergyMatches: [],
      safetyAlerts: [],
      safetyOverrideReason: null,
      voidedAt: null,
      voidedById: null,
      voidedByName: null,
      voidReason: null,
    },
  };
}
