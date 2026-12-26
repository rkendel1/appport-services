/**
 * The providers an application installs, and what each offers. Registration is trusted host code
 * (`createServices({ integrations: { providers } })`); nothing is discovered or loaded implicitly.
 */
import {
  connectionStrategyId,
  providerContract,
  providerIdempotencyOf,
  PROVIDER_CONTRACT_V2,
  type ConnectionStrategy,
  type OAuth2Strategy,
  type ProviderCapability,
  type ProviderDefinition,
} from '@appport/core';
import { toSchema } from '@appport/schema';

import { isCredentialRef } from '../authority/credentials.js';
import type { ServiceCapability } from '../authority/manifest.js';
import type { IntegrationProviderRegistration } from './models.js';

const PROVIDER_ID = /^[a-z][a-z0-9]{0,63}$/; // an AppPort name segment: capability names are <id>.<operation>
const HOST = /^[a-z0-9.-]+$/;

/** One installed provider, validated. */
export interface RegisteredProvider {
  readonly id: string;
  readonly definition: ProviderDefinition<any, any>;
  readonly registration: IntegrationProviderRegistration;
  readonly strategies: ReadonlyMap<string, ConnectionStrategy>;
  readonly capabilities: ReadonlyMap<string, ProviderCapability<any>>;
  readonly allowedHosts: ReadonlySet<string>;
}

/** The OAuth scopes any one of which a capability needs (`attributes.oauthScopes`), or undefined when it declares none. */
export function capabilityScopes(capability: ProviderCapability<any>): readonly string[] | undefined {
  const value = (capability.options.attributes as Record<string, unknown> | undefined)?.oauthScopes;
  return Array.isArray(value) && value.every((scope) => typeof scope === 'string') ? value as string[] : undefined;
}

/**
 * Whether a capability is a contract's operation under the contract's own name (`state.read` of a durable-state provider).
 * An application that requires the contract calls that name, whichever provider the host installed.
 */
export function fulfillsAsNamed(capability: ProviderCapability<any>): boolean {
  const { name, version, fulfills } = capability.options;
  return (fulfills ?? []).some((claim) => claim.capability === name && claim.version === version);
}

