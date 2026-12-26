/**
 * The integration host: AppPort Services owns durable connections; AuthBoundry decides every use;
 * the host's custody keeps every credential; provider packages (`appport.provider/2`) contain only
 * provider-specific code.
 *
 *   connect      integrations.connect   → AuthBoundry → custody (PKCE verifier / API key) → connection row
 *   callback     integrations.callback  → state (single use, same principal) → token exchange → custody
 *   call         <provider>.<operation> → connection checks (tenant, owner, state, scopes)
 *                                        → AuthBoundry → core pipeline (schema, idempotency, effect record)
 *                                        → provider handler → connection.fetch (host attaches the credential,
 *                                          renews it when due, sends only to the provider's allowed hosts)
 *   revoke       integrations.revoke    → provider revocation (RFC 7009) → connection revoked → custody removed
 *
 * Making a connection grants nothing. A call is allowed only when AuthBoundry allows the provider
 * capability for the caller on that connection; a person's connection is used only for that person.
 */
import { randomUUID } from 'node:crypto';

import {
  createApplication,
  instantiateProvider,
  isProviderError,
  providerError,
  type ApiKeyStrategy,
  type ConnectionStrategy,
  type AppPortApplication,
  type OAuth2Strategy,
  type ProviderCapability,
  type ProviderConnection,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
  type ProviderInstance,
} from '@appport/core';
import { permissionAuthorizer } from '@appport/authorization';
import { createRequest } from '@appport/protocol';
import type { StateFirstDB } from '@feltdb/core';

import { formatCredentialRef, type CredentialRef } from '../authority/credentials.js';
import type { ServiceExecutionContext, ServiceResource } from '../authority/context.js';
import type { WebhookDestinationPolicy } from '../authority/destination.js';
import { isServiceAuthorityError, ServiceAuthorityError, type ServiceFailureCode } from '../authority/errors.js';
import type { EffectTools, ServiceGateway } from '../authority/gateway.js';
import { sendOutboundRequest } from '../authority/outbound.js';
import { requireVerifiedPrincipal, resolveTenant, type VerifiedPrincipal } from '../authority/principal.js';
import type { ServiceCapability } from '../authority/manifest.js';
import { secretText } from '../connectors/service.js';
import type { WebhookService } from '../webhooks/service.js';
import type { JobService } from '../jobs/service.js';
import { IntegrationSync, type CalendarEventListener, type CreateSubscriptionInput } from './sync.js';
import { InboundEvents, type InboundEventListener, type InteractionHandler } from './inbound-events.js';
import { isUsable, nextState, type ConnectionEvent, type ConnectionState } from './lifecycle.js';
import {
  connectionView,
  type ConnectResult,
  type IntegrationConnection,
  type IntegrationConnectionView,
  type IntegrationsOptions,
  type PendingAuthorization,
} from './models.js';
import {
  authorizationUrl,
  decodeMaterial,
  encodeMaterial,
  parseTokenResponse,
  randomToken,
  stateDigest,
  tokenEndpointRequest,
  unrequestedScopes,
  type ConnectionMaterial,
  type OAuthHttpRequest,
  type TokenEndpointResult,
} from './oauth.js';
import {
  capabilityScopes,
  describeProvider,
  integrationManagementCapabilities,
  providerServiceCapabilities,
  registerProvider,
  type ProviderDescriptor,
  type RegisteredProvider,
} from './registry.js';
import {
  callScope,
  IntegrationAuthorizationStore,
  IntegrationCallRecorder,
  IntegrationConnectionStore,
  IntegrationIdempotencyStore,
  type IntegrationCallRecord,
} from './store.js';

const DEFAULT_AUTHORIZATION_TTL_MS = 10 * 60_000;
const DEFAULT_REFRESH_SKEW_MS = 60_000;
const DEFAULT_REFRESH_LEASE_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** `lastUsedAt` / `lastEventAt` are written at most this often per connection (they are health signals, not logs). */
const LAST_SEEN_RESOLUTION_MS = 60_000;
const MAX_CREDENTIAL_BYTES = 64 * 1024;
/** Headers a provider may never set: the host attaches the credential. */
const HOST_OWNED_HEADERS = /^(authorization|proxy-authorization|cookie|host|content-length|connection|transfer-encoding)$/i;

/** A provider call's failure, with the provider's normalized error when there was one. */
export class IntegrationError extends ServiceAuthorityError {
  constructor(
    code: ServiceFailureCode,
    message: string,
    details: ServiceAuthorityError['details'] = {},
    /** `ProviderError` fields (code, status, providerCode, retryable, outcome, retryAfterMs), never provider text. */
    readonly providerError?: Readonly<Record<string, unknown>>,
    /** The call record id (the request id): what an operator settles an unknown outcome by. */
    readonly callId?: string,
    /** What the provider said about a failure that the capability declares (`integration.failures`), beside its code in `details.reason`. */
    readonly failureDetails?: Readonly<Record<string, unknown>>,
  ) {
    super(code, message, details);
    this.name = 'IntegrationError';
  }
}

export interface IntegrationServiceOptions extends IntegrationsOptions {
  readonly db: StateFirstDB;
  readonly gateway: ServiceGateway;
  readonly destinationPolicy?: WebhookDestinationPolicy;
  /** Inbound webhooks: each provider's `webhooks` verifier is registered with it. */
  readonly webhooks?: WebhookService;
  readonly now?: () => Date;
}

/** `integrations.connect` input. */
export interface ConnectInput {
  readonly tenantId?: string;
  readonly provider: string;
  /** `oauth2`, `apiKey`, or a custom strategy name. Default: the provider's first strategy this host can run. */
  readonly strategy?: string;
  /** Default `application` when the provider allows it, else `person` (the caller). */
  readonly owner?: 'application' | 'person';
  /** OAuth: a subset of the strategy's declared scopes. Default: all of them. */
  readonly scopes?: readonly string[];
  /** API key or custom strategies: the credential, handed straight to custody. Never stored or echoed. */
  readonly value?: string;
  /** Reauthorize this existing connection instead of creating one (OAuth). */
  readonly connectionId?: string;
  readonly label?: string;
}

export interface CallbackInput {
  readonly tenantId?: string;
  readonly state: string;
  readonly code?: string;
  /** The provider's `error` parameter (e.g. `access_denied`) when the person refused consent. */
  readonly error?: string;
}

/** Input of a provider capability call through `services.invoke('<provider>.<operation>', …)`. */
export interface ProviderInvokeInput {
  readonly tenantId?: string;
  /** The connection to use. Required, except for a hosted provider, which has none. */
  readonly connectionId?: string;
  readonly input?: unknown;
  /** Required by consequential operations that declare `idempotency.required`; derived from the intent. */
  readonly idempotencyKey?: string;
  readonly requestId?: string;
}

interface StartedProvider {
  readonly instance: ProviderInstance<unknown>;
  readonly application: AppPortApplication;
  readonly stop: AbortController;
}

/** Per-call state the host connection and the stores read. */
interface CallState {
  connection: IntegrationConnection;
  readonly provider: RegisteredProvider;
  readonly context: ServiceExecutionContext;
  readonly tools: EffectTools;
  rawCredentialUsed: boolean;
}

export class IntegrationService {
  readonly providers: ReadonlyMap<string, RegisteredProvider>;
  /** The gateway entries this host contributes (management operations and every provider operation). */
  readonly capabilities: readonly ServiceCapability[];
  private readonly connections: IntegrationConnectionStore;
  private readonly authorizations: IntegrationAuthorizationStore;
  readonly recorder: IntegrationCallRecorder;
  private readonly idempotency: IntegrationIdempotencyStore;
  private readonly started = new Map<string, Promise<StartedProvider>>();
  private readonly renewals = new Map<string, Promise<ConnectionMaterial>>();
  private readonly activeCalls = new WeakMap<object, CallState>();
  private readonly now: () => Date;
  private closed = false;
  private gatewayRef?: ServiceGateway;
  /** The calendar sync engine; present when a provider registration declares a sync adapter. */
  readonly sync?: IntegrationSync;
  readonly inbound?: InboundEvents;

