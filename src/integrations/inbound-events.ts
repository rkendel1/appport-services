/**
 * Inbound provider events for non-calendar providers (Slack first): the step between a verified webhook delivery and
 * an application.
 *
 * Inbound webhooks (`src/webhooks/service.ts`) already verify the sender's signature with rotation, check freshness,
 * dedupe on the provider's event id, run the handler under a durable claim with retries, and record evidence. What
 * they cannot know is which *connection* an event belongs to, or whether this application may receive it. This module
 * adds exactly that, as the host-owned inbound handler of every provider whose registration declares `events`:
 *
 *   1. The provider's adapter classifies the verified event: a challenge to answer (Slack `url_verification`), an
 *      event or an interaction (with the accounts it claims to concern and a normalized envelope), or nothing.
 *   2. Routing uses only what the host recorded at authorization: an event that names workspace T for app A is
 *      routed to this tenant's and application's connections whose token-endpoint-reported account is T (and app A).
 *      Identifiers in the payload are candidates, never authority. No match: recorded `unrouted`, acknowledged.
 *   3. Per connection, AuthBoundry decides `integrations.inbound_events.deliver` for the inbound integration's
 *      principal on that connection; a refusal is recorded `denied` and nothing is delivered.
 *   4. The envelope is recorded once per (integration, provider event, connection) before delivery; listeners run
 *      after it is durable; a listener failure marks it `delivery_failed` and fails the webhook so the sender retries
 *      (at least once: never exactly once).
 *   5. An interaction's handler answers synchronously within the sender's deadline (Slack: 3 seconds); there is no
 *      deferred acknowledgment here because the providers do not have one.
 *
 * Events are observations: nothing here grants a capability. The only effect an event can have on a connection is to
 * reduce it (the provider says its tokens were revoked: the connection needs reauthorization).
 */
import { createHash } from 'node:crypto';

import { ConditionalConflictError, type StateFirstDB } from '@feltdb/core';

import { boundedFind } from '../storage/bounded.js';
import type { ServiceGateway } from '../authority/gateway.js';
import type { ServiceResource } from '../authority/context.js';
import { isServiceAuthorityError, ServiceAuthorityError } from '../authority/errors.js';
import { requireVerifiedPrincipal, resolveTenant, type VerifiedPrincipal } from '../authority/principal.js';
import type { InboundWebhookHandlerInput, WebhookService } from '../webhooks/service.js';
import type { IntegrationConnection } from './models.js';
import type { RegisteredProvider } from './registry.js';

export const INTEGRATION_INBOUND_EVENTS_COLLECTION = 'integration_inbound_events';