export function registerProvider(registration: IntegrationProviderRegistration): RegisteredProvider {
  const definition = registration?.definition;
  if (!definition || definition.kind !== 'appport.provider') throw new TypeError('Integration provider: definition must be a defineProvider() result');
  const id = definition.id;
  if (!PROVIDER_ID.test(id)) throw new TypeError(`Integration provider "${id}": id must be a lower-case identifier`);
  // A host refuses a contract it does not understand.
  if (providerContract(definition) !== PROVIDER_CONTRACT_V2) {
    throw new TypeError(`Integration provider "${id}": the integration host runs appport.provider/2 providers`);
  }
  if (!definition.connections) checkHosted(registration);
  else if ((definition.credentials ?? []).some((credential) => credential.required !== false) || registration.credentials || registration.tenantId) {
    throw new TypeError(`Integration provider "${id}": start-time credentials are for providers without connections; this one uses connections`);
  }
  const strategies = new Map<string, ConnectionStrategy>();
  for (const strategy of definition.connections?.strategies ?? []) strategies.set(connectionStrategyId(strategy), strategy);
  const oauth = strategies.get('oauth2') as OAuth2Strategy | undefined;
  if (registration.oauth) {
    if (!oauth) throw new TypeError(`Integration provider "${id}": oauth client given, but the provider declares no oauth2 strategy`);
    if (typeof registration.oauth.clientId !== 'string' || !registration.oauth.clientId) throw new TypeError(`Integration provider "${id}": oauth.clientId is required`);
    if (oauth.clientAuthentication !== 'none' && !isCredentialRef(registration.oauth.clientSecretRef)) {
      throw new TypeError(`Integration provider "${id}": oauth.clientSecretRef must be a credential-ref:<id> (never a raw secret) for ${oauth.clientAuthentication}`);
    }
    let redirect: URL;
    try { redirect = new URL(registration.oauth.redirectUri); } catch { throw new TypeError(`Integration provider "${id}": oauth.redirectUri must be a URL`); }
    if (redirect.protocol !== 'https:' && !(redirect.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname))) {
      throw new TypeError(`Integration provider "${id}": oauth.redirectUri must be https (http only on loopback)`);
    }
  }
  if (definition.connections && (!Array.isArray(registration.allowedHosts) || registration.allowedHosts.length === 0)) {
    throw new TypeError(`Integration provider "${id}": allowedHosts is required (the exact hosts its requests may reach)`);
  }
  const allowedHosts = new Set((registration.allowedHosts ?? []).map((host) => String(host).toLowerCase().replace(/\.$/, '')));
  for (const host of allowedHosts) if (!HOST.test(host) || host.includes('*')) throw new TypeError(`Integration provider "${id}": allowedHosts must be exact host names`);
  const capabilities = new Map<string, ProviderCapability<any>>();
  for (const capability of definition.capabilities) {
    const name = capability.options.name;
    if (!name.startsWith(`${id}.`) && !fulfillsAsNamed(capability)) throw new TypeError(`Integration provider "${id}": capability ${name} must be named ${id}.<operation>, or fulfill the contract operation of that name`);
    if (capabilities.has(name)) throw new TypeError(`Integration provider "${id}": capability ${name} is declared twice`);
    capabilities.set(name, capability);
  }
  if (registration.sync !== undefined) {
    const sync = registration.sync;
    if (!sync || sync.kind !== 'calendar' || sync.provider !== id) throw new TypeError(`Integration provider "${id}": sync must be this provider's calendar sync adapter`);
    for (const fn of ['changes', 'readChanges', 'subscribe', 'readSubscription', 'unsubscribe', 'notifications'] as const) {
      if (typeof sync[fn] !== 'function') throw new TypeError(`Integration provider "${id}": sync.${fn} must be a function`);
    }
    if (!(sync.maxSubscriptionSeconds > 0)) throw new TypeError(`Integration provider "${id}": sync.maxSubscriptionSeconds must be positive`);
    if (!definition.webhooks) throw new TypeError(`Integration provider "${id}": sync needs the provider's webhook verifier`);
  }
  if (registration.events !== undefined) {
    const events = registration.events;
    if (!events || events.kind !== 'events' || events.provider !== id || typeof events.classify !== 'function') throw new TypeError(`Integration provider "${id}": events must be this provider's inbound event adapter`);
    if (!definition.webhooks) throw new TypeError(`Integration provider "${id}": events need the provider's webhook verifier`);
    if (registration.sync) throw new TypeError(`Integration provider "${id}": a provider has either a sync adapter or an event adapter (both own its inbound handler)`);
  }
  if (registration.oauthProfile !== undefined && !oauth) throw new TypeError(`Integration provider "${id}": oauthProfile given, but the provider declares no oauth2 strategy`);
  const oauthClient = registration.oauth;
  if (oauthClient?.additionalScopes) {
    const unknown = oauthClient.additionalScopes.filter((scope) => !oauth?.scopes.includes(scope));
    if (unknown.length) throw new TypeError(`Integration provider "${id}": oauth.additionalScopes must be declared by the strategy (${unknown.join(' ')})`);
  }
  return Object.freeze({ id, definition, registration, strategies, capabilities, allowedHosts });
}

/** A provider that declares no connections is started by the host, with credentials from custody. */
function checkHosted(registration: IntegrationProviderRegistration): void {
  const { definition } = registration;
  const where = `Integration provider "${definition.id}"`;
  for (const field of ['oauth', 'oauthProfile', 'sync', 'events', 'allowedHosts'] as const) {
    if (registration[field] !== undefined) throw new TypeError(`${where}: ${field} is for providers that declare connections`);
  }
  if (definition.webhooks) throw new TypeError(`${where}: inbound webhooks need a provider that declares connections`);
  if (typeof registration.tenantId !== 'string' || !registration.tenantId) throw new TypeError(`${where}: tenantId is required (the tenant it is started and holds its credentials in)`);
  const declared = new Map((definition.credentials ?? []).map((credential) => [credential.id, credential]));
  for (const [credential, ref] of Object.entries(registration.credentials ?? {})) {
    if (!declared.has(credential)) throw new TypeError(`${where}: it declares no credential "${credential}"`);
    if (!isCredentialRef(ref)) throw new TypeError(`${where}: credentials.${credential} must be a credential-ref:<id> (never a raw secret)`);
  }
  for (const credential of declared.values()) {
    if (credential.required !== false && !registration.credentials?.[credential.id]) throw new TypeError(`${where}: credential "${credential.id}" is required`);
  }
}

