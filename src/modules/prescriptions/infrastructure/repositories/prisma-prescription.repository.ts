/**
 * Excepción G5.3 (DX-334): recetas emitidas antes de DX-324. El repositorio
 * lee el `country` legado de cada fila y, en fase 1, copia en la receta única
 * el de su sede como dato (spec D1, R12). Ninguna regla lo usa.
 */
import {
  clinicLogoKeyToFreeze,
  clinicLogoPublicUrl,
} from '../../../../shared/storage/clinic-logo-url';
import {
  CLINIC_FISCAL_SELECT,
  clinicFiscalOf,
  readClinicFiscal,
} from '../../../../shared/clinic/clinic-fiscal';
import { Injectable } from '@nestjs/common';
import { Prisma, PrescriptionStatus } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import { resolveLocationTimeZones } from '../../../../shared/locations/location-time-zone';
import { isHourCycle } from '../../../../shared/locations/location-regional';
import { legacyClinicCountry } from '../../../../shared/locations/legacy-clinic-country';
import { prismaRuleCode } from '../../../../shared/prisma/prisma-exception.filter';
import { writeAuditEvent } from '../../../audit/infrastructure/prisma-audit-event.repository';
import type { AllergyMatch } from '../../domain/allergy-match';
import { generatePrescriptionVerificationCode } from '../../domain/prescription-verification-code';
import type {
  SafetyAlert,
  SafetyAnamnesis,
  SafetyRule,
  SafetySeverity,
} from '../../domain/prescription-safety';
import type {
  Prescription,
  PrescriptionIssuer,
  PrescriptionPatient,
} from '../../domain/entities/prescription.entity';
import type {
  CreatePrescriptionRepoInput,
  ProfessionalLicenseClaim,
  PrescriptionRepository,
  RecordPublicVerificationInput,
  StoredPrescription,
  VoidPrescriptionOutcome,
  VoidPrescriptionRepoInput,
} from '../../domain/ports/prescription-repository.port';
import {
  staffDisplayName,
  staffNameSelect,
} from '../../../../shared/staff/staff-display-name';
import type {
  IdempotencyRequest,
  IdempotentRecord,
} from '../../../../shared/validation/idempotent-create';

/** SEC-015-bis: quien anuló, con su nombre visible en esta clínica. */
function includeFor(tenantId: string) {
  return {
    items: { orderBy: { position: 'asc' } },
    voidedBy: { select: staffNameSelect(tenantId) },
  } satisfies Prisma.PrescriptionInclude;
}

type Row = Prisma.PrescriptionGetPayload<{
  include: ReturnType<typeof includeFor>;
}>;

const UNKNOWN_PROFESSIONAL = 'Profesional';

/** DX-467: el índice único del código de verificación (migración 20261216090200). */
const VERIFICATION_CODE_KEY = 'prescriptions_verification_code_key';
/** Sorteos del código antes de rendirse (31^12: chocar dos veces ya es absurdo). */
const VERIFICATION_CODE_ATTEMPTS = 3;

/** ¿El error es el choque del código de verificación con el de otra receta? */
function isVerificationCodeClash(error: unknown): boolean {
  if (prismaRuleCode(error) !== '23505') return false;
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const target = (error.meta as { target?: unknown } | undefined)?.target;
    const names = Array.isArray(target) ? target : [target];
    if (
      names.some((n) => n === 'verificationCode' || n === VERIFICATION_CODE_KEY)
    ) {
      return true;
    }
  }
  return (
    error instanceof Error && error.message.includes(VERIFICATION_CODE_KEY)
  );
}

function toDateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function fromDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function readMatches(value: Prisma.JsonValue | null): AllergyMatch[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((m) =>
    m &&
    typeof m === 'object' &&
    !Array.isArray(m) &&
    typeof m.activeIngredient === 'string' &&
    typeof m.allergen === 'string'
      ? [{ activeIngredient: m.activeIngredient, allergen: m.allergen }]
      : [],
  );
}

type JsonRecord = Record<string, Prisma.JsonValue>;

function isRecord(value: Prisma.JsonValue | undefined): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** El campo de texto `key` de cada objeto de una lista JSON de la anamnesis. */
function readNames(
  value: Prisma.JsonValue | null | undefined,
  key: string,
): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) =>
    isRecord(entry) && typeof entry[key] === 'string' ? [entry[key]] : [],
  );
}

/** Peso plausible (kg) de `vitalSigns.peso`; si no, null. */
function readWeight(value: Prisma.JsonValue | null): number | null {
  if (!isRecord(value)) return null;
  const peso = value.peso;
  return typeof peso === 'number' && peso > 0 && peso < 400 ? peso : null;
}

