# Integration architecture (as built, 2026-12-09; Slice 3 sync, Slice 4 inbound events added)

"AppPort Services owns the durable connections. AuthBoundry owns delegated authority. Applications consume
capabilities. Boundry owns the evidence." This document says how the code in `src/integrations` realizes that, and
where it does not yet.

## Boundaries

```
 application ──invoke(capability, {connectionId, input, idempotencyKey})──▶ AppPort Services
                                                                            │
     ┌──────────────────────────────────────────────────────────────────────┤
     │ ServiceGateway (existing PEP)                                         │
     │   verified principal → tenant/app → API-key restrictions             │
     │   → AuthBoundry ServiceAuthorizer.decide(capability, resource)  ◀── delegated authority (AuthBoundry)
     │   → single-use execution context → custody by credential-ref        │
     │   → evidence record                                                  ──▶ evidence (Boundry)
     └──────┬───────────────────────────────────────────────────────────────┘
            │ IntegrationService (src/integrations/service.ts)
            │   connection row (FeltDB, tenant+app scoped) ── state machine (lifecycle.ts)
            │   credential material ── SecretCustody (never FeltDB)
            │   @appport/core createApplication + instantiateProvider (validation, idempotency, effect lifecycle)
            ▼
     provider package (appport.provider/2) ── connection.fetch ──▶ host: egress allow-list, credential headers,
                                                                   401 → renew once → resend
```

- **Services owns:** connection records, their state, credential custody, renewal, revocation, call records, durable
  idempotency, egress. No new control plane: management is a set of `integrations.*` capabilities through the existing
  gateway.
- **AuthBoundry owns:** whether a principal may invoke `integrations.connect`, `googlecalendar.events.create`, etc.
  Every management and provider capability goes through `ServiceAuthorizer.decide`. Holding a connection grants
  nothing (default deny; tested).
- **Provider packages own:** typed operations, scopes per operation, error mapping, webhook verification. They never
  see a client secret, code or token (unless a strategy declares `rawCredential`).
- **Evidence:** the gateway's existing evidence store records every invocation; the integration call record links
  request id, connection id, decision id and outcome.

## Components

| File | Responsibility |
|---|---|
| `registry.ts` | validates a provider registration (contract v2, connections, OAuth client by `credential-ref`, exact egress hosts, capability naming); derives gateway capabilities and per-capability OAuth scopes |
| `lifecycle.ts` | connection states and the only allowed transitions |
| `oauth.ts` | PKCE (RFC 7636), authorization URL, token endpoint requests (RFC 6749 §2.3.1 client auth), token response classification |
| `store.ts` | FeltDB stores: connections (CAS), pending authorizations (by sha256(state), single use), call records, durable idempotency |
| `service.ts` | connect, callback, call, renewal (single flight + lease), revoke, enable/disable, management reads |
| `sync-contract.ts` | the calendar sync adapter contract and the normalized event `appport.calendar.event/1` |
| `sync-store.ts` | FeltDB stores: subscriptions (CAS, lease, generation), recorded events (`requireAbsent` dedupe) |
| `sync.ts` | subscription lifecycle, handshake window, notification routing, sync runs, renewal and reconciliation as system jobs |
| `inbound-events.ts` | inbound provider events for non-sync providers: classification by the provider's adapter, routing by recorded account, `integrations.inbound_events.deliver` authorization, durable envelope (`integration_inbound_events`), listeners, synchronous interaction answers |
| `src/runtime/unified-services.ts` | wiring: `createServices({ integrations })`; without the option Services is byte-identical |

## Connection states

`pending_authorization → connected → active`, with `expired`, `reauthorization_required`, `failed`, `disabled`,
`revoked` (terminal). Only `connected` and `active` are usable. Reauthorization is allowed only from unusable states,
keeping the connection id. Table: `transitionTable()`; every transition is asserted in tests.

## Request flow for a provider call

1. Gateway authorizes the capability for the principal (AuthBoundry), on resource `integration_connection` with
   attributes `{provider, connection, ownerKind, personId}`.
2. Ownership: a person-owned connection is used only by that person, or by a job that person enqueued.
3. State must be usable; required OAuth scopes (any-of) must have been granted, else `scope_not_granted` before any
   request.
4. Core validates input, enforces the idempotency key, runs the handler; `effect.begin()` records the started call.
5. The handler's `connection.fetch` is performed by the host: HTTPS to allow-listed hosts only, credential headers
   attached by the host, provider-set credential headers refused; access token renewed when due (single flight per
   connection, durable lease across processes) and once more on a 401.

## Calendar sync (Slice 3)

A provider registration may carry a `sync` adapter (pure functions naming the provider's own capabilities). The engine
runs the lifecycle once for every such provider; every provider call it makes goes through the gateway and
AuthBoundry as the subscriber or as the service principal on the subscriber's behalf. See CALENDAR_SYNC.md for the
provider comparison that decided what is shared.

## Inbound provider events (Slice 4)

A provider registration may carry `events` (a pure adapter, e.g. `slackEvents`) instead of `sync`. The host then owns
that provider's inbound handler: the existing webhook intake verifies and deduplicates; the adapter classifies; the host
routes by the connection's **account** (what the provider's token endpoint reported at authorization, via the
registration's `oauthProfile`), never by identifiers in the payload; AuthBoundry decides delivery per connection; the
envelope is recorded before listeners run. Interactions are answered synchronously through the webhook result. Events
can move a connection to `reauthorization_required` (provider-reported revocation), never grant anything. Calendar
sync is untouched: Slack reuses the primitives (webhook intake, dedupe, gateway, custody, evidence), not the calendar
model. See SLACK.md.

Also added for Slack and usable by any provider: `OAuthProtocolProfile` (scope parameters per owner kind, token-response
parsing, non-RFC revocation, `sharedGrants`), `ConnectionAccount` with duplicate/mismatch refusal, and
`UNAUTHORIZED credential_rejected` as the provider's way to report a rejected token without HTTP 401.

## Identity providers (Slice 5)

Separate from this host by design. `packages/identity-providers` verifies Google and Apple sign-ins and hands
assertions to an identity authority (AuthBoundry). Services does not import it, keeps no identity state, and a Google
sign-in grants no Services connection. See IDENTITY_ARCHITECTURE.md.

## Hosted providers

A provider that declares no `connections` is hosted: the host starts it once with its registration's `config` and
`credentials` (`integrations.startProviders()`, or the first call), it keeps its own long-lived connections, and
`close()` ends them. It uses the same registry, catalog (`integrations.providers.read`), AuthBoundry decision,
idempotency store and call records as every other provider. `@appport/physical` (devices, rooms and equipment over MQTT
and HTTP) is the first; the resources and their capabilities are its configuration, not a second catalog. PHYSICAL_CONNECTIVITY.md has the
assessment, what is proven, and what other protocols would take.

- **Start** is the service principal's, decided as `integrations.providers.start` for each credential reference.
- **A call** is decided on the provider (`integration_provider`), with the inputs a capability names in
  `attributes.authorizationInputs` as `input.<name>`. A grant can so be for one pump's `setSpeed`.
- **Addresses** come from the operator's configuration only. The host does not carry this traffic, so `allowedHosts`
  does not apply and is refused.

## Not built (recorded, not hidden)

- `webhooks.normalize` is still not applied by the host; providers with `events` get the normalized envelope instead,
  other providers the verified provider event.
- Cross-tenant routing of one provider app's events (one Slack app serving several tenants).
- A management UI page for connections.
- Delegated (agent/EVE) use of a person's connection.
- Connections made by people to their own devices (a hosted provider has the operator's, from configuration).
