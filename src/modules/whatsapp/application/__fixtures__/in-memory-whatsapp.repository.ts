import type {
  OutboundMessageStatus,
  OutboundRecipientKind,
} from '@prisma/client';
import type {
  LocationMonthStats,
  LocationWhatsappSettingsView,
  ReplyTarget,
  StatusApplyInput,
  StatusApplyResult,
  StoredWhatsappChannel,
  WhatsappCandidate,
  WhatsappClaimInput,
  WhatsappClaimResult,
  WhatsappOutboundRow,
  WhatsappRepository,
  WhatsappChannelProblem,
  WhatsappMessagePage,
  WhatsappSendContext,
  WhatsappSkipRecordInput,
} from '../../domain/ports/whatsapp-repository.port';
import type { ResponsibleDependent } from '../../domain/whatsapp-responsible';
import {
  MONTHLY_CAP_REASON,
  UNCONFIRMED_SEND_REASON,
} from '../../domain/whatsapp-failure';

export interface StoredOutbound {
  id: string;
  appointmentId: string;
  locationId: string;
  leadHours: number;
  start: Date;
  status: OutboundMessageStatus;
  payload: Buffer | null;
  providerMessageId: string | null;
  confirmationId: string | null;
  attempts: number;
  lastError: string | null;
  recipientHash: string | null;
  recipientKind: OutboundRecipientKind;
  sendingUntil: Date | null;
  createdAt: Date;
}

/** Repositorio en memoria de los specs de WhatsApp (solo lo que usan). */
export class InMemoryWhatsappRepository implements WhatsappRepository {
  readonly outbound: StoredOutbound[] = [];
  readonly inbound = new Set<string>();
  readonly textReplies: { appointmentId: string; text: string }[] = [];
  readonly statusCalls: {
    id: string;
    status: string;
    reason: string | null;
    callbackId: string | null;
  }[] = [];
  /** Paciente de cada cita (para el destino de una respuesta). */
  patientOf = new Map<string, string>();
  context: WhatsappSendContext | null = null;
  tenantsByPhone = new Map<string, string>();
  appSecrets = new Map<string, string>();
  now = new Date();

  private toRow(o: StoredOutbound): WhatsappOutboundRow {
    return {
      id: o.id,
      status: o.status,
      providerMessageId: o.providerMessageId,
      confirmationId: o.confirmationId,
      attempts: o.attempts,
      hasPayload: o.payload !== null,
      sendingUntil: o.sendingUntil,
    };
  }

  private find(id: string): StoredOutbound {
    const row = this.outbound.find((o) => o.id === id);
    if (!row) throw new Error(`outbound ${id} no existe`);
    return row;
  }

  tenantIdsWithChannel(): Promise<string[]> {
    return Promise.resolve([...new Set(this.tenantsByPhone.values())]);
  }

  dueCandidates(): Promise<WhatsappCandidate[]> {
    return Promise.resolve([]);
  }

  loadSendContext(): Promise<WhatsappSendContext | null> {
    return Promise.resolve(this.context);
  }

  findReminderOutbound(
    appointmentId: string,
    leadHours: number,
    start: Date,
  ): Promise<WhatsappOutboundRow | null> {
    const row = this.outbound.find(
      (o) =>
        o.appointmentId === appointmentId &&
        o.leadHours === leadHours &&
        o.start.getTime() === start.getTime(),
    );
    return Promise.resolve(row ? this.toRow(row) : null);
  }

  claim(input: WhatsappClaimInput): Promise<WhatsappClaimResult> {
    // Atómico (sin await por medio), como el índice único de la BD.
    const found = this.outbound.find(
      (o) =>
        o.appointmentId === input.appointmentId &&
        o.leadHours === input.leadHours &&
        o.start.getTime() === input.start.getTime(),
    );
    if (found) {
      return Promise.resolve({ kind: 'EXISTING', row: this.toRow(found) });
    }
    const used = this.outbound.filter(
      (o) =>
        o.locationId === input.locationId &&
        ['PENDING', 'SENDING', 'SENT', 'DELIVERED', 'READ'].includes(
          o.status,
        ) &&
        o.createdAt >= input.monthFrom &&
        o.createdAt < input.monthTo,
    ).length;
    const capped = input.monthlyCap !== null && used >= input.monthlyCap;
    const row: StoredOutbound = {
      id: input.id,
      appointmentId: input.appointmentId,
      locationId: input.locationId,
      leadHours: input.leadHours,
      start: input.start,
      status: capped ? 'CANCELLED' : 'PENDING',
      payload: capped ? null : input.payload,
      providerMessageId: null,
      confirmationId: null,
      attempts: 0,
      lastError: capped ? MONTHLY_CAP_REASON : null,
      recipientHash: input.recipientHash,
      recipientKind: input.recipientKind,
      sendingUntil: null,
      createdAt: this.now,
    };
    this.outbound.push(row);
    return Promise.resolve(
      capped
        ? { kind: 'CAPPED', used }
        : { kind: 'CLAIMED', row: this.toRow(row) },
    );
  }

