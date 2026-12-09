/**
 * The calendar sync engine: subscriptions with renewal, notification routing, change rounds with cursor recovery,
 * reconciliation, and normalized event delivery. Provider-independent: each provider's mechanics come from its
 * `CalendarSyncAdapter` (sync-contract.ts), and every provider call goes through the integration host's `call`, so
 * the gateway, AuthBoundry, custody, egress and evidence apply exactly as to an application's own call.
 *
 * Delivery guarantee: at least once, never the same state twice. Notifications are hints and may be lost, duplicated
 * or reordered; changes are read from the provider with a cursor, and each (subscription, event, version) is recorded
 * once (its record id is derived from them). Within one subscription, recorded events keep the order the provider
 * answered them in (one sync run at a time per subscription, under a lease). Across subscriptions there is no order.
 *
 * Background work (sync after a notification, renewal, reconciliation) runs as system jobs, as the application's
 * service principal on behalf of the person who subscribed (`enqueuedBy`), and is authorized by AuthBoundry per call.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import type { StateFirstDB } from '@feltdb/core';

import { isCredentialRef, type CredentialRef } from '../authority/credentials.js';
import { ServiceAuthorityError } from '../authority/errors.js';
import type { ServiceGateway } from '../authority/gateway.js';
import { requireVerifiedPrincipal, resolveTenant, type VerifiedPrincipal } from '../authority/principal.js';
import type { EffectTools } from '../authority/gateway.js';
import { systemJobs, type JobService } from '../jobs/service.js';
import type { Job } from '../jobs/models.js';
import { signingSecretValues } from '../webhooks/secrets.js';
import type { InboundWebhookHandlerInput, WebhookService } from '../webhooks/service.js';
import type { WebhookIntegration } from '../webhooks/models.js';
import { isUsable } from './lifecycle.js';
import type { IntegrationConnection, SyncOptions } from './models.js';
import type { RegisteredProvider } from './registry.js';
import { CALENDAR_EVENT_SCHEMA_ID, calendarEventDraftSchema, type CalendarEvent, type CalendarSyncAdapter, type SubscribeRequest, type SubscriptionHandle } from './sync-contract.js';
import {
  IntegrationEventStore,
  IntegrationSubscriptionStore,
  subscriptionView,
  type IntegrationSubscription,
  type RecordedCalendarEvent,
  type SubscriptionView,
} from './sync-store.js';

export const SYNC_JOB = 'appport.integrations.sync';
export const MAINTAIN_JOB = 'appport.integrations.maintain';

const DEFAULTS = { reconcileIntervalMs: 6 * 3_600_000, renewFraction: 0.2, maxPagesPerRun: 50, syncLeaseMs: 120_000, handshakeWindowMs: 120_000 };
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;
const MIN_MAINTAIN_DELAY_MS = 60_000;

/** What the sync engine needs from the integration host. */
export interface SyncHost {
  readonly db: StateFirstDB;
  readonly now: () => Date;
  readonly gateway: () => ServiceGateway;
  readonly provider: (id: string) => RegisteredProvider | undefined;
  readonly connection: (tenantId: string, id: string) => Promise<IntegrationConnection | null>;
  readonly assertOwnerUse: (connection: IntegrationConnection, principal: VerifiedPrincipal) => void;
  readonly call: (capability: string, input: { tenantId: string; connectionId: string; input: unknown; idempotencyKey?: string }, principal: VerifiedPrincipal) => Promise<unknown>;
}

export interface CreateSubscriptionInput {
  readonly tenantId?: string;
  readonly connectionId: string;
  readonly calendarId: string;
  /** The inbound webhook integration (provider = the connection's) that receives the notifications. */
  readonly inboundIntegrationId: string;
  /** The public https URL of that integration's inbound endpoint. */
  readonly address: string;
  /** The window of events kept in sync (Graph's calendarView delta needs one). Default: 30 days back, 365 ahead. */
  readonly window?: { readonly start: string; readonly end: string };
  /** Shorter than the provider's maximum, if wanted. */
  readonly ttlSeconds?: number;
}

export interface SyncRunResult {
  readonly runId: string;
  readonly subscriptionId: string;
  readonly reason: string;
  readonly pages: number;
  readonly recorded: number;
  readonly duplicates: number;
  readonly resynced: boolean;
  readonly complete: boolean;
  readonly skipped?: 'in_progress' | 'not_active';
}