  constructor(private readonly options: Omit<IntegrationServiceOptions, 'gateway'> & { readonly gateway?: ServiceGateway }) {
    const providers = new Map<string, RegisteredProvider>();
    for (const registration of options.providers ?? []) {
      const provider = registerProvider(registration);
      if (providers.has(provider.id)) throw new TypeError(`Integration provider "${provider.id}" is registered twice`);
      providers.set(provider.id, provider);
    }
    this.providers = providers;
    const syncing = [...providers.values()].some((provider) => provider.registration.sync);
    const eventing = [...providers.values()].some((provider) => provider.registration.events);
    this.capabilities = Object.freeze([...integrationManagementCapabilities(syncing, eventing, [...providers.values()].some((provider) => !provider.definition.connections)), ...[...providers.values()].flatMap(providerServiceCapabilities)]);
    this.connections = new IntegrationConnectionStore(options.db);
    this.authorizations = new IntegrationAuthorizationStore(options.db);
    this.recorder = new IntegrationCallRecorder(options.db);
    this.idempotency = new IntegrationIdempotencyStore(options.db);
    this.now = options.now ?? (() => new Date());
    this.gatewayRef = options.gateway;
    if (syncing) {
      this.sync = new IntegrationSync({
        db: options.db,
        now: this.now,
        gateway: () => this.gateway,
        provider: (id) => this.providers.get(id),
        connection: (tenantId, id) => this.connections.get(tenantId, this.gateway.application, id),
        assertOwnerUse: (connection, principal) => this.assertOwnerUse(connection, principal),
        call: (capability, input, principal) => this.call(capability, input, principal),
      }, options.sync);
    }
    if (eventing) {
      this.inbound = new InboundEvents({
        db: options.db,
        now: this.now,
        gateway: () => this.gateway,
        provider: (id) => this.providers.get(id),
        connections: (tenantId, applicationId, provider) => this.connections.list(tenantId, applicationId, { provider }),
        connection: (tenantId, id) => this.connections.get(tenantId, this.gateway.application, id),
        assertOwnerUse: (connection, principal) => this.assertOwnerUse(connection, principal),
        resource: (connection, extra) => this.connectionResource(connection, extra),
        credentialWithdrawn: async (connection, code) => { await this.tryMove(connection, 'credential_rejected', { lastError: { code, at: this.now().toISOString() } }); },
        touched: async (connection, at) => {
          const current = await this.connections.get(connection.tenantId, connection.applicationId, connection.id);
          if (current && (!current.lastEventAt || Date.parse(at) - Date.parse(current.lastEventAt) >= LAST_SEEN_RESOLUTION_MS)) await this.tryUpdate(current, { lastEventAt: at });
        },
      });
    }
    if (options.webhooks) this.attachWebhooks(options.webhooks);
  }

  /** Inbound provider events (recorded, authorized), in process, after they are durable. `integrations.inbound_events.read` is the record. */
  onInboundEvent(listener: InboundEventListener): () => void {
    return this.requireInbound().onEvent(listener);
  }

  /** The application's synchronous answer to a provider's interactions (Slack block actions, modal submissions). */
  onInteraction(provider: string, handler: InteractionHandler): () => void {
    return this.requireInbound().onInteraction(provider, handler);
  }

  private requireInbound(): InboundEvents {
    if (!this.inbound) throw new ServiceAuthorityError('INVALID_REQUEST', 'No installed provider declares inbound events', { reason: 'events_unsupported' });
    return this.inbound;
  }

  /** Registers each provider's webhook verifier with inbound webhooks (durable intake, replay protection, dedupe). */
  attachWebhooks(webhooks: WebhookService): void {
    for (const provider of this.providers.values()) {
      if (provider.definition.webhooks) webhooks.registerInboundVerifier(provider.id, provider.definition.webhooks);
    }
    this.sync?.attachWebhooks(webhooks, this.providers.values());
    this.inbound?.attachWebhooks(webhooks, this.providers.values());
  }

  /** @internal createServices: sync runs its background work (sync after a notification, renewal, reconciliation) as system jobs. */
  attachJobs(jobs: JobService): void {
    this.sync?.attachJobs(jobs);
  }

  /** Newly recorded calendar events, in process (best effort; `integrations.events.read` is the durable record). */
  onCalendarEvent(listener: CalendarEventListener): () => void {
    if (!this.sync) throw new ServiceAuthorityError('INVALID_REQUEST', 'No installed provider syncs', { reason: 'sync_unsupported' });
    return this.sync.onCalendarEvent(listener);
  }

  /**
   * A provider's validation handshake on an inbound webhook endpoint (Microsoft Graph's `validationToken`), answered
   * only while one of that endpoint's subscriptions is being created. Null: not a handshake this host answers.
   */
  handshake(input: { readonly integrationId: string; readonly query: URLSearchParams }): Promise<{ status: number; contentType: string; body: string } | null> {
    return this.sync ? this.sync.handshake(input) : Promise.resolve(null);
  }

  /** @internal createServices binds the gateway after it is built with this host's capabilities. */
  bindGateway(gateway: ServiceGateway): void {
    this.gatewayRef = gateway;
  }

  private requireSync(): IntegrationSync {
    if (!this.sync) throw new ServiceAuthorityError('INVALID_REQUEST', 'No installed provider syncs', { reason: 'sync_unsupported' });
    return this.sync;
  }

