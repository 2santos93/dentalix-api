import { Module } from '@nestjs/common';
import { JwtAuthModule } from '../../shared/auth/jwt-auth.module';
import { TenantContextInterceptor } from '../../shared/tenancy/tenant-context.interceptor';
import { JobsModule } from '../jobs/jobs.module';
import { MembershipFlags } from './application/membership-flags';
import { MembershipJobs } from './application/membership-jobs';
import {
  MEMBERSHIP_CLOCK,
  MEMBERSHIP_REPOSITORY,
} from './domain/membership-repository.port';
import { PrismaMembershipRepository } from './infrastructure/prisma-membership.repository';
import {
  MembershipPlansController,
  MembershipReportController,
  PatientMembershipsController,
} from './presentation/memberships.controller';

/** DX-206: planes de la clínica para pacientes (socios). */
@Module({
  imports: [JwtAuthModule, JobsModule],
  controllers: [
    MembershipPlansController,
    PatientMembershipsController,
    MembershipReportController,
  ],
  providers: [
    MembershipFlags,
    MembershipJobs,
    TenantContextInterceptor,
    { provide: MEMBERSHIP_CLOCK, useValue: () => new Date() },
    { provide: MEMBERSHIP_REPOSITORY, useClass: PrismaMembershipRepository },
  ],
  exports: [MembershipFlags, MEMBERSHIP_REPOSITORY],
})
export class MembershipsModule {}
