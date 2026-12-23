import { CatalogKind } from '@prisma/client';

/**
 * API-facing shape of a DentalCatalogItem. Deliberately NOT the raw Prisma
 * model: repositories must `mapToEntity` before returning across the port
 * boundary (same convention as Patient — see patients module).
 * `defaultPrice` is a plain `number` here (Prisma returns `Decimal`).
 */
export interface DentalCatalogItem {
  id: string;
  tenantId: string;
  code: string;
  category: string | null;
  kind: CatalogKind;
  labelEs: string;
  labelEn: string | null;
  labelPt: string | null;
  color: string;
  defaultPrice: number | null;
  /** DX-105: false = la prestación no admite descuentos (ni % de convenio ni discrecionales). */
  allowDiscount: boolean;
  /**
   * DX-566: al marcarlo hecho se crea un control postoperatorio (llamada al
   * paciente). Solo en PROCEDURE.
   */
  requiresPostOpCheck: boolean;
  /** DX-566: días hábiles de la sede tras el procedimiento (1–30). */
  postOpCheckAfterDays: number;
  /**
   * DX-283-bis: duración del procedimiento en minutos (múltiplo de 5, 5–480);
   * null = sin duración. «Agendar visita» suma la de los ítems de la visita.
   */
  durationMinutes: number | null;
  /** DX-217: meses de garantía (0–120); null o 0 = sin garantía. */
  warrantyMonths: number | null;
  /** DX-217: condiciones de la garantía (≤ 600); null = sin texto. */
  warrantyConditions: string | null;
  /**
   * DX-560: «Descripción para el paciente» por idioma, como lista ordenada
   * (español primero y luego alfabético). Vacía = sin descripción: el
   * paciente lee el nombre del catálogo en su idioma.
   */
  patientDescription: { language: string; text: string }[];
  active: boolean;
  /**
   * DX-455: plantilla de evolución ligada al procedimiento (el vínculo
   * guardado, aunque la plantilla esté desactivada); null = ninguna. Es lo que
   * edita la pantalla del catálogo.
   */
  clinicalNoteTemplateId: string | null;
  /**
   * DX-455: la plantilla que la web sugiere al marcar hecho el procedimiento:
   * `clinicalNoteTemplateId` si esa plantilla está ACTIVA; si no, null (una
   * desactivada no se sugiere).
   */
  suggestedClinicalNoteTemplateId: string | null;
  createdAt: Date;
  updatedAt: Date;
}