/**
 * The gateway entries for a provider's operations: authorized per call on the connection they use, or on the provider
 * itself when it is hosted.
 */
export function providerServiceCapabilities(provider: RegisteredProvider): ServiceCapability[] {
  return [...provider.capabilities.values()].map((capability) => Object.freeze({
    name: capability.options.name,
    version: capability.options.version,
    service: `provider:${provider.id}`,
    // A contract's operation keeps its whole name: the gateway accepts it without the provider's prefix.
    operation: fulfillsAsNamed(capability) ? capability.options.name : capability.options.name.slice(provider.id.length + 1),
    effect: capability.options.effect === 'observation' ? 'observation' as const : 'consequential' as const,
    invocable: false,
    authorization: Object.freeze({ required: true as const, resource: provider.definition.connections ? 'integration_connection' : 'integration_provider' }),
  }));
}

const MANAGEMENT: ReadonlyArray<readonly [name: string, effect: 'observation' | 'consequential', resource: string]> = [
  ['integrations.providers.read', 'observation', 'integration_provider'],
  ['integrations.connections.read', 'observation', 'integration_connection'],
  ['integrations.connect', 'consequential', 'integration_connection'],
  ['integrations.callback', 'consequential', 'integration_connection'],
  ['integrations.refresh', 'consequential', 'integration_connection'],
  ['integrations.disable', 'consequential', 'integration_connection'],
  ['integrations.enable', 'consequential', 'integration_connection'],
  ['integrations.revoke', 'consequential', 'integration_connection'],
  ['integrations.calls.read', 'observation', 'integration_call'],
];

/** Offered when a provider registration declares a sync adapter. */
const SYNC_MANAGEMENT: ReadonlyArray<readonly [name: string, effect: 'observation' | 'consequential', resource: string]> = [
  ['integrations.subscriptions.create', 'consequential', 'integration_subscription'],
  ['integrations.subscriptions.read', 'observation', 'integration_subscription'],
  ['integrations.subscriptions.delete', 'consequential', 'integration_subscription'],
  ['integrations.subscriptions.maintain', 'consequential', 'integration_subscription'],
  ['integrations.sync.run', 'consequential', 'integration_subscription'],
  ['integrations.events.read', 'observation', 'integration_subscription'],
];
export const INTEGRATION_SYNC_CAPABILITIES: readonly string[] = SYNC_MANAGEMENT.map(([name]) => name);

/** Offered when a provider registration declares an inbound event adapter. */
const EVENT_MANAGEMENT: ReadonlyArray<readonly [name: string, effect: 'observation' | 'consequential', resource: string]> = [
  ['integrations.inbound_events.read', 'observation', 'integration_connection'],
  // Decided for the inbound integration's principal before an event is delivered for a connection; never invoked.
  ['integrations.inbound_events.deliver', 'consequential', 'integration_connection'],
];
export const INTEGRATION_EVENT_CAPABILITIES: readonly string[] = EVENT_MANAGEMENT.map(([name]) => name);

/** Offered when a hosted provider is registered: decided for the application's service principal, never invoked. */
const HOSTED_MANAGEMENT: ReadonlyArray<readonly [name: string, effect: 'observation' | 'consequential', resource: string]> = [
  ['integrations.providers.start', 'consequential', 'integration_provider'],
];

