import { withClinicLogoUrl } from '../../../../shared/storage/clinic-logo-url';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { requireLocationTimeZone } from '../../../../shared/locations/location-time-zone';
import { writeAuditEvent } from '../../../audit/infrastructure/prisma-audit-event.repository';
import type { AuditEventDraft } from '../../../audit/domain/audit-event';
import type { AuditRequestMeta } from '../../../audit/domain/audit-request-context';
import { overlapExclusionScope } from '../../../appointments/application/appointment-overlap-error';
import {
  chooseFreeChair,
  type FreeChairChoice,
} from '../../../chairs/domain/chair-rules';
import { CHAIR_ORDER } from '../../../chairs/infrastructure/repositories/prisma-chair.repository';
import { sqlStateOf } from '../../../../shared/prisma/prisma-exception.filter';
import { MOVABLE_STATUSES } from '../../domain/opening-candidates';
import { markWaitlistEntryScheduled } from '../waitlist-transitions';
import {
  SLOT_OFFER_AUDIT_REASONS,
  publicSlotOfferState,
} from '../../domain/slot-offer-link';
import type {
  ClinicBrandingRow,
  ExpiredBatch,
  PublicSlotOffer,
  SlotOfferRepository,
  SlotOfferResolution,
} from '../../domain/ports/slot-offer-repository.port';
import { recallOnAppointmentBookedInTx } from '../../../recall/infrastructure/recall-from-appointment';
import {
  membershipNameSelect,
  membershipDisplayName,
} from '../../../../shared/staff/staff-display-name';

const MINUTE = 60_000;

type Tx = Prisma.TransactionClient;

/** Conflicto que deshace la transacción del aceptar (el hueco ya no está). */
class SlotGoneError extends Error {}

/**
 * DX-480: intentos de «Aceptar» cuando la carrera la resuelve la BD en el
 * sillón (23P01 de appointments_no_overlap_per_chair, o el 40P01 de dos
 * INSERT cruzados contra la EXCLUDE). Cada intento es una transacción nueva
 * que ya ve la cita ganadora y elige el siguiente sillón libre; agotados, el
 * paciente ve «no disponible», nunca un 500.
 */
const CHAIR_RACE_ATTEMPTS = 4;

/** Deadlock (40P01): Prisma lo da como P2034 en el ORM o con el SQLSTATE. */
function isDeadlock(error: unknown): boolean {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2034'
  ) {
    return true;
  }
  if (
    error instanceof Prisma.PrismaClientKnownRequestError ||
    error instanceof Prisma.PrismaClientUnknownRequestError
  ) {
    return sqlStateOf(error) === '40P01' || error.message.includes('40P01');
  }
  return false;
}

/**
 * DX-480: el sillón con que quedaría la cita del enlace. `available: false`:
 * la sede tiene sillones activos y ninguno está libre (o el de la cita que se
 * adelanta está ocupado o desactivado): el hueco no se ofrece.
 */
type ChairPlan =
  { available: false } | { available: true; chairId: string | null };

function offerAuditEvent(
  offer: {
    id: string;
    tenantId: string;
    locationId: string;
    patientId: string;
  },
  reason: (typeof SLOT_OFFER_AUDIT_REASONS)[keyof typeof SLOT_OFFER_AUDIT_REASONS],
  /** `null`: el evento no es de quien hizo la petición (otra oferta, el barrido). */
  meta: AuditRequestMeta | null,
  byPatient: boolean,
): AuditEventDraft {
  return {
    tenantId: offer.tenantId,
    locationId: offer.locationId,
    actor: byPatient ? { kind: 'patient' } : { kind: 'system' },
    action: 'UPDATE',
    resourceType: 'WAITLIST_OFFER',
    resourceId: offer.id,
    patient: { kind: 'patient', id: offer.patientId },
    requestId: meta?.requestId ?? null,
    ip: meta?.ip ?? null,
    userAgent: meta?.userAgent ?? null,
    metadata: { origin: 'PUBLIC_LINK', reason },
  };
}

type Slot = {
  start: Date;
  end: Date;
  providerId: string;
  chairId: string | null;
};
// DX-480: con el sillón, como el «movida» de recepción (DX-211).
const slotOf = (s: Slot) => ({
  start: s.start.toISOString(),
  end: s.end.toISOString(),
  providerId: s.providerId,
  chairId: s.chairId,
});

