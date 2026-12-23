# Integration security model

Each property names the code that enforces it and the test that shows it. Tests run against local stand-ins.

| Property | Enforcement | Evidence |
|---|---|---|
| Default deny: a connection grants nothing | every provider capability passes `ServiceGateway` → AuthBoundry | `integration-host` "default deny"; `google-calendar-host` "default deny and ownership" |
| Ownership: person connections used only by that person or a job they enqueued | `assertOwnerUse` in `service.ts` | `integration-host` "ownership" |
| Tenant isolation | all stores keyed by tenant + application; reads scoped | `integration-host` "tenant isolation" |
| No silent scope expansion | callback refuses a grant beyond the request, revokes it at the provider, connection `failed`; for Entra (which reports earlier consent) the `record` policy grants only what was requested and records the rest | `integration-host` "scopes"; `microsoft-calendar-host` "connect" |
| Delegated only, never app-only | Microsoft provider declares person owners and the code grant only; no client-credentials path exists | MICROSOFT_CALENDAR.md; package "declarations" |
| Least privilege per call | `attributes.oauthScopes` checked before any request | both host suites |
| Authorization request integrity | PKCE S256, state stored as sha256 only, single use (CAS), 10 min TTL, same principal, same tenant/app | `integration-host` "callback failures" |
| No credential leakage | material only in custody; FeltDB scanned for tokens in tests; token errors never echo bodies; provider cannot set credential headers | "no-leak scan", "egress" tests |
| Egress | HTTPS + exact allow-listed hosts per provider (private networks only when the host opts in) | "egress" test |
| Renewal safety | single flight in process + durable lease across processes; rotated refresh tokens stored; a missing refresh token in the response keeps the old one | "renewal" tests (incl. Google no-rotation) |
| Revocation | state `revoked` first (use ends immediately), RFC 7009 at the provider, then custody removal; provider failure recorded, not hidden | "revocation" tests |
| Inbound events | provider verifier with rotation, durable dedupe on `<provider>:<id>`, replay refused | `google-calendar-host` "push" |
| Notification routing | for synced providers the host owns the inbound handler (an application cannot replace it); a notification acts only on the subscription with that external id in the same tenant, application and inbound integration, and (Graph) whose stored clientState digest matches | `microsoft-calendar-host` "sync"; `google-calendar-sync` |
| Validation handshake is not an echo service | `integrations.handshake` answers only while a subscription of that integration is being created (2 min) | `microsoft-calendar-host` "sync" |
| Signing secret stays in custody | subscription tokens (Google channel token, Graph clientState) computed inside `withCredential`; adapters get a signing function; only sha256(clientState) is stored | `microsoft-calendar-host` "sync" (view has no digest or secret) |
| Background work is authorized | sync and renewal run as the service principal with `enqueuedBy` = the subscriber, through AuthBoundry on every step | both sync host suites (grants required for the service principal) |
| Unknown outcomes | never retried automatically; verification probe declared | package + host tests |
| Bot vs user tokens are distinct connections | owner `application` = bot token (`scope`), owner `person` = user token (`user_scope`); the profile reads only the matching token and refuses the other kind (`not_a_bot_token`) | `slack-host` "bot vs user"; Slack package "OAuth" |
| One connection per provider account and owner; reauthorization keeps the account | callback refuses `account_already_connected` / `account_mismatch`, discarding (not revoking) the tokens | `slack-host` "one connection per workspace" |
| Inbound identifiers are not authority | events route only to connections whose recorded account (and app id) match; unmatched are recorded `unrouted`; tenant boundary from the inbound integration | `slack-host` "never trusted" |
| Inbound delivery is authorized | `integrations.inbound_events.deliver` decided per connection for the integration principal; refusal recorded `denied` | `slack-host` "delivery authorization" |
| Slack request authenticity | v0 HMAC over timestamp and raw body, constant time, all current secrets, ±5 min, before the body is parsed; dedupe on event id | Slack package "webhooks"; `slack-host` "bad signature and stale timestamp" |
| Bearer data not stored | Slack's verification `token` and `response_url`s are stripped before anything is recorded | Slack package "interactions"; `slack-host` "interactions" |
| Provider-reported revocation | `app_uninstalled`, `tokens_revoked`, and `credential_rejected` answers move connections to `reauthorization_required` | `slack-host` "withdrawn credentials", "credential lifecycle" |
| Hosted providers: started only by an authorized service principal, secrets only from custody | `integrations.providers.start` per credential reference; config never holds one | `physical-host` "a start the host is not authorized for" |
| Hosted providers: a call is decided per resource, and an agent can be refused what a person may do | `input.<name>` attributes; the principal's type reaches the provider | `physical-host` "an MQTT device through Services" |

## Authentication vs delegated authorization

Connecting a Google account to read a calendar is **delegated authorization** (OAuth 2.0): Services holds a grant to
act at Google on the person's behalf. Signing a person in with Google is **authentication** (OIDC): it establishes who
the principal is. The integration host deliberately does not produce principals: an `id_token` from a connection is
never used as identity. Sign-in with Google/Apple/Entra/GitHub/OIDC/SAML belongs to AuthBoundry, which mints the
principals Services verifies. Slice 5 built the Google and Apple provider layer as a separate package
(`packages/identity-providers`), which Services does not import. Services remains no identity authority. That
package is not yet wired into AuthBoundry: AuthBoundry 1.20.0 has no published connector extension point. See
IDENTITY_ARCHITECTURE.md and IDENTITY_SECURITY_MODEL.md.

## Cryptography

No custom primitives: Node `crypto` (SHA-256, HMAC-SHA256, `randomBytes`, `timingSafeEqual`). Google push tokens are
HMAC-SHA256(signing secret, channel id), compared in constant time across all current secrets. Graph clientState is
`nonce.HMAC-SHA256(secret, "microsoftcalendar.clientState\0" + nonce)`, verified the same way, then compared by
digest to the subscription's own.

## Known risks

- A hosted provider opens its own connections: the host's egress allow-list does not cover it. Its reach is what the
  operator's configuration names, which is only as good as the provider's enforcement of it. Install only trusted ones.
- D-1 is resolved (Services owns connections and custody), but FeltKit's migration has not happened: until it does,
  two OAuth hosts exist and their security behavior can diverge.
- Graph notifications are authenticated by a shared secret in the body (clientState), not a body signature: a
  captured notification can be altered and still verify. Notifications are only hints (sync reads Graph), so an
  attacker gains at most an extra sync. Graph sends no timestamp; freshness is the subscription's expiry plus dedupe.
- Microsoft has no revocation endpoint: after `integrations.revoke`, the consent remains in the person's account until
  they or an admin remove it (tokens are deleted from custody, so Services can no longer use it).
- Behavior is proven against simulators. Real providers can differ (e.g. Google's handling of partial scopes, refresh
  token reissue). First live runs must be in a sandbox account (DEC-5).
- Slack issues one bot token per app per workspace: two tenants installing the same Slack app into one workspace hold
  the same token, and revoking it in one ends it for the other. Mitigation: one Slack app per tenant (SLACK.md).
- Slack PKCE behavior is unverified; Slack's flow is protected by single-use state and the client secret.
- Slack signing-secret rotation has no overlap (Slack switches immediately): requests in the gap are refused and
  depend on Slack's retries.
- Push channel tokens are only as secret as the inbound integration's signing secret; rotating it invalidates open
  channels' tokens unless the previous secret is kept until they expire.
