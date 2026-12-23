import type { ProviderDefinition } from '@appport/core';

import type { CredentialRef } from '../authority/credentials.js';
import type { ConnectionState } from './lifecycle.js';
import type { CalendarSyncAdapter } from './sync-contract.js';
import type { ProviderEventAdapter } from './inbound-events.js';
import type { OAuthProtocolProfile } from './oauth.js';

/**
 * The external account a connection is bound to, as the provider's token endpoint reported it at authorization
 * (never as a caller or an inbound event claims it). For Slack: the workspace (team) id and name, with the app, bot
 * user and installing user as attributes. Reauthorization must return the same account.
 */
export interface ConnectionAccount {
  readonly id: string;
  readonly name?: string | null;
  /** Non-secret identifiers (e.g. `appId`, `botUserId`, `userId`, `enterpriseId`). */
  readonly attributes?: Readonly<Record<string, string>>;
}

/** Who a connection belongs to. A person's connection is used only for that person. */
export type IntegrationOwner =
  | { readonly kind: 'application' }
  | { readonly kind: 'person'; readonly personId: string };

/**
 * One durable connection to one external account (`integration_connections`). It carries a
 * credential *reference* into the host's custody, never material. Making a connection grants nothing:
 * every call is still decided by AuthBoundry for the caller.
 */
export interface IntegrationConnection {
  readonly id: string;
  readonly tenantId: string;
  readonly applicationId: string;
  readonly provider: string;
  /** The provider package version the connection was made with. */
  readonly providerVersion: string;
  /** `connectionStrategyId` of the strategy it was made with: `oauth2`, `apiKey`, or a custom name. */
  readonly strategy: string;
  readonly ownerKind: 'application' | 'person';
  /** Set when `ownerKind` is `person`. */
  readonly personId?: string;
  readonly state: ConnectionState;
  /** Scopes asked for at the last authorization. */
  readonly requestedScopes: readonly string[];
  /** Scopes the provider reported granting (OAuth `scope` in the token response; the requested ones when it reports none). */
  readonly grantedScopes: readonly string[];
  /** Scopes the provider reported beyond the request, kept for operators under `unrequestedScopePolicy: "record"`; never used. */
  readonly unrequestedScopes?: readonly string[];
  /** Where the credential lives: `credential-ref:integration.<id>`. */
  readonly credentialRef: CredentialRef;
  /** The custody version of the current credential. */
  readonly credentialVersion?: number;
  /** When the current access credential expires (ISO 8601), when the provider says. */
  readonly accessExpiresAt?: string;
  /** Whether custody holds a refresh token for this connection. */
  readonly refreshable: boolean;
  /** The external account the grant belongs to, when the provider's token endpoint identifies it. */
  readonly account?: ConnectionAccount;
  /** Optional, non-secret label (e.g. the account e-mail the person chose), set by the host or caller. */
  readonly label?: string;
  readonly createdAt: string;
  readonly createdBy: string;
  /** The AuthBoundry decision that allowed the connection to be made. */
  readonly authorizedBy: string;
  readonly updatedAt: string;
  readonly stateChangedAt: string;
  readonly lastRefreshAt?: string;
  /** The last provider call that succeeded on this connection (recorded at most once a minute). */
  readonly lastUsedAt?: string;
  /** The last inbound provider event delivered for this connection (recorded at most once a minute). */
  readonly lastEventAt?: string;
  /** The most recent failure, as a code and time (never provider text that could carry data). */
  readonly lastError?: { readonly code: string; readonly at: string };
  readonly revokedAt?: string;
  readonly revokedBy?: string;
  /** What happened when revocation was sent to the provider. */
  readonly providerRevocation?: 'revoked' | 'not_supported' | 'failed' | 'not_attempted';
  /** A renewal in progress holds this lease, so concurrent processes renew once. */
  readonly refreshLeaseUntil?: string;
  readonly refreshLeaseHolder?: string;
  readonly __version?: number;
}

/** A started OAuth authorization (`integration_authorizations`). Only a digest of `state` is stored. */
export interface PendingAuthorization {
  /** sha256(state), hex: the lookup key. */
  readonly id: string;
  readonly connectionId: string;
  readonly tenantId: string;
  readonly applicationId: string;
  readonly provider: string;
  /** The principal that started it; only the same principal may complete it. */
  readonly principalId: string;
  readonly redirectUri: string;
  readonly requestedScopes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly consumedAt?: string;
  readonly __version?: number;
}

/**
 * The OAuth client an application uses for one provider. Application configuration supplied by the host
 * in code: the client secret is a reference into custody, never a value.
 */
export interface OAuthClientConfiguration {
  readonly clientId: string;
  /** Required unless the strategy's `clientAuthentication` is `none`. */
  readonly clientSecretRef?: CredentialRef;
  /** The callback URL registered with the provider. */
  readonly redirectUri: string;
  /**
   * Extra, non-secret authorization-request parameters the provider needs (e.g. Google's
   * `access_type=offline`). `client_id`, `redirect_uri`, `response_type`, `scope`, `state` and the PKCE
   * parameters are always set by the host and cannot be overridden here.
   */
  readonly authorizationParameters?: Readonly<Record<string, string>>;
  /**
   * Scopes a provider may grant beyond those requested without the connection being refused (e.g.
   * `openid`). Anything else granted beyond the request fails the authorization: no silent expansion.
   */
  readonly acceptUnrequestedScopes?: readonly string[];
  /**
   * What happens when the provider reports scopes beyond the request. `refuse` (default): the authorization fails and
   * the grant is handed back. `record`: the connection keeps only the requested scopes it was granted, and lists the
   * rest in `unrequestedScopes` for operators; the host never uses them (every capability is checked against
   * `grantedScopes`). For identity platforms that report every scope a person ever consented to for the application
   * (Microsoft Entra does), `refuse` would fail connections the person legitimately made.
   */
  readonly unrequestedScopePolicy?: 'refuse' | 'record';
  /**
   * Scopes always added to the authorization request and counted as requested, e.g. Microsoft's `offline_access`
   * (without it no refresh token is issued). Each must be declared by the strategy.
   */
  readonly additionalScopes?: readonly string[];
}