/**
 * DX-300: lo que la receta segura lee de la versión vigente. Las casillas
 * salen de `safetyFlags` (las deriva el servidor al guardar la anamnesis).
 */
function readSafetyAnamnesis(history: {
  allergies: Prisma.JsonValue | null;
  medications: Prisma.JsonValue | null;
  vitalSigns: Prisma.JsonValue | null;
  safetyFlags: Prisma.JsonValue | null;
}): SafetyAnamnesis {
  const flags = isRecord(history.safetyFlags) ? history.safetyFlags : {};
  const flag = (key: string) => flags[key] === true;
  const weeks = flags.semanasEmbarazo;
  return {
    allergens: readNames(history.allergies, 'alergeno'),
    medications: readNames(history.medications, 'nombre'),
    flags: {
      alergiaPenicilina: flag('alergiaPenicilina'),
      alergiaAnestesico: flag('alergiaAnestesico'),
      alergiaLatex: flag('alergiaLatex'),
      embarazo: flag('embarazo'),
      semanasEmbarazo:
        typeof weeks === 'number' && Number.isFinite(weeks) ? weeks : null,
      anticoagulantes: flag('anticoagulantes'),
      bifosfonatos: flag('bifosfonatos'),
    },
    weightKg: readWeight(history.vitalSigns),
  };
}

const SAFETY_RULES: readonly SafetyRule[] = [
  'ALLERGY',
  'INTERACTION',
  'PREGNANCY',
  'ANTIRESORPTIVE',
  'PEDIATRIC_DOSE',
  'NO_ANAMNESIS',
];
const SAFETY_SEVERITIES: readonly SafetySeverity[] = ['BLOCKING', 'INFO'];

/** null = receta anterior a DX-300 (columna NULL). */
function readSafetyAlerts(
  value: Prisma.JsonValue | null,
): SafetyAlert[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((a) => {
    if (!isRecord(a)) return [];
    const rule = SAFETY_RULES.find((r) => r === a.rule);
    const severity = SAFETY_SEVERITIES.find((s) => s === a.severity);
    const { code, message, source, activeIngredient } = a;
    if (
      !rule ||
      !severity ||
      typeof code !== 'string' ||
      typeof message !== 'string' ||
      typeof source !== 'string' ||
      !(activeIngredient === null || typeof activeIngredient === 'string')
    ) {
      return [];
    }
    return [{ rule, code, severity, activeIngredient, message, source }];
  });
}

function mapRow(row: Row): Prescription {
  return {
    id: row.id,
    tenantId: row.tenantId,
    locationId: row.locationId,
    patientId: row.patientId,
    professionalId: row.professionalId,
    country: row.country,
    singleFormat: row.singleFormat,
    printQuantityInWords: row.printQuantityInWords,
    status: row.status,
    issuedAt: row.issuedAt,
    dispensationDate: toDateOnly(row.dispensationDate),
    validUntil: toDateOnly(row.validUntil),
    patientName: row.patientName,
    patientDocument: row.patientDocument,
    patientBirthYear: row.patientBirthYear,
    patientAgeYears: row.patientAgeYears,
    patientWeightKg: row.patientWeightKg,
    clinicalRecordNumber: row.clinicalRecordNumber,
    professionalName: row.professionalName,
    professionalLicense: row.professionalLicense,
    professionalSpecialty: row.professionalSpecialty,
    professionalEmail: row.professionalEmail,
    clinicName: row.clinicName,
    clinicFiscal: readClinicFiscal(row.clinicFiscal),
    locationName: row.locationName,
    locationAddress: row.locationAddress,
    notes: row.notes,
    allergyOverride: row.allergyOverride,
    allergyMatches: readMatches(row.allergyMatches),
    safetyRulesVersion: row.safetyRulesVersion,
    safetyAlerts: readSafetyAlerts(row.safetyAlerts),
    safetyOverrideReason: row.safetyOverrideReason,
    contentHash: row.contentHash,
    verificationCode: row.verificationCode,
    voidedAt: row.voidedAt,
    voidedById: row.voidedById,
    voidedByName: staffDisplayName(row.voidedBy),
    voidReason: row.voidReason,
    items: row.items.map((item) => ({
      id: item.id,
      position: item.position,
      activeIngredient: item.activeIngredient,
      brandName: item.brandName,
      concentration: item.concentration,
      pharmaceuticalForm: item.pharmaceuticalForm,
      route: item.route,
      dose: item.dose,
      frequency: item.frequency,
      durationDays: item.durationDays,
      totalQuantity: item.totalQuantity,
      quantityUnit: item.quantityUnit,
      quantityInWords: item.quantityInWords,
      packages: item.packages,
      instructions: item.instructions,
    })),
  };
}

