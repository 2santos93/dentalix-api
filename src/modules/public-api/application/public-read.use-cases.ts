import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AppointmentStatus } from '@prisma/client';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import { FindOpeningsUseCase } from '../../appointments/application/use-cases/find-openings.use-case';
import { decodeCursor, toPage, type Cursor } from '../domain/cursor';
import { PrismaPublicReadRepository } from '../infrastructure/prisma-public-read.repository';

export interface PageInput {
  limit: number;
  cursor?: string;
}
export interface RangeInput extends PageInput {
  from?: Date;
  /** Excluido (`to` en la API). */
  until?: Date;
  locationId?: string;
}

function found<T>(row: T | null): T {
  if (!row) throw new NotFoundException('No encontrado');
  return row;
}

/** DX-578: las lecturas de la API pública, ya en el contexto de la clave. */
@Injectable()
export class PublicReadUseCases {
  constructor(
    private readonly repo: PrismaPublicReadRepository,
    private readonly openings: FindOpeningsUseCase,
    private readonly tenantContext: TenantContextService,
  ) {}

  private page({ limit, cursor }: PageInput): {
    take: number;
    cursor?: Cursor;
  } {
    if (cursor === undefined) return { take: limit + 1 };
    const decoded = decodeCursor(cursor);
    if (!decoded) throw new BadRequestException('El cursor no es válido.');
    return { take: limit + 1, cursor: decoded };
  }

  private range(input: RangeInput) {
    if (input.from && input.until && input.from >= input.until) {
      throw new BadRequestException('`from` tiene que ser anterior a `to`.');
    }
    if (input.locationId) {
      this.tenantContext.assertLocationAllowed(input.locationId);
    }
    return {
      from: input.from,
      until: input.until,
      locationId: input.locationId,
      ...this.page(input),
    };
  }

  async appointments(
    input: RangeInput & { status?: AppointmentStatus; patientId?: string },
  ) {
    const rows = await this.repo.appointments({
      ...this.range(input),
      status: input.status,
      patientId: input.patientId,
    });
    return toPage(rows, input.limit, ({ start, id }) => ({
      instant: start,
      id,
    }));
  }

  async appointment(id: string) {
    return found(await this.repo.appointment(id));
  }

  async patients(input: PageInput & { updatedSince?: Date }) {
    const rows = await this.repo.patients({
      ...this.page(input),
      updatedSince: input.updatedSince,
    });
    return toPage(rows, input.limit, (r) => ({
      instant: r.createdAt,
      id: r.id,
    }));
  }

  async patient(id: string) {
    return found(await this.repo.patient(id));
  }

  async payments(input: RangeInput) {
    const rows = await this.repo.payments(this.range(input));
    return toPage(rows, input.limit, (r) => ({ instant: r.paidAt, id: r.id }));
  }

  async payment(id: string) {
    return found(await this.repo.payment(id));
  }

  locations() {
    return this.repo.locations();
  }

  availability(input: {
    providerId: string;
    locationId: string;
    from: string;
    to: string;
    durationMinutes: number;
  }) {
    return this.openings.execute(input);
  }
}
