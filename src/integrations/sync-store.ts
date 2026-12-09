/**
 * Durable sync state (service-owned collections):
 *
 *   integration_subscriptions   one row per subscription: provider handle, cursor, window, lease, health
 *   integration_events          normalized calendar changes, one row per (subscription, event, version): the
 *                               delivery record applications read in order; its id makes a duplicate impossible
 */
import { createHash } from 'node:crypto';

import { ConditionalConflictError, type StateFirstDB } from '@feltdb/core';

import { boundedFind } from '../storage/bounded.js';
import type { CalendarEvent } from './sync-contract.js';

export const INTEGRATION_SUBSCRIPTIONS_COLLECTION = 'integration_subscriptions';
export const INTEGRATION_EVENTS_COLLECTION = 'integration_events';

export type SubscriptionState = 'creating' | 'active' | 'renewal_failed' | 'expired' | 'stopped' | 'failed';

export interface IntegrationSubscription {
  readonly id: string;
  readonly tenantId: string;
  readonly applicationId: string;
  readonly connectionId: string;
  readonly provider: string;
  readonly calendarId: string;
  /** The inbound webhook integration whose endpoint receives the provider's notifications. */
  readonly inboundIntegrationId: string;
  readonly address: string;
  readonly state: SubscriptionState;
  /** The provider's subscription (Graph subscription id, Google channel id). */
  readonly externalId?: string;
  readonly resourceId?: string;
  readonly expiresAt?: string;
  /** sha256 of the token the provider echoes (clientState / channel token); the token itself is not stored. */
  readonly clientStateDigest?: string;
  /** The cursor of the last completed round (Google sync token, Graph delta link). Not a credential. */
  readonly cursor?: string;
  readonly window: { readonly start: string; readonly end: string };
  /** The last sequence number given to a recorded event. */
  readonly sequence: number;
  readonly lastSyncAt?: string;
  readonly lastNotificationAt?: string;
  readonly lastRenewalAt?: string;
  readonly renewals: number;
  readonly resyncs: number;
  readonly lastError?: { readonly code: string; readonly at: string };
  readonly createdAt: string;
  /** The person (or principal) who subscribed: background work runs as the service principal on their behalf. */
  readonly createdBy: string;
  readonly authorizedBy: string;
  readonly updatedAt: string;
  readonly syncLeaseUntil?: string;
  readonly syncLeaseHolder?: string;
  /** Increments when the maintenance chain restarts; a job of an older generation stops. */
  readonly maintenanceGeneration: number;
  readonly stoppedAt?: string;
  /** While set and in the future, the inbound endpoint may answer the provider's validation handshake for it. */
  readonly handshakeUntil?: string;
  readonly __version?: number;
}

export type SubscriptionView = Omit<IntegrationSubscription, 'syncLeaseUntil' | 'syncLeaseHolder' | '__version' | 'clientStateDigest'>;

export function subscriptionView(subscription: IntegrationSubscription): SubscriptionView {
  const { syncLeaseUntil: _l, syncLeaseHolder: _h, __version: _v, clientStateDigest: _d, ...view } = subscription;
  return view;
}

export interface RecordedCalendarEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly applicationId: string;
  readonly subscriptionId: string;
  readonly connectionId: string;
  readonly provider: string;
  readonly sequence: number;
  readonly type: 'calendar.event.upserted' | 'calendar.event.removed';
  readonly event: CalendarEvent;
  readonly recordedAt: string;
  /** The sync run that recorded it (evidence: which round, after which notification or reconciliation). */
  readonly syncRunId: string;
}

function isConflict(error: unknown): boolean {
  return error instanceof ConditionalConflictError || (error as { code?: unknown })?.code === 'PRECONDITION_FAILED';
}

export class IntegrationSubscriptionStore {
  constructor(private readonly db: StateFirstDB) {}

  private get collection() {
    return this.db.collection<IntegrationSubscription>(INTEGRATION_SUBSCRIPTIONS_COLLECTION);
  }

  async create(subscription: IntegrationSubscription): Promise<void> {
    await this.db.transaction({ operations: [{ collection: INTEGRATION_SUBSCRIPTIONS_COLLECTION, id: subscription.id, requireAbsent: true, value: { ...subscription } }] });
  }

  async get(tenantId: string, applicationId: string, id: string): Promise<IntegrationSubscription | null> {
    const row = await this.collection.get(id);
    return row && row.tenantId === tenantId && row.applicationId === applicationId ? row : null;
  }

  /** Any tenant's: for routing an inbound notification, whose tenant is then checked against the integration's. */
  async findByExternalId(provider: string, externalId: string): Promise<IntegrationSubscription[]> {
    return boundedFind<IntegrationSubscription>(this.db, INTEGRATION_SUBSCRIPTIONS_COLLECTION, { provider, externalId }, 10);
  }

  async list(tenantId: string, applicationId: string, filter: { readonly connectionId?: string; readonly inboundIntegrationId?: string; readonly state?: SubscriptionState } = {}): Promise<IntegrationSubscription[]> {
    const where: Record<string, unknown> = { tenantId, applicationId, ...filter };
    const rows = await boundedFind<IntegrationSubscription>(this.db, INTEGRATION_SUBSCRIPTIONS_COLLECTION, where, 1000);
    return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async update(subscription: IntegrationSubscription, changes: Partial<IntegrationSubscription>): Promise<IntegrationSubscription | null> {
    const result = await this.collection.updateIfVersion(subscription.id, subscription.__version ?? 1, changes);
    return result.updated && result.item ? result.item : null;
  }
}

export class IntegrationEventStore {
  constructor(private readonly db: StateFirstDB) {}

  /** The record id: one per (subscription, event, version). Recording the same state twice is impossible. */
  static idFor(subscriptionId: string, externalId: string, version: string): string {
    return `evt_${createHash('sha256').update(`${subscriptionId}\u0000${externalId}\u0000${version}`).digest('hex').slice(0, 40)}`;
  }

  /** Records it, or answers false when this (subscription, event, version) was already recorded. */
  async record(event: RecordedCalendarEvent): Promise<boolean> {
    try {
      await this.db.transaction({ operations: [{ collection: INTEGRATION_EVENTS_COLLECTION, id: event.id, requireAbsent: true, value: { ...event } }] });
      return true;
    } catch (error) {
      if (isConflict(error)) return false;
      throw error;
    }
  }

  /** A subscription's events after `afterSequence`, in sequence order. */
  async list(tenantId: string, applicationId: string, subscriptionId: string, afterSequence = 0, limit = 100): Promise<RecordedCalendarEvent[]> {
    const rows = await boundedFind<RecordedCalendarEvent>(this.db, INTEGRATION_EVENTS_COLLECTION, { tenantId, applicationId, subscriptionId }, 10_000);
    return rows.filter((row) => row.sequence > afterSequence).sort((a, b) => a.sequence - b.sequence).slice(0, Math.min(Math.max(limit, 1), 500));
  }
}