/**
 * La cita creada (CREATE) o adelantada (UPDATE, con la hora anterior y la
 * nueva) desde el enlace: el paciente, origen PUBLIC_LINK.
 */
function appointmentAuditEvent(
  offer: PublicSlotOffer,
  appointmentId: string,
  before: Slot | null,
  chairId: string | null,
  meta: AuditRequestMeta,
): AuditEventDraft {
  const after: Slot = {
    start: offer.slotStart,
    end: offer.appointmentEnd,
    providerId: offer.providerId,
    chairId,
  };
  return {
    tenantId: offer.tenantId,
    locationId: offer.locationId,
    actor: { kind: 'patient' },
    action: before ? 'UPDATE' : 'CREATE',
    resourceType: 'APPOINTMENT',
    resourceId: appointmentId,
    patient: { kind: 'appointment', id: appointmentId },
    requestId: meta.requestId,
    ip: meta.ip,
    userAgent: meta.userAgent,
    metadata: {
      origin: 'PUBLIC_LINK',
      reason: SLOT_OFFER_AUDIT_REASONS.ACCEPTED,
      ...(before ? { move: { from: slotOf(before), to: slotOf(after) } } : {}),
    },
  };
}

/** Choca con una cita viva (no cancelada) en [start, end). */
function liveOverlap(start: Date, end: Date): Prisma.AppointmentWhereInput {
  return {
    deletedAt: null,
    status: { not: 'CANCELLED' },
    start: { lt: end },
    end: { gt: start },
  };
}

