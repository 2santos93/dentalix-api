import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';
import type { Chair } from '../entities/chair.entity';
import type { ChairUpdateReason } from '../chair-audit';

// Sin `tenantId`: sale del contexto del request, nunca del cliente.
export interface CreateChairRepoInput {
  locationId: string;
  name: string;
  sortOrder: number;
  /** Ya validado por el caso de uso (miembro activo que atiende en la sede). */
  defaultProviderId: string | null;
}

export interface UpdateChairRepoInput {
  name?: string;
  sortOrder?: number;
  /** `null` lo quita. */
  defaultProviderId?: string | null;
  active?: boolean;
}

export const CHAIR_REPOSITORY = Symbol('CHAIR_REPOSITORY');

export interface ChairRepository {
  /** Sillones de la sede (bajo RLS), por `sortOrder` y luego por nombre. */
  listByLocation(params: {
    locationId: string;
    includeInactive: boolean;
  }): Promise<Chair[]>;
  /** Por id, activo o no. Uno de otra clínica da `null` (RLS). */
  findById(id: string): Promise<Chair | null>;
  /** Varios por id (los que existan en esta clínica). */
  findByIds(ids: readonly string[]): Promise<Chair[]>;
  /**
   * DX-111: citas vivas del sillón que empiezan desde `from` y no están
   * canceladas ni son inasistencias (el aviso antes de desactivarlo).
   */
  countUpcomingAppointments(chairId: string, from: Date): Promise<number>;
  /**
   * 409 en español si el nombre ya existe en la sede (único de la BD).
   * DX-512: el alta deja su evento (CREATE CHAIR, CHAIR_CREATED) en la misma
   * transacción; quien crea sale de `audit.actor`.
   */
  create(
    input: CreateChairRepoInput,
    audit: AuditRequestContext,
  ): Promise<Chair>;
  /**
   * DX-512: lee el antes con la fila bloqueada, escribe y deja el evento
   * (UPDATE CHAIR con `reason`, antes y después) en la misma transacción; sin
   * evento si nada cambió. Si el evento no se puede escribir, no se guarda el
   * cambio. 404 si el sillón ya no está en esta clínica.
   */
  update(
    id: string,
    input: UpdateChairRepoInput,
    audit: AuditRequestContext,
    reason: ChairUpdateReason,
  ): Promise<Chair>;
  /**
   * Fija el orden de los sillones de la sede (0, 1, 2… en el orden dado), en
   * una transacción, con su evento (CHAIR_ORDER, nombres antes y después). El
   * caso de uso ya comprobó que son todos los de la sede.
   */
  reorder(
    locationId: string,
    chairIds: readonly string[],
    audit: AuditRequestContext,
  ): Promise<Chair[]>;
}