/** One provider the host installs (`createServices({ integrations: { providers } })`). Trusted host code. */
export interface IntegrationProviderRegistration {
  /**
   * An `appport.provider/2` definition. With `connections`, each call runs on a connection someone made. Without, the
   * provider is *hosted*: started once with this registration's `config` and `credentials`, it holds its own long-lived
   * connections (a device broker), and every call is authorized on the provider itself.
   */
  readonly definition: ProviderDefinition<any, any>;
  /** Configuration for the provider's `start` (validated by the provider's schema). */
  readonly config?: unknown;
  /** Required to offer the provider's `oauth2` strategy. */
  readonly oauth?: OAuthClientConfiguration;
  /**
   * Exact hosts the provider's requests may reach. Every `connection.fetch` to any other host is refused
   * before a credential is read. Required for a provider with `connections`: there is no default. Refused for a hosted
   * one, whose traffic the host does not carry: its `config` names every address it may reach.
   */
  readonly allowedHosts?: readonly string[];
  /** Hosted providers: the start-time credentials it declares (`definition.credentials`), as references into custody. */
  readonly credentials?: Readonly<Record<string, CredentialRef>>;
  /** Hosted providers: the tenant whose custody holds `credentials`, and in which starting it is authorized. */
  readonly tenantId?: string;
  /**
   * The provider package's calendar sync adapter (e.g. `googleCalendarSync`): how to read changes, subscribe, renew,
   * unsubscribe and read notifications with the provider's own capabilities. Enables `integrations.subscriptions.*`.
   */
  readonly sync?: CalendarSyncAdapter;
  /**
   * How this provider's OAuth differs from RFC 6749/7009 (e.g. Slack: scopes in `user_scope` for user tokens, a token
   * answer of `ok`/`token_type: bot`, revocation through `auth.revoke`). Protocol facts exported by the provider
   * package; absent, the host speaks the RFCs.
   */
  readonly oauthProfile?: OAuthProtocolProfile;
  /**
   * The provider package's inbound event adapter (e.g. `slackEvents`): how a verified inbound event names the accounts
   * it concerns, what it is, and what the sender must be answered. Enables `integrations.inbound_events.read` and the
   * host-owned inbound handler for this provider. Not for calendar providers (they use `sync`).
   */
  readonly events?: ProviderEventAdapter;
}

export interface IntegrationsOptions {
  readonly providers: readonly IntegrationProviderRegistration[];
  /** Where hosted providers' log lines go. Default: nowhere. */
  readonly log?: { info(message: string): void; warn(message: string): void; error(message: string): void };
  /** How long a started authorization may wait for its callback. Default 10 minutes. */
  readonly authorizationTtlMs?: number;
  /** Renew an access credential this long before it expires. Default 60 s. */
  readonly refreshSkewMs?: number;
  /** How long one renewal may hold the refresh lease. Default 30 s. */
  readonly refreshLeaseMs?: number;
  /** Timeout for token, revocation and provider requests. Default 30 s. */
  readonly requestTimeoutMs?: number;
  /**
   * Calendar sync (subscriptions, renewal, reconciliation, normalized events). Off unless a provider registration
   * declares a `sync` adapter.
   */
  readonly sync?: SyncOptions;
  /** The clock for integration state (expiries, renewal, reconciliation). Default the system clock; tests pass their own. */
  readonly now?: () => Date;
}

export interface SyncOptions {
  /** Reconcile (sync without a notification) at least this often, to recover missed notifications. Default 6 h. */
  readonly reconcileIntervalMs?: number;
  /** Renew a subscription when this fraction of its lifetime remains. Default 0.2. */
  readonly renewFraction?: number;
  /** Pages per sync run before it stops and continues in a new run. Default 50. */
  readonly maxPagesPerRun?: number;
  /** How long one sync run may hold a subscription. Default 2 minutes. */
  readonly syncLeaseMs?: number;
  /** How long after a subscription starts its inbound endpoint may answer a provider's validation handshake. Default 2 minutes. */
  readonly handshakeWindowMs?: number;
}

/** A connection as callers see it: everything but the refresh lease. No material, ever. */
export type IntegrationConnectionView = Omit<IntegrationConnection, 'refreshLeaseUntil' | 'refreshLeaseHolder' | '__version'>;

export function connectionView(connection: IntegrationConnection): IntegrationConnectionView {
  const { refreshLeaseUntil: _lease, refreshLeaseHolder: _holder, __version: _version, ...view } = connection;
  return view;
}

/** What `integrations.connect` returns. */
export type ConnectResult =
  | { readonly connection: IntegrationConnectionView; readonly authorizationUrl: string; readonly expiresAt: string }
  | { readonly connection: IntegrationConnectionView };