/**
 * Todo corre bajo `runWithTenant` (RLS): una receta, un paciente o una sede de
 * otra clínica no existen para esta. `tenants` y `users` no tienen RLS (tablas
 * globales): se acotan por el tenant del contexto y el usuario del token.
 */
/**
 * DX-112 (BE-021): guarda el registro del cuerpo en la membresía del
 * profesional SOLO si sigue vacío (`WHERE professionalLicense IS NULL`), en la
 * transacción de la receta, y devuelve la receta sellada con el registro que
 * queda en la fila. En READ COMMITTED, una segunda receta a la vez espera al
 * candado de la fila de la primera, su UPDATE ya no casa (la fila tiene
 * registro) y su lectura ve el de la primera: se re-sella con ese. Si la
 * transacción se deshace (choque del código de verificación, error), el
 * registro tampoco queda guardado.
 */
async function claimProfessionalLicense(
  tx: Prisma.TransactionClient,
  input: CreatePrescriptionRepoInput,
  claim: ProfessionalLicenseClaim,
): Promise<CreatePrescriptionRepoInput> {
  // Bajo la RLS de la clínica (solo su membresía). El UPDATE toma el candado
  // de la fila: la otra receta espera aquí y luego ya no casa.
  const claimed = await tx.$queryRaw<{ professionalLicense: string }[]>`
    UPDATE "clinic_memberships"
       SET "professionalLicense" = ${claim.license}, "updatedAt" = now()
     WHERE "userId" = ${claim.userId}::uuid
       AND "deletedAt" IS NULL
       AND "professionalLicense" IS NULL
    RETURNING "professionalLicense"`;
  if (claimed.length > 0) return input;
  const membership = await tx.clinicMembership.findFirst({
    where: { userId: claim.userId, deletedAt: null },
    select: { professionalLicense: true },
  });
  const kept = membership?.professionalLicense?.trim() || claim.license;
  return kept === input.professionalLicense ? input : claim.reseal(kept);
}

