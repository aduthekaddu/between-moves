import type { Clock } from '../shared/clock';

declare const nudgeDeliveryGateBrand: unique symbol;

export const OUTBOX_MAX_ATTEMPTS = 8;

/** A retained delivery that must be parked instead of retried. */
export class PermanentOutboxError extends Error {
  override readonly name = 'PermanentOutboxError';
}

/** A retryable delivery failure whose message is safe to retain for operations. */
export class RetriableOutboxError extends Error {
  override readonly name = 'RetriableOutboxError';
}

export interface NewOutboxEvent {
  readonly id: string;
  readonly topic: string;
  readonly aggregateId: string;
  readonly sequence: bigint;
  readonly houseId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly availableAt: Date;
  readonly occurredAt: Date;
}

export interface ClaimedOutboxEvent extends NewOutboxEvent {
  /** Incremented atomically when the lease is claimed. */
  readonly attempts: number;
}

export interface ClaimOutboxBatch {
  readonly now: Date;
  readonly leaseUntil: Date;
  readonly limit: number;
  readonly maxAttempts: number;
}

/** DR-DELIV-01 persistence port for lease-based at-least-once dispatch. */
export interface OutboxRepository {
  claimBatch(request: ClaimOutboxBatch): Promise<readonly ClaimedOutboxEvent[]>;
  /** A settlement returns false when the claim no longer matches the pending row. */
  markSent(event: ClaimedOutboxEvent, sentAt: Date): Promise<boolean>;
  releaseForRetry(event: ClaimedOutboxEvent, availableAt: Date, error: string): Promise<boolean>;
  markFailed(event: ClaimedOutboxEvent, failedAt: Date, error: string): Promise<boolean>;
  oldestUnsentCreatedAt(): Promise<Date | null>;
}

export type OutboxConsumeResult = 'processed' | 'duplicate';

/** Every concrete consumer must deduplicate the outbox event ID. */
export interface OutboxConsumer {
  consume(event: ClaimedOutboxEvent): Promise<OutboxConsumeResult>;
}

export type RealtimePublishResult = 'published' | 'duplicate';

export interface RealtimePublishMessage {
  readonly eventId: string;
  readonly channel: string;
  readonly topic: string;
  readonly houseId: string;
  readonly aggregateId: string;
  readonly sequence: bigint;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
}

/** Hosted realtime publish port; implementations must be idempotent on eventId. */
export interface RealtimePublisher {
  publish(message: RealtimePublishMessage): Promise<RealtimePublishResult>;
}

/** Everything a channel ID is derived from; a row read back needs no lease to resolve one. */
export type RealtimeChannelSubject = Pick<
  NewOutboxEvent,
  'topic' | 'aggregateId' | 'houseId' | 'payload'
>;

export interface RealtimeChannelResolver {
  channelFor(event: RealtimeChannelSubject): string | null;
}

export interface RealtimePublishMetrics {
  observeRealtimePublishDelay(milliseconds: number): void;
}

export interface OutboxMetrics {
  setOutboxAgeSeconds(ageSeconds: number): void;
  incrementOutboxRetry(): void;
}

export type EmailSendOutcome = 'success' | 'failure';

export interface EmailMetrics {
  incrementEmailSend(outcome: EmailSendOutcome): void;
}

export const INVITATION_EMAIL_TOPIC = 'house.invitation-email.requested';

export interface InvitationEmail {
  readonly email: string;
  readonly invitationUrl: string;
}

export interface InvitationEmailDeliveryCodec {
  seal(message: InvitationEmail): Promise<string>;
  open(sealed: string): Promise<InvitationEmail>;
}

export type InvitationEmailSendResult = 'sent' | 'duplicate';

export interface InvitationEmailSender {
  sendInvitation(
    message: InvitationEmail,
    options: { readonly idempotencyKey: string },
  ): Promise<InvitationEmailSendResult>;
}

export interface InvitationEmailDeliveryGate {
  withDeliverableInvitation(
    invitationId: string,
    send: () => Promise<InvitationEmailSendResult>,
  ): Promise<InvitationEmailSendResult | null>;
}

export type ResendDeliveryEventType =
  | 'email.bounced'
  | 'email.clicked'
  | 'email.complained'
  | 'email.delivered'
  | 'email.delivery_delayed'
  | 'email.failed'
  | 'email.opened'
  | 'email.scheduled'
  | 'email.sent'
  | 'email.suppressed';

export interface ResendDeliveryEvent {
  readonly id: string;
  readonly type: ResendDeliveryEventType;
  readonly occurredAt: Date;
  readonly emailId: string;
}

export type EmailDeliveryEventRecordResult = 'processed' | 'duplicate';

/** Durable provider-event ledger for idempotent Resend webhooks. */
export interface EmailDeliveryEventRepository {
  record(event: ResendDeliveryEvent, receivedAt: Date): Promise<EmailDeliveryEventRecordResult>;
}

export interface DeliveryPorts {
  readonly clock: Clock;
  readonly repository: OutboxRepository;
  readonly consumer: OutboxConsumer;
  readonly metrics: OutboxMetrics;
}

export const NUDGE_DUE_TOPIC = 'nudge.due';

export type NudgeStage = 'advance' | 'overdue';

export interface DueNudge {
  readonly gameId: string;
  readonly houseId: string;
  readonly ply: number;
  readonly recipientMembershipId: string;
  readonly stage: NudgeStage;
  readonly moveDueAt: Date;
}

export interface FindDueNudges {
  readonly now: Date;
  readonly advanceCutoff: Date;
  readonly limit: number;
}

export type NudgeOutboxEvent = Omit<NewOutboxEvent, 'sequence'>;

/** [DR-CORR-04] Natural-key-safe persistence for scheduled Nudges. */
export interface NudgeRepository {
  findDue(request: FindDueNudges): Promise<readonly DueNudge[]>;
  enqueue(nudge: DueNudge, event: NudgeOutboxEvent): Promise<boolean>;
}

export interface NudgeEmail {
  readonly email: string;
  readonly houseId: string;
  readonly houseName: string;
  readonly gameId: string;
  readonly ply: number;
  readonly stage: NudgeStage;
  /** The other player, named the way the House shows them. */
  readonly opponentName: string;
  /** The Move that put the reader on move, in SAN; null before the first Move. */
  readonly lastMoveSan: string | null;
  readonly moveDueAt: Date | null;
}

/** A Nudge email that passed the delivery gate. Only a `NudgeDeliveryGate` issues one. */
export interface VerifiedNudgeDelivery extends NudgeEmail {
  readonly [nudgeDeliveryGateBrand]: true;
}

/** Reads current state at `now` and returns the email only while the Nudge is still due. */
export interface NudgeDeliveryGate {
  pass(event: ClaimedOutboxEvent, now: Date): Promise<VerifiedNudgeDelivery | null>;
}

export type NudgeEmailSendResult = 'sent' | 'duplicate';

export interface NudgeEmailSender {
  sendNudge(
    delivery: VerifiedNudgeDelivery,
    options: { readonly idempotencyKey: string },
  ): Promise<NudgeEmailSendResult>;
}

export type NudgeEnqueueOutcome = 'enqueued' | 'duplicate';
export type NudgeSendOutcome = 'success' | 'failure' | 'duplicate' | 'skipped';

export interface NudgeMetrics {
  incrementNudgeEnqueue(stage: NudgeStage, outcome: NudgeEnqueueOutcome): void;
  incrementNudgeSend(stage: NudgeStage, outcome: NudgeSendOutcome): void;
}
