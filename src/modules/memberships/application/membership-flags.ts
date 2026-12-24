import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  MEMBERSHIP_REPOSITORY,
  type MembershipFlag,
  type MembershipRepository,
} from '../domain/membership-repository.port';

/**
 * «Socio · al día / en mora» de un LOTE de pacientes (agenda y «En clínica»).
 * Si la consulta falla, ninguna marca: la agenda no cae por esto.
 */
@Injectable()
export class MembershipFlags {
  private readonly logger = new Logger('Memberships');

  constructor(
    @Inject(MEMBERSHIP_REPOSITORY)
    private readonly memberships: MembershipRepository,
  ) {}

  async forPatients(
    patientIds: readonly string[],
  ): Promise<Map<string, MembershipFlag>> {
    try {
      return await this.memberships.flags(patientIds);
    } catch (error) {
      this.logger.warn({
        event: 'memberships.flags_failed',
        error: error instanceof Error ? error.name : 'unknown',
      });
      return new Map();
    }
  }
}
