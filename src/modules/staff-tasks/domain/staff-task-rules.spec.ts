import { ClinicRole } from '@prisma/client';
import {
  STAFF_TASK_MESSAGES,
  STAFF_TASK_NOTE_MAX,
  STAFF_TASK_TITLE_MAX,
  assertTransition,
  cleanNote,
  cleanTitle,
  decideAssignee,
  dueState,
  isMine,
} from './staff-task-rules';

describe('DX-201 · reglas de las tareas internas', () => {
  describe('decideAssignee', () => {
    it('una persona', () => {
      expect(decideAssignee({ assigneeUserId: 'u-1' })).toEqual({
        ok: true,
        assignee: { kind: 'user', userId: 'u-1' },
      });
    });

    it('un rol (la tarea es de quien tenga ese rol en la sede)', () => {
      expect(decideAssignee({ assigneeRole: ClinicRole.DENTIST })).toEqual({
        ok: true,
        assignee: { kind: 'role', role: ClinicRole.DENTIST },
      });
    });

    it('ni persona ni rol: pide uno', () => {
      expect(decideAssignee({})).toEqual({
        ok: false,
        message: STAFF_TASK_MESSAGES.assigneeRequired,
      });
      expect(
        decideAssignee({ assigneeUserId: null, assigneeRole: null }),
      ).toEqual({ ok: false, message: STAFF_TASK_MESSAGES.assigneeRequired });
    });

    it('los dos a la vez: error', () => {
      expect(
        decideAssignee({
          assigneeUserId: 'u-1',
          assigneeRole: ClinicRole.RECEPTION,
        }),
      ).toEqual({ ok: false, message: STAFF_TASK_MESSAGES.assigneeBoth });
    });
  });

  describe('cleanTitle y cleanNote', () => {
    it('recorta y colapsa los espacios del título', () => {
      expect(cleanTitle('  Llamar   con el resultado  ')).toEqual({
        ok: true,
        title: 'Llamar con el resultado',
      });
    });

    it('título vacío o largo', () => {
      expect(cleanTitle('   ')).toEqual({
        ok: false,
        message: STAFF_TASK_MESSAGES.titleRequired,
      });
      expect(cleanTitle('x'.repeat(STAFF_TASK_TITLE_MAX + 1))).toEqual({
        ok: false,
        message: STAFF_TASK_MESSAGES.titleTooLong,
      });
      expect(cleanTitle('x'.repeat(STAFF_TASK_TITLE_MAX)).ok).toBe(true);
    });

    it('la nota conserva los saltos de línea y tiene tope', () => {
      expect(cleanNote(' Llamé.\nNo contesta. ')).toEqual({
        ok: true,
        body: 'Llamé.\nNo contesta.',
      });
      expect(cleanNote('')).toEqual({
        ok: false,
        message: STAFF_TASK_MESSAGES.noteRequired,
      });
      expect(cleanNote('x'.repeat(STAFF_TASK_NOTE_MAX + 1))).toEqual({
        ok: false,
        message: STAFF_TASK_MESSAGES.noteTooLong,
      });
    });
  });

  describe('isMine', () => {
    const doctor = { userId: 'doc', role: ClinicRole.DENTIST };

    it('asignada a mí', () => {
      expect(
        isMine({ assigneeUserId: 'doc', assigneeRole: null }, doctor),
      ).toBe(true);
      expect(
        isMine({ assigneeUserId: 'otra', assigneeRole: null }, doctor),
      ).toBe(false);
    });

    it('asignada a mi rol (sin persona)', () => {
      expect(
        isMine(
          { assigneeUserId: null, assigneeRole: ClinicRole.DENTIST },
          doctor,
        ),
      ).toBe(true);
      expect(
        isMine(
          { assigneeUserId: null, assigneeRole: ClinicRole.RECEPTION },
          doctor,
        ),
      ).toBe(false);
    });
  });

  it('dueState: vencida, hoy, próxima o sin fecha (día de la sede)', () => {
    expect(dueState(null, '2027-02-18')).toBe('none');
    expect(dueState('2027-02-17', '2027-02-18')).toBe('overdue');
    expect(dueState('2027-02-18', '2027-02-18')).toBe('today');
    expect(dueState('2027-02-19', '2027-02-18')).toBe('upcoming');
  });

  it('assertTransition: se cierra una abierta y se reabre una cerrada', () => {
    expect(assertTransition('OPEN', 'DONE')).toEqual({ ok: true });
    expect(assertTransition('DONE', 'OPEN')).toEqual({ ok: true });
    expect(assertTransition('DONE', 'DONE')).toEqual({
      ok: false,
      message: STAFF_TASK_MESSAGES.alreadyDone,
    });
    expect(assertTransition('OPEN', 'OPEN')).toEqual({
      ok: false,
      message: STAFF_TASK_MESSAGES.alreadyOpen,
    });
  });
});