@Injectable()
export class PrismaSlotOfferRepository implements SlotOfferRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  findByTokenHash(tokenHash: string): Promise<PublicSlotOffer | null> {
    // REPEATABLE READ: oferta, sede, pendiente y cita en la misma foto.
    return this.prisma.runWithTenant(
      async (tx) => {
        const row = await tx.waitlistOffer.findUnique({
          where: { tokenHash },
          include: {
            patient: { select: { firstName: true, deletedAt: true } },
            location: {
              select: {
                id: true,
                name: true,
                isActive: true,
                address: true,
                timeZone: true,
                locale: true,
                hourCycle: true,
              },
            },
            waitlistEntry: {
              select: {
                durationMinutes: true,
                appointmentType: { select: { id: true, active: true } },
              },
            },
            appointment: {
              select: { start: true, end: true, appointmentTypeId: true },
            },
          },
        });
        if (!row) return null;
        // El profesional es un usuario global: su nombre, por la membresía
        // (RLS), así que solo aparece si es de esta clínica.
        const membership = await tx.clinicMembership.findFirst({
          where: { userId: row.providerId },
          orderBy: { createdAt: 'desc' },
          select: membershipNameSelect,
        });
        const durationMs = row.appointment
          ? row.appointment.end.getTime() - row.appointment.start.getTime()
          : row.waitlistEntry
            ? row.waitlistEntry.durationMinutes * MINUTE
            : row.slotEnd.getTime() - row.slotStart.getTime();
        const type = row.waitlistEntry?.appointmentType;
        return {
          id: row.id,
          tenantId: row.tenantId,
          locationId: row.locationId,
          providerId: row.providerId,
          patientId: row.patientId,
          waitlistEntryId: row.waitlistEntryId,
          appointmentId: row.appointmentId,
          outcome: row.outcome,
          expiresAt: row.expiresAt,
          outcomeAt: row.outcomeAt,
          patientArchived: row.patient.deletedAt !== null,
          createdAt: row.createdAt,
          slotStart: row.slotStart,
          appointmentEnd: new Date(row.slotStart.getTime() + durationMs),
          patientFirstName: row.patient.firstName,
          providerName: membershipDisplayName(membership),
          locationName: row.location.name,
          locationActive: row.location.isActive,
          locationAddress: row.location.address,
          timeZone: requireLocationTimeZone(row.location),
          locale: row.location.locale,
          hourCycle: row.location.hourCycle,
          currentAppointmentStart: row.appointment?.start ?? null,
          appointmentTypeId: type?.active ? type.id : null,
          bookingTypeId: row.appointment
            ? row.appointment.appointmentTypeId
            : type?.active
              ? type.id
              : null,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  findClinicBranding(): Promise<ClinicBrandingRow | null> {
    // `tenants` no tiene RLS: se lee por el id ya resuelto desde el host.
    return this.prisma.tenant
      .findFirst({
        where: { id: this.tenantContext.requireTenantId(), deletedAt: null },
        select: { name: true, primaryColor: true, logoKey: true },
      })
      .then((row) => withClinicLogoUrl(row));
  }

  slotTaken(offer: PublicSlotOffer): Promise<boolean> {
    // DX-480: en una sede con sillones, sin uno libre el hueco tampoco está.
    return this.prisma.runWithTenant(
      async (tx) =>
        (await this.takenIn(tx, offer)) ||
        !(await this.chairPlanIn(tx, offer)).available,
    );
  }

  /**
   * DX-480: el sillón de la cita del enlace, solo de los de SU sede.
   * - La cita que se adelanta y ya tiene sillón lo conserva (lo eligió
   *   recepción): si está desactivado u ocupado a la nueva hora, no hay hueco.
   * - Si no (cita nueva, o la que se adelanta sin sillón): el primer sillón
   *   activo libre en el orden de la agenda; sin sillones activos, ninguno.
   * El profesional de la oferta no cambia: el del sillón no cuenta.
   */
  private async chairPlanIn(
    tx: Tx,
    offer: PublicSlotOffer,
  ): Promise<ChairPlan> {
    const window = liveOverlap(offer.slotStart, offer.appointmentEnd);
    const notItself = offer.appointmentId
      ? { id: { not: offer.appointmentId } }
      : {};
    const current = offer.appointmentId
      ? await tx.appointment.findFirst({
          where: { id: offer.appointmentId, deletedAt: null },
          select: { chairId: true, chair: { select: { active: true } } },
        })
      : null;
    if (current?.chairId) {
      if (!current.chair?.active) return { available: false };
      const clash = await tx.appointment.findFirst({
        where: { ...window, chairId: current.chairId, ...notItself },
        select: { id: true },
      });
      return clash
        ? { available: false }
        : { available: true, chairId: current.chairId };
    }
    const chairs = await tx.chair.findMany({
      where: { locationId: offer.locationId, active: true },
      orderBy: CHAIR_ORDER,
      select: { id: true },
    });
    if (chairs.length === 0) return { available: true, chairId: null };
    const busy = await tx.appointment.findMany({
      where: {
        ...window,
        chairId: { in: chairs.map((c) => c.id) },
        ...notItself,
      },
      select: { chairId: true },
    });
    const choice: FreeChairChoice = chooseFreeChair(
      chairs,
      busy.flatMap((b) => (b.chairId ? [b.chairId] : [])),
    );
    if (choice.kind === 'ALL_BUSY') return { available: false };
    return {
      available: true,
      chairId: choice.kind === 'CHAIR' ? choice.chairId : null,
    };
  }

  private async takenIn(tx: Tx, offer: PublicSlotOffer): Promise<boolean> {
    const window = liveOverlap(offer.slotStart, offer.appointmentEnd);
    const clash = await tx.appointment.findFirst({
      where: {
        ...window,
        OR: [{ providerId: offer.providerId }, { patientId: offer.patientId }],
        ...(offer.appointmentId ? { id: { not: offer.appointmentId } } : {}),
      },
      select: { id: true },
    });
    return clash !== null;
  }

  async accept(
    offer: PublicSlotOffer,
    now: Date,
    meta: AuditRequestMeta,
  ): Promise<SlotOfferResolution> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.runWithTenant((tx) =>
          this.acceptIn(tx, offer, now, meta),
        );
      } catch (error) {
        if (error instanceof SlotGoneError) {
          return { state: 'UNAVAILABLE', appointmentId: null };
        }
        // DX-480: el sillón elegido lo ganó a la vez otra cita (otra
        // aceptación de otro profesional o recepción, que no comparten el
        // candado): se vuelve a intentar con el siguiente sillón libre.
        const scope = overlapExclusionScope(error);
        const chairRace = scope === 'chair' || isDeadlock(error);
        if (chairRace && attempt < CHAIR_RACE_ATTEMPTS) continue;
        // El EXCLUDE de la BD (23P01) es el respaldo de la carrera contra
        // recepción, que agenda sin pasar por el candado: el hueco ya no está.
        if (scope || chairRace) {
          return { state: 'UNAVAILABLE', appointmentId: null };
        }
        throw error;
      }
    }
  }

