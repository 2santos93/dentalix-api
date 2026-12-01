import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ClinicRole } from '@prisma/client';
import { STAFF_REPOSITORY } from '../../domain/ports/staff-repository.port';
import type {
  StaffPatch,
  StaffRepository,
} from '../../domain/ports/staff-repository.port';
import { StaffMember } from '../../domain/entities/staff-member.entity';
import type { AuditRequestContext } from '../../../audit/domain/audit-request-context';

export interface UpdateStaffInput {
  userId: string;
  /**
   * SEC-015: nombre visible en ESTA clínica. `null`, `''` o solo espacios lo
   * borran (vuelve a mostrarse el de la cuenta).
   */
  displayName?: string | null;
  /**
   * Obsoleto (SEC-015): alias de `displayName` para clientes anteriores. Ya
   * no toca `users.fullName`, que es global y solo cambia su dueño en /me.
   */
  fullName?: string;
  role?: ClinicRole;
  /** `''` o solo espacios lo borran. */
  professionalLicense?: string;
  /** `''` o solo espacios la borran. */
  professionalSpecialty?: string;
}

@Injectable()
export class UpdateStaffUseCase {
  constructor(
    @Inject(STAFF_REPOSITORY) private readonly repo: StaffRepository,
  ) {}
  /** DX-359: `ctx` es quién cambia; el evento va en la transacción del cambio. */
  async execute(
    input: UpdateStaffInput,
    ctx: AuditRequestContext,
  ): Promise<StaffMember> {
    const patch: StaffPatch = {};
    if (input.role) patch.role = input.role;
    const displayName = visibleName(input);
    if (displayName !== undefined) patch.displayName = displayName;
    if (input.professionalLicense !== undefined) {
      patch.professionalLicense = input.professionalLicense.trim() || null;
    }
    if (input.professionalSpecialty !== undefined) {
      patch.professionalSpecialty = input.professionalSpecialty.trim() || null;
    }
    // "No dejar la clínica sin ADMIN" se comprueba y se escribe en la misma
    // transacción (ver StaffRepository.updateById, DB-012).
    const outcome = await this.repo.updateById(input.userId, patch, ctx);
    if (outcome.kind === 'NOT_FOUND')
      throw new NotFoundException('Miembro del personal no encontrado');
    if (outcome.kind === 'LAST_ADMIN')
      throw new ConflictException(
        'No puedes quitar el rol de administrador al último administrador de la clínica.',
      );
    return outcome.member;
  }
}

/** Nombre visible pedido: `undefined` = no se toca, `null` = se borra. */
function visibleName(input: UpdateStaffInput): string | null | undefined {
  if (input.displayName !== undefined && input.fullName !== undefined) {
    throw new BadRequestException(
      'Envía el nombre visible en displayName; fullName es su alias antiguo y no se pueden mandar los dos.',
    );
  }
  const raw =
    input.displayName !== undefined ? input.displayName : input.fullName;
  if (raw === undefined) return undefined;
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') return null;
  // El CHECK de la BD pide 2..120 sin los espacios de los extremos.
  if (trimmed.length < 2) {
    throw new BadRequestException(
      'El nombre visible debe tener al menos 2 caracteres.',
    );
  }
  return trimmed;
}
