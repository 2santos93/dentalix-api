import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolveReferenceLocation } from '../../../shared/locations/reference-location';
import { decimalAmountText } from '../../../shared/money/decimal-text';
import { PrismaService } from '../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { writeAuditEvent } from '../../audit';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { configAuditEvent } from '../../audit/domain/config-audit';
import type {
  AcquisitionSpendLine,
  AcquisitionSpendMonth,
  AcquisitionSpendRepository,
  AcquisitionSpendTarget,
} from '../domain/acquisition-spend';

const monthStart = (month: string): Date =>
  new Date(`${month}-01T00:00:00.000Z`);

/**
 * Inversión en captación (DX-557), con el tenant explícito además de la RLS.
 * Cada línea que cambia deja su evento CLINIC_SETTINGS (antes/después) en la
 * transacción del guardado.
 */
@Injectable()
export class PrismaAcquisitionSpendRepository implements AcquisitionSpendRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async locationInClinic(locationId: string): Promise<boolean> {
    const tenantId = this.tenantContext.requireTenantId();
    const found = await this.prisma.runWithTenant((tx) =>
      tx.location.findFirst({
        where: { tenantId, id: locationId, deletedAt: null },
        select: { id: true },
      }),
    );
    return found !== null;
  }

  async read(target: AcquisitionSpendTarget): Promise<AcquisitionSpendMonth> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      await tx.$queryRaw`SELECT public.dx_patient_sources_ensure(${tenantId}::uuid)`;
      const reference = await resolveReferenceLocation(
        tx,
        tenantId,
        target.locationId,
      );
      const spends = await tx.acquisitionSpend.findMany({
        where: {
          tenantId,
          month: monthStart(target.month),
          locationId: target.locationId,
        },
        select: { sourceId: true, amount: true, currency: true },
      });
      const spendOf = new Map(spends.map((s) => [s.sourceId, s]));
      // Las activas y las desactivadas que tienen algo anotado ese mes.
      const sources = await tx.patientSource.findMany({
        where: {
          tenantId,
          OR: [{ isActive: true }, { id: { in: [...spendOf.keys()] } }],
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true, isActive: true },
      });
      return {
        month: target.month,
        locationId: target.locationId,
        currency: reference.currency,
        items: sources.map((s) => {
          const spend = spendOf.get(s.id);
          return {
            sourceId: s.id,
            name: s.name,
            isActive: s.isActive,
            amount: spend?.amount.toNumber() ?? null,
            currency: spend?.currency ?? null,
          };
        }),
      };
    });
  }

  async save(
    target: AcquisitionSpendTarget,
    lines: readonly AcquisitionSpendLine[],
    audit: AuditRequestContext,
  ): Promise<boolean> {
    if (lines.length === 0) return true;
    const tenantId = this.tenantContext.requireTenantId();
    const userId = audit.actor.userId;
    const month = monthStart(target.month);
    const ids = lines.map((l) => l.sourceId);
    return this.prisma.runWithTenant(async (tx) => {
      // Bloquear las fuentes, siempre en el mismo orden, pone en fila dos
      // guardados del mismo mes: el «antes» de cada evento es el de verdad.
      const sources = await tx.$queryRaw<{ id: string; name: string }[]>`
        SELECT "id", "name" FROM "patient_sources"
         WHERE "tenantId" = ${tenantId}::uuid AND "id" = ANY(${ids}::uuid[])
         ORDER BY "id"
           FOR NO KEY UPDATE`;
      if (sources.length !== lines.length) return false;
      const nameOf = new Map(sources.map((s) => [s.id, s.name]));
      const current = await tx.acquisitionSpend.findMany({
        where: {
          tenantId,
          month,
          locationId: target.locationId,
          sourceId: { in: ids },
        },
        select: { id: true, sourceId: true, amount: true, currency: true },
      });
      const currentOf = new Map(current.map((c) => [c.sourceId, c]));
      for (const line of lines) {
        const before = currentOf.get(line.sourceId);
        const amount = new Prisma.Decimal(line.amount);
        // 0 sin nada anotado: no hay inversión que guardar.
        if (!before && amount.isZero()) continue;
        if (before?.amount.equals(amount) && before.currency === line.currency)
          continue;
        const data = { amount, currency: line.currency, updatedById: userId };
        const saved = before
          ? await tx.acquisitionSpend.update({
              where: { id: before.id },
              data,
              select: { id: true },
            })
          : await tx.acquisitionSpend.create({
              data: {
                ...data,
                tenantId,
                sourceId: line.sourceId,
                locationId: target.locationId,
                month,
                createdById: userId,
              },
              select: { id: true },
            });
        // «Instagram · 2026-10 · 300.00 USD»: un cambio de solo el importe
        // también dice de qué fuente y mes es.
        const label = (value: Prisma.Decimal, currency: string) => ({
          acquisitionSpend: `${nameOf.get(line.sourceId)} · ${target.month} · ${decimalAmountText(value)} ${currency}`,
        });
        const base = {
          resourceType: 'CLINIC_SETTINGS',
          resourceId: saved.id,
          reason: 'ACQUISITION_SPEND_SAVED',
          locationId: target.locationId,
        } as const;
        const after = label(amount, line.currency);
        const event = configAuditEvent(
          audit,
          before
            ? {
                ...base,
                action: 'UPDATE',
                before: label(before.amount, before.currency),
                after,
              }
            : { ...base, action: 'CREATE', after },
        );
        if (event) await writeAuditEvent(tx, event);
      }
      return true;
    });
  }
}
