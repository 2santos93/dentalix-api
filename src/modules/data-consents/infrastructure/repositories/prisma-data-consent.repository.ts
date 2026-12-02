import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  staffDisplayName,
  staffNameSelect,
} from '../../../../shared/staff/staff-display-name';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import type {
  DataConsentRepository,
  RecordConsentsCommand,
} from '../../domain/ports/data-consent-repository.port';
import type { DataConsentRecord } from '../../domain/entities/data-consent.entity';
import { recordConsentsInTx } from '../record-consents-in-tx';

function withRefs(tenantId: string) {
  return {
    policyVersion: { select: { id: true, version: true } },
    recordedBy: { select: { id: true, ...staffNameSelect(tenantId) } },
  } satisfies Prisma.DataProcessingConsentInclude;
}

type Row = Prisma.DataProcessingConsentGetPayload<{
  include: ReturnType<typeof withRefs>;
}>;

function mapToEntity(row: Row): DataConsentRecord {
  return {
    id: row.id,
    patientId: row.patientId,
    scope: row.scope,
    granted: row.granted,
    channel: row.channel,
    policyVersion: row.policyVersion,
    legacyPolicyVersion: row.legacyPolicyVersion,
    recordedAt: row.recordedAt,
    recordedBy: row.recordedBy && {
      id: row.recordedBy.id,
      fullName: staffDisplayName(row.recordedBy),
    },
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
  };
}

@Injectable()
export class PrismaDataConsentRepository implements DataConsentRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  private requireTenantId(): string {
    const tenantId = this.tenantContext.getTenantId();
    if (!tenantId) {
      throw new Error('No tenant in context');
    }
    return tenantId;
  }

  async listForPatient(patientId: string): Promise<DataConsentRecord[]> {
    const tenantId = this.requireTenantId();
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.dataProcessingConsent.findMany({
        // Tenant explícito además de la RLS (defensa en profundidad).
        where: { tenantId, patientId },
        // DX-058: desempate por id en el mismo milisegundo (consent-state).
        orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
        include: withRefs(this.requireTenantId()),
      }),
    );
    return rows.map(mapToEntity);
  }

  async record(command: RecordConsentsCommand): Promise<void> {
    const tenantId = this.requireTenantId();
    await this.prisma.runWithTenant((tx) =>
      recordConsentsInTx(tx, { tenantId, ...command }),
    );
  }
}
