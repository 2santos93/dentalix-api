import { CatalogKind } from '@prisma/client';
import { DentalCatalogItem } from '../entities/dental-catalog-item.entity';

export interface CreateDentalCatalogItemRepoInput {
  code: string;
  category?: string;
  kind: CatalogKind;
  labelEs: string;
  labelEn?: string;
  labelPt?: string;
  color: string;
  defaultPrice?: number;
  allowDiscount?: boolean;
  /** DX-566: pide control postoperatorio (solo PROCEDURE). */
  requiresPostOpCheck?: boolean;
  /** DX-566: 1–30 días hábiles. */
  postOpCheckAfterDays?: number;
  /** DX-283-bis: minutos (múltiplo de 5, 5–480); null o sin el campo = sin duración. */
  durationMinutes?: number | null;
  /** DX-217: meses de garantía (0–120); null o 0 = sin garantía. */
  warrantyMonths?: number | null;
  /** DX-217: condiciones de la garantía (≤ 600); null = sin texto. */
  warrantyConditions?: string | null;
  /** DX-560: el mapa ya validado (idioma → texto); sin él, '{}'. */
  patientDescription?: Record<string, string>;
  active?: boolean;
  /** DX-455: ya comprobada (de esta clínica y activa). */
  clinicalNoteTemplateId?: string | null;
}

export interface UpdateDentalCatalogItemRepoInput {
  code?: string;
  category?: string | null;
  kind?: CatalogKind;
  labelEs?: string;
  labelEn?: string | null;
  labelPt?: string | null;
  color?: string;
  defaultPrice?: number | null;
  allowDiscount?: boolean;
  /** DX-566: pide control postoperatorio (solo PROCEDURE). */
  requiresPostOpCheck?: boolean;
  /** DX-566: 1–30 días hábiles. */
  postOpCheckAfterDays?: number;
  /** DX-283-bis: minutos (múltiplo de 5, 5–480); null o sin el campo = sin duración. */
  durationMinutes?: number | null;
  /** DX-217: meses de garantía (0–120); null o 0 = sin garantía. */
  warrantyMonths?: number | null;
  /** DX-217: condiciones de la garantía (≤ 600); null = sin texto. */
  warrantyConditions?: string | null;
  /** DX-560: el mapa ENTERO ya validado; undefined = no cambia. */
  patientDescription?: Record<string, string>;
  active?: boolean;
  /** DX-455: undefined = no cambia; null = quitar el vínculo. */
  clinicalNoteTemplateId?: string | null;
}

export interface ListDentalCatalogItemsParams {
  kind?: CatalogKind;
  activeOnly?: boolean;
}

export interface ListCatalogDirectoryParams extends ListDentalCatalogItemsParams {
  /** Texto libre: código, etiqueta (es/en/pt) o categoría, sin distinguir
   * mayúsculas ni acentos de más — `contains` + `insensitive`. */
  query?: string;
  /** Filas a saltar. Ya normalizado por el caso de uso: aquí llega resuelto. */
  skip: number;
  /** Filas a devolver. Ya acotado por el caso de uso. */
  take: number;
}

export interface CatalogDirectoryPage {
  items: DentalCatalogItem[];
  /** Total que casa con los filtros, NO el total del catálogo: es lo que la
   * paginación necesita para saber cuántas páginas hay de ESTA búsqueda. */
  total: number;
}

export const DENTAL_CATALOG_REPOSITORY = Symbol('DENTAL_CATALOG_REPOSITORY');

export interface DentalCatalogRepository {
  create(input: CreateDentalCatalogItemRepoInput): Promise<DentalCatalogItem>;

  /** El catálogo ENTERO que casa con los filtros, sin paginar. Es lo que
   * consumen los selectores (odontograma, panel de diente, plan de
   * tratamiento): necesitan todas las opciones de golpe, no una página. */
  list(params: ListDentalCatalogItemsParams): Promise<DentalCatalogItem[]>;

  /** Una PÁGINA del catálogo, con búsqueda libre — para la pantalla de
   * gestión. Va aparte de `list` por la misma razón que `GET /staff/directory`
   * vive aparte de `GET /staff`: un selector y una tabla de administración
   * quieren cosas distintas, y hacer que un endpoint sirva a los dos obliga a
   * uno de los dos a fingir. Cuenta y trae en la MISMA transacción, así que el
   * total nunca describe un universo distinto al de las filas devueltas. */
  listDirectory(
    params: ListCatalogDirectoryParams,
  ): Promise<CatalogDirectoryPage>;
  findById(id: string): Promise<DentalCatalogItem | null>;
  /** Los ítems vivos de la clínica entre `ids` (DX-105). Bajo RLS: los ids de
   * otra clínica, inexistentes o retirados simplemente no aparecen, así que
   * quien llama compara tamaños para detectar ajenos sin leer nada de ellos. */
  findByIds(ids: string[]): Promise<DentalCatalogItem[]>;
  /**
   * Si `patch.defaultPrice` cambia el precio, en la MISMA transacción deja la
   * fila de `catalog_price_history` (DX-205: edición suelta, sin lote) con
   * `actorUserId` como autor.
   */
  update(
    id: string,
    patch: UpdateDentalCatalogItemRepoInput,
    actorUserId: string,
  ): Promise<DentalCatalogItem>;
}