/** What the sender of an inbound request must be answered (the host's HTTP route writes it). */
export interface InboundResponse {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export interface ProviderEventEnvelope {
  /** The provider's event type without the provider prefix, e.g. `message`, `channel_created`, `block_actions`. */
  readonly type: string;
  /** The provider's own id for this event (Slack `event_id`, or the interaction's id). */
  readonly eventId: string;
  readonly occurredAt: string | null;
  /** Who acted, as the provider names them (e.g. `{ kind: 'user', id: 'U123' }`). Not verified identity. */
  readonly actor: { readonly kind: string; readonly id: string } | null;
  /** What it concerns (e.g. `{ kind: 'channel', id: 'C123' }`). */
  readonly resource: { readonly kind: string; readonly id: string } | null;
  /** The provider's payload, kept for inspection: not authoritative. */
  readonly source: Readonly<Record<string, unknown>>;
}

export type ProviderEventClassification =
  /** A verified request the sender expects answered with a value (Slack `url_verification`). Nothing is delivered. */
  | { readonly kind: 'challenge'; readonly response: InboundResponse }
  | {
    readonly kind: 'event' | 'interaction';
    /** The accounts (e.g. workspace ids) the event says it concerns: routing candidates only. */
    readonly accounts: readonly string[];
    /** The provider application it was sent for (Slack `api_app_id`); checked against the connection's `appId`. */
    readonly application?: string | null;
    readonly envelope: ProviderEventEnvelope;
    /**
     * The provider reports that credentials were withdrawn (Slack `app_uninstalled`, `tokens_revoked`): every routed
     * connection (`all`), or those whose account attributes `botUserId` / `userId` are among `subjects`.
     */
    readonly revokes?: { readonly all: true } | { readonly subjects: readonly string[] };
  }
  | { readonly kind: 'ignore'; readonly reason: string };

/** A provider package's inbound event adapter (pure; holds no state or secret). */
export interface ProviderEventAdapter {
  readonly kind: 'events';
  readonly provider: string;
  classify(event: { readonly id: string; readonly type: string; readonly payload: unknown }): ProviderEventClassification;
}

export type InboundEventState = 'recorded' | 'delivered' | 'delivery_failed' | 'unrouted' | 'denied';

/** One inbound event as recorded (`integration_inbound_events`): the durable record applications read. */
export interface RecordedInboundEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly applicationId: string;
  readonly provider: string;
  readonly integrationId: string;
  readonly connectionId: string | null;
  /** The account the event was routed to (the connection's), or the first claimed one when unrouted. */
  readonly account: string | null;
  /** `<provider>.<type>`. */
  readonly type: string;
  readonly kind: 'event' | 'interaction';
  readonly eventId: string;
  /** The inbound webhook's dedupe id (`<provider>:<id>`): links to the webhook evidence. */
  readonly webhookEventId: string;
  readonly occurredAt: string | null;
  readonly receivedAt: string;
  /** Ordering key: `<receivedAt>|<id>`. */
  readonly cursor: string;
  readonly actor: ProviderEventEnvelope['actor'];
  readonly resource: ProviderEventEnvelope['resource'];
  readonly source: Readonly<Record<string, unknown>>;
  /** The webhook layer verified the signature before this record could exist. */
  readonly signature: 'verified';
  readonly state: InboundEventState;
  /** The AuthBoundry decision for delivery (or why there was none). */
  readonly decisionId?: string;
  readonly reason?: string;
  readonly deliveries: number;
  readonly deliveredAt?: string;
  readonly lastError?: { readonly code: string; readonly at: string };
  readonly __version?: number;
}

export type InboundEventListener = (event: RecordedInboundEvent) => void | Promise<void>;
/** Answers an interaction synchronously (within the provider's deadline). Undefined: an empty 200. */
export type InteractionHandler = (event: RecordedInboundEvent) => InboundResponse | undefined | Promise<InboundResponse | undefined>;

export interface InboundEventsHost {
  readonly db: StateFirstDB;
  readonly now: () => Date;
  readonly gateway: () => ServiceGateway;
  readonly provider: (id: string) => RegisteredProvider | undefined;
  readonly connections: (tenantId: string, applicationId: string, provider: string) => Promise<IntegrationConnection[]>;
  readonly connection: (tenantId: string, id: string) => Promise<IntegrationConnection | null>;
  readonly assertOwnerUse: (connection: IntegrationConnection, principal: VerifiedPrincipal) => void;
  readonly resource: (connection: IntegrationConnection, extra: Record<string, string>) => ServiceResource;
  /** The provider withdrew the connection's credential: move it to reauthorization_required. */
  readonly credentialWithdrawn: (connection: IntegrationConnection, code: string) => Promise<void>;
  readonly touched: (connection: IntegrationConnection, at: string) => Promise<void>;
}

const USABLE = new Set(['connected', 'active']);

export class InboundEventStore {
  private readonly collection;

  constructor(private readonly db: StateFirstDB) {
    this.collection = db.collection<RecordedInboundEvent>(INTEGRATION_INBOUND_EVENTS_COLLECTION);
  }

  static idFor(integrationId: string, eventId: string, connectionId: string | null): string {
    return `ievt_${createHash('sha256').update(`${integrationId}\u0000${eventId}\u0000${connectionId ?? '-'}`).digest('hex').slice(0, 40)}`;
  }

  async get(id: string): Promise<RecordedInboundEvent | null> {
    return (await this.collection.get(id)) ?? null;
  }

  /** False when it was already recorded. */
  async record(event: RecordedInboundEvent): Promise<boolean> {
    try {
      await this.db.transaction({ operations: [{ collection: INTEGRATION_INBOUND_EVENTS_COLLECTION, id: event.id, requireAbsent: true, value: { ...event } }] });
      return true;
    } catch (error) {
      if (error instanceof ConditionalConflictError || (error as { code?: unknown })?.code === 'PRECONDITION_FAILED') return false;
      throw error;
    }
  }

  async update(event: RecordedInboundEvent, changes: Partial<RecordedInboundEvent>): Promise<RecordedInboundEvent | null> {
    const result = await this.collection.updateIfVersion(event.id, event.__version ?? 1, changes);
    return result.updated && result.item ? result.item : null;
  }

