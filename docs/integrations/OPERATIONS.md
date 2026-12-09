# Operating integrations in AppPort Services

## Enabling

`createServices({ integrations: { providers: [...] } })`. Without `integrations`, nothing changes (tested). Each
provider registration needs `allowedHosts`, and OAuth providers an OAuth client whose secret is in custody:

1. Store the OAuth client secret in custody and reference it as `credential-ref:<id>` in `oauth.clientSecretRef`.
2. Register the redirect URI with the provider exactly as configured.
3. Grant capabilities in AuthBoundry: `integrations.*` for whoever manages connections, `<provider>.<op>` for each
   consumer. Nothing is allowed by default.

Timing options: `authorizationTtlMs` (10 min), `refreshSkewMs` (60 s), `refreshLeaseMs` (30 s), `requestTimeoutMs`
(30 s).

## Durable state

| Collection | Holds | Never holds |
|---|---|---|
| `integration_connections` | state, scopes, owner, credential ref, expiry, last error code, revocation outcome | tokens, keys |
| `integration_authorizations` | sha256(state), redirect, expiry, consumed time | state value, PKCE verifier |
| `integration_calls` | request id, connection, decision id, outcome | request/response bodies |
| `integration_idempotency` | namespaced key digest, stored response | — |
| `integration_subscriptions` | calendar subscription state, external id, expiry, sha256(clientState), cursor, counters, last error | secrets, clientState |
| `integration_events` | normalized calendar events with per-subscription sequence | tokens |
| custody | access/refresh tokens, API keys, PKCE verifier, inbound signing secrets | — |

These collections are service-owned (reserved): applications cannot write them.

## Routine operations

| Situation | Action |
|---|---|
| Connection `reauthorization_required` (provider refused renewal) | person reconnects: `integrations.connect` with `connectionId` |
| Suspected compromise of one connection | `integrations.revoke` (ends use first, then revokes at provider, then custody) |
| Temporarily stop use | `integrations.disable` / `integrations.enable` (credential kept) |
| Provider revocation `failed` on revoke | connection is revoked locally regardless; revoke the grant in the provider's console |
| OAuth client secret rotation | store the new secret under the same reference; no connection change |
| Inbound signing secret rotation (Google push, Graph clientState) | keep the previous secret valid until every subscription made with it has been renewed by resubscription or expired (Google ≤ ~1 week; Graph subscriptions renewed by PATCH keep their clientState: delete and recreate them, or keep the previous secret) |
| Subscription `renewal_failed` / `expired` | maintenance retries every 5 min; check the connection state and the subscription's `lastError`; `integrations.sync.run` reconciles on demand |
| Events possibly missed | `integrations.sync.run`; reconciliation also runs every `sync.reconcileIntervalMs` (6 h) |
| Investigate a call | `integrations.calls.read`, then the gateway evidence by request id |
| Unknown outcome (`effect_outcome_unknown`) | do not retry blindly; run the capability's declared verification (e.g. `googlecalendar.events.get` by `reference`) |

## Calendar sync

Enable by adding `sync: googleCalendarSync` / `sync: microsoftCalendarSync` to the provider registration and a
`servicePrincipal` to `createServices`. Grant the service principal `integrations.sync.run`,
`integrations.subscriptions.maintain` and the provider read/subscription capabilities; grant people
`integrations.subscriptions.*`, `integrations.events.read`. Jobs run on the existing jobs system (system job types
`appport.integrations.sync` and `appport.integrations.maintain`): a worker must be running. Options under
`integrations.sync`: `reconcileIntervalMs` (6 h), `renewFraction` (0.2), `maxPagesPerRun` (50), `syncLeaseMs` (2 min),
`handshakeWindowMs` (2 min). For Graph, the host's inbound route must call `services.integrations.handshake` before
`receiveWebhook` (MICROSOFT_CALENDAR.md). Details: CALENDAR_SYNC.md.

## Not yet operable

- No UI page for connections or subscriptions (capabilities only).
- Generic normalized webhook delivery for providers without a sync adapter (they receive the verified provider event).
- No live run against Google or Microsoft.
