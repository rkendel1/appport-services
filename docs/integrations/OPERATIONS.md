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
| custody | access/refresh tokens, API keys, PKCE verifier | — |

These collections are service-owned (reserved): applications cannot write them.

## Routine operations

| Situation | Action |
|---|---|
| Connection `reauthorization_required` (provider refused renewal) | person reconnects: `integrations.connect` with `connectionId` |
| Suspected compromise of one connection | `integrations.revoke` (ends use first, then revokes at provider, then custody) |
| Temporarily stop use | `integrations.disable` / `integrations.enable` (credential kept) |
| Provider revocation `failed` on revoke | connection is revoked locally regardless; revoke the grant in the provider's console |
| OAuth client secret rotation | store the new secret under the same reference; no connection change |
| Inbound signing secret rotation (Google push) | keep the previous secret valid until every channel watched with it expires (≤ ~1 week) |
| Investigate a call | `integrations.calls.read`, then the gateway evidence by request id |
| Unknown outcome (`effect_outcome_unknown`) | do not retry blindly; run the capability's declared verification (e.g. `googlecalendar.events.get` by `reference`) |

## Not yet operable

- No UI page for connections (capabilities only).
- Google push channels are not re-watched automatically; schedule your own before `expiration`.
- Normalized provider events are not yet delivered; inbound handlers receive the verified provider event.