  async list(tenantId: string, applicationId: string, filter: { readonly connectionId?: string; readonly integrationId?: string }, after: string | undefined, limit: number): Promise<RecordedInboundEvent[]> {
    const where: Record<string, unknown> = { tenantId, applicationId };
    if (filter.connectionId) where.connectionId = filter.connectionId;
    if (filter.integrationId) where.integrationId = filter.integrationId;
    const rows = await boundedFind<RecordedInboundEvent>(this.db, INTEGRATION_INBOUND_EVENTS_COLLECTION, where, 10_000);
    return rows.filter((row) => !after || row.cursor > after).sort((a, b) => a.cursor.localeCompare(b.cursor)).slice(0, Math.max(1, Math.min(limit, 500)));
  }
}

export interface InboundIntakeResult {
  readonly recorded: number;
  readonly duplicates: number;
  readonly unrouted: number;
  readonly denied: number;
  /** For the host's HTTP route: what to answer the sender (a challenge, or an interaction's answer). */
  readonly response?: InboundResponse;
}

export class InboundEvents {
  readonly store: InboundEventStore;
  private webhooks?: WebhookService;
  private readonly listeners = new Set<InboundEventListener>();
  private readonly interactions = new Map<string, InteractionHandler>();

  constructor(private readonly host: InboundEventsHost) {
    this.store = new InboundEventStore(host.db);
  }

  attachWebhooks(webhooks: WebhookService, providers: Iterable<RegisteredProvider>): void {
    this.webhooks = webhooks;
    for (const provider of providers) {
      if (provider.registration.events) webhooks.reserveInboundHandler(provider.id, (input) => this.onInbound(input));
    }
  }

  /** Recorded and authorized events, after they are durable. At least once: a listener that throws makes the sender retry. */
  onEvent(listener: InboundEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The application's answer to a provider's interactions (one handler per provider). */
  onInteraction(provider: string, handler: InteractionHandler): () => void {
    if (!this.host.provider(provider)?.registration.events) throw new ServiceAuthorityError('INVALID_REQUEST', `Provider "${provider}" has no inbound event adapter`);
    this.interactions.set(provider, handler);
    return () => { if (this.interactions.get(provider) === handler) this.interactions.delete(provider); };
  }

  /** `integrations.inbound_events.read`: a connection's recorded events after a cursor. */
  async read(input: { readonly tenantId?: string; readonly connectionId: string; readonly after?: string; readonly limit?: number }, caller: VerifiedPrincipal): Promise<{ events: RecordedInboundEvent[]; next: string | null }> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    if (typeof input?.connectionId !== 'string' || !input.connectionId) throw new ServiceAuthorityError('INVALID_REQUEST', 'connectionId is required');
    const connection = await this.host.connection(tenantId, input.connectionId);
    if (!connection) throw new ServiceAuthorityError('NOT_FOUND', 'Connection not found', { reason: 'connection_unknown' });
    this.host.assertOwnerUse(connection, principal);
    const after = typeof input.after === 'string' && input.after ? input.after : undefined;
    return this.host.gateway().execute('integrations.inbound_events.read', principal, this.host.resource(connection, {}), { service: 'integrations', provider: connection.provider },
      async () => {
        const events = await this.store.list(tenantId, connection.applicationId, { connectionId: connection.id }, after, typeof input.limit === 'number' ? input.limit : 100);
        return { events, next: events.length ? events[events.length - 1]!.cursor : after ?? null };
      });
  }