  private async acceptIn(
    tx: Tx,
    offer: PublicSlotOffer,
    now: Date,
    meta: AuditRequestMeta,
  ): Promise<SlotOfferResolution> {
    const tenantId = offer.tenantId;
    // DX-461: primero el paciente (el orden de archivar: paciente, luego sus
    // ofertas). Si archivar está en curso, se espera a su COMMIT y se ve
    // archivado: nunca una cita SCHEDULED de un paciente archivado.
    if (!(await this.lockLivePatient(tx, offer.patientId))) {
      return { state: 'EXPIRED', appointmentId: null };
    }
    // El candado de las asignaciones del profesional (el de «Agendar aquí»,
    // DX-122): dos aceptaciones del mismo hueco van una detrás de otra.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(
      hashtext('dx_waitlist_assignment:' || ${tenantId}),
      hashtext(${offer.providerId})
    )`;
    const current = await this.lockOffer(tx, offer.id);
    if (!current) return { state: 'UNAVAILABLE', appointmentId: null };
    const state = publicSlotOfferState(current, now, false);
    if (state !== 'OPEN') {
      if (state === 'EXPIRED' && current.outcome === 'PENDING') {
        await this.resolve(tx, offer, 'EXPIRED', now, meta, false);
      }
      return { state, appointmentId: null };
    }
    // Hueco ocupado (con el candado, ya es firme): «ya se ocupó» solo si lo
    // ganó otra oferta con enlace DESPUÉS de crearse esta; una aceptación
    // vieja cuya cita se canceló no cuenta, porque entonces el hueco no
    // estaría ocupado. Si lo ocupó otra vía, «ya no está disponible».
    if (await this.takenIn(tx, offer)) {
      const winner = await tx.waitlistOffer.findFirst({
        where: {
          id: { not: offer.id },
          locationId: offer.locationId,
          providerId: offer.providerId,
          channel: { in: ['LINK_WA_ME', 'LINK_EMAIL'] },
          outcome: 'ACCEPTED',
          outcomeAt: { gte: offer.createdAt },
          slotStart: { lt: offer.appointmentEnd },
          slotEnd: { gt: offer.slotStart },
        },
        select: { id: true },
      });
      if (!winner) return { state: 'UNAVAILABLE', appointmentId: null };
      await this.resolve(tx, offer, 'TAKEN_BY_OTHER', now, null, false);
      return { state: 'TAKEN', appointmentId: null };
    }
    // DX-480: sin sillón libre en una sede con sillones, el hueco no está.
    const chair = await this.chairPlanIn(tx, offer);
    if (!chair.available) return { state: 'UNAVAILABLE', appointmentId: null };

    const before = offer.appointmentId
      ? await tx.appointment.findFirst({
          where: { id: offer.appointmentId, deletedAt: null },
          select: { start: true, end: true, providerId: true, chairId: true },
        })
      : null;
    const appointmentId = offer.appointmentId
      ? await this.moveAppointment(tx, offer, chair.chairId)
      : await this.createAppointment(tx, offer, chair.chairId);
    await writeAuditEvent(
      tx,
      appointmentAuditEvent(offer, appointmentId, before, chair.chairId, meta),
    );

    await this.resolve(tx, offer, 'ACCEPTED', now, meta, true);
    // Las demás ofertas pendientes de este hueco (de cualquier canal) se
    // quedan sin él.
    // DX-476: se bloquean por id ascendente, el mismo orden del barrido de
    // caducadas, y solo después se resuelven (nunca en el orden físico de la
    // tabla, que puede cruzarse con el de otra transacción).
    const siblings = await tx.$queryRaw<
      { id: string; tenantId: string; locationId: string; patientId: string }[]
    >`SELECT "id", "tenantId", "locationId", "patientId" FROM "waitlist_offers"
       WHERE "id" <> ${offer.id}::uuid
         AND "providerId" = ${offer.providerId}::uuid
         AND "locationId" = ${offer.locationId}::uuid
         AND "outcome" = 'PENDING'
         AND "slotStart" < ${offer.appointmentEnd}
         AND "slotEnd" > ${offer.slotStart}
       ORDER BY "id"
         FOR UPDATE`;
    if (siblings.length > 0) {
      await tx.waitlistOffer.updateMany({
        where: { id: { in: siblings.map((s) => s.id) }, outcome: 'PENDING' },
        data: { outcome: 'TAKEN_BY_OTHER', outcomeAt: now },
      });
      for (const sibling of siblings) {
        await writeAuditEvent(
          tx,
          // Sin la IP ni el UA del que aceptó: el evento es de otra oferta.
          offerAuditEvent(
            sibling,
            SLOT_OFFER_AUDIT_REASONS.TAKEN_BY_OTHER,
            null,
            false,
          ),
        );
      }
    }
    return { state: 'ACCEPTED', appointmentId };
  }

  async decline(
    offer: PublicSlotOffer,
    now: Date,
    meta: AuditRequestMeta,
  ): Promise<SlotOfferResolution> {
    return this.prisma.runWithTenant(async (tx) => {
      if (!(await this.lockLivePatient(tx, offer.patientId))) {
        return { state: 'EXPIRED', appointmentId: null };
      }
      const current = await this.lockOffer(tx, offer.id);
      if (!current) return { state: 'UNAVAILABLE', appointmentId: null };
      const state = publicSlotOfferState(current, now, false);
      if (state === 'EXPIRED' && current.outcome === 'PENDING') {
        await this.resolve(tx, offer, 'EXPIRED', now, meta, false);
        return { state, appointmentId: null };
      }
      if (state !== 'OPEN') return { state, appointmentId: null };
      await this.resolve(tx, offer, 'DECLINED', now, meta, true);
      return { state: 'DECLINED', appointmentId: null };
    });
  }

  async tenantIds(): Promise<string[]> {
    // `tenants` no tiene RLS: el barrido recorre las clínicas vivas.
    const rows = await this.prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /**
   * DX-476 (DB-070): UN lote del barrido, en su propia transacción. Las filas
   * se piden por id ascendente con FOR UPDATE SKIP LOCKED: el mismo orden por
   * id con que «Aceptar» bloquea a las hermanas, y sin esperar nunca a una
   * fila que otra transacción tiene (la recoge la siguiente pasada), así que
   * el barrido no puede cerrar un ciclo de deadlock con «Aceptar». El cursor
   * `afterId` evita releer lo ya visto, también lo saltado.
   */
  expireDueBatch(
    tenantId: string,
    now: Date,
    size: number,
    afterId: string | null,
  ): Promise<ExpiredBatch> {
    return this.prisma.runWithTenant(tenantId, async (tx) => {
      // EXPLAIN (DX-476, 200.000 ofertas de una clínica): con muchas vencidas
      // recorre la PK en orden de id y filtra (1 ms por lote); con pocas, un
      // Seq Scan que ordena solo las vencidas (47 ms, una vez por pasada). No
      // hay índice que sirva `ORDER BY id` con este filtro y no hace falta uno.
      // Las filas del lote quedan bloqueadas hasta el COMMIT.
      const due = await tx.$queryRaw<
        { id: string; locationId: string; patientId: string }[]
      >`SELECT "id", "locationId", "patientId" FROM "waitlist_offers"
         WHERE "tenantId" = ${tenantId}::uuid
           AND "outcome" = 'PENDING' AND "expiresAt" <= ${now}
           AND (${afterId}::uuid IS NULL OR "id" > ${afterId}::uuid)
         ORDER BY "id"
         LIMIT ${size}
           FOR UPDATE SKIP LOCKED`;
      if (due.length === 0) return { scanned: 0, expired: 0, lastId: null };
      const { count } = await tx.waitlistOffer.updateMany({
        where: { id: { in: due.map((r) => r.id) }, outcome: 'PENDING' },
        data: { outcome: 'EXPIRED', outcomeAt: now },
      });
      for (const row of due) {
        await writeAuditEvent(
          tx,
          offerAuditEvent(
            { ...row, tenantId },
            SLOT_OFFER_AUDIT_REASONS.EXPIRED,
            null,
            false,
          ),
        );
      }
      return {
        scanned: due.length,
        expired: count,
        lastId: due[due.length - 1].id,
      };
    });
  }

  /**
   * DX-461: ¿sigue vivo el paciente? FOR SHARE choca con el FOR UPDATE de
   * archivar: o se responde antes de que archive, o después viéndolo
   * archivado. Varias respuestas del mismo paciente no se esperan entre sí.
   */
  private async lockLivePatient(tx: Tx, patientId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ deletedAt: Date | null }[]>`
      SELECT "deletedAt" FROM "patients"
       WHERE "id" = ${patientId}::uuid FOR SHARE`;
    return rows.length > 0 && rows[0].deletedAt === null;
  }

  /** Relee la oferta con la fila bloqueada (la verdad de la transacción). */
  private async lockOffer(
    tx: Tx,
    id: string,
  ): Promise<{
    outcome: PublicSlotOffer['outcome'];
    expiresAt: Date | null;
  } | null> {
    const rows = await tx.$queryRaw<
      { outcome: PublicSlotOffer['outcome']; expiresAt: Date | null }[]
    >`SELECT "outcome", "expiresAt" FROM "waitlist_offers"
       WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows[0] ?? null;
  }

  private async resolve(
    tx: Tx,
    offer: PublicSlotOffer,
    outcome: 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'TAKEN_BY_OTHER',
    now: Date,
    meta: AuditRequestMeta | null,
    byPatient: boolean,
  ): Promise<void> {
    const { count } = await tx.waitlistOffer.updateMany({
      where: { id: offer.id, outcome: 'PENDING' },
      data: { outcome, outcomeAt: now },
    });
    if (count === 0) return;
    await writeAuditEvent(
      tx,
      offerAuditEvent(
        offer,
        SLOT_OFFER_AUDIT_REASONS[outcome],
        meta,
        byPatient,
      ),
    );
  }

  /** Pendiente de la lista → cita SCHEDULED; la entrada pasa a SCHEDULED. */
  private async createAppointment(
    tx: Tx,
    offer: PublicSlotOffer,
    chairId: string | null,
  ): Promise<string> {
    const created = await tx.appointment.create({
      data: {
        tenantId: offer.tenantId,
        locationId: offer.locationId,
        patientId: offer.patientId,
        providerId: offer.providerId,
        start: offer.slotStart,
        end: offer.appointmentEnd,
        appointmentTypeId: offer.appointmentTypeId,
        createdById: null,
        // DX-480: el sillón libre elegido (null en una sede sin sillones).
        chairId,
      },
      select: { id: true },
    });
    // DX-465 (D6): la acepta el paciente, sin usuario: cierra el ciclo del
    // recall de ese tipo sin «Agendó» ni evento.
    await recallOnAppointmentBookedInTx(tx, {
      tenantId: offer.tenantId,
      patientId: offer.patientId,
      appointmentId: created.id,
      appointmentTypeId: offer.appointmentTypeId,
      actor: null,
    });
    if (
      offer.waitlistEntryId &&
      !(await markWaitlistEntryScheduled(
        tx,
        offer.waitlistEntryId,
        created.id,
        null,
      ))
    ) {
      // La entrada ya no está abierta (la agendaron o descartaron): deshace.
      throw new SlotGoneError();
    }
    return created.id;
  }

  /**
   * Cita «Adelantar si hay hueco» → al hueco, sin la marca, como el
   * «Asignar» de DX-210: su hora original queda libre. Condicionado a que
   * siga marcada y agendada/confirmada (y, DX-211, sin sillón o con uno
   * activo); los enlaces de confirmación sin
   * responder dejan de valer (hablaban de la hora vieja).
   */
  private async moveAppointment(
    tx: Tx,
    offer: PublicSlotOffer,
    chairId: string | null,
  ): Promise<string> {
    const id = offer.appointmentId!;
    const { count } = await tx.appointment.updateMany({
      where: {
        id,
        deletedAt: null,
        wantsEarlier: true,
        status: { in: [...MOVABLE_STATUSES] },
        start: { gt: offer.slotStart },
        // DX-211: con un sillón desactivado la cita no se puede reagendar
        // (como en el PATCH): el hueco deja de estar disponible. Uno ocupado
        // lo rechaza la EXCLUDE por sillón.
        OR: [{ chairId: null }, { chair: { active: true } }],
      },
      data: {
        start: offer.slotStart,
        end: offer.appointmentEnd,
        providerId: offer.providerId,
        // DX-480: el suyo, o el primero libre si no tenía (ver chairPlanIn).
        chairId,
        wantsEarlier: false,
        // DX-509: en su hueco nuevo deja de ser sobrecupo (si lo era) y
        // cuenta en la EXCLUDE del profesional.
        overbooked: false,
        confirmationSentAt: null,
        callbackRequestedAt: null,
      },
    });
    if (count === 0) throw new SlotGoneError();
    await tx.appointmentConfirmation.updateMany({
      where: { appointmentId: id, revokedAt: null, respondedAt: null },
      data: { revokedAt: new Date() },
    });
    return id;
  }
}
