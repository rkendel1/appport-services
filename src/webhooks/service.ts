import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';

import type {
  CreateWebhookEndpointInput,
  DisableWebhookEndpointInput,
  EmitWebhookEventInput,
  InboundWebhookEvent,
  InboundWebhookRequest,
  InboundWebhookResult,
  InboundWebhookVerifier,
  RegisterWebhookIntegrationInput,
  VerifiedInboundWebhookEvent,
  WebhookDelivery,
  WebhookDeliveryResult,
  WebhookEndpoint,
  WebhookIntegration,
  WebhookDeliveryQuery,
} from './models.js';
import { DEFAULT_WEBHOOK_DELIVERY_PAGE, MAX_WEBHOOK_DELIVERY_PAGE, WEBHOOK_DELIVERY_STATUSES } from './models.js';
import type {
  InboundEventRecord,
  InboundEventState,
  InboundWebhookReplayStore,
  WebhookAuditSink,
  WebhookDeliveryStore,
  WebhookEndpointStore,
  WebhookIntegrationStore,
} from '../storage/webhooks.js';
import { signWebhookPayload, signingSecretValue, signingSecretValues, verifyWebhookSignature } from './secrets.js';
import type { ServiceExecutionContext } from '../authority/context.js';
import { requireCredentialRef } from '../authority/credentials.js';
import { validateDestination, type ValidatedDestination, type WebhookDestinationPolicy } from '../authority/destination.js';
import { ServiceAuthorityError, ServiceMigrationError, isServiceAuthorityError } from '../authority/errors.js';
import type { ServiceGateway } from '../authority/gateway.js';
import { mintVerifiedPrincipal, rejectCallerActor, toDurablePrincipal, requireVerifiedPrincipal, resolveTenant, type VerifiedPrincipal } from '../authority/principal.js';

const MAX_RETRY_ATTEMPTS = 5;
const INITIAL_RETRY_DELAY_MS = 5000;
const DEFAULT_INBOUND_TOLERANCE_MS = 5 * 60 * 1000;
const DEFAULT_INBOUND_MAX_ATTEMPTS = 5;
const DEFAULT_INBOUND_LEASE_MS = 60 * 1000;
const PROVIDER = /^[a-z][a-z0-9_-]{0,63}$/;

export interface InboundWebhookHandlerInput {
  readonly event: InboundWebhookEvent;
  /** The integration principal. The payload never chooses this. */
  readonly principal: VerifiedPrincipal;
  readonly context: ServiceExecutionContext;
}

export type InboundWebhookHandler = (input: InboundWebhookHandlerInput) => unknown | Promise<unknown>;

interface WebhookServiceOptions {
  readonly endpointStore: WebhookEndpointStore;
  readonly deliveryStore: WebhookDeliveryStore;
  readonly auditSink: WebhookAuditSink;
  readonly integrationStore?: WebhookIntegrationStore;
  readonly replayStore?: InboundWebhookReplayStore;
  /** Policy Enforcement Point. Without it, every webhook effect fails closed. */
  readonly authority?: ServiceGateway;
  readonly destinationPolicy?: WebhookDestinationPolicy;
  readonly now?: () => Date;
  readonly maxRetryAttempts?: number;
  readonly requestTimeoutMs?: number;
  readonly allowedEvents?: readonly string[];
  readonly inboundToleranceMs?: number;
  /** Handler attempts per inbound event before it is dead (poisoned). Default 5. */
  readonly inboundMaxAttempts?: number;
  /** How long one handler attempt holds an inbound event; a crashed attempt's event is retried after it. Default 60 s. */
  readonly inboundLeaseMs?: number;
  /** @deprecated Signing secrets are held in AuthBoundry custody; passing a local secret store is rejected. */
  readonly secretStore?: unknown;
}

export class WebhookService {
  private readonly endpointStore: WebhookEndpointStore;
  private readonly deliveryStore: WebhookDeliveryStore;
  private readonly auditSink: WebhookAuditSink;
  private readonly now: () => Date;
  private readonly maxRetryAttempts: number;
  private readonly requestTimeoutMs: number;
  private readonly allowedEvents?: ReadonlySet<string>;
  private readonly inboundHandlers = new Map<string, InboundWebhookHandler>();
  private readonly reservedInbound = new Set<string>();
  private readonly inboundVerifiers = new Map<string, InboundWebhookVerifier>();

  constructor(private readonly options: WebhookServiceOptions) {
    if (options.secretStore !== undefined) {
      throw new ServiceMigrationError('WebhookService no longer keeps signing secrets. Register them with AuthBoundry and pass signingCredentialRef per endpoint.');
    }
    this.endpointStore = options.endpointStore;
    this.deliveryStore = options.deliveryStore;
    this.auditSink = options.auditSink;
    this.now = options.now ?? (() => new Date());
    this.maxRetryAttempts = options.maxRetryAttempts ?? MAX_RETRY_ATTEMPTS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
    this.allowedEvents = options.allowedEvents?.length ? new Set(options.allowedEvents) : undefined;
  }

  // ---------------------------------------------------------------------------
  // Outbound endpoints
  // ---------------------------------------------------------------------------

  /** Register a destination bound to a signing credential reference. */
  async createWebhookEndpoint(input: CreateWebhookEndpointInput, caller: VerifiedPrincipal): Promise<WebhookEndpoint> {
    const principal = requireVerifiedPrincipal(caller);
    if ((input as { secret?: unknown }).secret !== undefined) throw new ServiceMigrationError('Webhook signing secrets are not accepted; pass signingCredentialRef.');
    rejectCallerActor(input, principal);
    const tenantId = resolveTenant(input, principal);
    if (typeof input.url !== 'string') throw new ServiceAuthorityError('INVALID_REQUEST', 'url must be a string');
    if (!Array.isArray(input.events) || input.events.some((event) => typeof event !== 'string' || !event)) {
      throw new ServiceAuthorityError('INVALID_REQUEST', 'events must be an array of event names');
    }
    const credentialRef = requireCredentialRef(input.signingCredentialRef, 'signingCredentialRef');
    const destination = await validateDestination(input.url, this.options.destinationPolicy);

    return this.gateway().execute('webhooks.register', principal,
      { type: 'webhook_endpoint', tenantId, attributes: { destination: destination.url.origin, credentialRef } },
      { service: 'webhooks', credentialRef },
      async (context) => {
        const createdAt = this.now().toISOString();
        const endpoint: WebhookEndpoint = {
          id: randomUUID(),
          tenantId,
          applicationId: context.application,
          url: destination.url.toString(),
          events: [...input.events],
          signingCredentialRef: credentialRef,
          createdAt,
          createdBy: principal.principalId,
          __version: 1,
        };
        await this.endpointStore.create(endpoint);
        await this.audit({ type: 'webhook.endpoint.created', endpointId: endpoint.id, tenantId, principalId: principal.principalId, result: 'success' });
        return endpoint;
      });
  }

