import { Prisma, type PatientMembership } from '@prisma/client';
import {
  feeDueOn,
  type MembershipInterval,
} from '../domain/membership-periods';
import {
  chargeNote,
  MEMBERSHIP_FEE_CATALOG_CATEGORY,
  MEMBERSHIP_FEE_CATALOG_CODE,
  MEMBERSHIP_FEE_CATALOG_LABEL,
} from '../domain/membership-rules';
import { dayColumn, isoDay } from './membership-views';

type Tx = Prisma.TransactionClient;

/**
 * El procedimiento de las cuotas, INACTIVO (no sale en los selectores). ON
 * CONFLICT sobre el único parcial de los vivos: dos altas a la vez lo crean una
 * sola vez.
 */
async function feeCatalogItemId(tx: Tx, tenantId: string): Promise<string> {
  await tx.$executeRaw`
    INSERT INTO "dental_catalog_items"
      ("id", "tenantId", "code", "category", "kind", "labelEs", "color",
       "allowDiscount", "active", "createdAt", "updatedAt")
    VALUES (gen_random_uuid(), ${tenantId}::uuid, ${MEMBERSHIP_FEE_CATALOG_CODE},
            ${MEMBERSHIP_FEE_CATALOG_CATEGORY}, 'PROCEDURE',
            ${MEMBERSHIP_FEE_CATALOG_LABEL}, '#57534E', false, false,
            CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("tenantId", "code") WHERE "deletedAt" IS NULL DO NOTHING`;
  const item = await tx.dentalCatalogItem.findFirstOrThrow({
    where: { code: MEMBERSHIP_FEE_CATALOG_CODE, deletedAt: null },
    select: { id: true },
  });
  return item.id;
}

/**
 * Un cargo: un ítem HECHO del plan de cuotas, sin profesional (no es producción
 * de nadie ni lleva honorarios). Se cobra con el abono de siempre.
 */
export async function createChargeIn(
  tx: Tx,
  membership: PatientMembership,
  charge: {
    kind: 'SIGNUP' | 'FEE';
    sequence: number;
    dueOn: string;
    now: Date;
    createdById: string | null;
  },
): Promise<void> {
  const { tenantId, feePlanId: planId } = membership;
  const item = await tx.treatmentPlanItem.create({
    data: {
      tenantId,
      planId,
      toothNumber: '',
      surfaces: [],
      catalogItemId: await feeCatalogItemId(tx, tenantId),
      price: charge.kind === 'SIGNUP' ? membership.signupFee : membership.fee,
      status: 'DONE',
      completedAt: charge.now,
      performedLocationId: membership.locationId,
      createdById: charge.createdById,
      notes: chargeNote(membership.planName, charge.kind, charge.sequence),
    },
    select: { id: true },
  });
  await tx.membershipCharge.create({
    data: {
      tenantId,
      membershipId: membership.id,
      kind: charge.kind,
      sequence: charge.sequence,
      dueOn: dayColumn(charge.dueOn),
      planId,
      planItemId: item.id,
    },
  });
}

/**
 * Crea las cuotas que ya vencieron y apunta la siguiente. `membership` se ha
 * leído CON SU FILA BLOQUEADA: dos pasadas a la vez no crean la misma (y el
 * único por n.º lo impide de todas formas). Con baja, ninguna desde su día.
 */
export async function generateFeesIn(
  tx: Tx,
  membership: PatientMembership,
  today: string,
  now: Date,
  createdById: string | null,
): Promise<number> {
  const startsOn = isoDay(membership.startsOn);
  const endsOn = membership.endsOn ? isoDay(membership.endsOn) : null;
  const due = (sequence: number) =>
    feeDueOn(startsOn, membership.interval as MembershipInterval, sequence);
  let sequence = membership.nextFeeSequence;
  let dueOn = due(sequence);
  while (dueOn <= today && (endsOn === null || dueOn < endsOn)) {
    await createChargeIn(tx, membership, {
      kind: 'FEE',
      sequence,
      dueOn,
      now,
      createdById,
    });
    sequence += 1;
    dueOn = due(sequence);
  }
  const created = sequence - membership.nextFeeSequence;
  if (created > 0) {
    await tx.patientMembership.update({
      where: { id: membership.id },
      data: { nextFeeSequence: sequence, nextFeeDueOn: dayColumn(dueOn) },
    });
  }
  return created;
}
