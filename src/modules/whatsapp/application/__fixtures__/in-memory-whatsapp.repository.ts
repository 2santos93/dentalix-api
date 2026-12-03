import type { OutboundMessageStatus } from '@prisma/client';
import type {
  LocationMonthStats,
  LocationWhatsappSettingsView,
  ReplyTarget,
  StatusApplyResult,
  StoredWhatsappChannel,
  WhatsappCandidate,
  WhatsappClaimInput,
  WhatsappClaimResult,
  WhatsappOutboundRow,
  WhatsappRepository,
  WhatsappSendContext,
} from '../../domain/ports/whatsapp-repository.port';
import { MONTHLY_CAP_REASON } from '../../domain/whatsapp-failure';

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
  recipientHash: string;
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
  }[] = [];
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

  async claim(input: WhatsappClaimInput): Promise<WhatsappClaimResult> {
    const existing = await this.findReminderOutbound(
      input.appointmentId,
      input.leadHours,
      input.start,
    );
    if (existing) return { kind: 'EXISTING', row: existing };
    const used = this.outbound.filter(
      (o) =>
        o.locationId === input.locationId &&
        ['PENDING', 'SENT', 'DELIVERED', 'READ'].includes(o.status) &&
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
      createdAt: this.now,
    };
    this.outbound.push(row);
    return capped
      ? { kind: 'CAPPED', used }
      : { kind: 'CLAIMED', row: this.toRow(row) };
  }

  loadPayload(outboundId: string): Promise<Buffer | null> {
    const row = this.find(outboundId);
    return Promise.resolve(row.status === 'PENDING' ? row.payload : null);
  }

  attachConfirmation(
    outboundId: string,
    confirmationId: string,
  ): Promise<void> {
    const row = this.find(outboundId);
    row.confirmationId ??= confirmationId;
    return Promise.resolve();
  }

  markSent(outboundId: string, providerMessageId: string): Promise<void> {
    const row = this.find(outboundId);
    if (row.status === 'PENDING') {
      Object.assign(row, {
        status: 'SENT',
        providerMessageId,
        payload: null,
        attempts: row.attempts + 1,
      });
    }
    return Promise.resolve();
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

  tenantByPhoneNumberId(phoneNumberId: string): Promise<string | null> {
    return Promise.resolve(this.tenantsByPhone.get(phoneNumberId) ?? null);
  }

  tenantByVerifyTokenHash(_hash: string): Promise<string | null> {
    return Promise.resolve(null);
  }

  appSecretEnc(tenantId: string): Promise<string | null> {
    return Promise.resolve(this.appSecrets.get(tenantId) ?? null);
  }

  applyStatus(
    providerMessageId: string,
    status: string,
    _at: Date,
    reason: string | null,
  ): Promise<StatusApplyResult> {
    const row = this.outbound.find(
      (o) => o.providerMessageId === providerMessageId,
    );
    this.statusCalls.push({ id: providerMessageId, status, reason });
    if (!row) return Promise.resolve('UNKNOWN');
    return Promise.resolve('UPDATED');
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
          }
        : null,
    );
  }

  recordTextReply(appointmentId: string, text: string): Promise<boolean> {
    this.textReplies.push({ appointmentId, text });
    return Promise.resolve(true);
  }
}