export type CalendarEventListener = (event: RecordedCalendarEvent) => void | Promise<void>;

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function sameDigest(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

function invalid(message: string): ServiceAuthorityError {
  return new ServiceAuthorityError('INVALID_REQUEST', message);
}

function providerCode(error: unknown): string | undefined {
  const fields = (error as { providerError?: Record<string, unknown> } | undefined)?.providerError;
  return typeof fields?.code === 'string' ? fields.code : undefined;
}

function errorCode(error: unknown): string {
  return providerCode(error) ?? (error as { details?: { reason?: unknown } })?.details?.reason as string ?? (error as { code?: string })?.code ?? 'error';
}

export class IntegrationSync {
  readonly subscriptions: IntegrationSubscriptionStore;
  readonly events: IntegrationEventStore;
  private webhooks?: WebhookService;
  private jobs?: JobService;
  private readonly listeners = new Set<CalendarEventListener>();
  private readonly options: Required<SyncOptions>;

  constructor(private readonly host: SyncHost, options: SyncOptions = {}) {
    this.subscriptions = new IntegrationSubscriptionStore(host.db);
    this.events = new IntegrationEventStore(host.db);
    this.options = { ...DEFAULTS, ...options };
  }

  // ── Wiring ───────────────────────────────────────────────────────────────────────────────────

  attachWebhooks(webhooks: WebhookService, providers: Iterable<RegisteredProvider>): void {
    this.webhooks = webhooks;
    for (const provider of providers) {
      if (provider.registration.sync) webhooks.reserveInboundHandler(provider.id, (input) => this.onInbound(input));
    }
  }

  attachJobs(jobs: JobService): void {
    this.jobs = jobs;
    const queue = systemJobs(jobs);
    queue.register(SYNC_JOB, (job) => this.runSyncJob(job));
    queue.register(MAINTAIN_JOB, (job) => this.runMaintainJob(job));
  }

  /** In-process listener for newly recorded events (after they are durable). Best effort: `integrations.events.read` is the record. */
  onCalendarEvent(listener: CalendarEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ── Management operations ────────────────────────────────────────────────────────────────────

  async create(input: CreateSubscriptionInput, caller: VerifiedPrincipal): Promise<SubscriptionView> {
    const principal = requireVerifiedPrincipal(caller);
    if (!input || typeof input !== 'object') throw invalid('integrations.subscriptions.create input must be an object');
    const tenantId = resolveTenant(input, principal);
    const connection = await this.requireConnection(tenantId, input.connectionId);
    const { provider, adapter } = this.adapterFor(connection.provider);
    this.host.assertOwnerUse(connection, principal);
    if (!isUsable(connection.state)) throw new ServiceAuthorityError('DENIED', `Connection ${connection.id} is ${connection.state}`, { reason: `connection_${connection.state}` });
    if (typeof input.calendarId !== 'string' || !input.calendarId || input.calendarId.length > 1024) throw invalid('calendarId is required');
    const integration = await this.requireInbound(tenantId, input.inboundIntegrationId, provider.id);
    const address = httpsAddress(input.address);
    const window = syncWindow(input.window, this.host.now());
    const ttlSeconds = Math.min(adapter.maxSubscriptionSeconds, input.ttlSeconds ?? adapter.maxSubscriptionSeconds);
    if (!(ttlSeconds >= 60)) throw invalid('ttlSeconds must be at least 60');
    const id = `sub_${randomUUID()}`;
    const now = this.host.now().toISOString();
    const resource = this.resource({ tenantId, id, provider: provider.id, connection, calendarId: input.calendarId, inboundIntegrationId: integration.id }, integration.signingCredentialRef);
    return this.host.gateway().execute('integrations.subscriptions.create', principal, resource, { service: 'integrations', provider: provider.id, credentialRef: integration.signingCredentialRef },
      async (context, tools) => {
        const record: IntegrationSubscription = {
          id, tenantId, applicationId: this.application, connectionId: connection.id, provider: provider.id, calendarId: input.calendarId,
          inboundIntegrationId: integration.id, address, state: 'creating', window, sequence: 0, renewals: 0, resyncs: 0,
          createdAt: now, createdBy: connection.personId ?? principal.principalId, authorizedBy: context.authorization.decisionId, updatedAt: now,
          maintenanceGeneration: 1, handshakeUntil: this.handshakeUntil(),
        };
        await this.subscriptions.create(record);
        let current: IntegrationSubscription = (await this.subscriptions.get(tenantId, this.application, id))!;
        try {
          const request = (sign: (message: string) => string): SubscribeRequest => ({ calendarId: input.calendarId, address, ttlSeconds, expiresAt: this.expiry(ttlSeconds), key: `subscribe:${id}`, sign, nonce: randomBytes(16).toString('base64url') });
          const { spec, handle } = await this.subscribeAtProvider(tools, integration.signingCredentialRef, adapter, request, connection, principal, tenantId);
          current = (await this.subscriptions.update(current, { state: 'active', externalId: handle.externalId, ...(handle.resourceId ? { resourceId: handle.resourceId } : {}), expiresAt: handle.expiresAt, clientStateDigest: digest(spec.clientState), handshakeUntil: undefined, updatedAt: this.host.now().toISOString() })) ?? current;
        } catch (error) {
          await this.subscriptions.update(current, { state: 'failed', lastError: { code: errorCode(error), at: this.host.now().toISOString() }, handshakeUntil: undefined, updatedAt: this.host.now().toISOString() });
          throw error;
        }
        await this.enqueue(SYNC_JOB, current, { reason: 'initial' });
        await this.scheduleMaintenance(current);
        return subscriptionView(current);
      });
  }

  async read(input: { readonly tenantId?: string; readonly subscriptionId?: string; readonly connectionId?: string }, caller: VerifiedPrincipal): Promise<SubscriptionView | SubscriptionView[]> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    if (typeof input?.subscriptionId === 'string') {
      const subscription = await this.requireSubscription(tenantId, input.subscriptionId);
      const connection = await this.host.connection(tenantId, subscription.connectionId);
      if (connection) this.host.assertOwnerUse(connection, principal);
      return this.host.gateway().execute('integrations.subscriptions.read', principal, this.resource(subscription), { service: 'integrations', provider: subscription.provider },
        async () => subscriptionView((await this.subscriptions.get(tenantId, this.application, subscription.id))!));
    }
    const filter = typeof input?.connectionId === 'string' ? { connectionId: input.connectionId } : {};
    return this.host.gateway().execute('integrations.subscriptions.read', principal, { type: 'integration_subscription', tenantId, attributes: { connection: typeof input?.connectionId === 'string' ? input.connectionId : '*' } }, { service: 'integrations' },
      async () => (await this.subscriptions.list(tenantId, this.application, filter))
        .filter((subscription) => subscription.createdBy === principal.principalId || principal.verifiedBy === 'service')
        .map(subscriptionView));
  }

  /** Stops a subscription: unsubscribed at the provider (best effort), then no more sync or renewal. */
  async delete(input: { readonly tenantId?: string; readonly subscriptionId: string }, caller: VerifiedPrincipal): Promise<SubscriptionView> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    const subscription = await this.requireSubscription(tenantId, input?.subscriptionId);
    const connection = await this.requireConnection(tenantId, subscription.connectionId);
    this.host.assertOwnerUse(connection, principal);
    return this.host.gateway().execute('integrations.subscriptions.delete', principal, this.resource(subscription), { service: 'integrations', provider: subscription.provider },
      async () => subscriptionView(await this.stop(subscription, principal, 'deleted')));
  }

  /** Stops every subscription of a connection (on revocation), as `principal`. Never throws. */
  async stopForConnection(connection: IntegrationConnection, principal: VerifiedPrincipal): Promise<number> {
    let stopped = 0;
    for (const subscription of await this.subscriptions.list(connection.tenantId, connection.applicationId, { connectionId: connection.id })) {
      if (subscription.state === 'stopped') continue;
      try {
        await this.stop(subscription, principal, 'connection_revoked');
        stopped += 1;
      } catch {
        // Stopping locally is what matters: no sync or renewal runs for it again.
      }
    }
    return stopped;
  }

  /** A subscription's recorded events after `after` (a sequence number), in order. */
  async readEvents(input: { readonly tenantId?: string; readonly subscriptionId: string; readonly after?: number; readonly limit?: number }, caller: VerifiedPrincipal): Promise<{ events: RecordedCalendarEvent[]; next: number }> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    const subscription = await this.requireSubscription(tenantId, input?.subscriptionId);
    const connection = await this.host.connection(tenantId, subscription.connectionId);
    if (connection) this.host.assertOwnerUse(connection, principal);
    else if (subscription.createdBy !== principal.principalId) throw new ServiceAuthorityError('DENIED', 'A person\'s calendar events are read only on that person\'s behalf', { reason: 'subscription_owner_mismatch' });
    const after = Number.isInteger(input.after) && input.after! >= 0 ? input.after! : 0;
    return this.host.gateway().execute('integrations.events.read', principal, this.resource(subscription), { service: 'integrations', provider: subscription.provider },
      async () => {
        const events = await this.events.list(tenantId, this.application, subscription.id, after, typeof input.limit === 'number' ? input.limit : 100);
        return { events, next: events.length ? events[events.length - 1]!.sequence : after };
      });
  }

  /** `integrations.sync.run`: reconcile now, as the caller (the subscription's person). */
  async runNow(input: { readonly tenantId?: string; readonly subscriptionId: string }, caller: VerifiedPrincipal): Promise<SyncRunResult> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    const subscription = await this.requireSubscription(tenantId, input?.subscriptionId);
    const connection = await this.requireConnection(tenantId, subscription.connectionId);
    this.host.assertOwnerUse(connection, principal);
    return this.sync(subscription, 'manual', principal);
  }

  // ── Inbound notifications and handshakes ─────────────────────────────────────────────────────

  /**
   * A provider's validation handshake on an inbound endpoint (Graph: `?validationToken=`). Answered only for an
   * integration that has a subscription being created right now, so the endpoint is not a general echo service.
   */
  async handshake(input: { readonly integrationId: string; readonly query: URLSearchParams }): Promise<{ status: number; contentType: string; body: string } | null> {
    const integration = this.webhooks ? await this.webhooks.inboundIntegration(input.integrationId) : null;
    if (!integration || integration.disabledAt) return null;
    const adapter = this.host.provider(integration.provider)?.registration.sync;
    const answer = adapter?.handshake?.(input.query) ?? null;
    if (!answer) return null;
    const now = this.host.now().getTime();
    const pending = (await this.subscriptions.list(integration.tenantId, integration.applicationId, { inboundIntegrationId: integration.id }))
      .some((subscription) => subscription.handshakeUntil !== undefined && Date.parse(subscription.handshakeUntil) > now);
    return pending ? answer : null;
  }

  /** The inbound handler for providers with a sync adapter: routes each notification to its subscription. */
  private async onInbound({ event }: InboundWebhookHandlerInput): Promise<unknown> {
    const integration = await this.webhooks!.inboundIntegration(event.integrationId);
    const provider = this.host.provider(event.provider);
    const adapter = provider?.registration.sync;
    if (!integration || !adapter) return { routed: 0, ignored: 0 };
    const items = adapter.notifications({ id: event.providerEventId ?? event.eventId, type: event.type ?? '', payload: event.payload });
    let routed = 0;
    const ignored: string[] = [];
    for (const item of items) {
      const subscription = (await this.subscriptions.findByExternalId(provider!.id, item.externalId))
        .find((candidate) => candidate.tenantId === integration.tenantId && candidate.applicationId === integration.applicationId && candidate.inboundIntegrationId === integration.id);
      if (!subscription) { ignored.push('unknown_subscription'); continue; }
      // The token verified as made with this integration's secret; it must also be the one this subscription holds.
      if (item.clientState !== undefined && (!subscription.clientStateDigest || !sameDigest(digest(item.clientState), subscription.clientStateDigest))) { ignored.push('client_state_mismatch'); continue; }
      if (subscription.state === 'stopped' || subscription.state === 'failed' || subscription.state === 'creating') { ignored.push(`subscription_${subscription.state}`); continue; }
      routed += 1;
      const seen = (await this.subscriptions.update(subscription, { lastNotificationAt: this.host.now().toISOString() })) ?? subscription;
      switch (item.signal) {
        case 'changed':
        case 'missed':
          await this.enqueue(SYNC_JOB, seen, { reason: item.signal === 'missed' ? 'missed_notifications' : 'notification' });
          break;
        case 'reauthorization_required':
          await this.restartMaintenance(seen, { renewNow: true });
          break;
        case 'removed': {
          const expired = (await this.subscriptions.update(seen, { state: 'expired', updatedAt: this.host.now().toISOString() })) ?? seen;
          await this.restartMaintenance(expired, { renewNow: true });
          break;
        }
        case 'sync':
          break;
      }
    }
    return { routed, ignored };
  }

  // ── Sync ─────────────────────────────────────────────────────────────────────────────────────

  /**
   * One sync run: pages of changes from the subscription's cursor until the round completes (or the page budget is
   * spent: the next run continues from the last complete cursor, and dedupe absorbs the overlap). An expired cursor
   * starts a full round once per run.
   */
  async sync(subscription: IntegrationSubscription, reason: string, actor?: VerifiedPrincipal): Promise<SyncRunResult> {
    const runId = `sync_${randomUUID()}`;
    const base = { runId, subscriptionId: subscription.id, reason, pages: 0, recorded: 0, duplicates: 0, resynced: false, complete: false };
    if (subscription.state !== 'active' && subscription.state !== 'renewal_failed' && subscription.state !== 'expired') return { ...base, skipped: 'not_active' };
    const leased = await this.lease(subscription);
    if (!leased) return { ...base, skipped: 'in_progress' };
    const { provider, adapter } = this.adapterFor(leased.provider);
    const principal = actor ?? this.host.gateway().servicePrincipal(leased.tenantId, { runId, enqueuedBy: leased.createdBy });
    const fresh: RecordedCalendarEvent[] = [];
    let current = leased;
    try {
      const result = await this.host.gateway().execute('integrations.sync.run', principal, this.resource(leased, undefined, { reason }), { service: 'integrations', provider: provider.id },
        async () => {
          let cursor = leased.cursor;
          let page: string | undefined;
          let sequence = leased.sequence;
          let pages = 0;
          let recorded = 0;
          let duplicates = 0;
          let resynced = false;
          let complete = false;
          while (pages < this.options.maxPagesPerRun) {
            const spec = adapter.changes({ calendarId: leased.calendarId, ...(cursor ? { cursor } : {}), ...(page ? { page } : {}), window: leased.window });
            let output: unknown;
            try {
              output = await this.host.call(spec.capability, { tenantId: leased.tenantId, connectionId: leased.connectionId, input: spec.input }, principal);
            } catch (error) {
              if (providerCode(error) === adapter.cursorExpiredCode && !resynced) {
                // The provider forgot the cursor: read everything again. Unchanged events are duplicates and are not recorded twice.
                cursor = undefined;
                page = undefined;
                resynced = true;
                continue;
              }
              throw error;
            }
            pages += 1;
            const changes = adapter.readChanges(output, leased.calendarId);
            for (const draft of changes.events) {
              const validation = calendarEventDraftSchema.validate(draft);
              if (!validation.ok) throw new ServiceAuthorityError('PROVIDER_ERROR', `${provider.id} sync produced an event that is not a calendar event`, { reason: 'invalid_normalized_event' });
              const event: CalendarEvent = { schema: CALENDAR_EVENT_SCHEMA_ID, provider: provider.id, connectionId: leased.connectionId, ...draft };
              const record: RecordedCalendarEvent = {
                id: IntegrationEventStore.idFor(leased.id, draft.externalId, draft.version),
                tenantId: leased.tenantId, applicationId: leased.applicationId, subscriptionId: leased.id, connectionId: leased.connectionId, provider: provider.id,
                sequence: sequence + 1, type: draft.removed ? 'calendar.event.removed' : 'calendar.event.upserted', event, recordedAt: this.host.now().toISOString(), syncRunId: runId,
              };
              if (await this.events.record(record)) {
                sequence += 1;
                recorded += 1;
                fresh.push(record);
              } else {
                duplicates += 1;
              }
            }
            if (changes.page) { page = changes.page; continue; }
            if (changes.cursor) cursor = changes.cursor;
            complete = true;
            break;
          }
          const update: Partial<IntegrationSubscription> = {
            sequence, lastSyncAt: this.host.now().toISOString(), updatedAt: this.host.now().toISOString(), syncLeaseUntil: undefined, syncLeaseHolder: undefined, lastError: undefined,
            ...(complete && cursor ? { cursor } : {}), ...(resynced ? { resyncs: leased.resyncs + 1 } : {}),
          };
          current = (await this.subscriptions.update(leased, update)) ?? leased;
          return { ...base, pages, recorded, duplicates, resynced, complete };
        });
      for (const record of fresh) for (const listener of this.listeners) await Promise.resolve(listener(record)).catch(() => undefined);
      return result;
    } catch (error) {
      if (current === leased) await this.subscriptions.update(leased, { syncLeaseUntil: undefined, syncLeaseHolder: undefined, lastError: { code: errorCode(error), at: this.host.now().toISOString() }, updatedAt: this.host.now().toISOString() });
      throw error;
    }
  }

  private async lease(subscription: IntegrationSubscription): Promise<IntegrationSubscription | null> {
    let current: IntegrationSubscription | null = subscription;
    for (let attempt = 0; attempt < 3 && current; attempt += 1) {
      if (current.syncLeaseUntil && Date.parse(current.syncLeaseUntil) > this.host.now().getTime()) return null;
      const leased = await this.subscriptions.update(current, { syncLeaseUntil: new Date(this.host.now().getTime() + this.options.syncLeaseMs).toISOString(), syncLeaseHolder: randomUUID() });
      if (leased) return leased;
      current = await this.subscriptions.get(current.tenantId, current.applicationId, current.id);
    }
    return null;
  }

  // ── Maintenance: renewal and reconciliation ──────────────────────────────────────────────────

  /**
   * One maintenance pass: renew when the subscription is within `renewFraction` of its end (or expired, or the
   * provider asked), and reconcile when no sync ran for `reconcileIntervalMs`. Schedules the next pass. Never throws
   * for a provider failure: it is recorded and retried.
   */
  async maintain(tenantId: string, subscriptionId: string, generation: number, renewNow = false): Promise<'stale' | 'done'> {
    let subscription = await this.subscriptions.get(tenantId, this.application, subscriptionId);
    if (!subscription || subscription.maintenanceGeneration !== generation || ['stopped', 'failed', 'creating'].includes(subscription.state)) return 'stale';
    const integration = await this.webhooks?.inboundIntegration(subscription.inboundIntegrationId);
    const runId = `maintain_${randomUUID()}`;
    const principal = this.host.gateway().servicePrincipal(tenantId, { runId, enqueuedBy: subscription.createdBy });
    const { adapter } = this.adapterFor(subscription.provider);
    let failed = false;
    try {
      subscription = await this.host.gateway().execute('integrations.subscriptions.maintain', principal, this.resource(subscription, integration?.signingCredentialRef), { service: 'integrations', provider: subscription.provider, ...(integration ? { credentialRef: integration.signingCredentialRef } : {}) },
        async (_context, tools) => {
          let current = subscription!;
          const now = this.host.now().getTime();
          const due = current.state === 'expired' || !current.expiresAt || renewNow || now >= this.renewAt(current, adapter);
          if (due) {
            try {
              current = await this.renew(current, adapter, tools, integration, principal);
            } catch (error) {
              failed = true;
              const expired = current.expiresAt !== undefined && Date.parse(current.expiresAt) <= this.host.now().getTime();
              current = (await this.subscriptions.update(current, { state: expired ? 'expired' : 'renewal_failed', lastError: { code: errorCode(error), at: this.host.now().toISOString() }, handshakeUntil: undefined, updatedAt: this.host.now().toISOString() })) ?? current;
            }
          }
          return current;
        });
    } catch {
      failed = true;
    }
    subscription = (await this.subscriptions.get(tenantId, this.application, subscriptionId)) ?? subscription!;
    const sinceSync = subscription.lastSyncAt ? this.host.now().getTime() - Date.parse(subscription.lastSyncAt) : Infinity;
    if (!failed && sinceSync >= this.options.reconcileIntervalMs) {
      try {
        await this.sync(subscription, 'reconcile');
      } catch {
        failed = true;
      }
    }
    subscription = (await this.subscriptions.get(tenantId, this.application, subscriptionId)) ?? subscription;
    await this.scheduleMaintenance(subscription, failed ? RETRY_AFTER_FAILURE_MS : undefined);
    return 'done';
  }

  private async renew(subscription: IntegrationSubscription, adapter: CalendarSyncAdapter, tools: EffectTools, integration: WebhookIntegration | null | undefined, principal: VerifiedPrincipal): Promise<IntegrationSubscription> {
    const connection = await this.requireConnection(subscription.tenantId, subscription.connectionId);
    const ttlSeconds = adapter.maxSubscriptionSeconds;
    const n = subscription.renewals + 1;
    const handle: SubscriptionHandle | undefined = subscription.externalId ? { externalId: subscription.externalId, ...(subscription.resourceId ? { resourceId: subscription.resourceId } : {}), expiresAt: subscription.expiresAt ?? '' } : undefined;
    if (adapter.renew && adapter.readRenewal && handle && subscription.state !== 'expired') {
      const spec = adapter.renew(handle, this.expiry(ttlSeconds), `renew:${subscription.id}:${n}`);
      try {
        const output = await this.host.call(spec.capability, { tenantId: subscription.tenantId, connectionId: subscription.connectionId, input: spec.input, ...(spec.idempotencyKey ? { idempotencyKey: spec.idempotencyKey } : {}) }, principal);
        const renewed = adapter.readRenewal(output, handle);
        return (await this.subscriptions.update(subscription, { state: 'active', expiresAt: renewed.expiresAt, renewals: n, lastRenewalAt: this.host.now().toISOString(), lastError: undefined, updatedAt: this.host.now().toISOString() })) ?? subscription;
      } catch (error) {
        // The provider no longer has it (removed, or expired between checks): subscribe anew.
        if (providerCode(error) !== 'NOT_FOUND') throw error;
      }
    }
    if (!integration || integration.disabledAt) throw new ServiceAuthorityError('NOT_FOUND', 'The subscription\'s inbound integration is gone', { reason: 'inbound_integration_unknown' });
    const opening = (await this.subscriptions.update(subscription, { handshakeUntil: this.handshakeUntil() })) ?? subscription;
    const request = (sign: (message: string) => string): SubscribeRequest => ({ calendarId: opening.calendarId, address: opening.address, ttlSeconds, expiresAt: this.expiry(ttlSeconds), key: `resubscribe:${opening.id}:${n}`, sign, nonce: randomBytes(16).toString('base64url') });
    const { spec, handle: next } = await this.subscribeAtProvider(tools, integration.signingCredentialRef, adapter, request, connection, principal, opening.tenantId);
    const updated = (await this.subscriptions.update(opening, {
      state: 'active', externalId: next.externalId, resourceId: next.resourceId, expiresAt: next.expiresAt, clientStateDigest: digest(spec.clientState),
      renewals: n, lastRenewalAt: this.host.now().toISOString(), lastError: undefined, handshakeUntil: undefined, updatedAt: this.host.now().toISOString(),
    })) ?? opening;
    // The old one stops after the new one exists, so no change falls between them; a failure here only leaves it to expire.
    if (handle && subscription.state !== 'expired') {
      const stop = adapter.unsubscribe(handle, `unsubscribe:${subscription.id}:${n}`);
      await this.host.call(stop.capability, { tenantId: subscription.tenantId, connectionId: subscription.connectionId, input: stop.input, ...(stop.idempotencyKey ? { idempotencyKey: stop.idempotencyKey } : {}) }, principal).catch(() => undefined);
    }
    // A new channel or subscription may have missed changes in between: reconcile.
    await this.enqueue(SYNC_JOB, updated, { reason: 'resubscribed' });
    return updated;
  }

  private async subscribeAtProvider(tools: EffectTools, signingRef: CredentialRef, adapter: CalendarSyncAdapter, request: (sign: (message: string) => string) => SubscribeRequest, connection: IntegrationConnection, principal: VerifiedPrincipal, tenantId: string) {
    // The signing secret is used inside custody's callback only; the adapter gets a signing function, never the secret.
    const { spec, subscribeRequest } = await tools.withCredential(signingRef, 'integration.subscription.sign', (secret) => {
      const current = signingSecretValues(secret.value)[0]!;
      const subscribeRequest = request((message) => createHmac('sha256', current).update(message).digest('base64url'));
      return { spec: adapter.subscribe(subscribeRequest), subscribeRequest };
    });
    const output = await this.host.call(spec.capability, { tenantId, connectionId: connection.id, input: spec.input, ...(spec.idempotencyKey ? { idempotencyKey: spec.idempotencyKey } : {}) }, principal);
    return { spec, handle: adapter.readSubscription(output, subscribeRequest) };
  }

  private renewAt(subscription: IntegrationSubscription, adapter: CalendarSyncAdapter): number {
    if (!subscription.expiresAt) return 0;
    return Date.parse(subscription.expiresAt) - this.options.renewFraction * adapter.maxSubscriptionSeconds * 1000;
  }

  private async stop(subscription: IntegrationSubscription, principal: VerifiedPrincipal, why: string): Promise<IntegrationSubscription> {
    const stopped = (await this.subscriptions.update(subscription, { state: 'stopped', stoppedAt: this.host.now().toISOString(), maintenanceGeneration: subscription.maintenanceGeneration + 1, lastError: why === 'deleted' ? undefined : { code: why, at: this.host.now().toISOString() }, updatedAt: this.host.now().toISOString() })) ?? subscription;
    const adapter = this.host.provider(subscription.provider)?.registration.sync;
    if (adapter && subscription.externalId && subscription.state !== 'expired') {
      const spec = adapter.unsubscribe({ externalId: subscription.externalId, ...(subscription.resourceId ? { resourceId: subscription.resourceId } : {}), expiresAt: subscription.expiresAt ?? '' }, `unsubscribe:${subscription.id}:final`);
      await this.host.call(spec.capability, { tenantId: subscription.tenantId, connectionId: subscription.connectionId, input: spec.input, ...(spec.idempotencyKey ? { idempotencyKey: spec.idempotencyKey } : {}) }, principal).catch(() => undefined);
    }
    return stopped;
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────────────────────────

  private async enqueue(type: string, subscription: IntegrationSubscription, payload: Record<string, unknown>, runAt?: Date): Promise<void> {
    if (!this.jobs) return;
    await systemJobs(this.jobs).enqueue({ tenantId: subscription.tenantId, type, payload: { subscriptionId: subscription.id, ...payload }, ...(runAt ? { runAt: runAt.toISOString() } : {}), maxAttempts: 3 });
  }

  private async scheduleMaintenance(subscription: IntegrationSubscription, retryInMs?: number): Promise<void> {
    if (subscription.state === 'stopped' || subscription.state === 'failed') return;
    const adapter = this.host.provider(subscription.provider)?.registration.sync;
    if (!adapter) return;
    const now = this.host.now().getTime();
    const reconcileAt = (subscription.lastSyncAt ? Date.parse(subscription.lastSyncAt) : now) + this.options.reconcileIntervalMs;
    const target = retryInMs !== undefined ? now + retryInMs : Math.min(this.renewAt(subscription, adapter), reconcileAt);
    await this.enqueue(MAINTAIN_JOB, subscription, { generation: subscription.maintenanceGeneration }, new Date(Math.max(target, now + MIN_MAINTAIN_DELAY_MS)));
  }

  private async restartMaintenance(subscription: IntegrationSubscription, options: { renewNow: boolean }): Promise<void> {
    const restarted = (await this.subscriptions.update(subscription, { maintenanceGeneration: subscription.maintenanceGeneration + 1 })) ?? subscription;
    await this.enqueue(MAINTAIN_JOB, restarted, { generation: restarted.maintenanceGeneration, renewNow: options.renewNow });
  }

  private async runSyncJob(job: Job): Promise<void> {
    const payload = job.payload as { subscriptionId?: unknown; reason?: unknown };
    if (typeof payload?.subscriptionId !== 'string') return;
    const subscription = await this.subscriptions.get(job.tenantId, this.application, payload.subscriptionId);
    if (!subscription) return;
    const result = await this.sync(subscription, typeof payload.reason === 'string' ? payload.reason : 'job');
    // Another run holds it: this notification's changes are read by that run or the next; run again shortly.
    if (result.skipped === 'in_progress') await this.enqueue(SYNC_JOB, subscription, { reason: 'deferred' }, new Date(this.host.now().getTime() + 5_000));
  }

  private async runMaintainJob(job: Job): Promise<void> {
    const payload = job.payload as { subscriptionId?: unknown; generation?: unknown; renewNow?: unknown };
    if (typeof payload?.subscriptionId !== 'string' || typeof payload.generation !== 'number') return;
    await this.maintain(job.tenantId, payload.subscriptionId, payload.generation, payload.renewNow === true);
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────────────────────

  private get application(): string {
    return this.host.gateway().application;
  }

  private expiry(ttlSeconds: number): string {
    return new Date(this.host.now().getTime() + ttlSeconds * 1000).toISOString();
  }

  private handshakeUntil(): string {
    return new Date(this.host.now().getTime() + this.options.handshakeWindowMs).toISOString();
  }

  private adapterFor(providerId: string): { provider: RegisteredProvider; adapter: CalendarSyncAdapter } {
    const provider = this.host.provider(providerId);
    const adapter = provider?.registration.sync;
    if (!provider || !adapter) throw new ServiceAuthorityError('INVALID_REQUEST', `Provider "${providerId}" does not sync on this host`, { reason: 'sync_unsupported' });
    return { provider, adapter };
  }

  private async requireConnection(tenantId: string, id: unknown): Promise<IntegrationConnection> {
    if (typeof id !== 'string' || !id) throw invalid('connectionId is required');
    const connection = await this.host.connection(tenantId, id);
    if (!connection) throw new ServiceAuthorityError('NOT_FOUND', 'Connection not found', { reason: 'connection_unknown' });
    return connection;
  }

  private async requireSubscription(tenantId: string, id: unknown): Promise<IntegrationSubscription> {
    if (typeof id !== 'string' || !id) throw invalid('subscriptionId is required');
    const subscription = await this.subscriptions.get(tenantId, this.application, id);
    if (!subscription) throw new ServiceAuthorityError('NOT_FOUND', 'Subscription not found', { reason: 'subscription_unknown' });
    return subscription;
  }

  private async requireInbound(tenantId: string, id: unknown, provider: string): Promise<WebhookIntegration> {
    if (typeof id !== 'string' || !id) throw invalid('inboundIntegrationId is required');
    const integration = this.webhooks ? await this.webhooks.inboundIntegration(id) : null;
    if (!integration || integration.disabledAt || integration.tenantId !== tenantId || integration.applicationId !== this.application) {
      throw new ServiceAuthorityError('NOT_FOUND', 'Inbound webhook integration not found', { reason: 'inbound_integration_unknown' });
    }
    if (integration.provider !== provider) throw invalid(`The inbound integration receives ${integration.provider} webhooks, not ${provider}`);
    if (!isCredentialRef(integration.signingCredentialRef)) throw invalid('The inbound integration has no signing credential');
    return integration;
  }

  private resource(subscription: Pick<IntegrationSubscription, 'tenantId' | 'id' | 'provider' | 'connectionId' | 'calendarId' | 'inboundIntegrationId'> | { tenantId: string; id: string; provider: string; connection: IntegrationConnection; calendarId: string; inboundIntegrationId: string }, signingCredentialRef?: CredentialRef, extra: Record<string, string> = {}) {
    const connectionId = 'connection' in subscription ? subscription.connection.id : subscription.connectionId;
    return {
      type: 'integration_subscription',
      tenantId: subscription.tenantId,
      id: subscription.id,
      attributes: {
        provider: subscription.provider,
        connection: connectionId,
        calendar: subscription.calendarId,
        inboundIntegration: subscription.inboundIntegrationId,
        ...(signingCredentialRef ? { signingCredentialRef } : {}),
        ...extra,
      },
    };
  }
}

function httpsAddress(value: unknown): string {
  if (typeof value !== 'string') throw invalid('address is required');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid('address must be a URL');
  }
  if (url.protocol !== 'https:') throw invalid('address must be https: providers deliver notifications only to https endpoints');
  if (url.username || url.password) throw invalid('address must not carry credentials');
  return url.toString();
}

function syncWindow(window: CreateSubscriptionInput['window'], now: Date): { start: string; end: string } {
  if (window === undefined) return { start: new Date(now.getTime() - 30 * 86_400_000).toISOString(), end: new Date(now.getTime() + 365 * 86_400_000).toISOString() };
  const start = Date.parse(window?.start ?? '');
  const end = Date.parse(window?.end ?? '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw invalid('window needs ISO 8601 start before end');
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}