  /** Observation API for trusted operators; applications read through invoke('webhooks.read'). */
  async getWebhookEndpoint(tenantId: string, id: string): Promise<WebhookEndpoint | null> {
    const endpoint = await this.endpointStore.get(id);
    if (!endpoint || endpoint.tenantId !== tenantId) {
      return null;
    }
    return endpoint;
  }

  /** Observation API for trusted operators; applications read through invoke('webhooks.read'). */
  async listWebhookEndpoints(tenantId: string): Promise<readonly WebhookEndpoint[]> {
    return this.endpointStore.list(tenantId);
  }

  async disableWebhookEndpoint(input: DisableWebhookEndpointInput, caller: VerifiedPrincipal): Promise<WebhookEndpoint | null> {
    const principal = requireVerifiedPrincipal(caller);
    rejectCallerActor(input, principal);
    const tenantId = resolveTenant(input, principal);
    const endpoint = await this.getWebhookEndpoint(tenantId, input.id);
    if (!endpoint || endpoint.applicationId !== this.gateway().application) return null;
    if (endpoint.disabledAt) return endpoint;

    return this.gateway().execute('webhooks.remove', principal,
      { type: 'webhook_endpoint', tenantId, id: endpoint.id },
      { service: 'webhooks' },
      async () => {
        const disabledAt = this.now().toISOString();
        const updated = await this.endpointStore.disable(endpoint.id, endpoint.__version, disabledAt);
        if (updated) {
          await this.audit({ type: 'webhook.endpoint.disabled', endpointId: updated.id, tenantId, principalId: principal.principalId, result: 'success' });
        }
        return updated;
      });
  }

  /** Queue deliveries of an event to the tenant's registered endpoints. Destinations are never caller-selected. */
  async emitWebhookEvent(input: EmitWebhookEventInput, caller: VerifiedPrincipal): Promise<readonly WebhookDelivery[]> {
    const principal = requireVerifiedPrincipal(caller);
    for (const field of ['url', 'destination', 'endpointId', 'endpointIds', 'signingCredentialRef', 'credentialRef']) {
      if ((input as unknown as Record<string, unknown>)[field] !== undefined) {
        throw new ServiceAuthorityError('INVALID_REQUEST', `"${field}" cannot be chosen when emitting; deliveries go only to registered, credential-bound destinations`);
      }
    }
    const tenantId = resolveTenant(input, principal);
    if (this.allowedEvents && !this.allowedEvents.has(input.type)) {
      throw new ServiceAuthorityError('INVALID_REQUEST', `Webhook event "${input.type}" is not declared in appport.toml`);
    }

    return this.gateway().execute('webhooks.emit', principal,
      { type: 'webhook_event', tenantId, attributes: { eventType: input.type } },
      { service: 'webhooks' },
      async (context) => {
        const endpoints = await this.endpointStore.list(tenantId);
        const matching = endpoints.filter((endpoint) => endpoint.applicationId === context.application && !endpoint.disabledAt && endpoint.events.includes(input.type));
        if (matching.length === 0) return [];
        const eventId = randomUUID();
        const createdAt = this.now().toISOString();
        const deliveries: WebhookDelivery[] = matching.map((endpoint) => ({
          id: randomUUID(),
          tenantId,
          applicationId: context.application,
          endpointId: endpoint.id,
          eventId,
          eventType: input.type,
          payload: input.payload,
          status: 'pending',
          attemptCount: 0,
          createdAt,
          principal: toDurablePrincipal(principal, undefined, context.authorization.decisionId),
          __version: 1,
        }));
        await this.deliveryStore.createMultiple(deliveries);
        for (const delivery of deliveries) {
          await this.audit({ type: 'webhook.delivery.created', deliveryId: delivery.id, endpointId: delivery.endpointId, tenantId, principalId: principal.principalId, result: 'success' });
        }
        return deliveries;
      });
  }

  async getWebhookDelivery(tenantId: string, id: string): Promise<WebhookDelivery | null> {
    const delivery = await this.deliveryStore.get(id);
    if (!delivery || delivery.tenantId !== tenantId) {
      return null;
    }
    return delivery;
  }

  async listWebhookDeliveries(tenantId: string, endpointId?: string, limit?: number): Promise<readonly WebhookDelivery[]> {
    return this.deliveryStore.list(tenantId, endpointId, limit);
  }

