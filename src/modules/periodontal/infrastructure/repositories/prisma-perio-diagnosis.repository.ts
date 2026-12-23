import { Injectable } from '@nestjs/common';
import { PerioExamStatus, Prisma } from '@prisma/client';
import {
  staffDisplayName,
  staffNameSelect,
} from '../../../../shared/staff/staff-display-name';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantContextService } from '../../../../shared/tenancy/tenant-context.service';
import {
  PROGRESSION_YEARS,
  stageRank,
  yearsBefore,
  type PerioDiagnosisInputs,
  type PerioDiagnosisSuggestion,
} from '../../domain/perio-diagnosis';
import type {
  AddPerioDiagnosisInput,
  PerioDiagnosisRepository,
  PerioDiagnosisSource,
} from '../../domain/ports/perio-diagnosis-repository.port';
import {
  examInclude,
  fromDateOnly,
  mapRow,
} from './prisma-perio-exam.repository';

/** Todo bajo `runWithTenant` (RLS) y acotado por el paciente de la ruta. */
@Injectable()
export class PrismaPerioDiagnosisRepository implements PerioDiagnosisRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
  ) {}

  load(
    patientId: string,
    examId: string,
  ): Promise<PerioDiagnosisSource | null> {
    const tenantId = this.tenantContext.requireTenantId();
    const include = examInclude(tenantId);
    return this.prisma.runWithTenant(async (tx) => {
      const row = await tx.perioExam.findFirst({
        where: { id: examId, patientId, deletedAt: null },
        include,
      });
      if (!row) return null;
      const exam = mapRow(row);
      const windowStart = fromDateOnly(
        yearsBefore(exam.examDate, PROGRESSION_YEARS),
      );
      const earlier = {
        patientId,
        deletedAt: null,
        status: PerioExamStatus.FINAL,
      };
      const recent = await tx.perioExam.findMany({
        where: {
          ...earlier,
          examDate: { gte: windowStart, lt: row.examDate },
        },
        include,
      });
      const older = await tx.perioExam.findFirst({
        where: { ...earlier, examDate: { lt: windowStart } },
        orderBy: [{ examDate: 'desc' }, { createdAt: 'desc' }],
        include,
      });
      const versions = await tx.perioDiagnosis.findMany({
        where: { examId },
        orderBy: { version: 'desc' },
        include: { author: { select: staffNameSelect(tenantId) } },
      });
      // La vigente de cada examen anterior.
      const confirmed = await tx.perioDiagnosis.findMany({
        where: { exam: { ...earlier, examDate: { lt: row.examDate } } },
        orderBy: [{ examId: 'asc' }, { version: 'desc' }],
        distinct: ['examId'],
        select: { stage: true },
      });
      const stages = confirmed
        .flatMap(({ stage }) => (stage ? [stage] : []))
        .sort((a, b) => stageRank(b) - stageRank(a));
      return {
        exam,
        previousExams: [...recent, ...(older ? [older] : [])].map(mapRow),
        previousStage: stages[0] ?? null,
        versions: versions.map((v) => ({
          id: v.id,
          version: v.version,
          condition: v.condition,
          stage: v.stage,
          extent: v.extent,
          grade: v.grade,
          // Los escribió `add` con estos mismos tipos.
          inputs: v.inputs as unknown as PerioDiagnosisInputs,
          suggestion: v.suggestion as unknown as PerioDiagnosisSuggestion,
          reason: v.reason,
          authorId: v.authorId,
          authorName: staffDisplayName(v.author),
          createdAt: v.createdAt,
        })),
      };
    });
  }

  async add(input: AddPerioDiagnosisInput): Promise<'ok' | 'conflict'> {
    const tenantId = this.tenantContext.requireTenantId();
    try {
      await this.prisma.runWithTenant((tx) =>
        tx.perioDiagnosis.create({
          data: {
            ...input,
            tenantId,
            inputs: { ...input.inputs },
            suggestion: input.suggestion as unknown as Prisma.InputJsonValue,
          },
          select: { id: true },
        }),
      );
      return 'ok';
    } catch (error) {
      // El único choque posible es el de (examen, versión).
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return 'conflict';
      }
      throw error;
    }
  }
}
