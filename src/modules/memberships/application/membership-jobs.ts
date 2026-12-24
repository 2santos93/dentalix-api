import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { JobRegistry } from '../../jobs/application/job-registry';
import {
  MEMBERSHIP_REPOSITORY,
  type MembershipRepository,
} from '../domain/membership-repository.port';

export const MEMBERSHIP_FEES_JOB = 'memberships.fees';

/**
 * Crea cada hora las cuotas que ya vencieron en la zona de su sede (DX-206).
 * Idempotente: repetirlo no cobra dos veces, y una pasada perdida la recupera
 * la siguiente. La mora no necesita trabajo: se calcula al leer.
 */
@Injectable()
export class MembershipJobs implements OnModuleInit {
  private readonly logger = new Logger('Memberships');

  constructor(
    private readonly registry: JobRegistry,
    @Inject(MEMBERSHIP_REPOSITORY)
    private readonly memberships: MembershipRepository,
    private readonly tenantContext: TenantContextService,
  ) {}

  onModuleInit(): void {
    this.registry.register({
      name: MEMBERSHIP_FEES_JOB,
      maxAttempts: 3,
      handle: async () => {
        await this.run();
      },
    });
    this.registry.schedule({
      name: 'memberships.fees.hourly',
      cron: '13 * * * *',
      job: MEMBERSHIP_FEES_JOB,
      singleton: true,
    });
  }

  async run(): Promise<number> {
    let created = 0;
    let failedTenants = 0;
    for (const tenantId of await this.memberships.tenantIds()) {
      try {
        created += await this.tenantContext.run(tenantId, () =>
          this.memberships.generateDueFees(),
        );
      } catch (error) {
        failedTenants += 1;
        this.logger.warn({
          event: 'memberships.fees_failed',
          tenantId,
          error: error instanceof Error ? error.name : 'Error',
        });
      }
    }
    this.logger.log({ event: 'memberships.fees', created, failedTenants });
    if (failedTenants > 0) {
      throw new Error(
        `Las cuotas de socios fallaron en ${failedTenants} clínica(s)`,
      );
    }
    return created;
  }
}