  /**
   * Authorized delivery list (`webhooks.deliveries.read`, resource
   * `webhook_delivery`): at most `limit` deliveries (default 50, max 200),
   * filtered by endpoint and/or status. Only deliveries to this application's
   * endpoints are returned. Independent of `webhooks.read`, which covers
   * endpoints only.
   */
  async readWebhookDeliveries(input: WebhookDeliveryQuery & { readonly tenantId?: string }, caller: VerifiedPrincipal): Promise<readonly WebhookDelivery[]> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input, principal);
    const query = deliveryQuery(input);
    return this.gateway().execute('webhooks.deliveries.read', principal,
      { type: 'webhook_delivery', tenantId, attributes: { endpointId: query.endpointId ?? '*', status: query.status ?? '*' } },
      { service: 'webhooks' },
      async (context) => {
        const owned = await this.ownedEndpointIds(tenantId, context.application);
        if (query.endpointId && !owned.has(query.endpointId)) return [];
        const filter = { ...(query.endpointId ? { endpointId: query.endpointId } : {}), ...(query.status ? { status: query.status } : {}) };
        const rows = this.deliveryStore.page
          ? await this.deliveryStore.page(tenantId, filter, query.limit)
          : (await this.deliveryStore.list(tenantId, query.endpointId)).filter((delivery) => !query.status || delivery.status === query.status).slice(0, query.limit);
        return rows.filter((delivery) => owned.has(delivery.endpointId));
      });
  }

  /** One delivery under `webhooks.deliveries.read`; null when absent or not to this application's endpoint. */
  async readWebhookDelivery(input: { readonly id: string; readonly tenantId?: string }, caller: VerifiedPrincipal): Promise<WebhookDelivery | null> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input, principal);
    if (typeof input.id !== 'string' || !input.id) throw new ServiceAuthorityError('INVALID_REQUEST', 'id must be a non-empty string');
    const delivery = await this.getWebhookDelivery(tenantId, input.id);
    // AuthBoundry sees the delivery's endpoint and status as resource attributes.
    return this.gateway().execute('webhooks.deliveries.read', principal,
      { type: 'webhook_delivery', tenantId, id: input.id, attributes: { endpointId: delivery?.endpointId ?? '*', status: delivery?.status ?? '*' } },
      { service: 'webhooks' },
      async (context) => delivery && (await this.ownedEndpointIds(tenantId, context.application)).has(delivery.endpointId) ? delivery : null);
  }

  private async ownedEndpointIds(tenantId: string, application: string): Promise<ReadonlySet<string>> {
    return new Set((await this.endpointStore.list(tenantId)).filter((endpoint) => endpoint.applicationId === application).map((endpoint) => endpoint.id));
  }

  /**
   * Deliver one queued webhook. Each attempt is authorized as the durable
   * principal that emitted the event, before the signing credential is
   * resolved and before any network access.
   */
  async deliverWebhook(tenantId: string, deliveryId: string): Promise<WebhookDeliveryResult> {
    const delivery = await this.deliveryStore.get(deliveryId);
    if (!delivery) return { success: false, error: 'Delivery not found', code: 'INVALID_REQUEST' };
    if (delivery.tenantId !== tenantId) return { success: false, error: 'Tenant mismatch', code: 'DENIED' };
    if (delivery.status === 'delivered' || delivery.status === 'delivering') return { success: true, statusCode: 200 };

    const endpoint = await this.endpointStore.get(delivery.endpointId);
    if (!endpoint || endpoint.tenantId !== tenantId) return { success: false, error: 'Endpoint not found', code: 'INVALID_REQUEST' };
    if (endpoint.applicationId !== this.gateway().application) return { success: false, error: 'Endpoint belongs to a different application', code: 'DENIED' };
    if (endpoint.disabledAt) {
      await this.deliveryStore.updateDelivery(deliveryId, delivery.__version, { status: 'failed', lastError: 'Endpoint is disabled' });
      return { success: false, error: 'Endpoint is disabled', code: 'INVALID_REQUEST' };
    }
    if (!delivery.principal || delivery.principal.tenantId !== tenantId) {
      await this.deliveryStore.updateDelivery(deliveryId, delivery.__version, { status: 'failed', lastError: 'DENIED: delivery has no durable execution principal' });
      await this.audit({ type: 'webhook.delivery.denied', deliveryId, endpointId: endpoint.id, tenantId, principalId: 'anonymous', result: 'failure', reason: 'anonymous' });
      return { success: false, error: 'Delivery has no durable execution principal', code: 'DENIED' };
    }
    if (!endpoint.signingCredentialRef) {
      await this.deliveryStore.updateDelivery(deliveryId, delivery.__version, { status: 'failed', lastError: 'Endpoint has no signing credential reference; re-register it' });
      return { success: false, error: 'Endpoint has no signing credential reference', code: 'INVALID_REQUEST' };
    }

    try {
      await this.gateway().attest(delivery.principal, ['webhooks.emit', 'webhooks.replay']);
    } catch (error) {
      await this.deliveryStore.updateDelivery(deliveryId, delivery.__version, { status: 'failed', lastError: `DENIED: ${error instanceof Error ? error.message : String(error)}` });
      await this.audit({ type: 'webhook.delivery.denied', deliveryId, endpointId: endpoint.id, tenantId, principalId: delivery.principal.principalId, result: 'failure', reason: 'unattested_principal' });
      return failureResult(error);
    }

    const claimed = await this.deliveryStore.claim(deliveryId, delivery.__version);
    if (!claimed) return { success: true, statusCode: 200 };

    const principal = mintVerifiedPrincipal({ ...delivery.principal, runId: `${delivery.id}:${claimed.attemptCount + 1}` }, 'delivery');
    const credentialRef = endpoint.signingCredentialRef;
    let result: WebhookDeliveryResult;
    try {
      result = await this.gateway().execute('webhooks.deliver', principal,
        { type: 'webhook_delivery', tenantId, id: delivery.id, attributes: { endpointId: endpoint.id, destination: new URL(endpoint.url).origin, eventType: delivery.eventType, credentialRef } },
        { service: 'webhooks', provider: 'webhook', credentialRef },
        async (_context, tools) => {
          // Re-resolve and re-check the bound destination on every attempt so a DNS change cannot redirect it.
          const destination = await validateDestination(endpoint.url, this.options.destinationPolicy);
          const payload = deliveryBody(claimed);
          // Each attempt is signed twice: over the payload (X-AppPort-Signature, the documented consumer
          // contract) and over "<timestamp>.<payload>" with this attempt's timestamp (X-AppPort-Signature-V2,
          // X-AppPort-Timestamp), the scheme inbound webhooks verify, so one AppPort application can
          // deliver to another's inbound endpoint and a retried attempt stays inside its time window.
          const timestamp = this.now().toISOString();
          const signatures = await tools.withCredential(credentialRef, 'webhook.sign', (secret) => {
            const key = signingSecretValue(secret.value);
            return { payload: signWebhookPayload(key, payload), timestamped: signWebhookPayload(key, `${timestamp}.${payload}`) };
          });
          const outcome = await this.performHttpDelivery(destination, claimed, payload, signatures, timestamp);
          if (!outcome.success) throw Object.assign(new ServiceAuthorityError('PROVIDER_ERROR', outcome.error ?? 'Webhook delivery failed'), { outcome });
          return outcome;
        });
    } catch (error) {
      result = failureResult(error);
    }
    await this.recordAttempt(claimed, result);
    return result;
  }

  async replayWebhookDelivery(tenantId: string, deliveryId: string, caller: VerifiedPrincipal): Promise<WebhookDelivery | null> {
    const principal = requireVerifiedPrincipal(caller);
    if (principal.tenantId !== tenantId) throw new ServiceAuthorityError('DENIED', 'Cross-tenant service operation denied', { reason: 'tenant_mismatch' });
    const delivery = await this.getWebhookDelivery(tenantId, deliveryId);
    if (!delivery) return null;
    const endpoint = await this.endpointStore.get(delivery.endpointId);
    if (!endpoint || endpoint.disabledAt || endpoint.applicationId !== this.gateway().application) return null;

    // A delivery that succeeded (or is being attempted) is not replayed: replaying it would send the event twice.
    if (delivery.status === 'delivered' || delivery.status === 'delivering') {
      throw new ServiceAuthorityError('INVALID_REQUEST', `Webhook delivery is ${delivery.status}; only a failed, pending or retrying delivery can be replayed`, { reason: `delivery_${delivery.status}` });
    }

    return this.gateway().execute('webhooks.replay', principal,
      { type: 'webhook_delivery', tenantId, id: delivery.id, attributes: { endpointId: endpoint.id, ...(delivery.principal ? { owner: delivery.principal.principalId } : {}) } },
      { service: 'webhooks' },
      async () => {
        // The delivery keeps its durable principal (who emitted the event): every attempt is still
        // authorized as that principal. The replayer is recorded, never made the owner.
        const updated = await this.deliveryStore.updateDelivery(deliveryId, delivery.__version, {
          status: 'pending',
          attemptCount: 0,
          nextAttemptAt: undefined,
          lastAttemptAt: undefined,
          deliveredAt: undefined,
          lastStatusCode: undefined,
          lastError: undefined,
          replayedBy: principal.principalId,
          replayedAt: this.now().toISOString(),
        });
        if (updated) {
          await this.audit({ type: 'webhook.delivery.replayed', deliveryId: updated.id, endpointId: updated.endpointId, tenantId, principalId: principal.principalId, result: 'success' });
        }
        return updated;
      });
  }

  // ---------------------------------------------------------------------------
  // Inbound integrations
  // ---------------------------------------------------------------------------

  /** Register an inbound webhook source. Its principal is always integration:<provider>. */
  async registerIntegration(input: RegisterWebhookIntegrationInput, caller: VerifiedPrincipal): Promise<WebhookIntegration> {
    const principal = requireVerifiedPrincipal(caller);
    rejectCallerActor(input, principal);
    const tenantId = resolveTenant(input, principal);
    if (typeof input.provider !== 'string' || !PROVIDER.test(input.provider)) throw new ServiceAuthorityError('INVALID_REQUEST', 'provider must be a lowercase identifier');
    const credentialRef = requireCredentialRef(input.signingCredentialRef, 'signingCredentialRef');
    const store = this.requireIntegrationStore();

    return this.gateway().execute('webhooks.integrations.register', principal,
      { type: 'webhook_integration', tenantId, attributes: { provider: input.provider, credentialRef } },
      { service: 'webhooks', provider: input.provider, credentialRef },
      async (context) => {
        const integration: WebhookIntegration = {
          id: randomUUID(),
          tenantId,
          applicationId: context.application,
          provider: input.provider,
          principalId: `integration:${input.provider}`,
          signingCredentialRef: credentialRef,
          createdAt: this.now().toISOString(),
          createdBy: principal.principalId,
          __version: 1,
        };
        await store.create(integration);
        await this.audit({ type: 'webhook.integration.registered', integrationId: integration.id, tenantId, principalId: principal.principalId, result: 'success' });
        return integration;
      });
  }

  /** The tenant's inbound integrations: who they run as and which credential reference verifies them (never the secret). */
  async listIntegrations(input: { readonly tenantId?: string }, caller: VerifiedPrincipal): Promise<readonly WebhookIntegration[]> {
    const principal = requireVerifiedPrincipal(caller);
    rejectCallerActor(input, principal);
    const tenantId = resolveTenant(input, principal);
    const store = this.requireIntegrationStore();
    return this.gateway().execute('webhooks.integrations.read', principal,
      { type: 'webhook_integration', tenantId },
      { service: 'webhooks' },
      async () => (await store.list(tenantId)).filter((i) => i.applicationId === this.gateway().application));
  }

  /** One integration's inbound events, newest first: processing state, attempts and recent failures (poisoned ones included). */
  async listInboundEvents(input: { readonly tenantId?: string; readonly integrationId: string; readonly state?: InboundEventState; readonly limit?: number }, caller: VerifiedPrincipal): Promise<readonly InboundEventRecord[]> {
    const principal = requireVerifiedPrincipal(caller);
    rejectCallerActor(input, principal);
    const tenantId = resolveTenant(input, principal);
    const integration = await this.ownIntegration(tenantId, input.integrationId);
    if (input.state !== undefined && !['processing', 'failed', 'processed', 'dead'].includes(input.state)) throw new ServiceAuthorityError('INVALID_REQUEST', 'state must be processing, failed, processed or dead');
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 200);
    const replay = this.options.replayStore;
    if (!replay?.list) throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'This replay store cannot list inbound events');
    return this.gateway().execute('webhooks.integrations.read', principal,
      { type: 'webhook_integration', tenantId, id: integration.id },
      { service: 'webhooks' },
      async () => replay.list!(tenantId, { integrationId: integration.id, ...(input.state ? { state: input.state } : {}), limit }));
  }

  /** Disable an integration: every later delivery to it is refused (404), whatever its signature. */
  async disableIntegration(input: { readonly tenantId?: string; readonly id: string }, caller: VerifiedPrincipal): Promise<WebhookIntegration> {
    const principal = requireVerifiedPrincipal(caller);
    rejectCallerActor(input, principal);
    const tenantId = resolveTenant(input, principal);
    const integration = await this.ownIntegration(tenantId, input.id);
    if (integration.disabledAt) return integration;
    const store = this.requireIntegrationStore();
    if (!store.update) throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'This integration store cannot change integrations');
    return this.gateway().execute('webhooks.integrations.remove', principal,
      { type: 'webhook_integration', tenantId, id: integration.id },
      { service: 'webhooks', provider: integration.provider },
      async () => {
        const updated = await store.update!(integration.id, integration.__version, { disabledAt: this.now().toISOString() });
        if (!updated) throw new ServiceAuthorityError('INVALID_REQUEST', 'The integration changed; read it again and retry');
        await this.audit({ type: 'webhook.integration.disabled', integrationId: integration.id, tenantId, principalId: principal.principalId, result: 'success' });
        return updated;
      });
  }

  /**
   * Rotate the credential that verifies an integration's deliveries: from now on only signatures made
   * with the new credential's secret are accepted. The reference is checked like registration's.
   */
  async rotateIntegrationCredential(input: { readonly tenantId?: string; readonly id: string; readonly signingCredentialRef: string }, caller: VerifiedPrincipal): Promise<WebhookIntegration> {
    const principal = requireVerifiedPrincipal(caller);
    rejectCallerActor(input, principal);
    const tenantId = resolveTenant(input, principal);
    const integration = await this.ownIntegration(tenantId, input.id);
    if (integration.disabledAt) throw new ServiceAuthorityError('INVALID_REQUEST', 'A disabled integration cannot be rotated');
    const credentialRef = requireCredentialRef(input.signingCredentialRef, 'signingCredentialRef');
    const store = this.requireIntegrationStore();
    if (!store.update) throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'This integration store cannot change integrations');
    return this.gateway().execute('webhooks.integrations.rotate', principal,
      { type: 'webhook_integration', tenantId, id: integration.id, attributes: { provider: integration.provider, credentialRef } },
      { service: 'webhooks', provider: integration.provider, credentialRef },
      async () => {
        const updated = await store.update!(integration.id, integration.__version, { signingCredentialRef: credentialRef });
        if (!updated) throw new ServiceAuthorityError('INVALID_REQUEST', 'The integration changed; read it again and retry');
        await this.audit({ type: 'webhook.integration.rotated', integrationId: integration.id, tenantId, principalId: principal.principalId, result: 'success' });
        return updated;
      });
  }

  /** Release a poisoned (dead) inbound event: the sender's next delivery of it runs the handler again. */
  async retryInboundEvent(input: { readonly tenantId?: string; readonly integrationId: string; readonly eventId: string }, caller: VerifiedPrincipal): Promise<InboundEventRecord> {
    const principal = requireVerifiedPrincipal(caller);
    rejectCallerActor(input, principal);
    const tenantId = resolveTenant(input, principal);
    const integration = await this.ownIntegration(tenantId, input.integrationId);
    const replay = this.options.replayStore;
    if (!replay?.release) throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'This replay store cannot release inbound events');
    if (typeof input.eventId !== 'string' || !input.eventId) throw new ServiceAuthorityError('INVALID_REQUEST', 'eventId is required');
    const id = createHash('sha256').update(`${integration.id}:${input.eventId}`).digest('hex');
    return this.gateway().execute('webhooks.inbound.retry', principal,
      { type: 'webhook_integration', tenantId, id: integration.id, attributes: { eventId: input.eventId } },
      { service: 'webhooks', provider: integration.provider },
      async () => {
        const released = await replay.release!(id);
        if (!released) throw new ServiceAuthorityError('NOT_FOUND', 'No such inbound event');
        if (released.state !== 'failed') throw new ServiceAuthorityError('INVALID_REQUEST', `Only a dead event can be released (this one is ${released.state ?? 'processed'})`);
        await this.audit({ type: 'webhook.inbound.released', integrationId: integration.id, tenantId, principalId: principal.principalId, result: 'success', reason: input.eventId });
        return released;
      });
  }

  private async ownIntegration(tenantId: string, id: unknown): Promise<WebhookIntegration> {
    if (typeof id !== 'string' || !id) throw new ServiceAuthorityError('INVALID_REQUEST', 'integration id is required');
    const integration = await this.requireIntegrationStore().get(id);
    // Another tenant's or application's integration does not exist for this caller.
    if (!integration || integration.tenantId !== tenantId || integration.applicationId !== this.gateway().application) throw new ServiceAuthorityError('NOT_FOUND', 'Webhook integration not found');
    return integration;
  }

  registerInboundHandler(provider: string, handler: InboundWebhookHandler): void {
    if (!PROVIDER.test(provider)) throw new Error('provider must be a lowercase identifier');
    if (this.reservedInbound.has(provider)) throw new Error(`Inbound events of "${provider}" are handled by the integration host's sync; read them with integrations.events.read`);
    this.inboundHandlers.set(provider, handler);
  }

  /**
   * @internal The integration host takes a provider's inbound events for its sync engine: its handler is set, and an
   * application handler for the same provider is refused (it would silently replace the sync).
   */
  reserveInboundHandler(provider: string, handler: InboundWebhookHandler): void {
    if (!PROVIDER.test(provider)) throw new Error('provider must be a lowercase identifier');
    this.inboundHandlers.set(provider, handler);
    this.reservedInbound.add(provider);
  }

  /** @internal An inbound integration record, unauthorized: for the integration host, which authorizes its own use. */
  async inboundIntegration(id: string): Promise<WebhookIntegration | null> {
    return (await this.options.integrationStore?.get(id)) ?? null;
  }

  /**
   * Verify a provider's inbound deliveries in its own signature format (Stripe's `Stripe-Signature`,
   * GitHub's `X-Hub-Signature-256`, …) instead of AppPort's. Integrations of `provider` are then
   * verified only by `verifier`; every other provider keeps AppPort's scheme (the default). The
   * verifier has `@appport/core`'s `webhooks.verify` shape, so a provider package's `webhooks`
   * declaration can be passed as is.
   */
  registerInboundVerifier(provider: string, verifier: InboundWebhookVerifier): void {
    if (!PROVIDER.test(provider)) throw new Error('provider must be a lowercase identifier');
    if (!verifier || typeof verifier.verify !== 'function') throw new Error('verifier must have verify(raw, headers, secrets, now)');
    this.inboundVerifiers.set(provider, verifier);
  }

  /**
   * Accept an inbound webhook. Flow: resolve the durable integration, derive
   * its principal, authorize webhooks.receive, resolve the signing credential
   * through AuthBoundry, verify the signature (AppPort's scheme, or the
   * provider's registered verifier), durably reject replays, then hand the
   * event to the application as the integration principal.
   */
  async receiveWebhook(request: InboundWebhookRequest): Promise<InboundWebhookResult> {
    const store = this.requireIntegrationStore();
    const replay = this.options.replayStore;
    if (!replay) throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'Inbound webhooks require a durable replay store');
    const integration = typeof request.integrationId === 'string' ? await store.get(request.integrationId) : null;
    if (!integration || integration.disabledAt) throw new ServiceAuthorityError('NOT_FOUND', 'Webhook integration not found');

    const verifier = this.inboundVerifiers.get(integration.provider);
    const rawBody = typeof request.rawBody === 'string' || request.rawBody instanceof Uint8Array ? request.rawBody : undefined;
    // AppPort's own scheme: its headers and timestamp window are checked before anything is authorized.
    let appport: { readonly eventId: string; readonly timestamp: string; readonly signature: string; readonly sentAt: number; readonly body: string } | undefined;
    if (!verifier) {
      const eventId = header(request.headers, 'x-appport-event-id');
      const timestamp = header(request.headers, 'x-appport-timestamp');
      // An AppPort Services delivery carries both signatures: prefer the timestamped one (V2). A sender
      // that signs only "<timestamp>.<body>" sends it as X-AppPort-Signature, verified the same way.
      const signature = header(request.headers, 'x-appport-signature-v2') ?? header(request.headers, 'x-appport-signature');
      if (!eventId || !timestamp || !signature || rawBody === undefined) {
        throw new ServiceAuthorityError('INVALID_REQUEST', 'Inbound webhook requires event id, timestamp, signature, and body');
      }
      const sentAt = Date.parse(timestamp);
      const tolerance = this.options.inboundToleranceMs ?? DEFAULT_INBOUND_TOLERANCE_MS;
      if (!Number.isFinite(sentAt) || Math.abs(this.now().getTime() - sentAt) > tolerance) {
        await this.audit({ type: 'webhook.inbound.rejected', integrationId: integration.id, tenantId: integration.tenantId, principalId: integration.principalId, result: 'failure', reason: 'stale_timestamp' });
        throw new ServiceAuthorityError('DENIED', 'Inbound webhook timestamp is outside the accepted window', { reason: 'stale_timestamp' });
      }
      appport = { eventId, timestamp, signature, sentAt, body: typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8') };
    } else if (rawBody === undefined) {
      throw new ServiceAuthorityError('INVALID_REQUEST', 'Inbound webhook requires a body');
    }

    // Identity comes from the integration record only; nothing in the payload is consulted.
    const principal = mintVerifiedPrincipal({
      principalId: integration.principalId,
      principalType: 'integration',
      tenantId: integration.tenantId,
      applicationId: integration.applicationId,
    }, 'integration');

    try {
      const result = await this.gateway().execute('webhooks.receive', principal,
        // A provider's event id is known only after its signature is verified, so it is not part of the authorized resource.
        { type: 'webhook_integration', tenantId: integration.tenantId, id: integration.id, attributes: { provider: integration.provider, ...(appport ? { eventId: appport.eventId } : {}), credentialRef: integration.signingCredentialRef } },
        { service: 'webhooks', provider: integration.provider, credentialRef: integration.signingCredentialRef },
        async (context, tools) => {
          let event: { readonly eventId: string; readonly timestamp: string; readonly payload: unknown; readonly providerEventId?: string; readonly type?: string };
          if (appport) {
            const { timestamp, signature, body } = appport;
            // Any of the credential's current secrets verifies (more than one during a rotation).
            const valid = await tools.withCredential(integration.signingCredentialRef, 'webhook.verify',
              (secret) => signingSecretValues(secret.value).some((value) => verifyWebhookSignature(value, `${timestamp}.${body}`, signature)));
            if (!valid) throw new ServiceAuthorityError('DENIED', 'Inbound webhook signature is invalid', { reason: 'invalid_signature' });
            // A body that is not JSON is the sender's error, every time: refused before the event is recorded.
            let payload: unknown;
            try {
              payload = JSON.parse(body);
            } catch {
              throw new ServiceAuthorityError('INVALID_REQUEST', 'Inbound webhook body must be JSON');
            }
            event = { eventId: appport.eventId, timestamp: new Date(appport.sentAt).toISOString(), payload };
          } else {
            const raw = typeof rawBody === 'string' ? new Uint8Array(Buffer.from(rawBody, 'utf8')) : new Uint8Array(rawBody!);
            // The secrets exist only inside this callback; the verifier sees them, nothing keeps them.
            const verified = await tools.withCredential(integration.signingCredentialRef, 'webhook.verify',
              (secret) => verifier!.verify(raw, lowerCaseHeaders(request.headers), signingSecretValues(secret.value), this.now()));
            const accepted = acceptVerifiedEvent(verified);
            event = { eventId: `${integration.provider}:${accepted.id}`, timestamp: accepted.occurredAt, payload: accepted.payload, providerEventId: accepted.id, type: accepted.type };
          }
          const eventId = event.eventId;
          const identity = {
            id: createHash('sha256').update(`${integration.id}:${eventId}`).digest('hex'),
            integrationId: integration.id,
            provider: integration.provider,
            eventId,
            eventTimestamp: event.timestamp,
            acceptedAt: this.now().toISOString(),
            tenantId: integration.tenantId,
          };
          const handler = this.inboundHandlers.get(integration.provider);
          const run = () => handler
            ? handler({ event: { integrationId: integration.id, provider: integration.provider, ...event }, principal, context })
            : Promise.resolve(undefined);

          // A store without the processing lifecycle: the event is recorded once, before the handler (as before).
          if (!replay.claim || !replay.complete || !replay.fail) {
            if (!(await replay.accept(identity))) throw new ServiceAuthorityError('DENIED', 'Inbound webhook event was already accepted', { reason: 'replayed' });
            const handled = await run();
            return { accepted: true, eventId, ...(handled === undefined ? {} : { result: handled }) };
          }

          // Received is not processed: an attempt claims the event, and only a completed handler marks it processed.
          const maxAttempts = this.options.inboundMaxAttempts ?? DEFAULT_INBOUND_MAX_ATTEMPTS;
          const claim = await replay.claim(identity, { now: this.now(), leaseMs: this.options.inboundLeaseMs ?? DEFAULT_INBOUND_LEASE_MS, maxAttempts });
          if (claim.outcome !== 'claimed') {
            if (claim.outcome === 'processed') throw new ServiceAuthorityError('DENIED', 'Inbound webhook event was already processed', { reason: 'replayed' });
            if (claim.outcome === 'poisoned') throw new ServiceAuthorityError('DENIED', 'Inbound webhook event failed too many times; an operator must release it', { reason: 'poisoned' });
            // Another attempt holds it right now: retryable (a 5xx to the sender), and it changes nothing here.
            throw new ServiceAuthorityError('PROVIDER_ERROR', 'Inbound webhook event is being processed; retry later', { reason: 'in_progress' });
          }
          let handled: unknown;
          try {
            handled = await run();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const state = await replay.fail(identity.id, claim.version, this.now(), message, maxAttempts);
            await this.audit({ type: state === 'dead' ? 'webhook.inbound.poisoned' : 'webhook.inbound.failed', integrationId: integration.id, tenantId: integration.tenantId, principalId: principal.principalId, result: 'failure', reason: `attempt ${claim.attempt}: ${message.slice(0, 200)}` }).catch(() => undefined);
            throw error;
          }
          await replay.complete(identity.id, claim.version, this.now());
          return { accepted: true, eventId, ...(handled === undefined ? {} : { result: handled }) };
        });
      await this.audit({ type: 'webhook.inbound.accepted', integrationId: integration.id, tenantId: integration.tenantId, principalId: principal.principalId, result: 'success' });
      return result;
    } catch (error) {
      await this.audit({ type: 'webhook.inbound.rejected', integrationId: integration.id, tenantId: integration.tenantId, principalId: principal.principalId, result: 'failure', reason: isServiceAuthorityError(error) ? error.details.reason ?? error.code : 'handler_failed' }).catch(() => undefined);
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private gateway(): ServiceGateway {
    if (!this.options.authority) throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'Webhooks have no AuthBoundry authority configured');
    return this.options.authority;
  }

  private requireIntegrationStore(): WebhookIntegrationStore {
    if (!this.options.integrationStore) throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'Inbound webhook integrations are not configured');
    return this.options.integrationStore;
  }

  private async audit(event: Omit<Parameters<WebhookAuditSink['record']>[0], 'id' | 'timestamp'>): Promise<void> {
    await this.auditSink.record({ id: randomUUID(), timestamp: this.now().toISOString(), ...event });
  }

  private async recordAttempt(claimed: WebhookDelivery, result: WebhookDeliveryResult): Promise<void> {
    const now = this.now().toISOString();
    const principalId = claimed.principal?.principalId ?? 'anonymous';
    if (result.success) {
      await this.deliveryStore.updateDelivery(claimed.id, claimed.__version, { status: 'delivered', deliveredAt: now, attemptCount: claimed.attemptCount + 1, lastStatusCode: result.statusCode });
      await this.audit({ type: 'webhook.delivery.delivered', deliveryId: claimed.id, endpointId: claimed.endpointId, tenantId: claimed.tenantId, principalId, result: 'success' });
      return;
    }
    if (result.code === 'DENIED' || result.code === 'INVALID_REQUEST') {
      await this.deliveryStore.updateDelivery(claimed.id, claimed.__version, { status: 'failed', lastError: `${result.code}: ${result.error}` });
      await this.audit({ type: result.code === 'DENIED' ? 'webhook.delivery.denied' : 'webhook.delivery.failed', deliveryId: claimed.id, endpointId: claimed.endpointId, tenantId: claimed.tenantId, principalId, result: 'failure', reason: result.code });
      return;
    }
    if (result.code === 'AUTHORITY_UNAVAILABLE' || result.code === 'AUTHORIZATION_TIMEOUT') {
      // No effect happened; retry later without consuming a provider attempt.
      await this.deliveryStore.updateDelivery(claimed.id, claimed.__version, {
        status: 'retrying',
        nextAttemptAt: new Date(this.now().getTime() + INITIAL_RETRY_DELAY_MS).toISOString(),
        lastError: `${result.code}: ${result.error}`,
      });
      return;
    }
    const isTerminal = result.statusCode !== undefined && ((result.statusCode >= 300 && result.statusCode < 400)
      || (result.statusCode >= 400 && result.statusCode < 500 && result.statusCode !== 408 && result.statusCode !== 429));
    if (isTerminal || claimed.attemptCount + 1 >= this.maxRetryAttempts) {
      await this.deliveryStore.updateDelivery(claimed.id, claimed.__version, { status: 'failed', lastError: result.error || 'Unknown error', attemptCount: claimed.attemptCount + 1, lastStatusCode: result.statusCode });
      await this.audit({ type: 'webhook.delivery.failed', deliveryId: claimed.id, endpointId: claimed.endpointId, tenantId: claimed.tenantId, principalId, result: 'failure', reason: 'PROVIDER_ERROR' });
      return;
    }
    await this.deliveryStore.updateDelivery(claimed.id, claimed.__version, {
      status: 'retrying',
      nextAttemptAt: new Date(this.now().getTime() + INITIAL_RETRY_DELAY_MS * Math.pow(2, claimed.attemptCount)).toISOString(),
      lastError: result.error || 'Unknown error',
      attemptCount: claimed.attemptCount + 1,
      lastStatusCode: result.statusCode,
    });
  }

  /**
   * POST to the validated address only. Redirects are never followed and the
   * connection is pinned to the address that passed destination policy.
   */
  private performHttpDelivery(destination: ValidatedDestination, delivery: WebhookDelivery, payload: string, signatures: { payload: string; timestamped: string }, timestamp: string): Promise<WebhookDeliveryResult> {
    const { url, address } = destination;
    const pinned: LookupFunction = (_hostname, options, callback) => {
      if ((options as { all?: boolean }).all) (callback as unknown as (error: null, addresses: { address: string; family: number }[]) => void)(null, [{ address: address.address, family: address.family }]);
      else callback(null, address.address, address.family);
    };
    const client = url.protocol === 'https:' ? https : http;
    return new Promise((resolve) => {
      const req = client.request({
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        agent: false,
        lookup: pinned,
        ...(url.protocol === 'https:' ? { servername: url.hostname } : {}),
        headers: {
          'Content-Type': 'application/json',
          'X-AppPort-Signature': signatures.payload,
          'X-AppPort-Signature-V2': signatures.timestamped,
          'X-AppPort-Timestamp': timestamp,
          'X-AppPort-Event-Id': delivery.eventId,
          'Content-Length': Buffer.byteLength(payload),
          Connection: 'close',
        },
        timeout: this.requestTimeoutMs,
      }, (res) => {
        res.resume();
        res.on('end', () => {
          const statusCode = res.statusCode ?? 500;
          if (statusCode >= 200 && statusCode < 300) resolve({ success: true, statusCode });
          else if (statusCode >= 300 && statusCode < 400) resolve({ success: false, statusCode, error: `HTTP ${statusCode}: redirects are not followed (destination policy)`, code: 'PROVIDER_ERROR' });
          else if (statusCode === 408 || statusCode === 429 || statusCode >= 500) resolve({ success: false, statusCode, error: `HTTP ${statusCode} (retryable)`, code: 'PROVIDER_ERROR' });
          else resolve({ success: false, statusCode, error: `HTTP ${statusCode}`, code: 'PROVIDER_ERROR' });
        });
      });
      req.on('error', (error) => resolve({ success: false, error: `Network error: ${error instanceof Error ? error.message : String(error)}`, code: 'PROVIDER_ERROR' }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ success: false, error: 'Request timeout (retryable)', code: 'PROVIDER_ERROR' });
      });
      req.end(payload);
    });
  }
}