@Injectable()
export class PrismaPrescriptionRepository implements PrescriptionRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * Sede del request (X-Location-Id, ya validada contra esta clínica) o, en
   * la vista consolidada, la de escritura de la sesión (la principal, o la
   * primera permitida de un miembro restringido — DX-089): una receta siempre
   * se emite desde UNA sede, que da la dirección y la zona. Los ajustes de
   * receta son de la clínica (spec R3) y el registro y la especialidad, del
   * perfil del miembro.
   */
  loadIssuer(professionalUserId: string): Promise<PrescriptionIssuer> {
    const tenantId = this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const locationId = await this.tenantContext.writeLocationId(tx);
      const [location, tenant, user, membership, zoneOf] = await Promise.all([
        tx.location.findFirstOrThrow({
          where: { id: locationId, deletedAt: null },
          select: { id: true, name: true, address: true, country: true },
        }),
        tx.tenant.findFirstOrThrow({
          where: { id: tenantId },
          select: {
            name: true,
            ...CLINIC_FISCAL_SELECT,
            prescriptionPrintQuantityInWords: true,
            prescriptionRequireClinicalRecordNumber: true,
            prescriptionValidityDays: true,
          },
        }),
        tx.user.findFirst({
          where: { id: professionalUserId },
          select: { email: true, ...staffNameSelect(tenantId) },
        }),
        tx.clinicMembership.findFirst({
          where: { userId: professionalUserId, deletedAt: null },
          select: { professionalLicense: true, professionalSpecialty: true },
        }),
        resolveLocationTimeZones(tx, tenantId, [locationId]),
      ]);
      const { country, ...site } = location;
      return {
        location: { ...site, timeZone: zoneOf(location.id) },
        clinicName: tenant.name,
        clinicFiscal: clinicFiscalOf(tenant),
        // Fase 1 (spec §4.4, §7): el país legado de la sede, solo para la web
        // anterior a DX-324; la fase 2 lo retira. DX-312: la proyección del
        // país ISO de la sede (null fuera de los dos países legados).
        phase1: { country: legacyClinicCountry(country) },
        settings: {
          printQuantityInWords: tenant.prescriptionPrintQuantityInWords,
          requireClinicalRecordNumber:
            tenant.prescriptionRequireClinicalRecordNumber,
          validityDays: tenant.prescriptionValidityDays,
        },
        professional: {
          id: professionalUserId,
          // SEC-015-bis: la receta congela el nombre visible en la clínica.
          name: staffDisplayName(user) ?? UNKNOWN_PROFESSIONAL,
          email: user?.email ?? null,
          license: membership?.professionalLicense ?? null,
          specialty: membership?.professionalSpecialty ?? null,
        },
      };
    });
  }

  loadPatient(patientId: string): Promise<PrescriptionPatient | null> {
    return this.prisma.runWithTenant(async (tx) => {
      const patient = await tx.patient.findFirst({
        where: { id: patientId, deletedAt: null },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          documentType: true,
          docTypeLabel: true,
          docNumber: true,
          birthDate: true,
        },
      });
      if (!patient) return null;
      // Anamnesis VIGENTE = la versión más alta (append-only), en la misma
      // transacción con RLS de la clínica que el paciente.
      const history = await tx.medicalHistoryVersion.findFirst({
        where: { patientId, deletedAt: null },
        orderBy: { version: 'desc' },
        select: {
          allergies: true,
          medications: true,
          vitalSigns: true,
          safetyFlags: true,
        },
      });
      const { documentType, ...rest } = patient;
      return {
        ...rest,
        docType: documentType,
        anamnesis: history ? readSafetyAnamnesis(history) : null,
      };
    });
  }

  /**
   * DX-467: el código de verificación lo sortea la app (CSPRNG) en cada
   * intento; si choca con el de otra receta (índice único global), la
   * transacción entera se deshace y se repite con otro.
   */
  async create(
    input: CreatePrescriptionRepoInput,
    idempotency?: IdempotencyRequest,
    licenseClaim?: ProfessionalLicenseClaim,
  ): Promise<Prescription> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.insert(
          input,
          generatePrescriptionVerificationCode(),
          idempotency,
          licenseClaim,
        );
      } catch (error) {
        if (
          attempt >= VERIFICATION_CODE_ATTEMPTS ||
          !isVerificationCodeClash(error)
        ) {
          throw error;
        }
      }
    }
  }

  private async insert(
    input: CreatePrescriptionRepoInput,
    verificationCode: string,
    idempotency: IdempotencyRequest | undefined,
    licenseClaim: ProfessionalLicenseClaim | undefined,
  ): Promise<Prescription> {
    const tenantId = this.tenantContext.requireTenantId();
    // Receta y medicamentos en la MISMA transacción: el trigger de la base solo
    // admite medicamentos insertados por la transacción que creó la receta.
    const row = await this.prisma.runWithTenant(async (tx) => {
      const sealed = licenseClaim
        ? await claimProfessionalLicense(tx, input, licenseClaim)
        : input;
      const {
        items,
        allergyMatches,
        safetyAlerts,
        dispensationDate,
        validUntil,
        ...rest
      } = sealed;
      // Fase 1 (spec D1, pre-flight I5): las réplicas anteriores leen
      // `country` como no nulo, así que la receta única sigue llevando el país
      // ACTUAL de su sede, leído en esta transacción. Es solo un dato: no
      // entra en el hash v3 ni decide nada. La fase 2 deja de escribirlo.
      // DX-312: la proyección del país ISO de la sede, o NULL fuera de los
      // dos países legados (spec R6).
      const { country } = await tx.location.findFirstOrThrow({
        where: { id: rest.locationId },
        select: { country: true },
      });
      // DX-019-bis (B): la receta congela la clave del logo de este instante,
      // leída en la transacción que la emite (fuera del hash: la protege el
      // trigger, que compara la fila entera). NULL = se emitió sin logo.
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { logoKey: true },
      });
      return tx.prescription.create({
        data: {
          ...rest,
          clinicLogoKey: clinicLogoKeyToFreeze(tenant.logoKey),
          clinicFiscal:
            (rest.clinicFiscal as unknown as Prisma.InputJsonValue | null) ??
            Prisma.DbNull,
          country: legacyClinicCountry(country),
          verificationCode,
          // DX-574: inalterables como el resto de la receta sellada.
          idempotencyKey: idempotency?.key ?? null,
          idempotencyFingerprint: idempotency?.fingerprint ?? null,
          tenantId,
          dispensationDate: fromDateOnly(dispensationDate),
          validUntil: fromDateOnly(validUntil),
          allergyMatches: allergyMatches as unknown as Prisma.InputJsonValue,
          safetyAlerts: safetyAlerts as unknown as Prisma.InputJsonValue,
          items: { create: items },
        },
        include: includeFor(this.tenantContext.requireTenantId()),
      });
    });
    return mapRow(row);
  }

  async findByIdempotencyKey(
    key: string,
  ): Promise<IdempotentRecord<Prescription> | null> {
    const tenantId = this.tenantContext.requireTenantId();
    const row = await this.prisma.runWithTenant((tx) =>
      tx.prescription.findFirst({
        where: { tenantId, idempotencyKey: key },
        include: includeFor(this.tenantContext.requireTenantId()),
      }),
    );
    return row
      ? { fingerprint: row.idempotencyFingerprint, value: mapRow(row) }
      : null;
  }

  async listByPatient(patientId: string): Promise<Prescription[]> {
    const rows = await this.prisma.runWithTenant((tx) =>
      tx.prescription.findMany({
        where: { patientId },
        orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
        include: includeFor(this.tenantContext.requireTenantId()),
      }),
    );
    return rows.map(mapRow);
  }

  /**
   * Con el formato ACTUAL de la sede de la receta (spec §4.6), también si
   * está retirada (sin filtrar `deletedAt`). Tolerante: lo que falte o no sea
   * válido llega como `null`, nunca un 409; la web pinta «—». El logo, el
   * congelado al emitir (DX-019-bis B).
   */
  findById(id: string): Promise<StoredPrescription | null> {
    return this.findStored({ id });
  }

  /**
   * DX-467: bajo `runWithTenant` con la clínica del HOST (la ruta pública no
   * tiene sesión): la RLS hace invisible el código de otra clínica, que
   * responde igual que uno que no existe.
   */
  findByVerificationCode(code: string): Promise<StoredPrescription | null> {
    return this.findStored({ verificationCode: code });
  }

  async recordPublicVerification(
    input: RecordPublicVerificationInput,
  ): Promise<void> {
    const tenantId = this.tenantContext.requireTenantId();
    await this.prisma.runWithTenant((tx) =>
      writeAuditEvent(tx, {
        tenantId,
        locationId: input.locationId,
        actor: { kind: 'public' },
        action: 'VIEW',
        resourceType: 'PRESCRIPTION',
        resourceId: input.prescriptionId,
        patient: { kind: 'prescription', id: input.prescriptionId },
        requestId: input.meta.requestId,
        ip: input.meta.ip,
        userAgent: input.meta.userAgent,
        metadata: { origin: 'PUBLIC_LINK', reason: input.reason },
      }),
    );
  }

  private async findStored(
    where: Prisma.PrescriptionWhereInput,
  ): Promise<StoredPrescription | null> {
    this.tenantContext.requireTenantId();
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.prescription.findFirst({
        where,
        include: includeFor(this.tenantContext.requireTenantId()),
      });
      if (!row) return null;
      const location = await tx.location.findFirst({
        where: { id: row.locationId },
        select: { timeZone: true, locale: true, hourCycle: true },
      });
      return {
        ...mapRow(row),
        // DX-019-bis (B): el logo congelado al emitir, nunca el de hoy; NULL
        // = se emitió sin logo y se reimprime sin él.
        clinicLogoUrl: clinicLogoPublicUrl(row.clinicLogoKey),
        locationFormat: {
          timeZone: location?.timeZone ?? null,
          locale: location?.locale ?? null,
          hourCycle: isHourCycle(location?.hourCycle)
            ? location.hourCycle
            : null,
        },
      };
    });
  }

  /**
   * `updateMany … WHERE status = 'ISSUED'`: la fila queda bloqueada y una
   * segunda anulación concurrente, al re-evaluar el WHERE, ya no la ve.
   */
  void(
    id: string,
    input: VoidPrescriptionRepoInput,
  ): Promise<VoidPrescriptionOutcome> {
    return this.prisma.runWithTenant(async (tx) => {
      const { count } = await tx.prescription.updateMany({
        where: { id, status: PrescriptionStatus.ISSUED },
        data: {
          status: PrescriptionStatus.VOIDED,
          voidedAt: input.voidedAt,
          voidedById: input.voidedById,
          voidReason: input.reason,
        },
      });
      const row = await tx.prescription.findFirst({
        where: { id },
        include: includeFor(this.tenantContext.requireTenantId()),
      });
      if (!row) return { kind: 'NOT_FOUND' };
      if (count === 0) return { kind: 'ALREADY_VOIDED' };
      return { kind: 'VOIDED', prescription: mapRow(row) };
    });
  }
}