  async recordSkipped(input: WhatsappSkipRecordInput): Promise<boolean> {
    if (
      await this.findReminderOutbound(
        input.appointmentId,
        input.leadHours,
        input.start,
      )
    ) {
      return false;
    }
    this.outbound.push({
      id: input.id,
      appointmentId: input.appointmentId,
      locationId: input.locationId,
      leadHours: input.leadHours,
      start: input.start,
      status: 'CANCELLED',
      payload: null,
      providerMessageId: null,
      confirmationId: null,
      attempts: 0,
      lastError: input.reason,
      recipientHash: null,
      recipientKind: input.recipientKind,
      sendingUntil: null,
      createdAt: this.now,
    });
    return true;
  }

  attachConfirmation(
    outboundId: string,
    confirmationId: string,
  ): Promise<void> {
    const row = this.find(outboundId);
    row.confirmationId ??= confirmationId;
    return Promise.resolve();
  }

  beginSend(outboundId: string, until: Date): Promise<Buffer | null> {
    const row = this.find(outboundId);
    if (row.status !== 'PENDING' || !row.payload) return Promise.resolve(null);
    Object.assign(row, { status: 'SENDING', sendingUntil: until });
    return Promise.resolve(row.payload);
  }

  markSent(outboundId: string, providerMessageId: string): Promise<void> {
    const row = this.find(outboundId);
    if (row.status === 'SENDING') {
      Object.assign(row, {
        status: 'SENT',
        providerMessageId,
        payload: null,
        sendingUntil: null,
        lastError: null,
        attempts: row.attempts + 1,
      });
    }
    return Promise.resolve();
  }

  releaseSend(outboundId: string, reason: string): Promise<void> {
    const row = this.find(outboundId);
    if (row.status === 'SENDING') {
      Object.assign(row, {
        status: 'PENDING',
        sendingUntil: null,
        lastError: reason,
        attempts: row.attempts + 1,
      });
    }
    return Promise.resolve();
  }

  failSend(outboundId: string, reason: string): Promise<void> {
    const row = this.find(outboundId);
    if (row.status === 'SENDING') {
      Object.assign(row, {
        status: 'FAILED',
        sendingUntil: null,
        payload: null,
        lastError: reason,
        attempts: row.attempts + 1,
      });
    }
    return Promise.resolve();
  }

  expireSending(now: Date): Promise<number> {
    let n = 0;
    for (const row of this.outbound) {
      if (
        row.status === 'SENDING' &&
        row.sendingUntil &&
        row.sendingUntil.getTime() <= now.getTime()
      ) {
        Object.assign(row, {
          status: 'FAILED',
          sendingUntil: null,
          payload: null,
          lastError: UNCONFIRMED_SEND_REASON,
          attempts: row.attempts + 1,
        });
        n += 1;
      }
    }
    return Promise.resolve(n);
  }

  cancelPending(outboundId: string, reason: string): Promise<void> {
    const row = this.find(outboundId);
    if (row.status === 'PENDING') {
      Object.assign(row, {
        status: 'CANCELLED',
        payload: null,
        lastError: reason,
      });
    }
    return Promise.resolve();
  }

  markAttemptFailed(
    outboundId: string,
    reason: string,
    final: boolean,
  ): Promise<void> {
    const row = this.find(outboundId);
    if (row.status === 'PENDING') {
      row.attempts += 1;
      row.lastError = reason;
      if (final) Object.assign(row, { status: 'FAILED', payload: null });
    }
    return Promise.resolve();
  }

  findChannel(): Promise<StoredWhatsappChannel | null> {
    return Promise.resolve(this.context?.channel ?? null);
  }