function deliveryQuery(input: WebhookDeliveryQuery): Required<Pick<WebhookDeliveryQuery, 'limit'>> & WebhookDeliveryQuery {
  const limit = input.limit ?? DEFAULT_WEBHOOK_DELIVERY_PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_WEBHOOK_DELIVERY_PAGE) {
    throw new ServiceAuthorityError('INVALID_REQUEST', `limit must be an integer from 1 to ${MAX_WEBHOOK_DELIVERY_PAGE}`);
  }
  if (input.endpointId !== undefined && (typeof input.endpointId !== 'string' || !input.endpointId)) throw new ServiceAuthorityError('INVALID_REQUEST', 'endpointId must be a non-empty string');
  if (input.status !== undefined && !WEBHOOK_DELIVERY_STATUSES.includes(input.status)) {
    throw new ServiceAuthorityError('INVALID_REQUEST', `status must be one of ${WEBHOOK_DELIVERY_STATUSES.join(', ')}`);
  }
  return { ...(input.endpointId ? { endpointId: input.endpointId } : {}), ...(input.status ? { status: input.status } : {}), limit };
}

function deliveryBody(delivery: WebhookDelivery): string {
  return JSON.stringify({ id: delivery.id, eventId: delivery.eventId, type: delivery.eventType, data: delivery.payload, timestamp: delivery.createdAt });
}

