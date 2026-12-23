# Operating integrations in AppPort Services

## Enabling

`createServices({ integrations: { providers: [...] } })`. Without `integrations`, nothing changes (tested). Each
provider registration needs `allowedHosts`, and OAuth providers an OAuth client whose secret is in custody:

1. Store the OAuth client secret in custody and reference it as `credential-ref:<id>` in `oauth.clientSecretRef`.
2. Register the redirect URI with the provider exactly as configured.
3. Grant capabilities in AuthBoundry: `integrations.*` for whoever manages connections, `<provider>.<op>` for each
   consumer. Nothing is allowed by default.

A hosted provider (`@appport/physical`) is registered with `config`, `credentials` and `tenantId` instead:

```ts
providers: [{ definition: physical, tenantId: "acme", config: plant, credentials: { "connection-1": "credential-ref:plant" } }]
```

Grant the service principal `integrations.providers.start`, call `services.integrations.startProviders()` when the
process starts so that events are taken before anyone asks, and `close()` when it stops. `integrations.health()` answers
`not_started`, `ready`, `degraded` or `failed` for it. After a failed start the next call tries again.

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
| `integration_inbound_events` | inbound provider events (Slack) per connection: envelope, routing/delivery state, decision id, attempts | verification tokens, `response_url`s, signing secrets |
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
| Slack connection `reauthorization_required` | Slack rejected the token, the app was uninstalled, or `tokens_revoked` named it: reinstall with `integrations.connect { connectionId }` (same workspace required) |
| Slack signing secret rotation | regenerate in Slack, then store the new value in custody under the same reference at once; requests in between are refused and Slack retries them (up to 3 times) |
| Slack inbound event `delivery_failed` | the listener threw; Slack's retry redelivers it. After Slack's retries are exhausted the record stays `delivery_failed`: read it with `integrations.inbound_events.read` and act on it |
| Slack events `unrouted` | no connection of this tenant/application holds that workspace (or app id differs): check installations; unrouted events are kept, never delivered |
| Investigate a call | `integrations.calls.read`, then the gateway evidence by request id |
| Unknown outcome (`effect_outcome_unknown`) | do not retry blindly; run the capability's declared verification (e.g. `googlecalendar.events.get` by `reference`) |
| Hosted provider `degraded` | `<provider>.health` names the connection and why (broker unreachable, credential refused) |
| Hosted provider's credential rotation | store the new value under the same reference, restart the process |

## Calendar sync

Enable by adding `sync: googleCalendarSync` / `sync: microsoftCalendarSync` to the provider registration and a
`servicePrincipal` to `createServices`. Grant the service principal `integrations.sync.run`,
`integrations.subscriptions.maintain` and the provider read/subscription capabilities; grant people
`integrations.subscriptions.*`, `integrations.events.read`. Jobs run on the existing jobs system (system job types
`appport.integrations.sync` and `appport.integrations.maintain`): a worker must be running. Options under
`integrations.sync`: `reconcileIntervalMs` (6 h), `renewFraction` (0.2), `maxPagesPerRun` (50), `syncLeaseMs` (2 min),
`handshakeWindowMs` (2 min). For Graph, the host's inbound route must call `services.integrations.handshake` before
`receiveWebhook` (MICROSOFT_CALENDAR.md). Details: CALENDAR_SYNC.md.

## Slack

Register with `oauthProfile: slackOAuthProfile()`, `events: slackEvents`, `unrequestedScopePolicy: 'record'`. Grant the
inbound integration principal (`integration:slack`) `webhooks.receive` and `integrations.inbound_events.deliver`;
grant readers `integrations.inbound_events.read`. The host's public route must pass the raw body to
`receiveWebhook`, write `result.result.response` when present, answer 200 for `replayed`, and answer within 3 seconds.
Health per connection: `state`, `grantedScopes`, `accessExpiresAt`, `lastUsedAt` (last successful call), `lastEventAt`
(last delivered event), `lastError`. Details: SLACK.md.

## Not yet operable

- No UI page for connections or subscriptions (capabilities only).
- `webhooks.normalize` for providers with neither a sync nor an events adapter (they receive the verified provider event).
- One Slack app serving several tenants (events route to the inbound integration's tenant only).
- No live run against Google, Microsoft or Slack.
