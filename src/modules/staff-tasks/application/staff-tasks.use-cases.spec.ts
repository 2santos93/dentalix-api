import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ClinicRole } from '@prisma/client';
import { TenantContextService } from '../../../shared/tenancy/tenant-context.service';
import type { AuditRequestContext } from '../../audit/domain/audit-request-context';
import { STAFF_TASK_MESSAGES } from '../domain/staff-task-rules';
import type {
  LockedStaffTask,
  StaffTaskRow,
} from '../domain/staff-task-repository.port';
import { StaffTasksUseCases } from './staff-tasks.use-cases';

const NOW = new Date('2027-02-18T15:00:00.000Z');
const AUDIT: AuditRequestContext = {
  tenantId: 't-1',
  locationId: 'l-1',
  actor: { userId: 'recep', role: ClinicRole.RECEPTION },
  requestId: null,
  ip: null,
  userAgent: null,
};
const RECEPTION = { userId: 'recep', role: ClinicRole.RECEPTION };

const ROW: StaffTaskRow = {
  id: 'task-1',
  locationId: 'l-1',
  locationName: 'Sede principal',
  title: 'Llamar con el resultado de la RX',
  assigneeUserId: null,
  assigneeName: null,
  assigneeRole: ClinicRole.DENTIST,
  dueOn: '2027-02-17',
  today: '2027-02-18',
  priority: 'HIGH',
  patientId: 'p-1',
  patientName: 'Luisa Fernández',
  appointmentId: 'a-1',
  appointmentStart: NOW,
  status: 'OPEN',
  createdById: 'recep',
  createdByName: 'Ana',
  fromSurvey: false,
  fromAssistant: false,
  contactPhone: null,
  contactMessage: null,
  createdAt: NOW,
  doneAt: null,
  doneById: null,
  doneByName: null,
  suppressedAt: null,
  notesCount: 0,
};

type Decide = (l: LockedStaffTask) => void;

function repoMock(
  locked: LockedStaffTask | null = {
    id: 'task-1',
    locationId: 'l-1',
    status: 'OPEN',
    patientId: 'p-1',
    suppressedAt: null,
  },
) {
  const runDecide = <T>(decide: Decide, result: T): Promise<T | null> => {
    if (!locked) return Promise.resolve(null);
    decide(locked);
    return Promise.resolve(result);
  };
  const m = {
    locationExists: jest.fn().mockResolvedValue(true),
    appointmentRef: jest
      .fn()
      .mockResolvedValue({ patientId: 'p-1', locationId: 'l-1' }),
    patientVisible: jest.fn().mockResolvedValue(true),
    isEligibleAssignee: jest.fn().mockResolvedValue(true),
    assignees: jest.fn().mockResolvedValue([]),
    defaultLocationId: jest.fn().mockResolvedValue('l-1'),
    create: jest.fn().mockResolvedValue(ROW),
    findVisible: jest.fn().mockResolvedValue(ROW),
    notes: jest.fn().mockResolvedValue([]),
    list: jest.fn().mockResolvedValue({ rows: [ROW], total: 1 }),
    countMine: jest.fn().mockResolvedValue({ open: 1, overdue: 1 }),
    appointmentFlags: jest.fn().mockResolvedValue([]),
    update: jest.fn((_id: string, _p: unknown, decide: Decide) =>
      runDecide(decide, ROW),
    ),
    addNote: jest.fn((_id: string, _b: string, decide: Decide) =>
      runDecide(decide, {
        id: 'n-1',
        body: 'Llamé',
        authorId: 'recep',
        authorName: 'Ana',
        createdAt: NOW,
      }),
    ),
    setStatus: jest.fn((_id: string, to: 'OPEN' | 'DONE', decide: Decide) =>
      runDecide(decide, { ...ROW, status: to }),
    ),
  };
  return m;
}

function setup(
  repo: ReturnType<typeof repoMock> = repoMock(),
  allowed: string[] | undefined = ['l-1'],
  header: string | undefined = 'l-1',
) {
  const tenantContext = new TenantContextService();
  const uc = new StaffTasksUseCases(repo, tenantContext, () => NOW);
  const run = <T>(fn: () => Promise<T>) =>
    tenantContext.run('t-1', header, fn, allowed);
  return { uc, repo, run };
}