function failureResult(error: unknown): WebhookDeliveryResult {
  const outcome = (error as { outcome?: WebhookDeliveryResult }).outcome;
  if (outcome) return outcome;
  if (isServiceAuthorityError(error)) {
    const code = error.code === 'UNAUTHENTICATED' || error.code === 'NOT_FOUND' ? 'DENIED' : error.code === 'CUSTODY_READ_ONLY' ? 'AUTHORITY_UNAVAILABLE' : error.code === 'QUOTA_EXCEEDED' || error.code === 'CONFLICT' ? 'INVALID_REQUEST' : error.code;
    return { success: false, error: error.message, code };
  }
  return { success: false, error: error instanceof Error ? error.message : String(error), code: 'PROVIDER_ERROR' };
}

/** Header names lower-cased, repeated headers as their first value (the verifier contract's `headers`). */
function lowerCaseHeaders(headers: InboundWebhookRequest['headers']): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === 'string' && !(key.toLowerCase() in out)) out[key.toLowerCase()] = first;
  }
  return out;
}

/**
 * A verifier's answer as the host acts on it. A refusal becomes the same error AppPort's own scheme
 * raises for the same cause (a bad signature or stale timestamp is DENIED; a missing header or
 * malformed body is the sender's INVALID_REQUEST), so it is recorded and audited identically. An
 * answer that is neither a refusal nor a well-formed event is refused as malformed.
 */
