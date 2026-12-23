import type { ContactChannel } from '@prisma/client';
import {
  addCivilDays,
  civilDateIn,
  civilDaysInclusive,
  zonedWallTime,
} from '../../../shared/time/civil-day';
import type { RecallNoticeSettingsValues } from './recall-notice-settings';
import { addCivilMonths } from './recall-rules';

/**
 * DX-391 · La secuencia de avisos automáticos de UN vencimiento. Todo puro;
 * los días son los de la zona de la sede del paciente.
 *
 * Etapas, estables aunque cambien los ajustes:
 *   0      aviso previo (`daysBefore` días antes; 0 = no hay)
 *   1      el día del vencimiento
 *   k ≥ 2  vencimiento + (k − 1) · `repeatEveryDays`
 *
 * Un vencimiento nuevo empieza otra secuencia: lo registrado se guarda por
 * (recall, vencimiento, etapa).
 */

/**
 * Una etapa vencida hace más de estos días ya no sale: activar los avisos en
 * una sede con años de vencidos no los manda todos el mismo día; cada uno
 * entra cuando le toca su etapa siguiente.
 */
export const NOTICE_TOO_LATE_AFTER_DAYS = 7;

/**
 * El texto no nombra el tipo de control (nada clínico): dos avisos seguidos
 * de dos recalls del mismo paciente se leerían como un error. El segundo se
 * omite (RECENT_NOTICE) si el otro salió hace menos de estos días.
 */
export const NOTICE_MIN_GAP_DAYS = 7;

export type RecallNoticeSkipReason =
  | 'OPTED_OUT'
  | 'CHANNEL_NONE'
  | 'NO_CONSENT'
  | 'NO_EMAIL'
  | 'NO_PHONE'
  | 'NO_LINK_HOST'
  | 'RECENT_NOTICE';

export interface RecordedNotice {
  stage: number;
  /** MANUAL: tarea `wa.me` para recepción; gasta tope como un envío. */
  status: 'SENT' | 'MANUAL' | 'SKIPPED';
}

export interface RecallNoticeFacts {
  dueAt: string;
  active: boolean;
  /** Pausa clínica: no sale hasta ese día (exclusivo). */
  disabledUntil: string | null;
  /** «Rechaza» vigente: no sale hasta ese día (exclusivo). */
  skipUntil: string | null;
  /** Archivado; así se marca también a quien ha fallecido. */
  patientArchived: boolean;
  /** Tiene una cita futura viva del tipo de cita del recall. */
  hasUpcomingAppointment: boolean;
  recorded: readonly RecordedNotice[];
  /** Último aviso (enviado o tarea) de OTRO recall o vencimiento suyo. */
  otherNoticeAt: Date | null;
}

export interface RecallNoticeContact {
  contactChannel: ContactChannel;
  reminderOptOutAt: Date | null;
  consentRevoked: boolean;
}

/** El día de una etapa; `null` si los ajustes no la tienen. */
export function noticeStageDay(
  dueAt: string,
  stage: number,
  settings: Pick<RecallNoticeSettingsValues, 'daysBefore' | 'repeatEveryDays'>,
): string | null {
  if (stage === 0) {
    return settings.daysBefore > 0
      ? addCivilDays(dueAt, -settings.daysBefore)
      : null;
  }
  return addCivilDays(dueAt, (stage - 1) * settings.repeatEveryDays);
}

/** ¿Está la hora dentro de la franja [desde, hasta) de la sede? */
export function withinNoticeWindow(
  settings: Pick<RecallNoticeSettingsValues, 'sendFromHour' | 'sendUntilHour'>,
  timeZone: string,
  now: Date,
): boolean {
  const today = civilDateIn(now, timeZone);
  const at = (hour: number) =>
    zonedWallTime(today, hour * 60, timeZone).getTime();
  return (
    now.getTime() >= at(settings.sendFromHour) &&
    now.getTime() < at(settings.sendUntilHour)
  );
}