describe('StaffTasksUseCases (DX-201)', () => {
  describe('crear', () => {
    it('desde la cita: el paciente y la sede salen de la cita', async () => {
      const { uc, repo, run } = setup();
      const view = await run(() =>
        uc.create(
          {
            title: '  Llamar con el resultado de la RX ',
            assigneeRole: ClinicRole.DENTIST,
            appointmentId: 'a-1',
            dueOn: '2027-02-20',
            priority: 'HIGH',
          },
          RECEPTION,
          AUDIT,
        ),
      );
      expect(repo.create).toHaveBeenCalledWith(
        {
          locationId: 'l-1',
          title: 'Llamar con el resultado de la RX',
          assignee: { kind: 'role', role: ClinicRole.DENTIST },
          dueOn: '2027-02-20',
          priority: 'HIGH',
          patientId: 'p-1',
          appointmentId: 'a-1',
          createdById: 'recep',
        },
        AUDIT,
        NOW,
      );
      expect(view.dueState).toBe('overdue');
    });

    it('asignada a una persona: tiene que poder trabajar en la sede', async () => {
      const { uc, repo, run } = setup();
      repo.isEligibleAssignee.mockResolvedValueOnce(false);
      await expect(
        run(() =>
          uc.create(
            { title: 'Revisar presupuesto', assigneeUserId: 'doc' },
            RECEPTION,
            AUDIT,
          ),
        ),
      ).rejects.toThrow(
        new BadRequestException(STAFF_TASK_MESSAGES.assigneeInvalid),
      );
      expect(repo.isEligibleAssignee).toHaveBeenCalledWith('doc', 'l-1');
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('asignada a un rol: sin comprobar personas; sin sede, la de escritura', async () => {
      const { uc, repo, run } = setup(repoMock(), undefined, undefined);
      await run(() =>
        uc.create(
          {
            title: 'Pedir autorización al seguro',
            assigneeRole: ClinicRole.RECEPTION,
          },
          RECEPTION,
          AUDIT,
        ),
      );
      expect(repo.isEligibleAssignee).not.toHaveBeenCalled();
      expect(repo.defaultLocationId).toHaveBeenCalled();
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          assignee: { kind: 'role', role: ClinicRole.RECEPTION },
          patientId: null,
          appointmentId: null,
          priority: 'NORMAL',
          dueOn: null,
        }),
        AUDIT,
        NOW,
      );
    });

    it('sin responsable, con los dos, sin título o con fecha inválida: 400', async () => {
      const { uc, run } = setup();
      await expect(
        run(() => uc.create({ title: 'X' }, RECEPTION, AUDIT)),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        run(() =>
          uc.create(
            { title: 'X', assigneeUserId: 'u', assigneeRole: ClinicRole.ADMIN },
            RECEPTION,
            AUDIT,
          ),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        run(() =>
          uc.create(
            { title: '  ', assigneeRole: ClinicRole.ADMIN },
            RECEPTION,
            AUDIT,
          ),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        run(() =>
          uc.create(
            { title: 'X', assigneeRole: ClinicRole.ADMIN, dueOn: '2027-02-30' },
            RECEPTION,
            AUDIT,
          ),
        ),
      ).rejects.toThrow(
        new BadRequestException(STAFF_TASK_MESSAGES.invalidDue),
      );
    });

    it('cita de otra sede que la del usuario: 403; cita que no existe: 404', async () => {
      const { uc, repo, run } = setup();
      repo.appointmentRef.mockResolvedValueOnce({
        patientId: 'p-1',
        locationId: 'l-2',
      });
      await expect(
        run(() =>
          uc.create(
            {
              title: 'X',
              assigneeRole: ClinicRole.DENTIST,
              appointmentId: 'a-2',
            },
            RECEPTION,
            AUDIT,
          ),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      repo.appointmentRef.mockResolvedValueOnce(null);
      await expect(
        run(() =>
          uc.create(
            {
              title: 'X',
              assigneeRole: ClinicRole.DENTIST,
              appointmentId: 'a-3',
            },
            RECEPTION,
            AUDIT,
          ),
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('paciente que no se ve (archivado u otra clínica): 404', async () => {
      const { uc, repo, run } = setup();
      repo.patientVisible.mockResolvedValueOnce(false);
      await expect(
        run(() =>
          uc.create(
            { title: 'X', assigneeRole: ClinicRole.DENTIST, patientId: 'p-9' },
            RECEPTION,
            AUDIT,
          ),
        ),
      ).rejects.toThrow(
        new NotFoundException(STAFF_TASK_MESSAGES.patientNotFound),
      );
    });
  });

  describe('cerrar y reabrir', () => {
    it('cierra una abierta', async () => {
      const { uc, repo, run } = setup();
      const view = await run(() => uc.setStatus('task-1', 'DONE', AUDIT));
      expect(view.status).toBe('DONE');
      expect(repo.setStatus).toHaveBeenCalledWith(
        'task-1',
        'DONE',
        expect.any(Function),
        AUDIT,
        NOW,
      );
    });

    it('cerrar una cerrada: 409', async () => {
      const { uc, run } = setup(
        repoMock({
          id: 'task-1',
          locationId: 'l-1',
          status: 'DONE',
          patientId: null,
          suppressedAt: null,
        }),
      );
      await expect(
        run(() => uc.setStatus('task-1', 'DONE', AUDIT)),
      ).rejects.toThrow(new ConflictException(STAFF_TASK_MESSAGES.alreadyDone));
    });

    it('reabre una cerrada', async () => {
      const { uc, run } = setup(
        repoMock({
          id: 'task-1',
          locationId: 'l-1',
          status: 'DONE',
          patientId: null,
          suppressedAt: null,
        }),
      );
      const view = await run(() => uc.setStatus('task-1', 'OPEN', AUDIT));
      expect(view.status).toBe('OPEN');
    });

    it('de una sede no permitida: 403; inexistente: 404; suprimida: 409', async () => {
      const other = setup(
        repoMock({
          id: 'task-1',
          locationId: 'l-2',
          status: 'OPEN',
          patientId: null,
          suppressedAt: null,
        }),
      );
      await expect(
        other.run(() => other.uc.setStatus('task-1', 'DONE', AUDIT)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      const missing = setup(repoMock(null));
      await expect(
        missing.run(() => missing.uc.setStatus('task-1', 'DONE', AUDIT)),
      ).rejects.toBeInstanceOf(NotFoundException);
      const suppressed = setup(
        repoMock({
          id: 'task-1',
          locationId: 'l-1',
          status: 'OPEN',
          patientId: 'p-1',
          suppressedAt: NOW,
        }),
      );
      await expect(
        suppressed.run(() => suppressed.uc.addNote('task-1', 'Hola', AUDIT)),
      ).rejects.toThrow(new ConflictException(STAFF_TASK_MESSAGES.suppressed));
    });
  });

  describe('editar', () => {
    it('una cerrada no se edita: 409', async () => {
      const { uc, run } = setup(
        repoMock({
          id: 'task-1',
          locationId: 'l-1',
          status: 'DONE',
          patientId: null,
          suppressedAt: null,
        }),
      );
      await expect(
        run(() => uc.update('task-1', { priority: 'NORMAL' }, AUDIT)),
      ).rejects.toThrow(new ConflictException(STAFF_TASK_MESSAGES.closed));
    });

    it('reasignar a un rol y quitar el vencimiento: los nombres de los campos a la auditoría', async () => {
      const { uc, repo, run } = setup();
      await run(() =>
        uc.update(
          'task-1',
          { assigneeRole: ClinicRole.ASSISTANT, dueOn: null },
          AUDIT,
        ),
      );
      expect(repo.update).toHaveBeenCalledWith(
        'task-1',
        { assignee: { kind: 'role', role: ClinicRole.ASSISTANT }, dueOn: null },
        expect.any(Function),
        ['assignee', 'dueOn'],
        AUDIT,
        NOW,
      );
    });

    it('sin cambios: 400', async () => {
      const { uc, run } = setup();
      await expect(run(() => uc.update('task-1', {}, AUDIT))).rejects.toThrow(
        new BadRequestException(STAFF_TASK_MESSAGES.nothingToChange),
      );
    });
  });

  describe('bandeja', () => {
    it('«Mías» pasa el actor; la página se acota', async () => {
      const { uc, repo, run } = setup();
      const result = await run(() =>
        uc.list({ mine: true, due: 'overdue', pageSize: 500 }, RECEPTION),
      );
      expect(repo.list).toHaveBeenCalledWith(
        { locationIds: ['l-1'], now: NOW },
        { status: 'OPEN', mine: RECEPTION, due: 'overdue' },
        { page: 1, pageSize: 100 },
      );
      expect(result.items[0]).toMatchObject({
        id: 'task-1',
        dueState: 'overdue',
        suppressed: false,
      });
    });

    it('una sede pedida fuera de las del usuario: 403', async () => {
      const { uc, run } = setup();
      await expect(
        run(() => uc.list({ locationId: 'l-9' }, RECEPTION)),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('iconos de la agenda: el rango tiene tope', async () => {
      const { uc, run } = setup();
      await expect(
        run(() =>
          uc.appointmentFlags({
            from: new Date('2027-01-01T00:00:00Z'),
            to: new Date('2027-03-01T00:00:00Z'),
          }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});