  private get gateway(): ServiceGateway {
    if (!this.gatewayRef) throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'Integrations have no gateway');
    return this.gatewayRef;
  }

  /** Whether `capability` is an operation of an installed provider. */
  isProviderCapability(capability: string): boolean {
    const provider = this.providerOf(capability);
    return Boolean(provider?.capabilities.has(capability));
  }

  /** Whether `capability` is handled by this host (management or provider operation). */
  handles(capability: string): boolean {
    return this.capabilities.some((entry) => entry.name === capability);
  }

  /** The dispatcher for every capability this host contributes. */
  invoke(capability: string, input: Record<string, unknown>, principal: VerifiedPrincipal): Promise<unknown> {
    switch (capability) {
      case 'integrations.providers.read': return this.listProviders(input, principal);
      case 'integrations.connections.read': return typeof input.connectionId === 'string' ? this.getConnection(input as never, principal) : this.listConnections(input as never, principal);
      case 'integrations.connect': return this.connect(input as unknown as ConnectInput, principal);
      case 'integrations.callback': return this.callback(input as unknown as CallbackInput, principal);
      case 'integrations.refresh': return this.refresh(input as never, principal);
      case 'integrations.disable': return this.setEnabled(input as never, principal, false);
      case 'integrations.enable': return this.setEnabled(input as never, principal, true);
      case 'integrations.revoke': return this.revoke(input as never, principal);
      case 'integrations.calls.read': return this.listCalls(input as never, principal);
      case 'integrations.subscriptions.create': return this.requireSync().create(input as unknown as CreateSubscriptionInput, principal);
      case 'integrations.subscriptions.read': return this.requireSync().read(input as never, principal);
      case 'integrations.subscriptions.delete': return this.requireSync().delete(input as never, principal);
      case 'integrations.sync.run': return this.requireSync().runNow(input as never, principal);
      case 'integrations.events.read': return this.requireSync().readEvents(input as never, principal);
      case 'integrations.inbound_events.read': return this.requireInbound().read(input as never, principal);
      case 'integrations.inbound_events.deliver': throw new ServiceAuthorityError('INVALID_REQUEST', 'integrations.inbound_events.deliver is decided for inbound deliveries, not invoked');
      case 'integrations.providers.start': throw new ServiceAuthorityError('INVALID_REQUEST', 'integrations.providers.start is decided when the host starts a provider, not on request');
      case 'integrations.subscriptions.maintain': throw new ServiceAuthorityError('INVALID_REQUEST', 'integrations.subscriptions.maintain runs as a system job, not on request');
      default:
        if (this.isProviderCapability(capability)) return this.call(capability, input as unknown as ProviderInvokeInput, principal);
        throw new ServiceAuthorityError('INVALID_REQUEST', `Capability "${capability}" is not an integration capability`);
    }
  }

  // ── Discovery and reads ───────────────────────────────────────────────────────────────────────

  async listProviders(input: { readonly tenantId?: string }, caller: VerifiedPrincipal): Promise<ProviderDescriptor[]> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    return this.gateway.execute('integrations.providers.read', principal, { type: 'integration_provider', tenantId }, { service: 'integrations' },
      async () => [...this.providers.values()].map(describeProvider));
  }

  async listConnections(input: { readonly tenantId?: string; readonly provider?: string; readonly personId?: string; readonly state?: ConnectionState }, caller: VerifiedPrincipal): Promise<IntegrationConnectionView[]> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    const attributes: Record<string, string> = { personId: typeof input?.personId === 'string' ? input.personId : '*', provider: typeof input?.provider === 'string' ? input.provider : '*' };
    return this.gateway.execute('integrations.connections.read', principal, { type: 'integration_connection', tenantId, attributes }, { service: 'integrations' },
      async () => (await this.connections.list(tenantId, this.gateway.application, {
        ...(typeof input?.provider === 'string' ? { provider: input.provider } : {}),
        ...(typeof input?.personId === 'string' ? { personId: input.personId } : {}),
        ...(typeof input?.state === 'string' ? { state: input.state } : {}),
      })).map(connectionView));
  }

  async getConnection(input: { readonly tenantId?: string; readonly connectionId: string }, caller: VerifiedPrincipal): Promise<IntegrationConnectionView> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    const connection = await this.requireConnection(tenantId, input?.connectionId);
    return this.gateway.execute('integrations.connections.read', principal, this.connectionResource(connection), { service: 'integrations', provider: connection.provider },
      async () => connectionView(connection));
  }

  /** Execution history: provider call records, newest first. No credentials; outputs are not recorded. */
  async listCalls(input: { readonly tenantId?: string; readonly connectionId?: string; readonly limit?: number }, caller: VerifiedPrincipal): Promise<IntegrationCallRecord[]> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    const attributes: Record<string, string> = { connection: typeof input?.connectionId === 'string' ? input.connectionId : '*' };
    return this.gateway.execute('integrations.calls.read', principal, { type: 'integration_call', tenantId, attributes }, { service: 'integrations' },
      async () => (await this.recorder.list(tenantId, this.gateway.application, typeof input?.connectionId === 'string' ? { connectionId: input.connectionId } : {}, typeof input?.limit === 'number' ? input.limit : 100))
        .map(({ __version: _version, ...record }) => record as IntegrationCallRecord));
  }

  // ── Connect ──────────────────────────────────────────────────────────────────────────────────

  async connect(input: ConnectInput, caller: VerifiedPrincipal): Promise<ConnectResult> {
    const principal = requireVerifiedPrincipal(caller);
    if (!input || typeof input !== 'object') throw invalid('integrations.connect input must be an object');
    const tenantId = resolveTenant(input, principal);
    const provider = this.requireProvider(input.provider);
    if (input.connectionId !== undefined) return this.reauthorize(provider, tenantId, input, principal);
    const strategyId = input.strategy ?? this.defaultStrategy(provider);
    const strategy = provider.strategies.get(strategyId);
    if (!strategy) throw invalid(`Provider "${provider.id}" has no strategy "${strategyId}"`);
    const owners = provider.definition.connections!.owners;
    const ownerKind = input.owner ?? (owners.includes('application') ? 'application' : 'person');
    if (ownerKind !== 'application' && ownerKind !== 'person') throw invalid('owner must be "application" or "person"');
    if (!owners.includes(ownerKind)) throw invalid(`Provider "${provider.id}" does not allow ${ownerKind} connections`);
    // A person connects only their own account: the consent (or key) is theirs.
    const personId = ownerKind === 'person' ? principal.principalId : undefined;
    const label = optionalLabel(input.label);
    const id = `conn_${randomUUID()}`;
    const credentialRef = formatCredentialRef(`integration.${id}`);
    const now = this.now().toISOString();

    if (strategy.kind === 'oauth2') {
      if (input.value !== undefined) throw invalid('An OAuth connection takes no value: the person authorizes at the provider');
      const client = this.requireOAuthClient(provider);
      const scopes = withAdditional(requestedScopes(strategy, input.scopes), client.additionalScopes);
      const attributes = { provider: provider.id, strategy: strategyId, ownerKind, ...(personId ? { personId } : {}), scopes: scopes.join(' '), credentialRef };
      return this.gateway.execute('integrations.connect', principal, { type: 'integration_connection', tenantId, id, attributes }, { service: 'integrations', provider: provider.id, credentialRef },
        async (context, tools) => {
          const base: IntegrationConnection = {
            id, tenantId, applicationId: this.gateway.application, provider: provider.id, providerVersion: provider.definition.version, strategy: strategyId,
            ownerKind, ...(personId ? { personId } : {}), state: 'pending_authorization', requestedScopes: scopes, grantedScopes: [], credentialRef,
            refreshable: false, ...(label ? { label } : {}), createdAt: now, createdBy: principal.principalId, authorizedBy: context.authorization.decisionId,
            updatedAt: now, stateChangedAt: now,
          };
          const started = await this.beginAuthorization(provider, strategy, client, base, tools, principal);
          await this.connections.create({ ...base, credentialVersion: started.version });
          return { connection: connectionView({ ...base, credentialVersion: started.version }), authorizationUrl: started.url, expiresAt: started.expiresAt };
        });
    }

    // apiKey / custom: the value goes straight to custody, validated first, never echoed.
    const value = credentialValue(input.value);
    if (strategy.kind === 'apiKey' && strategy.prefix && !strategy.prefix.test(value)) throw invalid(`The value is not a ${strategy.label}`);
    const environment = provider.definition.environments?.detect(value) ?? undefined;
    const attributes = { provider: provider.id, strategy: strategyId, ownerKind, ...(personId ? { personId } : {}), credentialRef, ...(environment ? { environment } : {}) };
    return this.gateway.execute('integrations.connect', principal, { type: 'integration_connection', tenantId, id, attributes }, { service: 'integrations', provider: provider.id, credentialRef },
      async (context, tools) => {
        const material: ConnectionMaterial = strategy.kind === 'apiKey' ? { v: 1, kind: 'apiKey', value } : { v: 1, kind: 'custom', value };
        const stored = await tools.storeCredential(credentialRef, encodeMaterial(material), { purpose: 'integration.connect', provider: provider.id, kind: strategy.kind });
        const connection: IntegrationConnection = {
          id, tenantId, applicationId: this.gateway.application, provider: provider.id, providerVersion: provider.definition.version, strategy: strategyId,
          ownerKind, ...(personId ? { personId } : {}), state: 'connected', requestedScopes: [], grantedScopes: [], credentialRef, credentialVersion: stored.version,
          refreshable: false, ...(label ? { label } : {}), createdAt: now, createdBy: principal.principalId, authorizedBy: context.authorization.decisionId,
          updatedAt: now, stateChangedAt: now,
        };
        await this.connections.create(connection);
        return { connection: connectionView(connection) };
      });
  }

  private async reauthorize(provider: RegisteredProvider, tenantId: string, input: ConnectInput, principal: VerifiedPrincipal): Promise<ConnectResult> {
    const connection = await this.requireConnection(tenantId, input.connectionId);
    if (connection.provider !== provider.id) throw invalid('connectionId belongs to another provider');
    const strategy = provider.strategies.get(connection.strategy);
    if (strategy?.kind !== 'oauth2') throw invalid('Only OAuth connections are reauthorized; store a new value for an API key connection');
    this.assertOwnerUse(connection, principal);
    if (!nextState(connection.state, 'reauthorization_started')) {
      throw new ServiceAuthorityError('CONFLICT', `A ${connection.state} connection cannot be reauthorized; revoke it and connect again to change a working connection`, { reason: `connection_${connection.state}` });
    }
    const client = this.requireOAuthClient(provider);
    // No silent scope expansion: the same scopes as before unless the caller names others, which AuthBoundry sees.
    const scopes = input.scopes === undefined ? [...connection.requestedScopes] : withAdditional(requestedScopes(strategy, input.scopes), client.additionalScopes);
    const resource = this.connectionResource(connection, { scopes: scopes.join(' '), operation: 'reauthorize' });
    return this.gateway.execute('integrations.connect', principal, resource, { service: 'integrations', provider: provider.id, credentialRef: connection.credentialRef },
      async (_context, tools) => {
        const started = await this.beginAuthorization(provider, strategy, client, connection, tools, principal, scopes);
        const updated = await this.move(connection, 'reauthorization_started', { requestedScopes: scopes, credentialVersion: started.version, refreshable: false });
        return { connection: connectionView(updated), authorizationUrl: started.url, expiresAt: started.expiresAt };
      });
  }

  private async beginAuthorization(provider: RegisteredProvider, strategy: OAuth2Strategy, client: NonNullable<RegisteredProvider['registration']['oauth']>, connection: IntegrationConnection, tools: EffectTools, principal: VerifiedPrincipal, scopes = connection.requestedScopes) {
    const state = randomToken();
    const codeVerifier = randomToken();
    const scopeParameters = provider.registration.oauthProfile?.scopeParameters?.(scopes, { ownerKind: connection.ownerKind });
    const url = authorizationUrl(strategy, client, { state, codeVerifier, scopes, ...(scopeParameters ? { scopeParameters } : {}) });
    // The verifier lives in custody until the callback; FeltDB holds only sha256(state).
    const stored = await tools.storeCredential(connection.credentialRef, encodeMaterial({ v: 1, kind: 'oauth2-pending', codeVerifier }), { purpose: 'integration.connect', provider: provider.id, kind: 'oauth2' });
    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + (this.options.authorizationTtlMs ?? DEFAULT_AUTHORIZATION_TTL_MS)).toISOString();
    const pending: PendingAuthorization = {
      id: stateDigest(state), connectionId: connection.id, tenantId: connection.tenantId, applicationId: connection.applicationId, provider: provider.id,
      principalId: principal.principalId, redirectUri: client.redirectUri, requestedScopes: [...scopes], createdAt: createdAt.toISOString(), expiresAt,
    };
    await this.authorizations.create(pending);
    return { url, expiresAt, version: stored.version };
  }

  // ── Callback ─────────────────────────────────────────────────────────────────────────────────

  async callback(input: CallbackInput, caller: VerifiedPrincipal): Promise<IntegrationConnectionView> {
    const principal = requireVerifiedPrincipal(caller);
    if (!input || typeof input !== 'object' || typeof input.state !== 'string' || !input.state) throw invalid('state is required');
    const tenantId = resolveTenant(input, principal);
    const pending = await this.authorizations.get(stateDigest(input.state));
    // Nothing distinguishes "never issued" from "another tenant's" or "another application's".
    if (!pending || pending.tenantId !== tenantId || pending.applicationId !== this.gateway.application) {
      throw new ServiceAuthorityError('DENIED', 'Unknown or invalid authorization state', { reason: 'invalid_state' });
    }
    if (pending.principalId !== principal.principalId) {
      throw new ServiceAuthorityError('DENIED', 'The authorization was started by another principal', { reason: 'state_principal_mismatch' });
    }
    if (pending.consumedAt) throw new ServiceAuthorityError('DENIED', 'The authorization state was already used', { reason: 'state_used' });
    const connection = await this.requireConnection(tenantId, pending.connectionId);
    const provider = this.requireProvider(connection.provider);
    const strategy = provider.strategies.get(connection.strategy) as OAuth2Strategy;
    const client = this.requireOAuthClient(provider);
    const expired = Date.parse(pending.expiresAt) <= this.now().getTime();
    const resource = this.connectionResource(connection, { operation: 'callback' }, client.clientSecretRef);
    return this.gateway.execute('integrations.callback', principal, resource, { service: 'integrations', provider: provider.id, credentialRef: connection.credentialRef },
      async (_context, tools) => {
        // Single use, decided atomically: of two concurrent callbacks with one state, one proceeds.
        if (!(await this.authorizations.consume(pending.id, pending.__version ?? 1, this.now().toISOString()))) {
          throw new ServiceAuthorityError('DENIED', 'The authorization state was already used', { reason: 'state_used' });
        }
        if (connection.state !== 'pending_authorization') {
          throw new ServiceAuthorityError('CONFLICT', `The connection is ${connection.state}, not awaiting authorization`, { reason: `connection_${connection.state}` });
        }
        const fail = async (code: string) => {
          const failed = await this.move(connection, 'authorization_failed', { lastError: { code, at: this.now().toISOString() } });
          return connectionView(failed);
        };
        if (expired) {
          await fail('authorization_expired');
          throw new ServiceAuthorityError('DENIED', 'The authorization window elapsed; start again', { reason: 'state_expired' });
        }
        if (input.error !== undefined) return fail(typeof input.error === 'string' && /^[a-z_]{1,64}$/.test(input.error) ? `provider_${input.error}` : 'provider_error');
        if (typeof input.code !== 'string' || !input.code) {
          await fail('missing_code');
          throw invalid('code is required');
        }
        const pendingMaterial = await this.readMaterial(tools, connection.credentialRef);
        if (pendingMaterial.kind !== 'oauth2-pending') {
          await fail('verifier_missing');
          throw new ServiceAuthorityError('CONFLICT', 'The authorization verifier is missing', { reason: 'verifier_missing' });
        }
        const clientSecret = await this.clientSecret(tools, strategy, client);
        const result = await this.tokenEndpoint(tokenEndpointRequest(strategy.tokenUrl, strategy, client, clientSecret, {
          grant_type: 'authorization_code', code: input.code, redirect_uri: pending.redirectUri, code_verifier: pendingMaterial.codeVerifier,
        }), provider, { ownerKind: connection.ownerKind, grant: 'authorization_code' });
        if (!result.ok) {
          await fail(`token_${result.kind}`);
          throw new ServiceAuthorityError('PROVIDER_ERROR', `The provider refused the authorization code (${result.error})`, { reason: `token_${result.kind}` });
        }
        const reportedScopes = result.tokens.scopes ?? [...pending.requestedScopes];
        const extra = unrequestedScopes(reportedScopes, pending.requestedScopes, client.acceptUnrequestedScopes);
        // Under the record policy the connection keeps only what was asked for; the rest is listed, never used.
        const recorded = client.unrequestedScopePolicy === 'record' && extra.length > 0;
        const granted = recorded ? reportedScopes.filter((scope) => !extra.includes(scope)) : reportedScopes;
        if (extra.length && !recorded) {
          // Refused, and the grant is handed back where the provider supports revocation (never a possibly shared one).
          if (!provider.registration.oauthProfile?.sharedGrants) await this.revokeTokens(provider, strategy, client, clientSecret, result.tokens);
          await tools.storeCredential(connection.credentialRef, encodeMaterial({ v: 1, kind: 'oauth2-pending', codeVerifier: randomToken() }), { purpose: 'integration.callback', provider: provider.id, kind: 'oauth2' });
          await fail('scope_expansion');
          throw new ServiceAuthorityError('DENIED', `The provider granted scopes that were not requested: ${extra.join(' ')}`, { reason: 'scope_expansion' });
        }
        // The account is what the provider's token endpoint says the grant belongs to. A reauthorization must come back
        // for the same account; a second connection to an account this application already holds is refused, so an
        // inbound event names at most one connection per owner.
        const account = result.account;
        // The tokens are discarded, not revoked: a provider may answer a reinstall with the token another connection
        // already holds, and revoking it would break that connection.
        const handBack = async (code: string, message: string): Promise<never> => {
          await tools.storeCredential(connection.credentialRef, encodeMaterial({ v: 1, kind: 'oauth2-pending', codeVerifier: randomToken() }), { purpose: 'integration.callback', provider: provider.id, kind: 'oauth2' });
          await fail(code);
          throw new ServiceAuthorityError('CONFLICT', message, { reason: code });
        };
        if (connection.account && account?.id !== connection.account.id) await handBack('account_mismatch', 'The authorization was granted for a different account than this connection\'s');
        if (account) {
          const holders = (await this.connections.list(tenantId, this.gateway.application, { provider: provider.id }))
            .filter((other) => other.id !== connection.id && other.account?.id === account.id && other.ownerKind === connection.ownerKind && other.personId === connection.personId && other.state !== 'revoked' && other.state !== 'failed');
          if (holders.length) await handBack('account_already_connected', `This ${provider.id} account is already connected (${holders[0]!.id}); reauthorize that connection instead`);
        }
        const material: ConnectionMaterial = { v: 1, kind: 'oauth2', accessToken: result.tokens.accessToken, ...(result.tokens.refreshToken ? { refreshToken: result.tokens.refreshToken } : {}), ...(result.tokens.expiresAt ? { expiresAt: result.tokens.expiresAt } : {}) };
        const stored = await tools.storeCredential(connection.credentialRef, encodeMaterial(material), { purpose: 'integration.callback', provider: provider.id, kind: 'oauth2' });
        const updated = await this.move(connection, 'authorization_completed', {
          ...(account ? { account } : {}),
          grantedScopes: granted, unrequestedScopes: recorded ? extra : undefined, credentialVersion: stored.version, refreshable: Boolean(result.tokens.refreshToken),
          ...(result.tokens.expiresAt ? { accessExpiresAt: result.tokens.expiresAt } : { accessExpiresAt: undefined }), lastError: undefined,
        });
        return connectionView(updated);
      });
  }

  // ── Provider calls ───────────────────────────────────────────────────────────────────────────

  async call(capability: string, input: ProviderInvokeInput, caller: VerifiedPrincipal): Promise<unknown> {
    const principal = requireVerifiedPrincipal(caller);
    if (!input || typeof input !== 'object') throw invalid(`${capability} input must be { connectionId, input, idempotencyKey? }`);
    const tenantId = resolveTenant(input, principal);
    const provider = this.providerOf(capability);
    const declared = provider?.capabilities.get(capability);
    if (!provider || !declared) throw invalid(`Capability "${capability}" is not offered by an installed provider`);
    if (!provider.definition.connections) return this.callHosted(provider, declared, input, principal, tenantId);
    const connection = await this.requireConnection(tenantId, input.connectionId);
    if (connection.provider !== provider.id) throw new ServiceAuthorityError('DENIED', `Connection ${connection.id} is a ${connection.provider} connection`, { capability, reason: 'connection_provider_mismatch' });
    this.assertOwnerUse(connection, principal, capability);
    if (!isUsable(connection.state)) {
      throw new ServiceAuthorityError('DENIED', `Connection ${connection.id} is ${connection.state}`, { capability, reason: `connection_${connection.state}` });
    }
    const needed = capabilityScopes(declared);
    if (needed && provider.strategies.get(connection.strategy)?.kind === 'oauth2' && !needed.some((scope) => connection.grantedScopes.includes(scope))) {
      throw new ServiceAuthorityError('DENIED', `Connection ${connection.id} was not granted a scope ${capability} needs (one of: ${needed.join(' ')})`, { capability, reason: 'scope_not_granted' });
    }
    if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey || input.idempotencyKey.length > 255)) throw invalid('idempotencyKey must be a non-empty string of at most 255 characters');
    const requestId = typeof input.requestId === 'string' && input.requestId ? input.requestId : `req_${randomUUID()}`;
    const client = provider.registration.oauth;
    const resource = this.connectionResource(connection, { ...(declared.options.authority ? { authority: declared.options.authority } : {}) }, client?.clientSecretRef);
    const started = await this.start(provider);
    return this.gateway.execute(capability, principal, resource, { service: 'integrations', provider: provider.id, credentialRef: connection.credentialRef, requestId },
      async (context, tools) => {
        const state: CallState = { connection, provider, context, tools, rawCredentialUsed: false };
        const scope = { tenantId, applicationId: this.gateway.application, connectionId: connection.id, provider: provider.id, requestId, decisionId: context.authorization.decisionId, principalId: principal.principalId, caller: principal };
        const response = await callScope.run(scope, () => {
          this.activeCalls.set(scope, state);
          return started.application.handleRequest({
            ...createRequest({ requestId, capability: { name: capability, version: declared.options.version }, input: input.input ?? {} }),
            ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          }, {
            session: {
              id: `integration:${tenantId}:${principal.principalId}`,
              applicationId: this.gateway.application,
              createdAt: this.now().toISOString(),
              principal: { id: principal.principalId, type: principal.verifiedBy === 'service' ? 'service' : principal.verifiedBy === 'api_key' ? 'application' : 'user' },
              // AuthBoundry already allowed this call; core's authorizer only checks the capability's own declared permissions.
              permissions: [...(declared.options.authorization ?? [])],
            },
          });
        });
        if (state.rawCredentialUsed) await this.markRawCredential(requestId);
        if (response.ok) {
          const at = this.now();
          const stale = !state.connection.lastUsedAt || at.getTime() - Date.parse(state.connection.lastUsedAt) >= LAST_SEEN_RESOLUTION_MS;
          if (state.connection.state === 'connected') await this.tryMove(state.connection, 'call_succeeded', { lastUsedAt: at.toISOString() });
          else if (stale) await this.tryUpdate(state.connection, { lastUsedAt: at.toISOString() });
          return response.output;
        }
        // A provider whose API reports a rejected credential without HTTP 401 (Slack answers 200 with ok:false)
        // says so as UNAUTHORIZED / credential_rejected: the connection then needs reauthorization, as after a 401.
        const reason = (response.error as { details?: { reason?: unknown } }).details?.reason;
        if (response.error.code === 'UNAUTHORIZED' && reason === 'credential_rejected') {
          await this.tryMove(state.connection, 'credential_rejected', { lastError: { code: 'provider_credential_rejected', at: this.now().toISOString() } });
        }
        throw toIntegrationError(capability, response.error, requestId, declared);
      });
  }

  /**
   * A hosted provider's operation: no connection to choose, so AuthBoundry decides it on the provider. The names the
   * capability lists in `attributes.authorizationInputs` go with the question, so a policy can grant one resource's
   * operation and not another's.
   */
  private async callHosted(provider: RegisteredProvider, declared: ProviderCapability<any>, input: ProviderInvokeInput, principal: VerifiedPrincipal, tenantId: string): Promise<unknown> {
    const capability = declared.options.name;
    if (input.connectionId !== undefined) throw invalid(`${capability} takes no connectionId: ${provider.id} has no connections`);
    if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey || input.idempotencyKey.length > 255)) throw invalid('idempotencyKey must be a non-empty string');
    const requestId = typeof input.requestId === 'string' && input.requestId ? input.requestId : `req_${randomUUID()}`;
    const named: Record<string, string> = {};
    const listed = (declared.options.attributes as Record<string, unknown> | undefined)?.authorizationInputs;
    for (const name of Array.isArray(listed) ? listed : []) {
      const value = (input.input as Record<string, unknown> | undefined)?.[String(name)];
      if (typeof value === 'string' && value.length <= 200) named[`input.${String(name)}`] = value;
    }
    const resource: ServiceResource = { type: 'integration_provider', tenantId, id: provider.id, attributes: { provider: provider.id, ...(declared.options.authority ? { authority: declared.options.authority } : {}), ...named } };
    return this.gateway.execute(capability, principal, resource, { service: 'integrations', provider: provider.id, requestId }, async (context) => {
      const started = await this.start(provider);
      const scope = { tenantId, applicationId: this.gateway.application, connectionId: `provider:${provider.id}`, provider: provider.id, requestId, decisionId: context.authorization.decisionId, principalId: principal.principalId, caller: principal };
      const response = await callScope.run(scope, () => started.application.handleRequest({
        ...createRequest({ requestId, capability: { name: capability, version: declared.options.version }, input: input.input ?? {} }),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      }, {
        session: {
          id: `integration:${tenantId}:${principal.principalId}`,
          applicationId: this.gateway.application,
          createdAt: this.now().toISOString(),
          principal: {
            id: principal.principalId, type: principal.verifiedBy === 'service' ? 'service' : principal.verifiedBy === 'api_key' ? 'application' : 'user',
            // Established by the host's authentication: which tenant's resources it may see, and whether a program decides for it.
            attributes: { tenantId, ...(principal.principalType === 'agent' || principal.delegationId ? { agent: true } : {}) },
          },
          // AuthBoundry already allowed this call; core's authorizer only checks the capability's own declared permissions.
          permissions: [...(declared.options.authorization ?? [])],
        },
      }));
      if (response.ok) return response.output;
      throw toIntegrationError(capability, response.error, requestId, declared);
    });
  }

  /** The host side of `context.connection` for one call. */
  private hostConnection(): ProviderConnection {
    const host = this;
    const current = () => {
      const scope = callScope.getStore();
      const state = scope ? this.activeCalls.get(scope) : undefined;
      if (!state) throw new Error('connection used outside its call');
      return state;
    };
    const { connection } = current();
    return {
      id: connection.id,
      owner: connection.ownerKind === 'person' ? { person: connection.personId! } : 'application',
      strategy: connection.strategy,
      fetch: (request) => host.providerFetch(current(), request),
      async secret() {
        const state = current();
        state.rawCredentialUsed = true;
        const material = await host.freshMaterial(state, false);
        return material.kind === 'oauth2' ? material.accessToken : material.kind === 'oauth2-pending' ? '' : material.value;
      },
    };
  }

  private async providerFetch(state: CallState, request: ProviderHttpRequest): Promise<ProviderHttpResponse> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      throw providerError('The provider asked for an invalid URL', { code: 'INVALID_REQUEST', retryable: false, outcome: 'failed' });
    }
    // Egress: only the provider's declared hosts, https only; refused before any credential is read.
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!state.provider.allowedHosts.has(host) || (url.protocol !== 'https:' && !this.options.destinationPolicy?.allowPrivateNetworks)) {
      throw providerError(`Requests to ${url.protocol}//${host} are not allowed for ${state.provider.id}`, { code: 'FORBIDDEN', retryable: false, outcome: 'failed', details: { reason: 'host_not_allowed' } });
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers ?? {})) {
      if (HOST_OWNED_HEADERS.test(name)) throw providerError(`The provider may not set ${name}: the host attaches credentials`, { code: 'FORBIDDEN', retryable: false, outcome: 'failed', details: { reason: 'host_owned_header' } });
      headers[name] = value;
    }
    const strategy = state.provider.strategies.get(state.connection.strategy)!;
    const send = async (material: ConnectionMaterial) => {
      const authorized = { ...headers, ...credentialHeaders(strategy, material) };
      return sendOutboundRequest({
        url: url.toString(), method: request.method ?? 'GET', headers: authorized,
        ...(request.body !== undefined ? { body: request.body } : {}),
        timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      }, this.options.destinationPolicy);
    };
    let response = await send(await this.freshMaterial(state, false));
    if (response.status === 401 && strategy.kind === 'oauth2') {
      // A 401 is known-not-processed: renew once and send again; a second 401 means the grant is gone.
      if (state.connection.refreshable) {
        const renewed = await this.freshMaterial(state, true);
        response = await send(renewed);
      }
      if (response.status === 401) await this.tryMove(state.connection, 'credential_rejected', { lastError: { code: 'provider_unauthorized', at: this.now().toISOString() } });
    }
    return toResponse(response.status, response.headers, response.body);
  }

  /** The connection's material, renewed first when it is due (or `force`). */
  private async freshMaterial(state: CallState, force: boolean): Promise<ConnectionMaterial> {
    const material = await this.readMaterial(state.tools, state.connection.credentialRef);
    if (material.kind !== 'oauth2') return material;
    if (!force && !this.isDue(material)) return material;
    if (!material.refreshToken) {
      if (force) return material;
      await this.tryMove(state.connection, 'credential_expired', { lastError: { code: 'access_expired', at: this.now().toISOString() } });
      throw providerError('The connection\'s access expired and it cannot be renewed; the person must reauthorize', { code: 'UNAUTHORIZED', retryable: false, outcome: 'failed', details: { reason: 'connection_expired' } });
    }
    return this.renew(state, material);
  }

  private isDue(material: Extract<ConnectionMaterial, { kind: 'oauth2' }>): boolean {
    const skew = this.options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    return material.expiresAt !== undefined && Date.parse(material.expiresAt) - skew <= this.now().getTime();
  }

  /**
   * Renew once per connection: in this process by single flight, across processes by a lease on the
   * connection row (compare-and-set). A loser waits for the winner and reads the renewed material.
   */
  private renew(state: CallState, material: Extract<ConnectionMaterial, { kind: 'oauth2' }>): Promise<ConnectionMaterial> {
    const key = `${state.connection.tenantId}:${state.connection.id}`;
    const existing = this.renewals.get(key);
    if (existing) return existing;
    const run = this.renewWithLease(state, material).finally(() => this.renewals.delete(key));
    this.renewals.set(key, run);
    return run;
  }

  private async renewWithLease(state: CallState, material: Extract<ConnectionMaterial, { kind: 'oauth2' }>): Promise<ConnectionMaterial> {
    const leaseMs = this.options.refreshLeaseMs ?? DEFAULT_REFRESH_LEASE_MS;
    const holder = randomUUID();
    const deadline = this.now().getTime() + leaseMs;
    for (;;) {
      const current = await this.connections.get(state.connection.tenantId, state.connection.applicationId, state.connection.id);
      if (!current) throw providerError('The connection no longer exists', { code: 'NOT_FOUND', retryable: false, outcome: 'failed' });
      state.connection = current;
      if (!isUsable(current.state) && current.state !== 'expired') {
        throw providerError(`The connection is ${current.state}`, { code: 'UNAUTHORIZED', retryable: false, outcome: 'failed', details: { reason: `connection_${current.state}` } });
      }
      // Someone renewed since this call read the material (another call here, or another process): use theirs.
      const latest = await this.readMaterial(state.tools, current.credentialRef);
      if (latest.kind === 'oauth2' && latest.accessToken !== material.accessToken && !this.isDue(latest)) return latest;
      const held = current.refreshLeaseUntil && Date.parse(current.refreshLeaseUntil) > this.now().getTime() && current.refreshLeaseHolder !== holder;
      if (!held) {
        const leased = await this.connections.update(current.tenantId, current.id, current.__version ?? 1, { refreshLeaseUntil: new Date(this.now().getTime() + leaseMs).toISOString(), refreshLeaseHolder: holder });
        if (leased) {
          state.connection = leased;
          break;
        }
        continue;
      }
      if (this.now().getTime() > deadline) throw providerError('Another renewal of this connection is taking too long', { code: 'UNAVAILABLE', retryable: true, outcome: 'failed', retryAfterMs: 1000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const release = { refreshLeaseUntil: undefined, refreshLeaseHolder: undefined };
    const provider = state.provider;
    const strategy = provider.strategies.get(state.connection.strategy) as OAuth2Strategy;
    const client = this.requireOAuthClient(provider);
    let result: TokenEndpointResult;
    try {
      const clientSecret = await this.clientSecret(state.tools, strategy, client);
      result = await this.tokenEndpoint(tokenEndpointRequest(strategy.tokenUrl, strategy, client, clientSecret, { grant_type: 'refresh_token', refresh_token: material.refreshToken! }), provider, { ownerKind: state.connection.ownerKind, grant: 'refresh_token' });
    } catch (error) {
      await this.tryUpdate(state.connection, { ...release, lastError: { code: 'refresh_unavailable', at: this.now().toISOString() } });
      throw providerError('The provider\'s token endpoint could not be reached', { code: 'UNAVAILABLE', retryable: true, outcome: 'failed', cause: error });
    }
    if (!result.ok) {
      if (result.kind === 'rejected') {
        await this.tryMove(state.connection, 'credential_rejected', { ...release, lastError: { code: `refresh_${result.error}`, at: this.now().toISOString() } });
        throw providerError('The provider rejected the connection\'s renewal; the person must reauthorize', { code: 'UNAUTHORIZED', retryable: false, outcome: 'failed', details: { reason: 'reauthorization_required' } });
      }
      await this.tryUpdate(state.connection, { ...release, lastError: { code: `refresh_${result.kind}`, at: this.now().toISOString() } });
      throw providerError(`Renewing the connection failed (${result.error})`, {
        code: result.kind === 'temporary' ? (result.error === 'rate_limited' ? 'RATE_LIMITED' : 'UNAVAILABLE') : 'INTERNAL_ERROR',
        retryable: result.kind === 'temporary', outcome: 'failed', ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
      });
    }
    // Rotation: a new refresh token replaces the old; without one the old stays valid (RFC 6749 §6).
    const renewed: ConnectionMaterial = { v: 1, kind: 'oauth2', accessToken: result.tokens.accessToken, refreshToken: result.tokens.refreshToken ?? material.refreshToken, ...(result.tokens.expiresAt ? { expiresAt: result.tokens.expiresAt } : {}) };
    const stored = await state.tools.storeCredential(state.connection.credentialRef, encodeMaterial(renewed), { purpose: 'integration.refresh', provider: provider.id, kind: 'oauth2' });
    const reported = result.tokens.scopes;
    const beyond = reported ? unrequestedScopes(reported, state.connection.requestedScopes, client.acceptUnrequestedScopes) : [];
    // A renewal can narrow the grant (the person removed a permission), never widen what the host uses.
    const narrowed = !reported ? undefined
      : beyond.length === 0 ? reported
      : client.unrequestedScopePolicy === 'record' ? reported.filter((scope) => !beyond.includes(scope)) : undefined;
    await this.tryMove(state.connection, 'refreshed', {
      ...release, credentialVersion: stored.version, lastRefreshAt: this.now().toISOString(), accessExpiresAt: renewed.expiresAt, lastError: undefined,
      ...(narrowed ? { grantedScopes: narrowed } : {}),
    });
    return renewed;
  }

  // ── Lifecycle operations ─────────────────────────────────────────────────────────────────────

  /** Renew a connection's access now (`integrations.refresh`). */
  async refresh(input: { readonly tenantId?: string; readonly connectionId: string }, caller: VerifiedPrincipal): Promise<IntegrationConnectionView> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    const connection = await this.requireConnection(tenantId, input?.connectionId);
    const provider = this.requireProvider(connection.provider);
    if (provider.strategies.get(connection.strategy)?.kind !== 'oauth2' || !connection.refreshable) {
      throw new ServiceAuthorityError('CONFLICT', 'The connection holds no renewable credential', { reason: 'not_refreshable' });
    }
    if (!isUsable(connection.state) && connection.state !== 'expired') throw new ServiceAuthorityError('CONFLICT', `The connection is ${connection.state}`, { reason: `connection_${connection.state}` });
    const resource = this.connectionResource(connection, { operation: 'refresh' }, provider.registration.oauth?.clientSecretRef);
    return this.gateway.execute('integrations.refresh', principal, resource, { service: 'integrations', provider: provider.id, credentialRef: connection.credentialRef },
      async (context, tools) => {
        const state: CallState = { connection, provider, context, tools, rawCredentialUsed: false };
        const material = await this.readMaterial(tools, connection.credentialRef);
        if (material.kind !== 'oauth2') throw new ServiceAuthorityError('CONFLICT', 'The connection holds no renewable credential', { reason: 'not_refreshable' });
        try {
          await this.renew(state, material);
        } catch (error) {
          if (isProviderError(error)) throw new IntegrationError('PROVIDER_ERROR', error.message, { reason: String((error.details as { reason?: unknown } | undefined)?.reason ?? 'refresh_failed') }, providerErrorFields(error));
          throw error;
        }
        return connectionView((await this.connections.get(tenantId, connection.applicationId, connection.id))!);
      });
  }

  async setEnabled(input: { readonly tenantId?: string; readonly connectionId: string }, caller: VerifiedPrincipal, enabled: boolean): Promise<IntegrationConnectionView> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    const connection = await this.requireConnection(tenantId, input?.connectionId);
    const event: ConnectionEvent = enabled ? 'enabled' : 'disabled';
    if (!nextState(connection.state, event)) throw new ServiceAuthorityError('CONFLICT', `A ${connection.state} connection cannot be ${enabled ? 'enabled' : 'disabled'}`, { reason: `connection_${connection.state}` });
    return this.gateway.execute(enabled ? 'integrations.enable' : 'integrations.disable', principal, this.connectionResource(connection), { service: 'integrations', provider: connection.provider },
      async () => connectionView(await this.move(connection, event)));
  }

  /**
   * Revoke centrally (`integrations.revoke`): the connection becomes unusable first, then the grant is
   * revoked at the provider where it supports revocation (RFC 7009), then the material is removed from
   * custody. A provider that cannot be reached does not keep the connection alive here.
   */
  async revoke(input: { readonly tenantId?: string; readonly connectionId: string }, caller: VerifiedPrincipal): Promise<IntegrationConnectionView> {
    const principal = requireVerifiedPrincipal(caller);
    const tenantId = resolveTenant(input ?? {}, principal);
    const connection = await this.requireConnection(tenantId, input?.connectionId);
    if (connection.state === 'revoked') return connectionView(connection);
    const provider = this.requireProvider(connection.provider);
    const strategy = provider.strategies.get(connection.strategy);
    const client = provider.registration.oauth;
    const resource = this.connectionResource(connection, { operation: 'revoke' }, strategy?.kind === 'oauth2' ? client?.clientSecretRef : undefined);
    // Subscriptions stop first, while the connection still works to unsubscribe at the provider: as the application's
    // service principal on the owner's behalf when one is configured (the revoker may be an administrator), else as the revoker.
    if (this.sync) {
      let cleanup: VerifiedPrincipal = principal;
      try { if (connection.personId) cleanup = this.gateway.servicePrincipal(tenantId, { enqueuedBy: connection.personId }); } catch { /* no service principal: the revoker */ }
      await this.sync.stopForConnection(connection, cleanup);
    }
    return this.gateway.execute('integrations.revoke', principal, resource, { service: 'integrations', provider: provider.id, credentialRef: connection.credentialRef },
      async (_context, tools) => {
        const revoked = await this.move(connection, 'revoked', { revokedAt: this.now().toISOString(), revokedBy: principal.principalId, providerRevocation: 'not_attempted' });
        let outcome: NonNullable<IntegrationConnection['providerRevocation']> = 'not_attempted';
        if (strategy?.kind === 'oauth2') {
          if (!strategy.revokeUrl && !provider.registration.oauthProfile?.revocation) outcome = 'not_supported';
          else {
            try {
              const material = await this.readMaterial(tools, connection.credentialRef);
              if (material.kind === 'oauth2' && client) {
                const secret = await this.clientSecret(tools, strategy, client);
                outcome = await this.revokeTokens(provider, strategy, client, secret, material);
              }
            } catch {
              outcome = 'failed';
            }
          }
        }
        let after = (await this.tryUpdate(revoked, { providerRevocation: outcome })) ?? revoked;
        try {
          await tools.removeCredential(connection.credentialRef, { purpose: 'integration.revoke', provider: provider.id, kind: strategy?.kind ?? 'unknown' });
        } catch (error) {
          after = (await this.tryUpdate(after, { lastError: { code: 'custody_remove_failed', at: this.now().toISOString() } })) ?? after;
          throw error;
        }
        return connectionView({ ...after, providerRevocation: outcome });
      });
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────────────────────

  private providerOf(capability: string): RegisteredProvider | undefined {
    const id = capability.split('.', 1)[0];
    const named = id ? this.providers.get(id) : undefined;
    // A contract's operation carries the contract's name, not its provider's.
    return named?.capabilities.has(capability) ? named : [...this.providers.values()].find((provider) => provider.capabilities.has(capability)) ?? named;
  }

  private requireProvider(id: unknown): RegisteredProvider {
    const provider = typeof id === 'string' ? this.providers.get(id) : undefined;
    if (!provider) throw new ServiceAuthorityError('NOT_FOUND', `Provider "${String(id)}" is not installed`, { reason: 'provider_unknown' });
    return provider;
  }

  private requireOAuthClient(provider: RegisteredProvider) {
    const client = provider.registration.oauth;
    if (!client) throw new ServiceAuthorityError('INVALID_REQUEST', `Provider "${provider.id}" has no OAuth client configured on this host`, { reason: 'oauth_client_unconfigured' });
    return client;
  }

  private defaultStrategy(provider: RegisteredProvider): string {
    for (const [id, strategy] of provider.strategies) if (strategy.kind !== 'oauth2' || provider.registration.oauth) return id;
    throw invalid(`Provider "${provider.id}" has no strategy this host can run`);
  }

  private async requireConnection(tenantId: string, id: unknown): Promise<IntegrationConnection> {
    if (typeof id !== 'string' || !id) throw invalid('connectionId is required');
    const connection = await this.connections.get(tenantId, this.gateway.application, id);
    if (!connection) throw new ServiceAuthorityError('NOT_FOUND', 'Connection not found', { reason: 'connection_unknown' });
    return connection;
  }

  /**
   * A person's connection is used only for that person: the person themselves, or a job they enqueued
   * that runs as the application's service principal. Anyone else is refused before AuthBoundry is asked.
   */
  private assertOwnerUse(connection: IntegrationConnection, principal: VerifiedPrincipal, capability?: string): void {
    if (connection.ownerKind !== 'person') return;
    const self = principal.principalId === connection.personId;
    const theirJob = principal.verifiedBy === 'service' && principal.enqueuedBy === connection.personId;
    if (!self && !theirJob) {
      throw new ServiceAuthorityError('DENIED', 'A person\'s connection is used only on that person\'s behalf', { ...(capability ? { capability } : {}), reason: 'connection_owner_mismatch', principalId: principal.principalId });
    }
  }

  /** What AuthBoundry sees about a connection: identity, ownership, provider, credential references. */
  private connectionResource(connection: IntegrationConnection, extra: Record<string, string> = {}, clientCredentialRef?: CredentialRef): ServiceResource {
    return {
      type: 'integration_connection',
      tenantId: connection.tenantId,
      id: connection.id,
      attributes: {
        provider: connection.provider,
        connection: connection.id,
        ownerKind: connection.ownerKind,
        ...(connection.personId ? { personId: connection.personId } : {}),
        credentialRef: connection.credentialRef,
        ...(clientCredentialRef ? { clientCredentialRef } : {}),
        ...extra,
      },
    };
  }

  private async readMaterial(tools: EffectTools, ref: CredentialRef): Promise<ConnectionMaterial> {
    return tools.withCredential(ref, 'integration.use', (secret) => {
      try {
        return decodeMaterial(secretText(secret.value));
      } catch {
        throw new ServiceAuthorityError('AUTHORITY_UNAVAILABLE', 'The connection\'s credential in custody is not readable', { reason: 'material_unreadable' });
      }
    });
  }

  private async clientSecret(tools: EffectTools, strategy: OAuth2Strategy, client: NonNullable<RegisteredProvider['registration']['oauth']>): Promise<string | undefined> {
    if (strategy.clientAuthentication === 'none') return undefined;
    return tools.withCredential(client.clientSecretRef!, 'integration.oauth_client', (secret) => secretText(secret.value));
  }

  private async tokenEndpoint(request: OAuthHttpRequest, provider: RegisteredProvider, context: { readonly ownerKind: 'application' | 'person'; readonly grant: 'authorization_code' | 'refresh_token' }): Promise<TokenEndpointResult> {
    let response;
    try {
      response = await sendOutboundRequest({ ...request, timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, maxResponseBytes: 256 * 1024 }, this.options.destinationPolicy);
    } catch {
      return { ok: false, kind: 'temporary', error: 'unreachable' };
    }
    const profile = provider.registration.oauthProfile;
    if (!profile?.parseTokenResponse) return parseTokenResponse(response, this.now());
    try {
      return profile.parseTokenResponse(response, context, this.now());
    } catch {
      return { ok: false, kind: 'malformed', error: 'unreadable_token_response' };
    }
  }

  /** Revokes a grant: RFC 7009 at `revokeUrl`, else the provider profile's revocation, else not supported. */
  private async revokeTokens(provider: RegisteredProvider, strategy: OAuth2Strategy, client: NonNullable<RegisteredProvider['registration']['oauth']>, clientSecret: string | undefined, tokens: { readonly accessToken: string; readonly refreshToken?: string }): Promise<'revoked' | 'not_supported' | 'failed'> {
    if (strategy.revokeUrl) return this.revokeAtProvider(strategy, client, clientSecret, tokens.refreshToken ?? tokens.accessToken, tokens.refreshToken ? 'refresh_token' : 'access_token');
    const revocation = provider.registration.oauthProfile?.revocation;
    if (!revocation) return 'not_supported';
    try {
      const response = await sendOutboundRequest({ ...revocation.request(tokens), timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, maxResponseBytes: 64 * 1024 }, this.options.destinationPolicy);
      return revocation.succeeded(response) ? 'revoked' : 'failed';
    } catch {
      return 'failed';
    }
  }

  private async revokeAtProvider(strategy: OAuth2Strategy, client: NonNullable<RegisteredProvider['registration']['oauth']>, clientSecret: string | undefined, token: string, hint: 'refresh_token' | 'access_token'): Promise<'revoked' | 'not_supported' | 'failed'> {
    if (!strategy.revokeUrl) return 'not_supported';
    try {
      const response = await sendOutboundRequest({ ...tokenEndpointRequest(strategy.revokeUrl, strategy, client, clientSecret, { token, token_type_hint: hint }), timeoutMs: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, maxResponseBytes: 64 * 1024 }, this.options.destinationPolicy);
      // RFC 7009 §2.2: 200 for a revoked (or already invalid) token.
      return response.status === 200 ? 'revoked' : 'failed';
    } catch {
      return 'failed';
    }
  }

  /** Applies a lifecycle transition by compare-and-set. Throws CONFLICT when it is not allowed or lost. */
  private async move(connection: IntegrationConnection, event: ConnectionEvent, changes: Partial<IntegrationConnection> = {}): Promise<IntegrationConnection> {
    const moved = await this.tryMove(connection, event, changes);
    if (!moved) throw new ServiceAuthorityError('CONFLICT', `The connection changed concurrently or cannot take "${event}" from ${connection.state}`, { reason: 'connection_conflict' });
    return moved;
  }

  /** A transition that re-reads once on a lost race; null when it does not apply. */
  private async tryMove(connection: IntegrationConnection, event: ConnectionEvent, changes: Partial<IntegrationConnection> = {}): Promise<IntegrationConnection | null> {
    let current: IntegrationConnection | null = connection;
    for (let attempt = 0; attempt < 3 && current; attempt += 1) {
      const to = nextState(current.state, event);
      if (!to) return null;
      const at = this.now().toISOString();
      const updated = await this.connections.update(current.tenantId, current.id, current.__version ?? 1, {
        ...changes, state: to, updatedAt: at, ...(to !== current.state ? { stateChangedAt: at } : {}),
      });
      if (updated) {
        Object.assign(connection, updated);
        return updated;
      }
      current = await this.connections.get(current.tenantId, current.applicationId, current.id);
    }
    return null;
  }

  private async tryUpdate(connection: IntegrationConnection, changes: Partial<IntegrationConnection>): Promise<IntegrationConnection | null> {
    let current: IntegrationConnection | null = connection;
    for (let attempt = 0; attempt < 3 && current; attempt += 1) {
      const updated = await this.connections.update(current.tenantId, current.id, current.__version ?? 1, { ...changes, updatedAt: this.now().toISOString() });
      if (updated) {
        Object.assign(connection, updated);
        return updated;
      }
      current = await this.connections.get(current.tenantId, current.applicationId, current.id);
    }
    return null;
  }

  private async markRawCredential(requestId: string): Promise<void> {
    try {
      await this.options.db.collection(INTEGRATION_CALLS).update(requestId, { rawCredentialUsed: true });
    } catch {
      // The call may have failed before it was recorded; nothing to mark.
    }
  }

  /** Starts a provider once, and builds the core pipeline its operations run in. */
  private start(provider: RegisteredProvider): Promise<StartedProvider> {
    if (this.closed) return Promise.reject(new ServiceAuthorityError('PROVIDER_ERROR', 'The integration host is closed', { reason: 'provider_start_failed' }));
    let started = this.started.get(provider.id);
    if (!started) {
      started = (async () => {
        const controller = new AbortController();
        const credentials = provider.definition.connections ? new Map<string, string>() : await this.startCredentials(provider);
        const instance = await provider.definition.start({
          name: provider.id,
          config: provider.registration.config,
          credential: async (id: string) => {
            if (!(provider.definition.credentials ?? []).some((credential) => credential.id === id)) throw new Error(`credential "${id}" is not declared`);
            return credentials.get(id) ?? null;
          },
          log: provider.definition.connections || !this.options.log ? { info() {}, warn() {}, error() {} } : this.options.log,
          signal: controller.signal,
        });
        const capabilities = instantiateProvider(provider.definition, instance, {
          name: provider.id,
          recorder: this.recorder,
          now: this.now,
          ...(provider.definition.connections ? { connection: () => this.hostConnection() } : {}),
        });
        const application = createApplication({
          application: { id: `${this.gateway.application}.integrations.${provider.id}`, name: provider.definition.display?.name ?? provider.id, version: provider.definition.version },
          capabilities,
          authorizer: permissionAuthorizer(),
          idempotency: this.idempotency,
        });
        return { instance: instance as ProviderInstance<unknown>, application, stop: controller };
      })();
      started.catch(() => this.started.delete(provider.id));
      this.started.set(provider.id, started);
    }
    return started.catch((error) => {
      // Why a hosted provider did not start is the operator's to fix: a refusal or a missing credential is said as such.
      if (!provider.definition.connections && isServiceAuthorityError(error)) throw error;
      // What the provider says of it goes to the host's log only: it may name addresses, and a caller can cause the start.
      const unseen = !provider.definition.connections && !this.options.log;
      throw new ServiceAuthorityError('PROVIDER_ERROR', `Provider "${provider.id}" could not start${unseen ? '. To see why, give createServices a log: { integrations: { log: console } }' : ''}`, { reason: 'provider_start_failed' });
    });
  }

  /**
   * Reads a hosted provider's credentials as the application's service principal, whoever's call it is that starts it:
   * the connection it opens serves every caller, so no caller's authority may decide it. AuthBoundry decides
   * `integrations.providers.start` for each credential reference.
   */
  private async startCredentials(provider: RegisteredProvider): Promise<Map<string, string>> {
    const tenantId = provider.registration.tenantId!;
    const principal = this.gateway.servicePrincipal(tenantId);
    const values = new Map<string, string>();
    const refs = Object.entries(provider.registration.credentials ?? {});
    for (const [id, ref] of refs.length ? refs : [[undefined, undefined] as const]) {
      const resource: ServiceResource = { type: 'integration_provider', tenantId, id: provider.id, attributes: { provider: provider.id, ...(ref ? { credentialRef: ref } : {}) } };
      await this.gateway.execute('integrations.providers.start', principal, resource, { service: 'integrations', provider: provider.id, ...(ref ? { credentialRef: ref } : {}) },
        async (_context, tools) => { if (ref) values.set(id, await tools.withCredential(ref, 'integration.start', (secret) => secretText(secret.value))); });
    }
    return values;
  }

  /**
   * Starts every hosted provider now instead of at its first call. Call it when the host starts: a provider that
   * listens (to devices) hears nothing until it runs. Rejects with the first that could not start; the others run.
   */
  async startProviders(): Promise<void> {
    const results = await Promise.allSettled([...this.providers.values()].filter((provider) => !provider.definition.connections).map((provider) => this.start(provider)));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }

  /** Stops every started provider. Call it before the database closes; calls after it are refused. */
  async close(): Promise<void> {
    this.closed = true;
    const running = await Promise.allSettled(this.started.values());
    this.started.clear();
    await Promise.allSettled(running.map(async (result) => {
      if (result.status !== 'fulfilled') return;
      try { await result.value.instance.close?.(); } finally { result.value.stop.abort(); }
    }));
  }

  /** Provider health, from each started provider's own `health()`. */
  async health(): Promise<Record<string, { state: string; detail?: string }>> {
    const out: Record<string, { state: string; detail?: string }> = {};
    for (const provider of this.providers.values()) {
      const started = this.started.get(provider.id);
      if (!started) {
        out[provider.id] = { state: 'not_started' };
        continue;
      }
      try {
        const { instance } = await started;
        const health = await instance.health?.();
        out[provider.id] = health ? { state: health.state, ...(health.detail ? { detail: health.detail } : {}) } : { state: 'ready' };
      } catch {
        out[provider.id] = { state: 'failed' };
      }
    }
    return out;
  }

  /** Normalizes a verified inbound event with the provider's own `normalize`, when it declares one. */
  normalizeEvent(provider: string, event: { readonly id: string; readonly type: string; readonly occurredAt: string; readonly payload: unknown }): { type: string; data: unknown } | null {
    const registered = this.providers.get(provider);
    const normalize = registered?.definition.webhooks?.normalize;
    return normalize ? normalize(event as never) : null;
  }
}

const INTEGRATION_CALLS = 'integration_calls';

function invalid(message: string): ServiceAuthorityError {
  return new ServiceAuthorityError('INVALID_REQUEST', message);
}

function optionalLabel(label: unknown): string | undefined {
  if (label === undefined) return undefined;
  if (typeof label !== 'string' || label.length > 200 || /[\u0000-\u001f]/.test(label)) throw invalid('label must be a string of at most 200 characters');
  return label;
}

function withAdditional(scopes: string[], additional: readonly string[] | undefined): string[] {
  return additional?.length ? [...new Set([...additional, ...scopes])] : scopes;
}

function requestedScopes(strategy: OAuth2Strategy, scopes: readonly string[] | undefined): string[] {
  if (scopes === undefined) return [...strategy.scopes];
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((scope) => typeof scope === 'string')) throw invalid('scopes must be a non-empty list of strings');
  const unknown = scopes.filter((scope) => !strategy.scopes.includes(scope));
  if (unknown.length) throw invalid(`The provider does not declare scope(s): ${unknown.join(' ')}`);
  return [...new Set(scopes)];
}