  saveChannel(): Promise<StoredWhatsappChannel> {
    throw new Error('no usado');
  }

  deleteChannel(): Promise<boolean> {
    throw new Error('no usado');
  }

  listLocationSettings(): Promise<LocationWhatsappSettingsView[]> {
    throw new Error('no usado');
  }

  saveLocationSettings(): Promise<LocationWhatsappSettingsView | null> {
    throw new Error('no usado');
  }

  monthStats(): Promise<LocationMonthStats[]> {
    throw new Error('no usado');
  }

  listMessages(): Promise<WhatsappMessagePage | null> {
    throw new Error('no usado');
  }

  channelProblem(): Promise<WhatsappChannelProblem | null> {
    throw new Error('no usado');
  }

  tenantByPhoneNumberId(phoneNumberId: string): Promise<string | null> {
    return Promise.resolve(this.tenantsByPhone.get(phoneNumberId) ?? null);
  }

  tenantByVerifyTokenHash(_hash: string): Promise<string | null> {
    return Promise.resolve(null);
  }

  appSecretEnc(tenantId: string): Promise<string | null> {
    return Promise.resolve(this.appSecrets.get(tenantId) ?? null);
  }

  applyStatus(input: StatusApplyInput): Promise<StatusApplyResult> {
    this.statusCalls.push({
      id: input.providerMessageId,
      status: input.status,
      reason: input.failureReason,
      callbackId: input.callbackId,
    });
    const row = this.outbound.find(
      (o) => o.providerMessageId === input.providerMessageId,
    );
    if (row) return Promise.resolve('UPDATED');
    const adoptable = this.outbound.find(
      (o) =>
        o.id === input.callbackId &&
        o.providerMessageId === null &&
        (o.status === 'SENDING' ||
          (o.status === 'FAILED' && o.lastError === UNCONFIRMED_SEND_REASON)),
    );
    if (!adoptable) return Promise.resolve('UNKNOWN');
    Object.assign(adoptable, {
      providerMessageId: input.providerMessageId,
      status:
        input.status === 'failed'
          ? 'FAILED'
          : input.status === 'read'
            ? 'READ'
            : input.status === 'delivered'
              ? 'DELIVERED'
              : 'SENT',
      sendingUntil: null,
      payload: null,
      lastError: input.status === 'failed' ? input.failureReason : null,
    });
    return Promise.resolve('ADOPTED');
  }

  claimInbound(providerMessageId: string): Promise<boolean> {
    if (this.inbound.has(providerMessageId)) return Promise.resolve(false);
    this.inbound.add(providerMessageId);
    return Promise.resolve(true);
  }

  releaseInbound(providerMessageId: string): Promise<void> {
    // eslint-disable-next-line no-restricted-syntax -- Set en memoria del doble de test, no un dato de la BD.
    this.inbound.delete(providerMessageId);
    return Promise.resolve();
  }

  findReplyTarget(
    contextId: string | null,
    recipientHash: string,
  ): Promise<ReplyTarget | null> {
    const row =
      (contextId &&
        this.outbound.find((o) => o.providerMessageId === contextId)) ||
      [...this.outbound]
        .reverse()
        .find((o) => o.recipientHash === recipientHash && o.providerMessageId);
    return Promise.resolve(
      row
        ? {
            outboundMessageId: row.id,
            appointmentId: row.appointmentId,
            confirmationId: row.confirmationId,
            patientId: this.patientOf.get(row.appointmentId) ?? null,
            recipientKind: row.recipientKind,
            locationId: row.locationId,
            byContext: row.providerMessageId === contextId,
          }
        : null,
    );
  }

  /** DX-126-ter: dependientes por móvil de responsable (los pone el spec). */
  dependentsByMobile = new Map<string, ResponsibleDependent[]>();

  responsibleDependents(mobileE164: string): Promise<ResponsibleDependent[]> {
    return Promise.resolve(this.dependentsByMobile.get(mobileE164) ?? []);
  }

  resolveTextReply(): Promise<'RESOLVED' | 'NONE' | 'NOT_FOUND'> {
    throw new Error('no usado');
  }

  recordTextReply(appointmentId: string, text: string): Promise<boolean> {
    this.textReplies.push({ appointmentId, text });
    return Promise.resolve(true);
  }
}