/** The integration host's own management operations (with the sync / event / hosted operations when a provider needs them). */
export function integrationManagementCapabilities(sync = false, events = false, hosted = false): ServiceCapability[] {
  return [...MANAGEMENT, ...(sync ? SYNC_MANAGEMENT : []), ...(events ? EVENT_MANAGEMENT : []), ...(hosted ? HOSTED_MANAGEMENT : [])].map(([name, effect, resource]) => Object.freeze({
    name,
    version: 1,
    service: 'integrations',
    operation: name.slice('integrations.'.length),
    effect,
    invocable: false,
    authorization: Object.freeze({ required: true as const, resource }),
  }));
}

export const INTEGRATION_MANAGEMENT_CAPABILITIES: readonly string[] = MANAGEMENT.map(([name]) => name);

/** What a consumer can discover about a provider: no secret, no client secret, no material. */
export interface ProviderDescriptor {
  readonly id: string;
  readonly version: string;
  readonly contract: string;
  readonly display?: { readonly name: string; readonly icon?: string; readonly docs?: string; readonly category?: string };
  readonly owners: readonly string[];
  readonly strategies: readonly {
    readonly id: string;
    readonly kind: string;
    readonly label?: string;
    readonly scopes?: readonly string[];
    /** Whether this host can run it: an oauth2 strategy needs the application's OAuth client. */
    readonly available: boolean;
  }[];
  readonly environments?: readonly string[];
  /** A hosted provider's start-time credentials: which it takes, and whether this host gives it one. Never a value. */
  readonly credentials?: readonly { readonly id: string; readonly description?: string; readonly required: boolean; readonly configured: boolean }[];
  readonly events: readonly string[];
  readonly capabilities: readonly {
    readonly name: string;
    readonly version: number;
    readonly description?: string;
    readonly effect: string;
    /** The contract operations it fulfills: how an application finds a provider without naming one. */
    readonly fulfills?: readonly { readonly contract: string; readonly capability: string; readonly version: number }[];
    readonly authority?: string;
    readonly idempotency?: { readonly required: boolean; readonly header?: string };
    readonly oauthScopes?: readonly string[];
    readonly input: unknown;
    readonly output: unknown;
  }[];
}

export function describeProvider(provider: RegisteredProvider): ProviderDescriptor {
  const { definition, registration } = provider;
  return {
    id: provider.id,
    version: definition.version,
    contract: providerContract(definition),
    ...(definition.display ? { display: { ...definition.display } } : {}),
    owners: [...(definition.connections?.owners ?? [])],
    strategies: [...provider.strategies.entries()].map(([id, strategy]) => ({
      id,
      kind: strategy.kind,
      ...(strategy.label ? { label: strategy.label } : {}),
      ...(strategy.kind === 'oauth2' ? { scopes: [...strategy.scopes] } : {}),
      available: strategy.kind !== 'oauth2' || Boolean(registration.oauth),
    })),
    ...(definition.environments ? { environments: [...definition.environments.names] } : {}),
    ...(definition.connections ? {} : {
      credentials: (definition.credentials ?? []).map((credential) => ({
        id: credential.id, ...(credential.description ? { description: credential.description } : {}), required: credential.required !== false, configured: Boolean(registration.credentials?.[credential.id]),
      })),
    }),
    events: Object.keys(definition.webhooks?.events ?? {}).map((name) => `${provider.id}.${name}`),
    capabilities: [...provider.capabilities.values()].map((capability) => {
      const idempotency = providerIdempotencyOf(capability);
      const scopes = capabilityScopes(capability);
      return {
        name: capability.options.name,
        version: capability.options.version,
        ...(capability.options.description ? { description: capability.options.description } : {}),
        effect: capability.options.effect ?? 'unspecified',
        ...(capability.options.fulfills?.length ? { fulfills: capability.options.fulfills.map(({ contract, capability: operation, version }) => ({ contract, capability: operation, version })) } : {}),
        ...(capability.options.authority ? { authority: capability.options.authority } : {}),
        ...(idempotency ? { idempotency: { ...idempotency } } : {}),
        ...(scopes ? { oauthScopes: [...scopes] } : {}),
        input: jsonSchema(capability.options.input),
        output: jsonSchema(capability.options.output),
      };
    }),
  };
}

function jsonSchema(schema: unknown): unknown {
  try {
    return toSchema(schema as never).toJSONSchema();
  } catch {
    return null;
  }
}