function credentialValue(value: unknown): string {
  // Fixed messages: nothing here repeats the value.
  if (typeof value !== 'string' || !value) throw invalid('value is required for this strategy');
  if (Buffer.byteLength(value, 'utf8') > MAX_CREDENTIAL_BYTES) throw invalid('value is too large');
  if (value.startsWith('credential-ref:')) throw invalid('value must be the credential itself, not a reference');
  return value;
}

function credentialHeaders(strategy: ConnectionStrategy, material: ConnectionMaterial): Record<string, string> {
  switch (material.kind) {
    case 'oauth2':
      return { Authorization: `Bearer ${material.accessToken}` };
    case 'apiKey': {
      const declared = strategy.kind === 'apiKey' ? strategy as ApiKeyStrategy : undefined;
      const header = declared?.header ?? 'authorization';
      const scheme = declared?.scheme ?? 'Bearer';
      return { [header]: scheme ? `${scheme} ${material.value}` : material.value };
    }
    default:
      // Custom strategies sign in provider code (`secret()`); the host attaches nothing.
      return {};
  }
}

function toResponse(status: number, headers: Readonly<Record<string, string>>, body: Buffer): ProviderHttpResponse {
  const nullBody = status === 204 || status === 205 || status === 304;
  const safeStatus = status >= 200 && status <= 599 ? status : 502;
  const responseHeaders = new Headers();
  for (const [name, value] of Object.entries(headers)) if (name !== 'set-cookie') responseHeaders.set(name, value);
  return new Response(nullBody ? null : new Uint8Array(body), { status: safeStatus, headers: responseHeaders });
}