/** La última etapa con día ya llegado y dentro del tope de meses, o `null`. */
function latestStage(
  dueAt: string,
  settings: RecallNoticeSettingsValues,
  today: string,
): number | null {
  if (today > addCivilMonths(dueAt, settings.maxMonthsOverdue)) return null;
  if (today >= dueAt) {
    const overdue = civilDaysInclusive(dueAt, today) - 1;
    return 1 + Math.floor(overdue / settings.repeatEveryDays);
  }
  const previous = noticeStageDay(dueAt, 0, settings);
  return previous !== null && today >= previous ? 0 : null;
}

export type RecallNoticeStop =
  'INACTIVE' | 'PAUSED' | 'DECLINED' | 'ARCHIVED' | 'BOOKED';

/**
 * Por qué la secuencia está detenida, o `null`. No se registra nada: son
 * estados que se leen en cada pasada, y si dejan de darse (se canceló la
 * cita) la secuencia sigue en su etapa siguiente.
 */
export function noticeStop(
  facts: RecallNoticeFacts,
  today: string,
): RecallNoticeStop | null {
  if (facts.patientArchived) return 'ARCHIVED';
  if (!facts.active) return 'INACTIVE';
  if (facts.disabledUntil !== null && today < facts.disabledUntil) {
    return 'PAUSED';
  }
  if (facts.skipUntil !== null && today < facts.skipUntil) return 'DECLINED';
  if (facts.hasUpcomingAppointment) return 'BOOKED';
  return null;
}

export type RecallNoticeDecision =
  | {
      kind: 'NOOP';
      why:
        | RecallNoticeStop
        | 'DISABLED'
        | 'OUTSIDE_WINDOW'
        | 'NOTHING_DUE'
        | 'TOO_LATE'
        | 'CAP_REACHED';
    }
  | { kind: 'SKIP'; stage: number; reason: RecallNoticeSkipReason }
  | { kind: 'SEND'; stage: number }
  | { kind: 'MANUAL'; stage: number };

/**
 * Qué toca en esta pasada: como mucho un aviso, el de la última etapa
 * llegada (las anteriores ya no salen). El email o el teléfono y el host los
 * resuelve quien llama (NO_EMAIL, NO_PHONE, NO_LINK_HOST).
 */
export function decideRecallNotice(input: {
  now: Date;
  timeZone: string;
  settings: RecallNoticeSettingsValues | null;
  facts: RecallNoticeFacts;
  contact: RecallNoticeContact;
}): RecallNoticeDecision {
  const { now, timeZone, settings, facts, contact } = input;
  if (!settings?.enabled) return { kind: 'NOOP', why: 'DISABLED' };
  if (!withinNoticeWindow(settings, timeZone, now)) {
    return { kind: 'NOOP', why: 'OUTSIDE_WINDOW' };
  }
  const today = civilDateIn(now, timeZone);
  const stop = noticeStop(facts, today);
  if (stop) return { kind: 'NOOP', why: stop };

  const spent = facts.recorded.filter((r) => r.status !== 'SKIPPED').length;
  if (spent >= settings.maxNotices) return { kind: 'NOOP', why: 'CAP_REACHED' };

  const stage = latestStage(facts.dueAt, settings, today);
  if (stage === null || facts.recorded.some((r) => r.stage >= stage)) {
    return { kind: 'NOOP', why: 'NOTHING_DUE' };
  }
  const day = noticeStageDay(facts.dueAt, stage, settings) ?? facts.dueAt;
  if (civilDaysInclusive(day, today) - 1 > NOTICE_TOO_LATE_AFTER_DAYS) {
    return { kind: 'NOOP', why: 'TOO_LATE' };
  }
  const skip = (reason: RecallNoticeSkipReason): RecallNoticeDecision => ({
    kind: 'SKIP',
    stage,
    reason,
  });
  if (contact.reminderOptOutAt) return skip('OPTED_OUT');
  if (contact.consentRevoked) return skip('NO_CONSENT');
  if (contact.contactChannel === 'NONE') return skip('CHANNEL_NONE');
  if (
    facts.otherNoticeAt &&
    civilDaysInclusive(civilDateIn(facts.otherNoticeAt, timeZone), today) - 1 <
      NOTICE_MIN_GAP_DAYS
  ) {
    return skip('RECENT_NOTICE');
  }
  return {
    kind: contact.contactChannel === 'WHATSAPP' ? 'MANUAL' : 'SEND',
    stage,
  };
}
