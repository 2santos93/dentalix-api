import { round2 } from '../../../shared/money/money';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { ClosingQueueUseCases } from '../../closing-queue/application/closing-queue.use-cases';
import { ListDueRecallsUseCase } from '../../recall/application/use-cases/recall.use-cases';
import { ListInventoryItemsUseCase } from '../../inventory/application/use-cases/list-inventory-items.use-case';
import { CountAnamnesisInboxUseCase } from '../../medical-history-submissions/application/use-cases/anamnesis-review.use-cases';
import { GetReceivablesAgingUseCase } from '../../receivables/application/use-cases/get-receivables-aging.use-case';
import { PlanVisitsService } from '../../treatment-plans/application/plan-visits.service';
import { ListPendingFollowUpUseCase } from '../../treatment-plans/application/use-cases/list-pending-follow-up.use-case';
import { ListWaitlistUseCase } from '../../waitlist/application/use-cases/waitlist.use-cases';
import type { OverdueAmount } from '../domain/work-queues';
import { CountPaymentReportsUseCase } from '../../payment-links/application/use-cases/payment-reports.use-cases';
import type { WorkQueueSources } from './work-queues-summary.use-case';
import { PostOpChecksUseCases } from '../../post-op-checks/application/post-op-checks.use-cases';
import { LeadsUseCases } from '../../leads/application/leads.use-cases';
import { StaffTasksUseCases } from '../../staff-tasks/application/staff-tasks.use-cases';

/** Lo exigible ya vencido de una moneda: la deuda menos las cuotas que aún no vencen. */
export function overdueOf(buckets: {
  days0to30: number;
  days31to60: number;
  days61to90: number;
  over90: number;
}): number {
  return round2(
    buckets.days0to30 +
      buckets.days31to60 +
      buckets.days61to90 +
      buckets.over90,
  );
}

/**
 * Cada fuente llama al MISMO caso de uso que el `/count` de su lista, con los
 * mismos argumentos que su controlador cuando el cliente no manda filtros
 * (`page: 1, pageSize: 1` o `limit: 1` donde el recuento sale de la página;
 * la cartera, a sus totales sin página, OPS-056).
 * Así el número es, por construcción, el de la lista (lo comprueba
 * `test/work-queues.e2e-spec.ts` contra cada endpoint).
 */
export function workQueueSources(deps: {
  closingQueue: ClosingQueueUseCases;
  paymentReports: CountPaymentReportsUseCase;
  postOpChecks: PostOpChecksUseCases;
  leads: LeadsUseCases;
  staffTasks: StaffTasksUseCases;
  anamnesis: CountAnamnesisInboxUseCase;
  followUp: ListPendingFollowUpUseCase;
  visits: PlanVisitsService;
  waitlist: ListWaitlistUseCase;
  recall: ListDueRecallsUseCase;
  receivables: GetReceivablesAgingUseCase;
  inventory: ListInventoryItemsUseCase;
  tenantContext: TenantContextService;
}): WorkQueueSources {
  const { tenantContext } = deps;
  return {
    // GET /tasks/count (DX-201): mis abiertas (a mí o a mi rol), con la sede
    // de la cabecera o las permitidas.
    STAFF_TASKS: async (actor) => ({
      count: (
        await deps.staffTasks.countMine(
          {},
          { userId: actor.userId, role: actor.role },
        )
      ).open,
    }),
    // GET /closing-queue/count (ClosingQueueController.query + count).
    CLOSING_QUEUE: async (actor) => {
      const active = tenantContext.getLocationId();
      const r = await deps.closingQueue.count({
        actor: { userId: actor.userId, role: actor.role },
        allowedLocationIds: tenantContext.getAllowedLocationIds(),
        ...(active !== undefined ? { activeLocationId: active } : {}),
      });
      return { count: r.total };
    },
    // GET /payment-reports/count (DX-569): los pendientes, con la sede de
    // la cabecera o las permitidas, como Caja.
    PAYMENT_REPORTS: async () => ({
      count: (await deps.paymentReports.execute()).pending,
    }),
    // GET /medical-history/submissions/summary.
    ANAMNESIS_REVIEW: async () => ({
      count: (await deps.anamnesis.execute()).submitted,
    }),
    // GET /post-op-checks/count (DX-566): hoy y vencidos, con la sede de la
    // cabecera o las permitidas.
    POST_OP_CHECKS: async () => ({
      count: (await deps.postOpChecks.count({})).total,
    }),
    // GET /leads/count (DX-556): los «sin contactar hace más de 24 h», con la
    // sede de la cabecera o las permitidas.
    LEADS_UNCONTACTED: async () => ({
      count: (await deps.leads.count({})).stale,
    }),
    // GET /treatment-plans/pending-follow-up/count.
    QUOTE_FOLLOW_UP: async () => ({
      count: (await deps.followUp.execute({ page: 1, pageSize: 1 })).total,
    }),
    // GET /treatment-plans/unscheduled/count.
    ACCEPTED_UNSCHEDULED: async () => ({
      count: (await deps.visits.unscheduled({ limit: 1 })).total,
    }),
    // GET /waitlist (OPEN por defecto) → total.
    WAITLIST: async () => ({
      count: (await deps.waitlist.execute({ page: 1, pageSize: 1 })).total,
    }),
    // GET /recall/due/count (DX-015): vencidos sin cita, sin filtros.
    RECALL: async () => ({
      count: (await deps.recall.execute({ page: 1, pageSize: 1 })).total,
    }),
    // GET /receivables/aging/summary → totals. Las monedas no se suman: un
    // paciente puede deber en dos, así que el recuento es el mayor de cada
    // moneda (nunca una suma que lo cuente dos veces), y lo vencido va por
    // moneda. OPS-056: solo los totales (`summary`: el mismo cálculo y las
    // mismas filas que la cartera, sin la página, el orden ni los contactos).
    RECEIVABLES: async () => {
      const { totals } = await deps.receivables.summary({
        locationId: tenantContext.getLocationId(),
      });
      const overdue: OverdueAmount[] = totals
        .map((t) => ({ currency: t.currency, amount: overdueOf(t.buckets) }))
        .filter((t) => t.amount > 0);
      return {
        count: totals.reduce((max, t) => Math.max(max, t.patients), 0),
        overdue,
      };
    },
    // GET /inventory/items?lowStockOnly=true → total.
    LOW_STOCK: async () => ({
      count: (
        await deps.inventory.execute({
          page: 1,
          pageSize: 1,
          lowStockOnly: true,
        })
      ).total,
    }),
  };
}