function providerErrorFields(error: unknown): Record<string, unknown> | undefined {
  if (!isProviderError(error)) return undefined;
  return {
    code: error.code,
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.providerCode ? { providerCode: error.providerCode } : {}),
    retryable: (error as { retryable?: boolean }).retryable === true,
    outcome: error.outcome,
    ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
  };
}

/** Maps a core error response to the Services error a caller sees. Never provider response bodies. */
function toIntegrationError(capability: string, error: { code: string; message: string; details?: unknown; retryable?: boolean }, callId: string, declared: ProviderCapability<any>): IntegrationError {
  const details = (error.details && typeof error.details === 'object' ? error.details : {}) as Record<string, unknown>;
  // Core carries ProviderError fields in details.providerError and the normalized code on the error itself.
  const providerFields = details.providerError && typeof details.providerError === 'object' ? { code: error.code, ...(details.providerError as Record<string, unknown>) } : undefined;
  const reason = typeof details.reason === 'string' ? details.reason : undefined;
  if (reason === 'EFFECT_OUTCOME_UNKNOWN' || reason === 'IDEMPOTENCY_OUTCOME_UNKNOWN') {
    return new IntegrationError('CONFLICT', `${capability}: the outcome is unknown; it is not retried. Settle call ${callId} by verification.`, { capability, reason: reason.toLowerCase() }, providerFields, callId);
  }
  switch (error.code) {
    case 'INVALID_REQUEST':
    case 'INVALID_INPUT':
    case 'VALIDATION_FAILED':
      return new IntegrationError('INVALID_REQUEST', `${capability}: ${error.message}`, { capability, ...(reason ? { reason } : {}) }, providerFields, callId);
    case 'CONFLICT':
      return new IntegrationError('CONFLICT', `${capability}: ${error.message}`, { capability, ...(reason ? { reason } : {}) }, providerFields, callId);
    case 'NOT_FOUND':
      if (!providerFields) return new IntegrationError('NOT_FOUND', `${capability}: ${error.message}`, { capability }, undefined, callId);
  }
  // A failure of the capability's own contract has details that are written for the caller. Any other's are not passed on.
  const own = !providerFields && declared.options.integration?.failures?.some((failure) => failure.code === error.code);
  return new IntegrationError('PROVIDER_ERROR', `${capability} failed (${providerFields?.code ?? error.code})`, { capability, reason: reason ?? String(providerFields?.code ?? error.code) }, providerFields, callId, own ? details : undefined);
}