  private async onInbound({ event, principal }: InboundWebhookHandlerInput): Promise<InboundIntakeResult> {
    const integration = await this.webhooks!.inboundIntegration(event.integrationId);
    const provider = this.host.provider(event.provider);
    const adapter = provider?.registration.events;
    if (!integration || !provider || !adapter) return { recorded: 0, duplicates: 0, unrouted: 0, denied: 0 };
    const classified = adapter.classify({ id: event.providerEventId ?? event.eventId, type: event.type ?? '', payload: event.payload });
    if (classified.kind === 'challenge') return { recorded: 0, duplicates: 0, unrouted: 0, denied: 0, response: classified.response };
    if (classified.kind === 'ignore') return { recorded: 0, duplicates: 0, unrouted: 0, denied: 0 };

    const receivedAt = this.host.now().toISOString();
    const claimed = new Set(classified.accounts);
    const candidates = (await this.host.connections(integration.tenantId, integration.applicationId, provider.id))
      .filter((connection) => connection.account && claimed.has(connection.account.id))
      .filter((connection) => !classified.application || !connection.account!.attributes?.appId || connection.account!.attributes.appId === classified.application);

    // Withdrawn credentials reduce the matching connections first (whatever happens to delivery).
    if (classified.revokes) {
      const subjects = 'subjects' in classified.revokes ? new Set(classified.revokes.subjects) : null;
      for (const connection of candidates) {
        const attributes = connection.account!.attributes ?? {};
        const hit = !subjects || [attributes.botUserId, attributes.userId].some((id) => id !== undefined && subjects.has(id));
        if (hit && USABLE.has(connection.state)) await this.host.credentialWithdrawn(connection, `provider_${classified.envelope.type}`);
      }
    }

    const routed = candidates.filter((connection) => USABLE.has(connection.state) || classified.revokes);
    const base = (connection: IntegrationConnection | null): RecordedInboundEvent => {
      const id = InboundEventStore.idFor(integration.id, classified.envelope.eventId, connection?.id ?? null);
      return {
        id, tenantId: integration.tenantId, applicationId: integration.applicationId, provider: provider.id, integrationId: integration.id,
        connectionId: connection?.id ?? null, account: connection?.account?.id ?? classified.accounts[0] ?? null,
        type: `${provider.id}.${classified.envelope.type}`, kind: classified.kind, eventId: classified.envelope.eventId, webhookEventId: event.eventId,
        occurredAt: classified.envelope.occurredAt, receivedAt, cursor: `${receivedAt}|${id}`, actor: classified.envelope.actor, resource: classified.envelope.resource,
        source: classified.envelope.source, signature: 'verified', state: 'recorded', deliveries: 0,
      };
    };

    if (!routed.length) {
      // Acknowledged (the sender would retry forever otherwise) and kept for operators; never delivered.
      const recorded = await this.store.record({ ...base(null), state: 'unrouted', reason: candidates.length ? 'connection_unusable' : 'no_connection_for_account' });
      return { recorded: recorded ? 1 : 0, duplicates: recorded ? 0 : 1, unrouted: 1, denied: 0 };
    }

    let recordedCount = 0;
    let duplicates = 0;
    let denied = 0;
    let response: InboundResponse | undefined;
    for (const connection of routed) {
      const resource = this.host.resource(connection, { operation: 'deliver', eventType: `${provider.id}.${classified.envelope.type}`, account: connection.account!.id });
      try {
        await this.host.gateway().execute('integrations.inbound_events.deliver', principal, resource, { service: 'integrations', provider: provider.id },
          async (context) => {
            const fresh = { ...base(connection), decisionId: context.authorization.decisionId };
            let current: RecordedInboundEvent | null = null;
            if (await this.store.record(fresh)) {
              recordedCount += 1;
              current = await this.store.get(fresh.id);
            } else {
              current = await this.store.get(fresh.id);
              // Delivered before (a retry after a later step failed, or a resend under another delivery id).
              if (!current || current.state === 'delivered' || current.state === 'denied') { duplicates += 1; return; }
            }
            current = current!;
            try {
              for (const listener of this.listeners) await listener(current);
              if (classified.kind === 'interaction' && !response) response = await this.interactions.get(provider.id)?.(current);
            } catch (error) {
              await this.store.update(current, { state: 'delivery_failed', deliveries: current.deliveries + 1, lastError: { code: 'listener_failed', at: this.host.now().toISOString() } });
              throw error;
            }
            await this.store.update(current, { state: 'delivered', deliveries: current.deliveries + 1, deliveredAt: this.host.now().toISOString(), lastError: undefined });
            await this.host.touched(connection, receivedAt);
          });
      } catch (error) {
        if (isServiceAuthorityError(error) && error.code === 'DENIED') {
          // Not delivered, recorded with the refusal; acknowledged (retrying would be refused again).
          const recorded = await this.store.record({ ...base(connection), state: 'denied', reason: String(error.details.reason ?? 'denied') });
          if (recorded) recordedCount += 1;
          denied += 1;
          continue;
        }
        throw error;
      }
    }
    return { recorded: recordedCount, duplicates, unrouted: 0, denied, ...(response ? { response } : {}) };
  }
}