function acceptVerifiedEvent(answer: unknown): VerifiedInboundWebhookEvent {
  if (answer && typeof answer === 'object' && (answer as { refused?: unknown }).refused === true) {
    const reason = String((answer as { reason?: unknown }).reason);
    const message = typeof (answer as { message?: unknown }).message === 'string' ? (answer as { message: string }).message : 'Inbound webhook refused';
    if (reason === 'bad_signature') throw new ServiceAuthorityError('DENIED', `Inbound webhook signature is invalid: ${message}`, { reason: 'invalid_signature' });
    if (reason === 'stale_timestamp') throw new ServiceAuthorityError('DENIED', `Inbound webhook timestamp is outside the accepted window: ${message}`, { reason: 'stale_timestamp' });
    throw new ServiceAuthorityError('INVALID_REQUEST', `Inbound webhook refused: ${message}`, { reason: reason === 'missing_header' ? 'missing_header' : 'malformed' });
  }
  const event = answer as Partial<VerifiedInboundWebhookEvent> | null;
  if (!event || typeof event !== 'object' || typeof event.id !== 'string' || !event.id || typeof event.type !== 'string'
    || typeof event.occurredAt !== 'string' || !Number.isFinite(Date.parse(event.occurredAt))) {
    throw new ServiceAuthorityError('INVALID_REQUEST', 'Inbound webhook verifier returned neither an event nor a refusal', { reason: 'malformed' });
  }
  return { id: event.id, type: event.type, occurredAt: new Date(event.occurredAt).toISOString(), payload: event.payload };
}

function header(headers: InboundWebhookRequest['headers'], name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()] ?? Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? value[0] : value;
}

